import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Messenger, SendOutcome } from "../src/core/messenger.ts";
import {
  acceptAiSummary,
  buildDailyReport,
  buildReportSummaryPrompt,
  formatDailyReport,
  kstDate,
  planDuplicateAdjustment,
  splitMessage,
  summarizeSpending,
  type ReportCandidate,
  type ReportEvent,
} from "../src/core/report.ts";
import type { SpendingRecord } from "../src/core/spending.ts";
import { prepareDailyReport, sendReport, type Summarizer } from "../src/integrations/dailyReport.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import { getRawInput, listReportCandidates, listReportEvents, saveProcessed, saveSms } from "../src/integrations/db/repository.ts";
import { createProcessor } from "../src/integrations/processing.ts";
import { answerKeyExtractor, ingestFixtures } from "./fixtureHelpers.ts";

let dir: string;
const opened: DatabaseSync[] = [];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-report-"));
});
after(async () => {
  for (const db of opened) if (db.isOpen) db.close();
  await rm(dir, { recursive: true, force: true });
});
let counter = 0;
function freshDb(): DatabaseSync {
  const db = openDatabase(join(dir, `t${++counter}.db`));
  opened.push(db);
  return db;
}

async function fixturesDb(): Promise<{ db: DatabaseSync; ids: Map<string, string> }> {
  const db = freshDb();
  const ids = await ingestFixtures(db);
  const { extract } = await answerKeyExtractor();
  await createProcessor(db, { extract, model: "fake", log: () => {} }).enqueueBacklog();
  return { db, ids };
}

// 집계 정책 단위 테스트용 가상 이벤트
function ev(id: number, overrides: Partial<ReportEvent> = {}): ReportEvent {
  return {
    id, source: "email", eventType: "PAYMENT", merchant: `가상가게${id}`, items: [], amount: 1000 * id, llmAmount: 1000 * id,
    category: "식비", countsTowardTotal: true, paidDate: "2026-12-08", paidTime: "12:00", receivedDate: "2026-12-08",
    paidDateBasis: "결제", reasons: [], topUpQuestion: null, ...overrides,
  };
}
const cand = (emailEventId: number, smsEventId: number, likelihood: "높음" | "낮음" = "높음"): ReportCandidate => ({
  emailEventId, smsEventId, likelihood, amount: 1000, merchantNormalized: "가상", bothCounted: true, dateOnly: false,
});

test("PRD 9.1 예시 (익명화 샘플 13건): 조정 전 253,795 / 조정 43,790 / 잠정 210,005 / 확인 필요 3, 미분류 79,690 → 35,900", async () => {
  const { db } = await fixturesDb();
  // 날짜와 상관없이 전체를 본다 (PRD 예시는 기간 구분이 없다)
  const events = listReportEvents(db, "2000-01-01", "2099-12-31");
  const candidates = listReportCandidates(db);
  const deducted = planDuplicateAdjustment(candidates);
  const t = summarizeSpending(events, deducted);
  assert.deepEqual([t.gross.amount, t.adjustment.amount, t.provisional.amount], [253_795, 43_790, 210_005]);
  assert.deepEqual([t.gross.count, t.adjustment.count, t.provisional.count], [11, 3, 8]);
  assert.equal(candidates.length, 3, "확인 필요 건수 (사용자 확인 기능 전이라 후보 전부)");
  assert.equal(summarizeSpending(events, new Map()).uncategorized.amount, 79_690, "조정 전 미분류");
  assert.equal(t.uncategorized.amount, 35_900, "조정 후 미분류 (sms-06)");
  // 카테고리별 합 + 미분류 = 잠정 소비 합계 (미분류를 다시 더하지 않는다)
  assert.equal(t.byCategory.reduce((s, c) => s + c.amount, 0) + t.uncategorized.amount, t.provisional.amount);
  // 빠지는 쪽은 모두 문자다 (양쪽 다 검증됐으면 메일을 남긴다)
  for (const smsId of deducted.keys()) assert.equal(events.find((e) => e.id === smsId)!.source, "sms");
});

