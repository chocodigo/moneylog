import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseButtonId } from "../src/core/classification.ts";
import { emailFirstKind } from "../src/core/emailFirst.ts";
import type { MessageButton, Messenger, SendOutcome } from "../src/core/messenger.ts";
import { buildDailyReport, formatDailyReport } from "../src/core/report.ts";
import type { Category, EventType, LlmExtraction, SpendingRecord } from "../src/core/spending.ts";
import { askCategory, askPendingCategoryRequests } from "../src/integrations/categoryButtons.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import {
  getCategoryRequest,
  getHold,
  getRawInput,
  listReportCandidates,
  listReportEvents,
  saveEmail,
  saveProcessed,
  saveSms,
  saveUserChoice,
} from "../src/integrations/db/repository.ts";
import { createEmailFirst, releaseWaitingHolds, type EmailFirst } from "../src/integrations/emailFirst.ts";
import { createGmailSyncRunner, type GmailSyncResult } from "../src/integrations/gmail/sync.ts";
import { createProcessor, type Extractor } from "../src/integrations/processing.ts";

// 쿠팡·네이버페이 이메일 우선 처리와 같은 결제 쌍의 분류 질문 (Task 17, 2026-12-09 사용자 결정, PRD 7.3). 모든 결제는 가상 값이다
const DATE = "2026-12-09";
// 문자 수신 시각 (11:08 KST). 유예 기한은 60분 뒤
const T0 = "2026-12-09T02:08:00.000Z";
const at = (minutes: number) => new Date(new Date(T0).getTime() + minutes * 60_000);
const silent = () => {};

let dir: string;
const opened: DatabaseSync[] = [];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-emailfirst-"));
});
after(async () => {
  for (const db of opened) if (db.isOpen) db.close();
  await rm(dir, { recursive: true, force: true });
});
let counter = 0;
function freshDb(path = join(dir, `e${++counter}.db`)): DatabaseSync {
  const db = openDatabase(path);
  opened.push(db);
  return db;
}

// 버튼 메시지를 받은 결제 번호를 순서대로 남기는 가짜 메신저
function fakeMessenger(): Messenger & { asked: number[] } {
  const asked: number[] = [];
  return {
    asked,
    async send(): Promise<SendOutcome> {
      return { ok: true, messageId: "t" };
    },
    async sendWithButtons(_text: string, rows: MessageButton[][]): Promise<SendOutcome> {
      asked.push(parseButtonId(rows[0]![0]!.id)!.targetId);
      return { ok: true, messageId: `m${asked.length}` };
    },
    async close() {},
  };
}

function smsRaw(db: DatabaseSync, text: string, receivedAt = T0): string {
  const id = `sms-${++counter}`;
  saveSms(db, { id, receivedAt, sender: null, text: `${text} ${counter}` });
  return id;
}
function emailRaw(db: DatabaseSync, subject: string, receivedAt = T0): string {
  const tag = `${subject} ${++counter}`;
  return saveEmail(db, {
    externalId: tag, receivedAt, raw: new Uint8Array(),
    email: { from: "pay@example.com", fromName: "", subject: tag, sentAt: null, html: null, bodyText: tag },
  })!.id;
}

// AI 분석 결과 저장. 중복 후보는 실제 저장 경로(saveProcessed)가 계산한다
function save(
  db: DatabaseSync,
  rawId: string,
  { merchant, amount, approvedAt = null, orderedAt = null, category = null, eventType = "PAYMENT" }:
    { merchant: string; amount: number; approvedAt?: string | null; orderedAt?: string | null; category?: Category | null; eventType?: EventType },
): number {
  const raw = getRawInput(db, rawId)!;
  const payment = eventType === "PAYMENT";
  const record: SpendingRecord = {
    source: raw.source, sourceId: rawId, eventType, merchant, paymentMethod: null, items: [], amount, llmAmount: amount,
    amountStatus: "verified", amountCandidates: [amount], amountBreakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null },
    category, classification: payment ? (category ? "분류됨" : "미분류") : null, spendingScope: null,
    confirmation: payment ? "확정" : "미확인", countsTowardConfirmedTotal: payment, unconfirmedReasons: [],
    times: { orderedAt, approvedAt, receivedAt: raw.receivedAt, precision: null, yearSource: null },
    llm: { eventType, merchant, category, error: null },
  };
  return saveProcessed(db, raw, record, "fake").eventId;
}
const kst = (time: string) => `${DATE}T${time}+09:00`;

