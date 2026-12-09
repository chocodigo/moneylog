import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isReplyDuplicateCandidate, keptSide, normalizeMerchant } from "../src/core/duplicates.ts";
import { summarizePeriod } from "../src/core/query.ts";
import { buildDailyReport, formatDailyReport } from "../src/core/report.ts";
import type { Category, SpendingRecord } from "../src/core/spending.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import {
  applyDuplicateRecompute,
  getRawInput,
  listReportCandidates,
  listReportEvents,
  planDuplicateRecompute,
  reportCandidatesAfter,
  saveEmail,
  saveProcessed,
  saveSms,
} from "../src/integrations/db/repository.ts";
import { createProcessor } from "../src/integrations/processing.ts";
import { answerKeyExtractor, ingestFixtures } from "./fixtureHelpers.ts";

// 쿠팡 ↔ 쿠팡이츠 메일·문자 중복 예외 (2026-12-09 사용자 결정, PRD 7.2). 모든 결제는 가상 값이다
const DATE = "2026-12-09";

let dir: string;
const opened: DatabaseSync[] = [];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-cross-"));
});
after(async () => {
  for (const db of opened) if (db.isOpen) db.close();
  await rm(dir, { recursive: true, force: true });
});
let counter = 0;
function freshDb(): DatabaseSync {
  const db = openDatabase(join(dir, `c${++counter}.db`));
  opened.push(db);
  return db;
}

// 메일·문자 결제 하나를 저장한다. 중복 후보는 실제 저장 경로(saveProcessed)가 계산한다
function store(db: DatabaseSync, source: "email" | "sms", merchant: string, amount: number, approvedTime: string, category: Category | null): number {
  const tag = `가상 ${source} ${++counter}`;
  const receivedAt = `${DATE}T${approvedTime}+09:00`;
  let rawId: string;
  if (source === "sms") {
    rawId = tag;
    saveSms(db, { id: rawId, receivedAt, sender: null, text: tag });
  } else {
    rawId = saveEmail(db, {
      externalId: tag, receivedAt, raw: new Uint8Array(),
      email: { from: "pay@example.com", fromName: "", subject: tag, sentAt: null, html: null, bodyText: tag },
    })!.id;
  }
  const record: SpendingRecord = {
    source, sourceId: rawId, eventType: "PAYMENT", merchant, paymentMethod: null, items: [], amount, llmAmount: amount,
    amountStatus: "verified", amountCandidates: [amount], amountBreakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null },
    category, classification: category ? "분류됨" : "미분류", spendingScope: null, confirmation: "확정", countsTowardConfirmedTotal: true, unconfirmedReasons: [],
    times: { orderedAt: null, approvedAt: `${DATE}T${approvedTime}+09:00`, receivedAt, precision: null, yearSource: null },
    llm: { eventType: "PAYMENT", merchant, category, error: null },
  };
  return saveProcessed(db, getRawInput(db, rawId)!, record, "fake").eventId;
}
const report = (db: DatabaseSync) => buildDailyReport({ date: DATE, events: listReportEvents(db, `${DATE.slice(0, 7)}-01`, DATE), candidates: listReportCandidates(db) });

test("정규화는 그대로다: 쿠팡과 쿠팡이츠는 다른 가맹점이고, 답장 결제 비교에는 예외가 없다", () => {
  assert.equal(normalizeMerchant("쿠팡이츠"), "쿠팡이츠");
  assert.equal(normalizeMerchant("쿠팡(주)"), "쿠팡");
  assert.equal(
    isReplyDuplicateCandidate(
      { userId: "me", amount: 15900, merchantNormalized: "쿠팡", paidDate: DATE },
      { id: 1, userId: "me", source: "sms", eventType: "PAYMENT", amount: 15900, merchantNormalized: "쿠팡이츠", time: null, date: { date: DATE, kind: "결제일" } },
    ),
    false,
  );
  assert.equal(keptSide("쿠팡", "쿠팡이츠"), "sms", "쿠팡이츠(실제 사용처) 쪽을 남긴다");
  assert.equal(keptSide("쿠팡이츠", "쿠팡"), "email");
  assert.equal(keptSide("쿠팡", "쿠팡"), "email", "보통 쌍은 지금처럼 메일을 남긴다");
});

