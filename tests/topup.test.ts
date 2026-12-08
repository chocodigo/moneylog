import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Messenger, MessengerError, SendOutcome } from "../src/core/messenger.ts";
import type { LlmExtraction } from "../src/core/spending.ts";
import { buildTopUpQuestion, isSafeToResend } from "../src/core/topup.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import { getRawInput, getTopUpQuestion, listEvents, saveSms, summarize } from "../src/integrations/db/repository.ts";
import { createProcessor, type Extractor } from "../src/integrations/processing.ts";
import { askPendingTopUpQuestions } from "../src/integrations/topupQuestions.ts";

// 카카오페이머니 충전 실제 샘플이 아직 없다. 아래 문자는 모두 가상 문장이다
const TOPUP_TEXT = "[카카오페이] 카카오페이머니 50,000원 충전 완료 12/08 14:30\n잔액 62,000원";
const PAYMENT_TEXT = "[카카오페이] 가상식당 결제 승인 45,000원 12/08 14:35";
const RECEIVED_AT = "2026-12-08T05:31:00.000Z";

let dir: string;
const opened: DatabaseSync[] = [];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-topup-"));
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
const silent = () => {};

// 보낸 문구를 기록하고, 정한 순서대로 결과를 돌려주는 가짜 메신저 (네트워크 없음)
function fakeMessenger(results: (SendOutcome | "throw")[] = []): Messenger & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async send(text) {
      const next = results.shift() ?? { ok: true };
      if (next === "throw") throw new Error("boom");
      if (next.ok) sent.push(text);
      return next;
    },
    async close() {},
  };
}
const fail = (error: MessengerError): SendOutcome => ({ ok: false, error });

// 원문 텍스트로 정답을 고르는 가짜 AI. 충전은 TOP_UP, 결제는 PAYMENT
const answers: Record<string, Partial<LlmExtraction>> = {
  [TOPUP_TEXT]: { event_type: "TOP_UP", merchant: "카카오페이머니", paid_amount: 50000 },
  [PAYMENT_TEXT]: { event_type: "PAYMENT", merchant: "가상식당", paid_amount: 45000, category: "식비" },
};
const extract: Extractor = async (source) => ({
  ok: true,
  data: {
    event_type: "UNKNOWN", merchant: null, payment_method: null, items: [], paid_amount: null,
    amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: null,
    ...answers[source.text],
  },
});

function eventIdOf(db: DatabaseSync, rawId: string): number {
  return listEvents(db).find((e) => e.rawInputId === rawId)!.id;
}

test("충전 문자: TOP_UP·미확인으로 저장, 소비 합계 제외, 사용처 질문 한 번 발송", async () => {
  const db = freshDb();
  const messenger = fakeMessenger();
  const processor = createProcessor(db, { extract, model: "fake", log: silent, messenger });
  saveSms(db, { id: "t1", receivedAt: RECEIVED_AT, sender: null, text: TOPUP_TEXT });
  saveSms(db, { id: "p1", receivedAt: RECEIVED_AT, sender: null, text: PAYMENT_TEXT });
  await processor.enqueueBacklog();

  const topUp = listEvents(db).find((e) => e.rawInputId === "t1")!;
  assert.deepEqual([topUp.eventType, topUp.confirmation, topUp.countsTowardTotal, topUp.amount], ["TOP_UP", "미확인", false, 50000]);
  const s = summarize(db);
  assert.deepEqual(s.confirmed, { count: 1, amount: 45000 }, "충전 50,000원은 소비 합계에 없다");
  assert.deepEqual(s.topUps, { count: 1, amount: 50000 });

  // 결제는 질문 대상이 아니다. 충전 질문 한 건만 나가고, 문구에 충전 번호와 검증된 금액이 있다
  assert.equal(messenger.sent.length, 1);
  assert.match(messenger.sent[0]!, new RegExp(`충전 #${topUp.id} `));
  assert.match(messenger.sent[0]!, /50,000원/);
  assert.equal(getTopUpQuestion(db, topUp.id)!.status, "sent");
  assert.equal(getTopUpQuestion(db, eventIdOf(db, "p1")), null);

  // 충전과 결제는 독립 이벤트: 시각이 5분 차이여도 자동 연결·배분하지 않는다
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM topup_payment_links").get() as { n: number }).n, 0);
});

test("같은 충전을 반복 처리해도 질문은 한 번만 간다 (재처리, 재시작 후 미발송 질문 보내기, 문자 재전송)", async () => {
  const db = freshDb();
  const messenger = fakeMessenger();
  const processor = createProcessor(db, { extract, model: "fake", log: silent, messenger });
  saveSms(db, { id: "t1", receivedAt: RECEIVED_AT, sender: "1644", text: TOPUP_TEXT });
  await processor.enqueue("t1");
  await processor.enqueue("t1");

  // 재처리: 원본을 대기로 되돌려 다시 분석해도 이벤트 행(번호)이 같아 질문 행이 새로 생기지 않는다
  db.prepare("UPDATE raw_inputs SET status = 'pending' WHERE id = 't1'").run();
  await processor.enqueueBacklog();
  // 서버 재시작 때의 미발송 질문 보내기
  await askPendingTopUpQuestions(db, messenger, { log: silent });
  // 단축어 재전송 (10분 안 같은 문자): 원본은 저장하지만 중복 입력이라 AI도 질문도 없다
  const resend = saveSms(db, { id: "t1-resend", receivedAt: "2026-12-08T05:35:00.000Z", sender: "1644", text: TOPUP_TEXT });
  assert.equal(resend.duplicateOf, "t1");
  await processor.enqueue("t1-resend");
  await askPendingTopUpQuestions(db, messenger, { log: silent });

  assert.equal(messenger.sent.length, 1);
  assert.equal(listEvents(db).length, 1);
  assert.equal(getTopUpQuestion(db, eventIdOf(db, "t1"))!.attempts, 1);
});