// 이메일 우선 처리. clock은 테스트가 옮긴다. Gmail 수집은 횟수만 센다
function emailFirstFor(db: DatabaseSync, messenger: Messenger, clock: { now: Date }, sync: () => Promise<unknown> = async () => {}): EmailFirst & { syncs: number } {
  const self = { syncs: 0 } as EmailFirst & { syncs: number };
  const emailFirst = createEmailFirst(db, {
    holdMinutes: 60,
    syncGmail: async () => {
      self.syncs += 1;
      return sync();
    },
    askCategory: (id) => askCategory(db, messenger, { kind: "event", id }, { log: silent, now: () => clock.now }),
    now: () => clock.now,
    log: silent,
  });
  return Object.assign(self, emailFirst);
}
const ask = (db: DatabaseSync, messenger: Messenger, id: number, now = at(0)) => askCategory(db, messenger, { kind: "event", id }, { log: silent, now: () => now });
const report = (db: DatabaseSync, date = DATE) =>
  buildDailyReport({ date, events: listReportEvents(db, `${date.slice(0, 7)}-01`, date), candidates: listReportCandidates(db) });
const categoryOf = (db: DatabaseSync, id: number) => report(db).payments.find((p) => p.id === id)!.category;

test("대상 문자 감지: 쿠팡·쿠팡이츠·COUPANG·네이버페이·네이버 페이·NAVERPAY. 충전·취소·환불과 다른 가맹점은 대상이 아니다", () => {
  assert.equal(emailFirstKind("[Web발신] 가상카드 승인 15,900원 12/09 11:08 쿠팡"), "coupang");
  assert.equal(emailFirstKind("가상카드 승인 12,800원 쿠팡이츠"), "coupang");
  assert.equal(emailFirstKind("가상카드 승인 12,800원 COUPANG"), "coupang");
  assert.equal(emailFirstKind("[카카오뱅크] 출금 23,876원 네이버페이"), "naverpay");
  assert.equal(emailFirstKind("출금 23,876원 네이버 페이"), "naverpay");
  assert.equal(emailFirstKind("출금 23,876원 NAVERPAY"), "naverpay");
  assert.equal(emailFirstKind("쿠팡 15,900원 승인취소"), null);
  assert.equal(emailFirstKind("쿠페이머니 충전 50,000원 쿠팡"), null);
  assert.equal(emailFirstKind("네이버페이 환불 23,876원"), null);
  assert.equal(emailFirstKind("가상카드 승인 12,000원 가상상점"), null);
});

test("메일 분류 완료면 문자에 묻지 않는다: 메일이 먼저 와도, 문자 유예 중에 와도", async () => {
  // 메일 먼저
  const db = freshDb();
  const m = fakeMessenger();
  save(db, emailRaw(db, "쿠팡 결제"), { merchant: "쿠팡(주)", amount: 15900, approvedAt: kst("11:08:30"), category: "생필품" });
  const sms = save(db, smsRaw(db, "가상카드 승인 15,900원 쿠팡"), { merchant: "쿠팡", amount: 15900, approvedAt: kst("11:08:00") });
  assert.equal(await ask(db, m, sms), "skipped");

  // 문자 먼저 (유예) → 메일 분류됨 → 기한이 지나도 묻지 않는다
  const db2 = freshDb();
  const m2 = fakeMessenger();
  const clock = { now: at(0) };
  const ef = emailFirstFor(db2, m2, clock);
  const smsRaw2 = smsRaw(db2, "가상카드 승인 15,900원 쿠팡");
  ef.onSmsSaved(smsRaw2);
  await ef.tick();
  const sms2 = save(db2, smsRaw2, { merchant: "쿠팡", amount: 15900, approvedAt: kst("11:08:00") });
  assert.equal(await ask(db2, m2, sms2, at(1)), "skipped", "유예 중");
  const email2 = save(db2, emailRaw(db2, "쿠팡 결제"), { merchant: "쿠팡(주)", amount: 15900, approvedAt: kst("11:08:30"), category: "생필품" });
  clock.now = at(61);
  await ef.tick();
  assert.deepEqual([m.asked, m2.asked], [[], []]);
  assert.equal(getHold(db2, smsRaw2)!.status, "done");
  assert.equal(getCategoryRequest(db2, { kind: "event", id: sms2 }), null, "묻지 않은 쪽에는 요청 행이 없다");
  assert.equal(categoryOf(db2, email2), "생필품");
});