test("샘플의 결제일: 날짜만 있는 주문일자는 그 날짜, 시각 없는 문자는 결제일 미확인 (수신 시각으로 대신하지 않음)", async () => {
  const { db, ids } = await fixturesDb();
  const events = listReportEvents(db, "2000-01-01", "2099-12-31");
  const byRaw = (sampleId: string) => {
    const row = db.prepare("SELECT id FROM spending_events WHERE raw_input_id = ?").get(ids.get(sampleId)!) as { id: number };
    return events.find((e) => e.id === row.id)!;
  };
  assert.equal(byRaw("sms-01").paidDate, null);
  assert.match(byRaw("03-forwarded").paidDate ?? "", /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(byRaw("03-forwarded").paidTime, null, "날짜만 있으면 시각 표시 없음");
  assert.equal(byRaw("03-forwarded").paidDateBasis, "주문", "네이버페이 전달 메일: 주문일로 잠정 집계");
  assert.equal(byRaw("sms-04").paidDate, "2026-12-06");
  assert.equal(byRaw("sms-04").paidTime, "12:34");
  assert.equal(byRaw("sms-04").paidDateBasis, "결제");
  assert.equal(byRaw("sms-01").paidDateBasis, null);

  // 일간과 월간이 같은 중복 조정을 쓴다: 12/06 하루치 조정액이 전체 조정액과 같다 (P1~P3 모두 12/06)
  const report = buildDailyReport({ date: "2026-12-06", events: listReportEvents(db, "2026-12-01", "2026-12-06"), candidates: listReportCandidates(db) });
  assert.equal(report.today.adjustment.amount, 43_790);
  assert.equal(report.month.adjustment.amount, 43_790);
  assert.equal(report.duplicates.length, 3);
  assert.ok(report.duplicates.every((d) => d.kind === "일대일 높음"));
  assert.equal(report.unknowns.length, 1, "sms-05 네이버페이 출금 (UNKNOWN, 합계 제외)");
  assert.equal(report.undatedToday.length, 1, "sms-01: 12/06 수신, 결제일 미확인이라 합계 제외");
});

test("주문일 기준 잠정 집계: 합계에는 넣되 결제일과 구분해 표시하고, 날짜만 같은 중복 후보는 낮음이라 차감하지 않는다", () => {
  const events = [ev(1), ev(2, { paidDateBasis: "주문", paidTime: null }), ev(3, { source: "sms", amount: 2000 })];
  const dateOnly: ReportCandidate = { ...cand(2, 3, "낮음"), dateOnly: true };
  const report = buildDailyReport({ date: "2026-12-08", events, candidates: [dateOnly] });
  assert.deepEqual(report.today.provisional, { count: 3, amount: 5000 });
  assert.deepEqual(report.today.adjustment, { count: 0, amount: 0 });
  assert.deepEqual(report.today.orderDated, { count: 1, amount: 2000 });
  assert.deepEqual(report.month.orderDated, { count: 1, amount: 2000 });
  const text = formatDailyReport(report, null);
  assert.match(text, /그중 주문일 기준 잠정 2,000원 \(1건, 결제일 미확인\)/);
  assert.match(text, /가상가게2 2,000원 .*#2 \(주문일 기준 잠정\)/);
  assert.match(text, /\(낮음, 날짜만 같음, 양쪽 모두 집계\)/);
});

// 시각 형식이 섞인 값을 KST 날짜로 바꾸는지 DB에서 확인한다
function storeRecord(db: DatabaseSync, id: string, receivedAt: string, times: Partial<SpendingRecord["times"]>, amount = 10_000): void {
  saveSms(db, { id, receivedAt, sender: null, text: `가상 문자 ${id}` });
  const record: SpendingRecord = {
    source: "sms", sourceId: id, eventType: "PAYMENT", merchant: "가상가게", paymentMethod: null, items: [], amount, llmAmount: amount,
    amountStatus: "verified", amountCandidates: [amount], amountBreakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null },
    category: "식비", classification: "분류됨", spendingScope: null, confirmation: "확정", countsTowardConfirmedTotal: true, unconfirmedReasons: [],
    times: { orderedAt: null, approvedAt: null, receivedAt, precision: null, yearSource: null, ...times },
    llm: { eventType: "PAYMENT", merchant: "가상가게", category: "식비", error: null },
  };
  saveProcessed(db, getRawInput(db, id)!, record, "fake");
}

test("KST 날짜 경계: UTC 15:30은 다음 날, 23:59 KST는 그날, 00:00 KST는 다음 날. 결제일 없으면 수신일로 합계에 넣지 않는다", () => {
  const db = freshDb();
  storeRecord(db, "utc", "2026-12-07T15:31:00.000Z", { approvedAt: "2026-12-07T15:30:00Z" });
  storeRecord(db, "late", "2026-12-08T15:00:00.000Z", { approvedAt: "2026-12-08T23:59:00+09:00" });
  storeRecord(db, "midnight", "2026-12-08T15:01:00.000Z", { approvedAt: "2026-12-09T00:00:00+09:00" });
  storeRecord(db, "dateonly", "2026-12-11T01:00:00.000Z", { orderedAt: "2026-12-08" });
  // 결제일 없음. 수신은 UTC 12/07 15:30 = KST 12/08 00:30
  storeRecord(db, "undated", "2026-12-07T15:30:00.000Z", {});

  const day = (date: string) => buildDailyReport({ date, events: listReportEvents(db, `${date.slice(0, 7)}-01`, date), candidates: [] });
  const d8 = day("2026-12-08");
  assert.deepEqual(d8.payments.map((p) => p.paidTime), [null, "00:30", "23:59"]);
  assert.equal(d8.today.provisional.amount, 30_000, "utc·late·dateonly. 전달 메일처럼 늦게 받아도 결제일로 센다");
  assert.equal(d8.undatedToday.length, 1, "결제일 미확인은 수신일 리포트에 따로");
  assert.equal(day("2026-12-09").today.provisional.count, 1, "midnight");
  assert.equal(day("2026-12-09").month.provisional.amount, 40_000, "월간도 결제일 미확인은 빼고 누적");
  assert.equal(day("2026-12-09").undatedMonth.amount, 10_000);
  assert.equal(day("2026-12-07").payments.length, 0);
});

test("중복 조정: 일대일 높음만 문자 쪽을 뺀다. 낮음·다대다·확정 아닌 쪽이 있으면 양쪽 모두 집계", () => {
  const events = [
    ev(1), ev(2, { source: "sms" }), // 일대일 높음 → 2를 뺀다
    ev(3), ev(4, { source: "sms" }), ev(5, { source: "sms" }), // 3이 두 후보에 걸림 → 다대다
    ev(6), ev(7, { source: "sms" }), // 낮음
    ev(8), ev(9, { source: "sms" }), // 높음이지만 한쪽이 재처리로 확정이 아니게 됨
  ];
  const candidates = [cand(1, 2), cand(3, 4), cand(3, 5), cand(6, 7, "낮음"), { ...cand(8, 9), bothCounted: false }];
  const deducted = planDuplicateAdjustment(candidates);
  assert.deepEqual([...deducted], [[2, 1]]);

  const report = buildDailyReport({ date: "2026-12-08", events, candidates });
  assert.deepEqual(report.today.adjustment, { count: 1, amount: 2000 });
  assert.equal(report.today.provisional.amount, report.today.gross.amount - 2000);
  assert.deepEqual(report.duplicates.map((d) => d.kind), ["일대일 높음", "다대다", "다대다", "낮음", "일대일 높음"]);
  assert.deepEqual(report.duplicates.map((d) => d.deducted), [true, false, false, false, false]);
  const text = formatDailyReport(report, null);
  assert.match(text, /#2 \(메일 #1와 같은 결제로 보고 잠정 제외\)/);
  assert.match(text, /메일 #8 ↔ 문자 #9 \(일대일 높음, 양쪽 모두 집계\)/);
  assert.match(text, /메일·문자 중복 의심 5건/);
});

test("다른 날에 걸친 일대일 높음 쌍은 문자 쪽 날짜에서 빠지고, 메일 쪽 날짜에서 한 번 센다", () => {
  const events = [ev(1, { paidDate: "2026-12-07" }), ev(2, { source: "sms", paidDate: "2026-12-08" })];
  const candidates = [cand(1, 2)];
  assert.equal(buildDailyReport({ date: "2026-12-07", events, candidates }).today.provisional.amount, 1000);
  assert.equal(buildDailyReport({ date: "2026-12-08", events, candidates }).today.provisional.amount, 0);
  assert.equal(buildDailyReport({ date: "2026-12-08", events, candidates }).month.provisional.amount, 1000);
});

test("합계 제외: 충전·송금·환불·판별 불가·금액 미확인. 미분류는 합계에 한 번만 들어간다", () => {
  const events = [
    ev(1),
    ev(2, { category: null }),
    ev(3, { countsTowardTotal: false, amount: null, llmAmount: 9999, reasons: ["AI 금액이 원문의 결제금액과 다름"] }),
    ev(4, { eventType: "TOP_UP", countsTowardTotal: false, amount: null, llmAmount: 50_000, topUpQuestion: "sent" }),
    ev(5, { eventType: "UNKNOWN", countsTowardTotal: false, amount: null, llmAmount: 23_876 }),
    ev(6, { eventType: "TRANSFER" }),
    ev(7, { eventType: "REFUND" }),
  ];
  const report = buildDailyReport({ date: "2026-12-08", events, candidates: [] });
  assert.deepEqual(report.today.provisional, { count: 2, amount: 3000 });
  assert.deepEqual(report.today.uncategorized, { count: 1, amount: 2000 });
  assert.deepEqual(report.today.byCategory, [{ category: "식비", count: 1, amount: 1000 }]);

  const text = formatDailyReport(report, null);
  assert.match(text, /금액 미확인 결제 1건 \(합계 제외\)\n  · 가상가게3 AI 참고 9,999원/);
  assert.match(text, /충전 #4 가상가게4 금액 확인 필요 \(사용처 질문 sent\)/, "검증 안 된 충전 금액은 보여 주지 않는다");
  assert.doesNotMatch(text, /50,000원/);
  assert.match(text, /판별 불가\(UNKNOWN\) 1건 \(합계 제외\)\n  · 가상가게5 AI 참고 23,876원/);
  assert.match(text, /송금 1건, 취소·환불 1건 \(합계 제외. 환불을 소비에서 빼는 정산은 아직 지원 안 함\)/);

  // 결제일 없는 미확인 결제·송금도 받은 날 리포트에 나온다. 합계는 그대로
  const undated = { paidDate: null, receivedDate: "2026-12-08" };
  const withUndated = buildDailyReport({
    date: "2026-12-08",
    events: [...events, ev(8, { ...undated, countsTowardTotal: false, amount: null }), ev(9, { ...undated, eventType: "TRANSFER" })],
    candidates: [],
  });
  assert.deepEqual(withUndated.unconfirmedPayments.map((e) => e.id), [3, 8]);
  assert.deepEqual(withUndated.transfers.map((e) => e.id), [6, 9]);
  assert.deepEqual(withUndated.today.provisional, report.today.provisional);
});

test("AI 프롬프트에는 숫자가 없다 (금액·건수를 주면 모델이 옮겨 적는다)", async () => {
  const { db } = await fixturesDb();
  const report = buildDailyReport({ date: "2026-12-06", events: listReportEvents(db, "2026-12-01", "2026-12-06"), candidates: listReportCandidates(db) });
  assert.ok(report.today.provisional.amount > 0);
  const prompt = buildReportSummaryPrompt(report);
  assert.doesNotMatch(prompt, /[0-9]/);
  assert.match(prompt, /메일·문자 중복 의심/);
});

test("결제가 없는 날: 리포트는 만들고 AI는 부르지 않는다", async () => {
  const db = freshDb();
  let called = false;
  const summarize: Summarizer = async () => ((called = true), { ok: true, text: "요약" });
  const prepared = await prepareDailyReport(db, { date: "2026-12-08", summarize, maxLength: 2000 });
  assert.equal(called, false);
  assert.equal(prepared.ai, "skipped");
  assert.equal(prepared.chunks.length, 1);
  assert.match(prepared.chunks[0]!, /오늘 결제일로 기록된 확정 결제가 없어요/);
  assert.match(prepared.chunks[0]!, /잠정 소비 합계 0원 \(0건\)/);
  assert.match(prepared.chunks[0]!, /확인 필요 없음/);
});

test("AI 요약: 실패·예외·숫자 포함이면 요약 없이 기본 리포트를 만든다. 금액은 코드 계산 그대로", async () => {
  const db = freshDb();
  storeRecord(db, "a", "2026-12-08T03:00:00.000Z", { approvedAt: "2026-12-08T12:00:00+09:00" }, 12_000);
  const run = (summarize: Summarizer | null) => prepareDailyReport(db, { date: "2026-12-08", summarize, maxLength: 2000 });

  const failed = await run(async () => ({ ok: false, error: "timeout" }));
  const thrown = await run(async () => {
    throw new TypeError("boom");
  });
  const withDigits = await run(async () => ({ ok: true, text: "오늘 식비로 15,000원을 썼어요." }));
  const good = await run(async () => ({ ok: true, text: "오늘은 식비 지출만 있었어요." }));
  assert.deepEqual([failed.ai, thrown.ai, withDigits.ai, good.ai], ["timeout", "TypeError", "rejected", "ok"]);
  for (const p of [failed, thrown, withDigits]) {
    assert.doesNotMatch(p.chunks.join("\n"), /요약 \(AI\)/);
    assert.match(p.chunks[0]!, /잠정 소비 합계 12,000원/);
  }
  assert.doesNotMatch(withDigits.chunks.join("\n"), /15,000/);
  assert.match(good.chunks[0]!, /■ 요약 \(AI\)\n오늘은 식비 지출만 있었어요\./);
  assert.equal(acceptAiSummary("１만 원"), null, "전각 숫자도 막는다");
  assert.equal(acceptAiSummary("  "), null);
});

test("디스코드 길이 제한: 결제가 많아도 모든 메시지가 2000자 이하이고 내용이 빠지지 않는다", () => {
  const events = Array.from({ length: 150 }, (_, i) => ev(i + 1, { items: [`아주 긴 가상 상품명 ${"가".repeat(30)}`, "다른 상품"] }));
  const text = formatDailyReport(buildDailyReport({ date: "2026-12-08", events, candidates: [] }), null);
  const chunks = splitMessage(text, 2000);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 2000, `${c.length}자`);
  const joined = chunks.map((c, i) => (i === 0 ? c : c.replace(/^\(이어서 \d+\)\n/, ""))).join("\n");
  assert.equal(joined, text);
  // 한 줄이 제한보다 길어도 자른다
  for (const c of splitMessage("가".repeat(4500), 2000)) assert.ok(c.length <= 2000);
});

test("발송: 나눈 메시지를 순서대로 보내고, 실패하면 멈추고 다시 보내지 않는다", async () => {
  const sent: string[] = [];
  const results: SendOutcome[] = [{ ok: true }, { ok: false, error: "timeout" }, { ok: true }];
  const messenger: Messenger = {
    async send(text) {
      const r = results.shift()!;
      if (r.ok) sent.push(text);
      return r;
    },
    async close() {},
  };
  assert.deepEqual(await sendReport(messenger, ["1", "2", "3"]), { sent: 1, error: "timeout" });
  assert.deepEqual(sent, ["1"]);
  assert.equal(results.length, 1, "세 번째는 시도하지 않음");
});

test("KST 오늘 날짜: UTC 0~9시 사이도 한국 날짜", () => {
  assert.equal(kstDate(new Date("2026-12-07T15:00:00Z")), "2026-12-08");
  assert.equal(kstDate(new Date("2026-12-08T14:59:59Z")), "2026-12-08");
});
