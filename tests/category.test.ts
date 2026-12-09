import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { categoryButtonId, parseButtonId, scopeButtonId, SPENDING_SCOPES } from "../src/core/classification.ts";
import type { ButtonClick, ButtonResponder, MessageButton, Messenger, MessengerError, SendOutcome } from "../src/core/messenger.ts";
import type { LlmReply } from "../src/core/reply.ts";
import { buildDailyReport } from "../src/core/report.ts";
import { CATEGORIES, type LlmExtraction } from "../src/core/spending.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import {
  getCategoryRequest,
  getRawInput,
  listEvents,
  listReplyPayments,
  listReportEvents,
  saveProcessed,
  saveSms,
  sourceFromRaw,
  summarize,
} from "../src/integrations/db/repository.ts";
import { askPendingCategoryRequests, handleCategoryButton } from "../src/integrations/categoryButtons.ts";
import { createProcessor, type Extractor } from "../src/integrations/processing.ts";
import { handleReply } from "../src/integrations/topupReplies.ts";
import { finalizeExtraction } from "../src/core/spending.ts";

// 결제·충전 문자와 답장은 모두 가상 문장이다
const PAY_TEXT = "[Web발신]\n가상카드 승인 12,000원 12/08 12:30 가상상점";
const BAD_AMOUNT_TEXT = "[Web발신]\n가상카드 승인 8,000원 12/08 13:00 가상분식";
const TOPUP_TEXT = "[카카오페이] 카카오페이머니 50,000원 충전 완료 12/08 11:30\n잔액 62,000원";
const CHANNEL = "100000000000000001";
const ME = "200000000000000001";
const OTHER = "200000000000000002";
const access = { channelId: CHANNEL, allowedUserIds: new Set([ME]) };

let dir: string;
const opened: DatabaseSync[] = [];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-category-"));
});
after(async () => {
  for (const db of opened) if (db.isOpen) db.close();
  await rm(dir, { recursive: true, force: true });
});
let counter = 0;
const silent = () => {};

// 보낸 순서대로 m1, m2 ... 번호를 붙여 돌려주는 가짜 메신저. error를 주면 버튼 메시지는 그 오류로 실패한다
function fakeMessenger(error: MessengerError | null = null): Messenger & { sent: { text: string; rows: MessageButton[][] }[]; error: MessengerError | null } {
  const sent: { text: string; rows: MessageButton[][] }[] = [];
  const self = {
    sent,
    error,
    async send(text: string): Promise<SendOutcome> {
      sent.push({ text, rows: [] });
      return { ok: true, messageId: `m${sent.length}` };
    },
    async sendWithButtons(text: string, rows: MessageButton[][]): Promise<SendOutcome> {
      if (self.error) return { ok: false, error: self.error };
      sent.push({ text, rows });
      return { ok: true, messageId: `m${sent.length}` };
    },
    async close() {},
  };
  return self;
}

// 응답 순서를 기록하는 가짜 디스코드 응답
function fakeResponder(): ButtonResponder & { calls: string[]; updates: { text: string; rows: MessageButton[][] }[] } {
  const calls: string[] = [];
  const updates: { text: string; rows: MessageButton[][] }[] = [];
  return {
    calls,
    updates,
    async reject(text) {
      calls.push(`reject:${text}`);
    },
    async defer() {
      calls.push("defer");
    },
    async update(text, rows) {
      calls.push("update");
      updates.push({ text, rows });
    },
    async notice(text) {
      calls.push(`notice:${text}`);
    },
  };
}

const extraction = (over: Partial<LlmExtraction>): LlmExtraction => ({
  event_type: "UNKNOWN", merchant: null, payment_method: null, items: [], paid_amount: null,
  amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: null,
  ...over,
});
// 상품명이 없어 AI가 카테고리를 못 정한 결제(미분류). BAD_AMOUNT_TEXT는 AI 금액이 원문과 달라 금액 미확인
const extract: Extractor = async (source) => ({
  ok: true,
  data:
    source.text === TOPUP_TEXT
      ? extraction({ event_type: "TOP_UP", merchant: "카카오페이머니", paid_amount: 50000 })
      : source.text === BAD_AMOUNT_TEXT
        ? extraction({ event_type: "PAYMENT", merchant: "가상분식", paid_amount: 9000 })
        : extraction({ event_type: "PAYMENT", merchant: "가상상점", paid_amount: 12000 }),
});