test("메일 미분류면 메일에만 묻는다. 이미 물은 메일은 재시작·재처리·--all에도 다시 보내지 않는다", async () => {
  const path = join(dir, `restart${++counter}.db`);
  let db = freshDb(path);
  const m = fakeMessenger();
  const clock = { now: at(0) };
  const ef = emailFirstFor(db, m, clock);
  const smsRawId = smsRaw(db, "가상카드 승인 15,900원 쿠팡");
  ef.onSmsSaved(smsRawId);
  await ef.tick();
  const sms = save(db, smsRawId, { merchant: "쿠팡", amount: 15900, approvedAt: kst("11:08:00") });
  assert.equal(await ask(db, m, sms, at(0.5)), "skipped");
  const email = save(db, emailRaw(db, "쿠팡 결제", at(3).toISOString()), { merchant: "쿠팡(주)", amount: 15900, approvedAt: kst("11:08:40") });
  assert.equal(await ask(db, m, email, at(3)), "sent");
  clock.now = at(61);
  await ef.tick();
  assert.deepEqual(m.asked, [email]);
  assert.equal(getHold(db, smsRawId)!.status, "done");

  // 재처리: 같은 결과를 다시 저장하고 처리기처럼 다시 물어도 안 나간다
  save(db, smsRawId, { merchant: "쿠팡", amount: 15900, approvedAt: kst("11:08:00") });
  assert.equal(await ask(db, m, sms, at(62)), "skipped");
  // 서버 재시작: DB를 다시 열고 못 보낸 요청과 --all을 돌려도 안 나간다
  db.close();
  db = freshDb(path);
  const again = await askPendingCategoryRequests(db, m, { createMissing: true, log: silent, now: () => at(70) });
  assert.equal(again.sent, 0);
  assert.deepEqual(m.asked, [email]);
  assert.equal(getCategoryRequest(db, { kind: "event", id: sms }), null);
});

test("예전 데이터에 양쪽 요청 행이 있어도 쌍에는 하나만 나간다 (남기는 메일 쪽)", async () => {
  const db = freshDb();
  const m = fakeMessenger();
  const sms = save(db, smsRaw(db, "가상카드 승인 9,900원 가상마트"), { merchant: "가상마트", amount: 9900, approvedAt: kst("12:00:00") });
  const email = save(db, emailRaw(db, "가상마트 결제"), { merchant: "가상마트", amount: 9900, approvedAt: kst("12:01:00") });
  const now = new Date().toISOString();
  for (const id of [sms, email]) db.prepare("INSERT INTO category_requests (target_kind, target_id, status, created_at) VALUES ('event', ?, 'pending', ?)").run(id, now);
  const r = await askPendingCategoryRequests(db, m, { log: silent });
  assert.deepEqual([r.sent, r.skipped, m.asked], [1, 1, [email]]);
});

test("메일이 60분 안에 안 오면 문자로 묻는다. Gmail은 바로·1분·5분 뒤에만 확인한다", async () => {
  const db = freshDb();
  const m = fakeMessenger();
  const clock = { now: at(0) };
  const ef = emailFirstFor(db, m, clock);
  const smsRawId = smsRaw(db, "가상카드 승인 15,900원 쿠팡");
  ef.onSmsSaved(smsRawId);
  await ef.tick();
  const sms = save(db, smsRawId, { merchant: "쿠팡", amount: 15900, approvedAt: kst("11:08:00") });
  const syncsAt = async (minutes: number) => {
    clock.now = at(minutes);
    await ef.tick();
    return ef.syncs;
  };
  assert.deepEqual([ef.syncs, await syncsAt(0.5), await syncsAt(1), await syncsAt(3), await syncsAt(5), await syncsAt(30)], [1, 1, 2, 2, 3, 3]);
  assert.deepEqual(m.asked, []);
  assert.equal(await syncsAt(60), 3);
  assert.deepEqual(m.asked, [sms]);
  assert.equal(getHold(db, smsRawId)!.outcome, "sent");
  await syncsAt(70);
  assert.deepEqual(m.asked, [sms], "한 번만");
});