test("실제 사례 모양: 쿠팡이츠 문자 + 쿠팡(주) 메일, 같은 금액, 승인 58초 차이 → 일대일 높음, 한 번만 집계, 쿠팡이츠·식비 유지", () => {
  const db = freshDb();
  const sms = store(db, "sms", "쿠팡이츠", 15900, "11:08:00", "식비");
  // 메일 쪽 AI 분류가 달라도(생필품) 남는 것은 쿠팡이츠 문자의 식비다
  const email = store(db, "email", "쿠팡(주)", 15900, "11:08:58", "생필품");
  const [candidate] = listReportCandidates(db);
  assert.deepEqual(
    candidate && [candidate.emailEventId, candidate.smsEventId, candidate.likelihood, candidate.merchantNormalized, candidate.keep],
    [email, sms, "높음", "쿠팡이츠", "sms"],
  );
  const r = report(db);
  assert.deepEqual([r.today.gross.amount, r.today.adjustment.amount, r.today.provisional.amount], [31800, 15900, 15900]);
  assert.deepEqual(r.today.byCategory, [{ category: "식비", count: 1, amount: 15900 }]);
  assert.deepEqual(r.payments.map((p) => [p.merchant, p.deductedFor]), [["쿠팡이츠", null], ["쿠팡(주)", sms]]);
  const text = formatDailyReport(r, null);
  assert.match(text, new RegExp(`쿠팡\\(주\\) 15,900원 \\[생필품\\] 메일 #${email} \\(문자 #${sms}와 같은 결제로 보고 잠정 제외\\)`));
  assert.match(text, /쿠팡이츠 15,900원 메일 #\d+ ↔ 문자 #\d+ \(일대일 높음, 잠정 한 번만 집계, 문자 기준\)/);
  // 조회(Task 16)도 같은 결과: 쿠팡이츠로 물으면 그대로, 쿠팡으로 물으면 메일이 잠정 제외돼 0원
  const data = { events: listReportEvents(db, DATE, DATE), candidates: listReportCandidates(db), replyCandidates: [] };
  assert.equal(summarizePeriod({ from: DATE, to: DATE }, data, { merchant: "쿠팡이츠" }).totals.provisional.amount, 15900);
  assert.equal(summarizePeriod({ from: DATE, to: DATE }, data, { merchant: "쿠팡" }).totals.provisional.amount, 0);
});

test("예외는 승인 5분 이내만: 6분 차이, 승인 시각 없는 쌍은 후보가 아니다 (예전처럼 양쪽 집계)", () => {
  const db = freshDb();
  store(db, "sms", "쿠팡이츠", 12000, "12:00:00", "식비");
  store(db, "email", "쿠팡(주)", 12000, "12:06:01", "식비");
  assert.equal(listReportCandidates(db).length, 0);
  assert.equal(report(db).today.provisional.amount, 24000);
});

test("쿠팡 쇼핑과 쿠팡이츠를 같은 금액으로 비슷한 시각에 따로 결제: 후보가 여럿이라 자동 차감하지 않는다", () => {
  // 쿠팡 쇼핑(문자+메일)과 쿠팡이츠(문자만)
  const db = freshDb();
  store(db, "sms", "쿠팡(쿠페이)", 10000, "12:00:00", null);
  store(db, "email", "쿠팡(주)", 10000, "12:00:10", "생필품");
  store(db, "sms", "쿠팡이츠", 10000, "12:02:00", "식비");
  let r = report(db);
  assert.equal(listReportCandidates(db).length, 2);
  assert.deepEqual([r.today.gross.amount, r.today.adjustment.amount], [30000, 0]);
  assert.ok(r.duplicates.every((c) => c.kind === "다대다" && !c.deducted));

  // 쿠팡이츠 메일까지 오면 후보 4개, 역시 자동 차감 없음
  store(db, "email", "쿠팡(주)", 10000, "12:02:30", "식비");
  r = report(db);
  assert.equal(listReportCandidates(db).length, 4);
  assert.deepEqual([r.today.gross.amount, r.today.adjustment.amount], [40000, 0]);
  assert.match(formatDailyReport(r, null), /메일·문자 중복 의심 4건/);
});

test("회귀: 쿠팡 쇼핑 결제의 중복 판단은 그대로다 (메일을 남기고 문자를 뺌), 금액이 다른 쿠팡이츠는 영향 없음", async () => {
  const db = freshDb();
  const sms = store(db, "sms", "쿠팡(쿠페이)", 18540, "12:34:00", null);
  const email = store(db, "email", "쿠팡(주)", 18540, "12:34:20", "생필품");
  store(db, "sms", "쿠팡이츠", 9900, "12:35:00", "식비");
  const r = report(db);
  assert.deepEqual(listReportCandidates(db).map((c) => [c.emailEventId, c.smsEventId, c.likelihood, c.merchantNormalized, c.keep]), [[email, sms, "높음", "쿠팡", "email"]]);
  assert.deepEqual([r.today.gross.amount, r.today.adjustment.amount, r.today.provisional.amount], [46980, 18540, 28440]);
  assert.deepEqual(r.payments.find((p) => p.id === sms)!.deductedFor, email);

  // 익명화 샘플 13건(쿠팡 쇼핑 3쌍, 쿠팡이츠 문자 1건)은 다시 계산해도 바뀌는 후보가 없다
  const fixtures = freshDb();
  await ingestFixtures(fixtures);
  const { extract } = await answerKeyExtractor();
  await createProcessor(fixtures, { extract, model: "fake", log: () => {} }).enqueueBacklog();
  const plan = planDuplicateRecompute(fixtures);
  assert.deepEqual([plan.added.length, plan.removed.length, plan.changed.length, plan.next.length], [0, 0, 0, 3]);
});

test("기존 데이터 재계산: 계획은 읽기만 하고, 적용하면 예외 쌍만 추가되며, 다시 계산하면 바뀔 것이 없다", () => {
  const db = freshDb();
  store(db, "sms", "쿠팡(쿠페이)", 20000, "00:39:00", "생필품");
  store(db, "email", "쿠팡(주)", 20000, "00:39:00", "생필품");
  const eats = store(db, "sms", "쿠팡이츠", 15900, "11:08:00", "식비");
  const eatsEmail = store(db, "email", "쿠팡(주)", 15900, "11:08:58", "식비");
  // 규칙을 바꾸기 전에 저장된 상태를 흉내 낸다: 예외 쌍 후보가 없다
  db.prepare("DELETE FROM duplicate_candidates WHERE sms_event_id = ?").run(eats);
  const before = report(db);
  assert.deepEqual([before.today.provisional.amount, listReportCandidates(db).length], [20000 + 15900 * 2, 1]);

  const plan = planDuplicateRecompute(db);
  assert.deepEqual(plan.added.map((c) => [c.emailEventId, c.smsEventId, c.likelihood, c.merchantNormalized]), [[eatsEmail, eats, "높음", "쿠팡이츠"]]);
  assert.deepEqual([plan.removed.length, plan.changed.length], [0, 0]);
  assert.equal(listReportCandidates(db).length, 1, "계획만으로는 바뀌지 않는다");
  // 미리보기: 적용하면 잠정 합계가 메일 쪽 15,900원만큼 줄어든다
  const preview = buildDailyReport({ date: DATE, events: listReportEvents(db, `${DATE.slice(0, 7)}-01`, DATE), candidates: reportCandidatesAfter(db, plan) });
  assert.equal(before.today.provisional.amount - preview.today.provisional.amount, 15900);

  const counts = () => ["raw_inputs", "spending_events"].map((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
  const untouched = counts();
  applyDuplicateRecompute(db, plan);
  assert.deepEqual(report(db).today, preview.today);
  assert.deepEqual(counts(), untouched, "원본·이벤트는 그대로");
  const again = planDuplicateRecompute(db);
  assert.deepEqual([again.added.length, again.removed.length, again.changed.length], [0, 0, 0]);
});