async function setup(texts: string[], messenger = fakeMessenger()) {
  const path = join(dir, `c${++counter}.db`);
  const db = openDatabase(path);
  opened.push(db);
  texts.forEach((text, i) => saveSms(db, { id: `s${counter}-${i}`, receivedAt: "2026-12-08T04:00:00.000Z", sender: null, text }));
  await createProcessor(db, { extract, model: "fake", log: silent, messenger, askCategories: true }).enqueueBacklog();
  return { db, path, messenger };
}

const click = (buttonId: string, over: Partial<ButtonClick> = {}): ButtonClick => ({
  interactionId: `i${++counter}`, buttonId, userId: ME, channelId: CHANNEL, messageId: "m1", ...over,
});
const press = (db: DatabaseSync, c: ButtonClick, respond = fakeResponder()) => handleCategoryButton(db, c, { access, respond, log: silent });
const paymentId = (db: DatabaseSync, merchant = "가상상점") => listEvents(db).find((e) => e.merchant === merchant)!.id;
const overrides = (db: DatabaseSync): Record<string, unknown>[] =>
  db.prepare("SELECT target_kind, target_id, category, spending_scope, category_by FROM category_overrides ORDER BY target_id").all().map((row) => ({ ...row }));

test("customId: 모든 카테고리·지출 구분이 되돌아오고 100자 안이다. 모양이 다르면 거절", () => {
  for (const c of CATEGORIES) {
    const id = categoryButtonId("event", 123456789012, c);
    assert.ok(id.length <= 100 && /^[\x20-\x7e]+$/.test(id));
    assert.deepEqual(parseButtonId(id), { field: "category", kind: "event", targetId: 123456789012, category: c });
  }
  for (const s of SPENDING_SCOPES) assert.deepEqual(parseButtonId(scopeButtonId("reply", 7, s)), { field: "scope", kind: "reply", targetId: 7, scope: s });
  for (const bad of ["ml:c:e:abc:food", "ml:c:e:1:sushi", "ml:c:x:1:food", "ml:c:e:0:food", "ml:c:e:-1:food", "ml:s:e:1:food", "ml:c:e:1:food:extra", "other:c:e:1:food", ""]) {
    assert.equal(parseButtonId(bad), null, bad);
  }
});