test("문자에 먼저 물은 뒤 메일이 늦게 와도 다시 묻지 않는다. 사용자 선택은 쌍에서 우선하고, 쌍이 풀리면 각자 값으로 돌아간다", async () => {
  const db = freshDb();
  const m = fakeMessenger();
  // 이메일 우선 처리 없이(기능 꺼짐) 일반 카드 결제: 문자에 바로 묻는다
  const sms = save(db, smsRaw(db, "가상카드 승인 30,000원 가상백화점"), { merchant: "가상백화점", amount: 30000, approvedAt: kst("13:00:00") });
  assert.equal(await ask(db, m, sms), "sent");
  const emailRawId = emailRaw(db, "가상백화점 결제");
  const email = save(db, emailRawId, { merchant: "가상백화점", amount: 30000, approvedAt: kst("13:02:00"), category: "생필품" });
  assert.equal(await ask(db, m, email), "skipped");
  assert.deepEqual(m.asked, [sms]);

  // 문자 버튼으로 의류를 고르면 리포트에 남는 메일도 의류다(메일 AI 분류 생필품보다 사용자 선택이 먼저). 저장은 문자 한 곳뿐
  assert.equal(saveUserChoice(db, { field: "category", kind: "event", targetId: sms, category: "의류" }, "u").status, "saved");
  const r = report(db);
  assert.deepEqual(r.payments.map((p) => [p.id, p.category, p.deductedFor]), [[sms, "의류", email], [email, "의류", null]]);
  assert.deepEqual(r.today.byCategory, [{ category: "의류", count: 1, amount: 30000 }]);
  assert.deepEqual(db.prepare("SELECT target_id, category FROM category_overrides").all().map((row) => ({ ...row })), [{ target_id: sms, category: "의류" }]);
  assert.equal((db.prepare("SELECT category FROM spending_events WHERE id = ?").get(email) as { category: string }).category, "생필품");

  // 재처리로 메일 금액이 바뀌어 쌍이 풀리면 메일은 자기 AI 분류로 돌아가고 양쪽 다 집계된다
  save(db, emailRawId, { merchant: "가상백화점", amount: 31000, approvedAt: kst("13:02:00"), category: "생필품" });
  assert.equal(listReportCandidates(db).length, 0);
  assert.deepEqual(report(db).payments.map((p) => [p.id, p.category]), [[sms, "의류"], [email, "생필품"]]);
});

test("낮음 후보와 다대다는 분류를 공유하지 않고 각자 묻는다", async () => {
  // 낮음: 승인 10분 차이
  const db = freshDb();
  const m = fakeMessenger();
  const sms = save(db, smsRaw(db, "가상카드 승인 8,000원 가상분식"), { merchant: "가상분식", amount: 8000, approvedAt: kst("12:00:00") });
  const email = save(db, emailRaw(db, "가상분식 결제"), { merchant: "가상분식", amount: 8000, approvedAt: kst("12:10:00") });
  assert.equal(listReportCandidates(db)[0]!.likelihood, "낮음");
  assert.deepEqual([await ask(db, m, sms), await ask(db, m, email)], ["sent", "sent"]);
  saveUserChoice(db, { field: "category", kind: "event", targetId: sms, category: "식비" }, "u");
  assert.equal(categoryOf(db, email), null, "낮음 후보에는 공유하지 않는다");

  // 다대다: 같은 금액 문자 둘과 메일 하나가 모두 5분 이내
  const db2 = freshDb();
  const m2 = fakeMessenger();
  const a = save(db2, smsRaw(db2, "가상카드 승인 5,000원 가상카페"), { merchant: "가상카페", amount: 5000, approvedAt: kst("09:00:00") });
  const b = save(db2, smsRaw(db2, "가상카드 승인 5,000원 가상카페"), { merchant: "가상카페", amount: 5000, approvedAt: kst("09:02:00") });
  const e = save(db2, emailRaw(db2, "가상카페 결제"), { merchant: "가상카페", amount: 5000, approvedAt: kst("09:01:00") });
  assert.equal(listReportCandidates(db2).length, 2);
  for (const id of [a, b, e]) await ask(db2, m2, id);
  assert.deepEqual(m2.asked, [a, b, e]);
});