test("동시에 보내려 해도(서버와 수동 명령) 선점한 한쪽만 보낸다", async () => {
  const db = freshDb();
  saveSms(db, { id: "t1", receivedAt: RECEIVED_AT, sender: null, text: TOPUP_TEXT });
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();
  assert.equal(getTopUpQuestion(db, eventIdOf(db, "t1"))!.status, "pending", "메신저 없이 처리하면 질문은 대기로 남는다");

  const messenger = fakeMessenger();
  await Promise.all([askPendingTopUpQuestions(db, messenger, { log: silent }), askPendingTopUpQuestions(db, messenger, { log: silent })]);
  assert.equal(messenger.sent.length, 1);
});

test("보내지 않은 게 확실한 실패는 충전 데이터를 남기고 나중에 한 번 다시 보낸다", async () => {
  const db = freshDb();
  const down = fakeMessenger([fail("auth_failed")]);
  saveSms(db, { id: "t1", receivedAt: RECEIVED_AT, sender: null, text: TOPUP_TEXT });
  await createProcessor(db, { extract, model: "fake", log: silent, messenger: down }).enqueueBacklog();

  const id = eventIdOf(db, "t1");
  assert.equal(getRawInput(db, "t1")!.status, "processed", "발송 실패가 원본 처리 상태를 바꾸지 않는다");
  assert.deepEqual(getTopUpQuestion(db, id), { status: "failed", attempts: 1, lastError: "auth_failed" });
  assert.equal(summarize(db).topUps.count, 1);

  const up = fakeMessenger();
  await askPendingTopUpQuestions(db, up, { log: silent });
  await askPendingTopUpQuestions(db, up, { log: silent });
  assert.equal(up.sent.length, 1);
  assert.equal(getTopUpQuestion(db, id)!.status, "sent");
});

test("전달 여부를 모르는 실패(시간 초과 등)는 자동으로 다시 보내지 않고, 수동 명령에서만 다시 보낸다", async () => {
  const db = freshDb();
  saveSms(db, { id: "t1", receivedAt: RECEIVED_AT, sender: null, text: TOPUP_TEXT });
  await createProcessor(db, { extract, model: "fake", log: silent, messenger: fakeMessenger([fail("timeout")]) }).enqueueBacklog();
  const id = eventIdOf(db, "t1");
  assert.equal(getTopUpQuestion(db, id)!.status, "uncertain");

  const messenger = fakeMessenger();
  await askPendingTopUpQuestions(db, messenger, { log: silent });
  assert.equal(messenger.sent.length, 0);
  await askPendingTopUpQuestions(db, messenger, { includeUncertain: true, log: silent });
  assert.equal(messenger.sent.length, 1);
});

test("메신저가 예외를 던져도 충전은 processed로 남고, 질문은 전달 여부 모름(sending)으로 멈춰 자동 재발송하지 않는다", async () => {
  const db = freshDb();
  saveSms(db, { id: "t1", receivedAt: RECEIVED_AT, sender: null, text: TOPUP_TEXT });
  await createProcessor(db, { extract, model: "fake", log: silent, messenger: fakeMessenger(["throw"]) }).enqueueBacklog();
  assert.equal(getRawInput(db, "t1")!.status, "processed");
  assert.equal(getTopUpQuestion(db, eventIdOf(db, "t1"))!.status, "sending");
  const messenger = fakeMessenger();
  await askPendingTopUpQuestions(db, messenger, { log: silent });
  assert.equal(messenger.sent.length, 0);
});

test("재처리로 충전이 아닌 유형이 되면 남은 질문은 보내지 않는다", async () => {
  const db = freshDb();
  saveSms(db, { id: "t1", receivedAt: RECEIVED_AT, sender: null, text: TOPUP_TEXT });
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();
  db.prepare("UPDATE raw_inputs SET status = 'pending' WHERE id = 't1'").run();
  const asUnknown: Extractor = async (source) => {
    const outcome = await extract(source);
    return outcome.ok ? { ok: true, data: { ...outcome.data, event_type: "UNKNOWN" } } : outcome;
  };
  await createProcessor(db, { extract: asUnknown, model: "fake", log: silent }).enqueueBacklog();
  const messenger = fakeMessenger();
  await askPendingTopUpQuestions(db, messenger, { log: silent });
  assert.equal(messenger.sent.length, 0);
});

test("질문 문구: 검증 안 된 금액은 보여 주지 않고, 승인 시각이 없으면 수신 시각으로 표시한다", () => {
  const verified = buildTopUpQuestion({ eventId: 7, merchant: "카카오페이머니", amount: 50000, approvedAt: "2026-12-08T14:30:00+09:00", receivedAt: RECEIVED_AT });
  assert.match(verified, /충전 #7 /);
  assert.match(verified, /카카오페이머니 충전 50,000원 \(12\. 8\. 14:30 승인\)/);
  const unverified = buildTopUpQuestion({ eventId: 8, merchant: null, amount: null, approvedAt: null, receivedAt: RECEIVED_AT });
  assert.match(unverified, /충전 금액 확인 필요 \(12\. 8\. 14:31 수신\)/);
  assert.ok(unverified.length < 2000);
  assert.deepEqual(
    (["config_missing", "auth_failed", "channel_not_found", "forbidden", "message_too_long", "timeout", "network", "unknown"] as const).filter(isSafeToResend),
    ["config_missing", "auth_failed", "channel_not_found", "forbidden", "message_too_long"],
  );
});