test("미분류 결제의 분류 요청: 버튼(카테고리 2줄 + 지출 구분 1줄)을 한 번만 보낸다. 충전·분류된 결제는 묻지 않는다", async () => {
  const { db, messenger } = await setup([PAY_TEXT, TOPUP_TEXT]);
  const buttonMessages = messenger.sent.filter((m) => m.rows.length > 0);
  assert.equal(buttonMessages.length, 1);
  const { text, rows } = buttonMessages[0]!;
  assert.match(text, /결제 #\d+ 분류를 골라 주세요/);
  assert.match(text, /가상상점 12,000원 12\/8/);
  assert.deepEqual(rows.map((r) => r.length), [5, 5, 2]);
  assert.deepEqual(rows.flat().map((b) => b.label), [...CATEGORIES, ...SPENDING_SCOPES]);
  const id = paymentId(db);
  assert.deepEqual(rows.flat().map((b) => parseButtonId(b.id)!.targetId), Array(12).fill(id));
  assert.deepEqual(getCategoryRequest(db, { kind: "event", id }), { status: "sent", attempts: 1, messageId: `m${messenger.sent.indexOf(buttonMessages[0]!) + 1}` });

  // 재처리·서버 재시작 때 다시 불려도 같은 결제에 두 번 묻지 않는다
  const raw = getRawInput(db, listEvents(db).find((e) => e.id === id)!.rawInputId)!;
  saveProcessed(db, raw, finalizeExtraction(sourceFromRaw(raw), await extract(sourceFromRaw(raw)) as never), "fake");
  const again = await askPendingCategoryRequests(db, messenger, { createMissing: true, log: silent });
  assert.equal(again.sent, 0);
  assert.equal(messenger.sent.filter((m) => m.rows.length > 0).length, 1);
});

test("식비 → 공동생활비 클릭: 저장 후 고른 줄의 버튼이 사라지고, 둘 다 고르면 버튼이 모두 없어진다. 금액·날짜·유형·AI 분류는 그대로", async () => {
  const { db, messenger } = await setup([PAY_TEXT]);
  const id = paymentId(db);
  const before = db.prepare("SELECT amount, approved_at, event_type, category, classification, counts_toward_total, confirmation FROM spending_events WHERE id = ?").get(id);
  const messageId = getCategoryRequest(db, { kind: "event", id })!.messageId!;
  assert.equal(messenger.sent.length, 1);

  const r1 = fakeResponder();
  assert.equal(await press(db, click(categoryButtonId("event", id, "식비"), { messageId }), r1), "saved");
  assert.deepEqual(r1.calls, ["defer", "update"]);
  assert.match(r1.updates[0]!.text, /카테고리: 식비 \/ 지출 구분: 미정/);
  assert.deepEqual(r1.updates[0]!.rows.flat().map((b) => b.label), [...SPENDING_SCOPES]);

  const r2 = fakeResponder();
  assert.equal(await press(db, click(scopeButtonId("event", id, "공동생활비"), { messageId }), r2), "saved");
  assert.match(r2.updates[0]!.text, /카테고리: 식비 \/ 지출 구분: 공동생활비\n분류 완료/);
  assert.deepEqual(r2.updates[0]!.rows, []);

  assert.deepEqual(overrides(db), [{ target_kind: "event", target_id: id, category: "식비", spending_scope: "공동생활비", category_by: ME }]);
  // 원래 AI 결과(미분류)와 결제 확정 값은 바뀌지 않는다
  assert.deepEqual(db.prepare("SELECT amount, approved_at, event_type, category, classification, counts_toward_total, confirmation FROM spending_events WHERE id = ?").get(id), before);
});

test("DB 저장 및 리포트 반영: 고른 카테고리가 리포트·db:summary에 나오고, 재처리해도 사용자 값이 남는다", async () => {
  const { db } = await setup([PAY_TEXT]);
  const id = paymentId(db);
  const report = () => buildDailyReport({ date: "2026-12-08", events: listReportEvents(db, "2026-12-01", "2026-12-08"), candidates: [] }).today;
  assert.deepEqual([report().byCategory, report().uncategorized.amount, report().provisional.amount], [[], 12000, 12000]);
  assert.deepEqual(summarize(db).uncategorized, { count: 1, amount: 12000 });

  await press(db, click(categoryButtonId("event", id, "식비")));
  const check = () => {
    assert.deepEqual(report().byCategory, [{ category: "식비", count: 1, amount: 12000 }]);
    assert.deepEqual([report().uncategorized.amount, report().provisional.amount], [0, 12000]);
    const s = summarize(db);
    assert.deepEqual([s.byCategory, s.uncategorized, s.confirmed, s.userChoices], [{ 식비: { count: 1, amount: 12000 } }, { count: 0, amount: 0 }, { count: 1, amount: 12000 }, { category: 1, scope: 0 }]);
  };
  check();
  // 재처리는 spending_events 행을 덮어쓰지만 사용자 선택은 다른 테이블이라 그대로다
  const raw = getRawInput(db, listEvents(db)[0]!.rawInputId)!;
  saveProcessed(db, raw, finalizeExtraction(sourceFromRaw(raw), await extract(sourceFromRaw(raw)) as never), "fake");
  assert.equal(listEvents(db)[0]!.id, id);
  check();
});

test("reply 결제의 카테고리 분류: 카테고리 없이 저장된 답장 결제에 버튼을 보내고, 고른 값이 리포트에 나온다", async () => {
  const { db, messenger } = await setup([TOPUP_TEXT]);
  const fakeReply: LlmReply = { intent: "payments", payments: [{ merchant: "가상가게", amount: 7000, items: [], category: null, date_text: "오늘" }] };
  const result = await handleReply(
    db,
    { id: "u1", channelId: CHANNEL, authorId: ME, fromBot: false, text: "오늘 가상가게 7,000원", replyToId: "m1", receivedAt: "2026-12-08T05:00:00.000Z" },
    { access, interpret: async () => ({ ok: true, data: fakeReply }), messenger, log: silent, askCategories: true },
  );
  assert.equal(result, "recorded");
  const replyId = listReplyPayments(db)[0]!.id;
  const request = messenger.sent.at(-1)!;
  assert.match(request.text, new RegExp(`결제 #R${replyId} 분류를 골라 주세요`));
  assert.equal(parseButtonId(request.rows[0]![0]!.id)!.kind, "reply");

  const messageId = getCategoryRequest(db, { kind: "reply", id: replyId })!.messageId!;
  assert.equal(await press(db, click(categoryButtonId("reply", replyId, "생필품"), { messageId })), "saved");
  const events = listReportEvents(db, "2026-12-08", "2026-12-08").filter((e) => e.source === "reply");
  assert.deepEqual(events.map((e) => [e.category, e.amount, e.countsTowardTotal]), [["생필품", 7000, true]]);
  // 답장 결제의 원래 분류(null)는 그대로
  assert.equal(listReplyPayments(db)[0]!.category, null);
});

test("동일 버튼 반복 클릭·동시 클릭: 처음 값만 저장되고 나머지는 '이미 저장됨' 안내만", async () => {
  const { db } = await setup([PAY_TEXT]);
  const id = paymentId(db);
  assert.equal(await press(db, click(categoryButtonId("event", id, "식비"))), "saved");
  const again = fakeResponder();
  assert.equal(await press(db, click(categoryButtonId("event", id, "식비")), again), "already");
  // 오래된 화면을 지금 DB 상태로 다시 그리고(버튼 제거), 누른 사람에게만 안내
  assert.deepEqual(again.calls, ["defer", "update", "notice:이미 카테고리가 '식비'(으)로 저장돼 있어요. 바꾸지 않았어요."]);
  assert.equal(await press(db, click(categoryButtonId("event", id, "여가"))), "already");
  assert.deepEqual(overrides(db).map((o) => o.category), ["식비"]);

  // 두 사람이 동시에 다른 지출 구분을 눌러도 하나만 저장된다
  const results = await Promise.all([press(db, click(scopeButtonId("event", id, "공동생활비"))), press(db, click(scopeButtonId("event", id, "개인용돈")))]);
  assert.deepEqual(results.sort(), ["already", "saved"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM category_overrides").get()!.n, 1);
});

test("다른 사용자·다른 채널의 클릭: defer 없이 본인에게만 거절 안내, DB 변화 없음", async () => {
  const { db } = await setup([PAY_TEXT]);
  const id = paymentId(db);
  for (const over of [{ userId: OTHER }, { channelId: "100000000000000009" }]) {
    const r = fakeResponder();
    assert.equal(await press(db, click(categoryButtonId("event", id, "식비"), over), r), "rejected");
    assert.deepEqual(r.calls, ["reject:이 버튼은 MoneyLog에 등록된 사용자만 누를 수 있어요."]);
  }
  assert.deepEqual(overrides(db), []);
});

test("잘못된 결제 ID·버튼: 없는 번호와 충전 이벤트는 not_found, 모양이 틀리거나 다른 메시지의 버튼은 invalid. DB 변화 없음", async () => {
  const { db } = await setup([PAY_TEXT, TOPUP_TEXT]);
  const topUpId = listEvents(db).find((e) => e.eventType === "TOP_UP")!.id;
  assert.equal(await press(db, click(categoryButtonId("event", 99999, "식비"))), "not_found");
  assert.equal(await press(db, click(categoryButtonId("event", topUpId, "식비"))), "not_found");
  assert.equal(await press(db, click(categoryButtonId("reply", 1, "식비"))), "not_found");
  const r = fakeResponder();
  assert.equal(await press(db, click("ml:c:e:1:sushi"), r), "invalid");
  assert.deepEqual(r.calls, ["reject:알 수 없는 버튼이에요. 아무것도 바꾸지 않았어요."]);
  // 요청 메시지(m1)가 아닌 메시지에서 온 같은 모양 버튼
  assert.equal(await press(db, click(categoryButtonId("event", paymentId(db), "식비"), { messageId: "m999" })), "invalid");
  assert.deepEqual(overrides(db), []);
});

test("DB 저장 실패: 버튼을 그대로 두고 저장 안 됨 안내. 다시 누르면 저장된다", async () => {
  const { db } = await setup([PAY_TEXT]);
  const id = paymentId(db);
  db.exec("CREATE TEMP TRIGGER fail_override BEFORE INSERT ON category_overrides BEGIN SELECT RAISE(ABORT, 'disk'); END");
  const r = fakeResponder();
  assert.equal(await press(db, click(categoryButtonId("event", id, "식비")), r), "save_failed");
  assert.deepEqual(r.calls, ["defer", "notice:저장하지 못했어요. 분류는 바뀌지 않았어요. 잠시 뒤 다시 눌러 주세요."]);
  assert.deepEqual(overrides(db), []);
  db.exec("DROP TRIGGER fail_override");
  assert.equal(await press(db, click(categoryButtonId("event", id, "식비"))), "saved");
});

test("서버 재시작 이후 버튼 클릭: DB를 다시 열어도 보낸 버튼의 customId만으로 처리된다", async () => {
  const { db, path, messenger } = await setup([PAY_TEXT]);
  const sentButton = messenger.sent[0]!.rows[0]![0]!; // 식비
  const messageId = getCategoryRequest(db, { kind: "event", id: paymentId(db) })!.messageId!;
  db.close();
  const reopened = openDatabase(path);
  opened.push(reopened);
  assert.equal(await press(reopened, click(sentButton.id, { messageId })), "saved");
  assert.deepEqual(overrides(reopened).map((o) => o.category), ["식비"]);
});

test("미확인 결제는 분류만으로 소비 합계에 들어가지 않는다", async () => {
  const { db, messenger } = await setup([BAD_AMOUNT_TEXT]);
  const id = paymentId(db, "가상분식");
  assert.match(messenger.sent[0]!.text, /금액 확인 필요 \(AI 참고 9,000원\)/);
  assert.match(messenger.sent[0]!.text, /분류해도 합계에는 들어가지 않아요/);
  assert.equal(await press(db, click(categoryButtonId("event", id, "식비"))), "saved");
  const e = listEvents(db).find((x) => x.id === id)!;
  assert.deepEqual([e.confirmation, e.countsTowardTotal, e.amount], ["미확인", false, null]);
  const today = buildDailyReport({ date: "2026-12-08", events: listReportEvents(db, "2026-12-01", "2026-12-08"), candidates: [] }).today;
  assert.deepEqual([today.gross.amount, today.byCategory], [0, []]);
  assert.deepEqual(summarize(db).confirmed, { count: 0, amount: 0 });
});

test("발송 실패: 확실히 안 나간 오류는 다음에 한 번 다시 보내고, 전달 여부를 모르면 자동으로 다시 보내지 않는다", async () => {
  const failing = fakeMessenger("config_missing");
  const { db } = await setup([PAY_TEXT], failing);
  const id = paymentId(db);
  assert.equal(getCategoryRequest(db, { kind: "event", id })!.status, "failed");
  failing.error = null;
  assert.equal((await askPendingCategoryRequests(db, failing, { log: silent })).sent, 1);
  assert.equal((await askPendingCategoryRequests(db, failing, { log: silent })).sent, 0);

  const timeout = fakeMessenger("timeout");
  const second = await setup([PAY_TEXT], timeout);
  const id2 = paymentId(second.db);
  assert.equal(getCategoryRequest(second.db, { kind: "event", id: id2 })!.status, "uncertain");
  timeout.error = null;
  assert.equal((await askPendingCategoryRequests(second.db, timeout, { log: silent })).sent, 0);
});

test("기능이 꺼져 있으면(askCategories 없음) 요청을 만들지 않는다. 버튼 없는 메신저도 보내지 않는다", async () => {
  const db = openDatabase(join(dir, `off${++counter}.db`));
  opened.push(db);
  const messenger = fakeMessenger();
  saveSms(db, { id: "off1", receivedAt: "2026-12-08T04:00:00.000Z", sender: null, text: PAY_TEXT });
  await createProcessor(db, { extract, model: "fake", log: silent, messenger }).enqueueBacklog();
  assert.equal(messenger.sent.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM category_requests").get()!.n, 0);

  const plain: Messenger = { send: messenger.send, close: messenger.close };
  assert.equal((await askPendingCategoryRequests(db, plain, { createMissing: true, log: silent })).skipped, 1);
  // 요청 행은 실제로 물을 쪽을 고를 때만 만든다(Task 17). 다음 --all 때 다시 찾는다
  assert.equal(getCategoryRequest(db, { kind: "event", id: paymentId(db) }), null);
});