test("쿠팡이츠: 문자의 가맹점과 식비가 쿠팡(주) 메일 정보로 덮이지 않는다", async () => {
  // 문자 식비(AI) + 메일 미분류: 묻지 않고 쿠팡이츠 식비로 집계
  const db = freshDb();
  const m = fakeMessenger();
  const sms = save(db, smsRaw(db, "가상카드 승인 12,800원 쿠팡이츠"), { merchant: "쿠팡이츠", amount: 12800, approvedAt: kst("11:08:00"), category: "식비" });
  const email = save(db, emailRaw(db, "쿠팡 결제"), { merchant: "쿠팡(주)", amount: 12800, approvedAt: kst("11:08:58") });
  assert.equal(await ask(db, m, email), "skipped");
  assert.deepEqual(report(db).payments.map((p) => [p.merchant, p.category, p.deductedFor]), [["쿠팡이츠", "식비", null], ["쿠팡(주)", null, sms]]);

  // 문자 미분류(유예) + 메일 AI 생필품: 메일 AI 분류를 쿠팡이츠에 가져오지 않고, 기한 뒤 쿠팡이츠 문자에 묻는다
  const db2 = freshDb();
  const m2 = fakeMessenger();
  const clock = { now: at(0) };
  const ef = emailFirstFor(db2, m2, clock);
  const smsRawId = smsRaw(db2, "가상카드 승인 12,800원 쿠팡이츠");
  ef.onSmsSaved(smsRawId);
  await ef.tick();
  const sms2 = save(db2, smsRawId, { merchant: "쿠팡이츠", amount: 12800, approvedAt: kst("11:08:00") });
  const email2 = save(db2, emailRaw(db2, "쿠팡 결제"), { merchant: "쿠팡(주)", amount: 12800, approvedAt: kst("11:08:58"), category: "생필품" });
  assert.equal(await ask(db2, m2, email2, at(2)), "skipped", "남기는 쪽(쿠팡이츠 문자)이 유예 중");
  assert.equal(categoryOf(db2, sms2), null, "메일의 생필품을 쓰지 않는다");
  clock.now = at(61);
  await ef.tick();
  assert.deepEqual(m2.asked, [sms2]);
  saveUserChoice(db2, { field: "category", kind: "event", targetId: sms2, category: "식비" }, "u");
  const r = report(db2);
  assert.deepEqual(r.payments.map((p) => [p.merchant, p.category, p.deductedFor]), [["쿠팡이츠", "식비", null], ["쿠팡(주)", "식비", sms2]]);
  assert.deepEqual(r.today.byCategory, [{ category: "식비", count: 1, amount: 12800 }]);
});

test("처리기: 유예 중인 쿠팡 문자는 바로 묻지 않고, 기능이 꺼져 있으면 지금처럼 바로 묻는다. 끈 뒤 남은 유예는 풀어서 묻는다", async () => {
  const text = "[Web발신]\n가상카드 승인 15,900원 쿠팡";
  const extraction: LlmExtraction = {
    event_type: "PAYMENT", merchant: "쿠팡", payment_method: null, items: [], paid_amount: 15900,
    amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: null,
  };
  const extract: Extractor = async () => ({ ok: true, data: extraction });
  const run = async (withEmailFirst: boolean) => {
    const db = freshDb();
    const m = fakeMessenger();
    const processor = createProcessor(db, { extract, model: "fake", log: silent, messenger: m, askCategories: true });
    // 실제 시계: 방금 받은 문자라 유예 중이다
    const ef = withEmailFirst ? emailFirstFor(db, m, { now: new Date() }) : null;
    const id = `p${++counter}`;
    saveSms(db, { id, receivedAt: new Date().toISOString(), sender: null, text });
    ef?.onSmsSaved(id);
    await processor.enqueue(id);
    return { db, m, id };
  };
  const on = await run(true);
  assert.deepEqual([on.m.asked, getHold(on.db, on.id)!.status, getRawInput(on.db, on.id)!.status], [[], "waiting", "processed"]);
  const off = await run(false);
  assert.equal(off.m.asked.length, 1);

  // 기능을 끄고 서버를 켜면 남은 유예를 풀고 지금 규칙으로 묻는다
  assert.equal(await releaseWaitingHolds(on.db, (eventId) => askCategory(on.db, on.m, { kind: "event", id: eventId }, { log: silent }), silent), 1);
  assert.deepEqual([on.m.asked.length, getHold(on.db, on.id)!.outcome], [1, "feature_off"]);
});

test("재시작: 유예와 Gmail 확인 횟수가 DB에 남아 남은 확인·기한만 이어서 처리한다", async () => {
  const path = join(dir, `hold${++counter}.db`);
  let db = freshDb(path);
  const m = fakeMessenger();
  const first = emailFirstFor(db, m, { now: at(0) });
  const smsRawId = smsRaw(db, "가상카드 승인 15,900원 쿠팡");
  first.onSmsSaved(smsRawId);
  await first.tick();
  const sms = save(db, smsRawId, { merchant: "쿠팡", amount: 15900, approvedAt: kst("11:08:00") });
  db.close();

  db = freshDb(path);
  const clock = { now: at(2) };
  const second = emailFirstFor(db, m, clock);
  await second.tick();
  assert.deepEqual([second.syncs, getHold(db, smsRawId)!.gmailChecks], [1, 2], "1분 확인만 남아 있었다");
  clock.now = at(65);
  second.start(60_000);
  await second.tick();
  second.stop();
  assert.deepEqual([second.syncs, m.asked], [2, [sms]]);
});

test("Gmail 수집이 실패해도 문자는 저장·분석되고, 기한이 지나면 문자로 묻는다", async () => {
  const db = freshDb();
  const m = fakeMessenger();
  const clock = { now: at(0) };
  const logs: string[] = [];
  const ef = createEmailFirst(db, {
    holdMinutes: 60,
    syncGmail: async () => {
      throw new TypeError("fetch failed");
    },
    askCategory: (id) => askCategory(db, m, { kind: "event", id }, { log: silent, now: () => clock.now }),
    now: () => clock.now,
    log: (line) => logs.push(line),
  });
  const smsRawId = smsRaw(db, "가상카드 승인 15,900원 쿠팡");
  ef.onSmsSaved(smsRawId);
  await ef.tick();
  const sms = save(db, smsRawId, { merchant: "쿠팡", amount: 15900, approvedAt: kst("11:08:00") });
  assert.equal(getRawInput(db, smsRawId)!.status, "processed");
  assert.ok(logs.some((line) => line.includes("Gmail 확인 실패 network")));
  assert.ok(logs.some((line) => line.includes(`대상 문자 ${smsRawId}`)));
  assert.ok(logs.every((line) => !/15,900|15900|쿠팡|네이버/.test(line)), "로그에 금액·가맹점이 없다");
  clock.now = at(61);
  await ef.tick();
  assert.deepEqual(m.asked, [sms]);
});

test("정기 수집과 즉시 수집은 동시에 돌지 않는다: 진행 중이면 같은 수집을 기다린다", async () => {
  let runs = 0;
  let release!: () => void;
  const result: GmailSyncResult = { scanned: 0, skipped: 0, saved: 0, duplicates: 0, queued: [] };
  const sync = createGmailSyncRunner(() => {
    runs += 1;
    return new Promise((resolve) => {
      release = () => resolve(result);
    });
  });
  const scheduled = sync();
  const immediate = sync();
  assert.equal(runs, 1);
  release();
  assert.deepEqual(await Promise.all([scheduled, immediate]), [result, result]);
  const next = sync();
  assert.equal(runs, 2);
  release();
  await next;
});

test("네이버페이 출금 문자: 같은 날짜·금액의 네이버페이 메일을 '관련 가능성'으로만 표시한다. 여럿이면 고르지 않고, UNKNOWN·합계 제외는 그대로", () => {
  const day = "2026-12-06";
  const db = freshDb();
  const unknown = save(db, smsRaw(db, "[카카오뱅크] 12/06 11:59 출금 23,876원 네이버페이"), {
    merchant: "네이버페이", amount: 23876, approvedAt: `${day}T11:59+09:00`, eventType: "UNKNOWN",
  });
  const first = save(db, emailRaw(db, "[네이버페이] 결제가 완료되었습니다"), { merchant: "가상헤어", amount: 23876, orderedAt: day, category: "미용" });
  // 금액이 다르거나 네이버페이 메일이 아니면 관련 없음
  save(db, emailRaw(db, "[네이버페이] 결제가 완료되었습니다"), { merchant: "가상문구", amount: 5000, orderedAt: day, category: "생필품" });
  save(db, emailRaw(db, "쿠팡 결제"), { merchant: "쿠팡(주)", amount: 23876, orderedAt: day, category: "생필품" });
  let text = formatDailyReport(report(db, day), null);
  assert.match(text, new RegExp(`#${unknown} - 관련 가능성: 네이버페이 메일 #${first} \\(확정 아님\\)`));
  assert.equal(listReportCandidates(db).length, 0, "중복 후보로 연결하지 않는다");

  const second = save(db, emailRaw(db, "[네이버페이] 주문 결제"), { merchant: "가상네일", amount: 23876, orderedAt: day, category: "미용" });
  const r = report(db, day);
  text = formatDailyReport(r, null);
  assert.match(text, new RegExp(`관련 가능성 있는 네이버페이 메일 2건 \\(#${first}, #${second}, 하나로 정하지 않음\\)`));
  assert.deepEqual([r.unknowns.map((e) => e.id), r.today.gross.amount], [[unknown], 23876 * 3 + 5000]);
});
