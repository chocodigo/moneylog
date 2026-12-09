import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, Messenger, SendOutcome } from "../src/core/messenger.ts";
import {
  formatCollectionStatus,
  matchQueryRule,
  resolveLlmQuery,
  resolvePeriod,
  summarizePeriod,
  type LlmQuery,
  type SpendingQuery,
} from "../src/core/query.ts";
import { buildDailyReport, type ReportCandidate, type ReportEvent } from "../src/core/report.ts";
import type { LlmExtraction } from "../src/core/spending.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import {
  getGmailSyncStatus,
  getQuery,
  getReply,
  listEvents,
  listReplyCandidates,
  listReportCandidates,
  listReportEvents,
  saveSms,
} from "../src/integrations/db/repository.ts";
import { GmailAuthError } from "../src/integrations/gmail/oauth.ts";
import { gmailErrorKind, syncGmailOrders } from "../src/integrations/gmail/sync.ts";
import { createProcessor, type Extractor } from "../src/integrations/processing.ts";
import { handleQuery, routeIncomingMessage, type QueryHandlerOptions, type QueryInterpreter } from "../src/integrations/spendingQuery.ts";
import type { ReplyInterpreter } from "../src/integrations/topupReplies.ts";
import { answerKeyExtractor, ingestFixtures } from "./fixtureHelpers.ts";

// 조회 질문과 충전 문자는 모두 가상 문장이다. 소비 데이터는 익명화 샘플 13건(tests/fixtures)
const CHANNEL = "100000000000000001";
const ME = "200000000000000001";
const OTHER = "200000000000000002";
// 2026-12-06 21:00 KST. 샘플 결제는 12/5·12/6이다
const ASKED_AT = "2026-12-06T12:00:00.000Z";
const TODAY = "2026-12-06";
const access = { channelId: CHANNEL, allowedUserIds: new Set([ME]) };
const silent = () => {};

let dir: string;
const opened: DatabaseSync[] = [];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-query-"));
});
after(async () => {
  for (const db of opened) if (db.isOpen) db.close();
  await rm(dir, { recursive: true, force: true });
});
let counter = 0;
function freshDb(): DatabaseSync {
  const db = openDatabase(join(dir, `q${++counter}.db`));
  opened.push(db);
  return db;
}
async function fixturesDb(): Promise<DatabaseSync> {
  const db = freshDb();
  await ingestFixtures(db);
  const { extract } = await answerKeyExtractor();
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();
  return db;
}

function fakeMessenger(): Messenger & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async send(text): Promise<SendOutcome> {
      sent.push(text);
      return { ok: true, messageId: `m${sent.length}` };
    },
    async close() {},
  };
}

// 규칙 질문에서 AI가 불리면 실패하게 한다
const noAi: QueryInterpreter = async () => {
  throw new Error("규칙 질문인데 Ollama를 불렀다");
};
function options(messenger: Messenger, interpret: QueryInterpreter = noAi): QueryHandlerOptions {
  return { access, interpret, messenger, gmailSync: { enabled: true, cron: "*/5 * * * *" }, maxLength: 2000, log: silent, now: () => new Date(ASKED_AT) };
}
const msg = (text: string, over: Partial<IncomingMessage> = {}): IncomingMessage => ({
  id: `u${++counter}`, channelId: CHANNEL, authorId: ME, fromBot: false, text, replyToId: null, receivedAt: ASKED_AT, ...over,
});
const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
// 조회가 건드리면 안 되는 테이블 (결제·원본·후보·충전·분류·리포트 발송 기록)
const GUARDED = [
  "raw_inputs", "spending_events", "duplicate_candidates", "topup_payment_links", "topup_questions", "report_deliveries", "topup_messages",
  "reply_messages", "reply_payments", "topup_reply_links", "category_requests", "category_overrides", "manual_report_sends",
];
const snapshot = (db: DatabaseSync) => Object.fromEntries(GUARDED.map((t) => [t, count(db, t)]));

test("규칙 조회 6종은 Ollama 없이 해석한다 (오늘·이번 달 합계, 오늘 결제 내역, 미분류, 최근 수집, 수집 상태)", () => {
  const kind = (text: string) => {
    const q = matchQueryRule(text, TODAY);
    return q && (q.kind === "total" || q.kind === "list" ? `${q.kind} ${q.period.from}~${q.period.to}` : q.kind);
  };
  assert.equal(kind("오늘 얼마 썼어?"), `total ${TODAY}~${TODAY}`);
  assert.equal(kind("오늘 소비 합계"), `total ${TODAY}~${TODAY}`);
  assert.equal(kind("오늘 쓴 돈"), `total ${TODAY}~${TODAY}`);
  assert.equal(kind("이번 달 얼마 썼어"), "total 2026-12-01~2026-12-06");
  assert.equal(kind("이번달 지출 알려줘"), "total 2026-12-01~2026-12-06");
  assert.equal(kind("오늘 결제 내역"), `list ${TODAY}~${TODAY}`);
  assert.equal(kind("오늘 뭐 샀어"), `list ${TODAY}~${TODAY}`);
  assert.equal(kind("미분류 내역 보여줘"), "review");
  assert.equal(kind("미확인 내역"), "review");
  assert.equal(kind("최근 수집 내역"), "recent_inputs");
  assert.equal(kind("수집 상태"), "collection_status");
  assert.equal(kind("Gmail 상태 어때?"), "collection_status");
  assert.equal(kind("도움말"), "help");
  assert.deepEqual(matchQueryRule("사용법", TODAY), { kind: "help", reasons: [], requested: true });
  // 가게 이름·다른 날짜·조회와 상관없는 말이 남으면 규칙으로 처리하지 않는다 (Ollama로 넘김)
  for (const text of ["오늘 쿠팡에서 얼마 썼어", "어제 얼마 썼어", "지난주 식비", "오늘 날씨 어때", "오늘 쓰레기봉투 샀어", "안녕"]) {
    assert.equal(matchQueryRule(text, TODAY), null, text);
  }
});

test("기간 표현은 코드가 계산한다: 상대 표현, 월, 범위, 오늘 뒤는 오늘까지, 93일 초과·모르는 표현은 오류", () => {
  const range = (text: string | null, today = "2026-12-09") => {
    const p = resolvePeriod(text, today);
    return "error" in p ? `error: ${p.error}` : `${p.from}~${p.to}`;
  };
  assert.equal(range(null), "2026-12-01~2026-12-09", "말하지 않으면 이번 달");
  assert.equal(range("오늘"), "2026-12-09~2026-12-09");
  assert.equal(range("어제"), "2026-12-08~2026-12-08");
  // 2026-12-09는 수요일
  assert.equal(range("이번 주"), "2026-12-07~2026-12-09");
  assert.equal(range("지난주"), "2026-11-30~2026-12-06");
  assert.equal(range("지난달"), "2026-11-01~2026-11-30");
  assert.equal(range("11월"), "2026-11-01~2026-11-30");
  assert.equal(range("12월"), "2026-12-01~2026-12-09", "이번 달은 오늘까지");
  assert.equal(range("12월 1일부터 7일까지"), "2026-12-01~2026-12-07");
  assert.equal(range("12/1~12/5"), "2026-12-01~2026-12-05");
  assert.equal(range("최근 7일"), "2026-12-03~2026-12-09");
  assert.equal(range("12월", "2027-01-05"), "2026-12-01~2026-12-31", "1월에 말한 12월은 작년");
  assert.match(range("올해"), /^error: 기간은 최대 93일/);
  assert.match(range("12월 20일"), /^error: 아직 오지 않은/);
  assert.match(range("2월 30일"), /없는 날짜/);
  assert.match(range("지난 분기"), /알아듣지 못해요/);
});

test("AI 해석 값은 질문 원문에 있는 기간·가게만 인정한다", () => {
  const llm = (over: Partial<LlmQuery>): LlmQuery => ({ intent: "total", period_text: null, merchant: null, category: null, ...over });
  const q = resolveLlmQuery("지난주 쿠팡에서 얼마 썼어", TODAY, llm({ period_text: "지난주", merchant: "쿠팡" }));
  assert.deepEqual(q.kind === "total" && [q.period.from, q.period.to, q.merchant], ["2026-11-23", "2026-11-29", "쿠팡"]);
  assert.equal(resolveLlmQuery("지난주 얼마 썼어", TODAY, llm({ period_text: "지난주", merchant: "배민" })).kind, "help", "질문에 없는 가게");
  assert.equal(resolveLlmQuery("얼마 썼어", TODAY, llm({ period_text: "어제" })).kind, "help", "질문에 없는 기간");
  assert.equal(resolveLlmQuery("주식 사도 돼?", TODAY, llm({ intent: "unknown" })).kind, "help");
  const category = resolveLlmQuery("이번 주 밥값 얼마야", TODAY, llm({ period_text: "이번 주", category: "식비" }));
  assert.deepEqual(category.kind === "total" && category.category, "식비");
  // 가게와 카테고리를 함께 주면 가게만 쓴다 (모델이 업종을 짐작해 붙인 실측 사례)
  const both = resolveLlmQuery("이번 주 다이소에서 쓴 돈", TODAY, llm({ period_text: "이번 주", merchant: "다이소", category: "식비" }));
  assert.deepEqual(both.kind === "total" && [both.merchant, both.category], ["다이소", null]);
});

test("조회 합계는 일간 리포트와 같다 (오늘 = 리포트 오늘, 이번 달 1일~오늘 = 리포트 이번 달 누적)", async () => {
  const db = await fixturesDb();
  for (const date of ["2026-12-05", "2026-12-06"]) {
    const data = { events: listReportEvents(db, "2026-12-01", date), candidates: listReportCandidates(db), replyCandidates: listReplyCandidates(db) };
    const report = buildDailyReport({ date, ...data });
    assert.deepEqual(summarizePeriod({ from: date, to: date }, { ...data, events: listReportEvents(db, date, date) }).totals, report.today, date);
    const month = summarizePeriod({ from: "2026-12-01", to: date }, data);
    assert.deepEqual(month.totals, report.month, date);
    assert.deepEqual(month.undated, report.undatedMonth, date);
  }
  // 손으로 계산한 값: 12/1~12/6 조정 전 156,480(8건), 중복 조정 43,790(3건), 잠정 112,690(5건), 미분류 35,900, 결제일 미확인 12,500
  const month = summarizePeriod({ from: "2026-12-01", to: TODAY }, { events: listReportEvents(db, "2026-12-01", TODAY), candidates: listReportCandidates(db), replyCandidates: [] });
  assert.deepEqual([month.totals.gross.amount, month.totals.adjustment.amount, month.totals.provisional.amount], [156_480, 43_790, 112_690]);
  assert.equal(month.totals.uncategorized.amount, 35_900);
  assert.deepEqual(month.undated, { count: 1, amount: 12_500 });
});

test("답장 후보가 걸린 다대다 쌍도 리포트와 똑같이 차감하지 않는다", () => {
  const ev = (id: number, over: Partial<ReportEvent>): ReportEvent => ({
    id, source: "email", eventType: "PAYMENT", merchant: "가상가게", items: [], amount: 1000, llmAmount: 1000, category: "식비",
    countsTowardTotal: true, paidDate: TODAY, paidTime: "12:00", paidDateBasis: "결제", receivedDate: TODAY, reasons: [], topUpQuestion: null, ...over,
  });
  const events = [ev(1, {}), ev(2, { source: "sms", category: null }), ev(-1, { source: "reply", paidTime: null })];
  const candidates: ReportCandidate[] = [{ emailEventId: 1, smsEventId: 2, likelihood: "높음", amount: 1000, merchantNormalized: "가상가게", bothCounted: true, dateOnly: false }];
  const replyCandidates = [{ replyEventId: -1, eventId: 2, eventSource: "sms" as const, amount: 1000, merchantNormalized: "가상가게" }];
  const report = buildDailyReport({ date: TODAY, events, candidates, replyCandidates });
  const today = summarizePeriod({ from: TODAY, to: TODAY }, { events, candidates, replyCandidates });
  assert.deepEqual(today.totals, report.today);
  assert.equal(today.totals.adjustment.count, 0);
  assert.equal(today.duplicateCount, 2);
});

test("가맹점 조회는 정규화한 이름이 같은 결제만 본다 (쿠팡과 쿠팡이츠는 다른 가맹점)", async () => {
  const db = await fixturesDb();
  const data = { events: listReportEvents(db, "2026-12-01", TODAY), candidates: listReportCandidates(db), replyCandidates: [] };
  const coupang = summarizePeriod({ from: "2026-12-01", to: TODAY }, data, { merchant: "쿠팡" });
  assert.equal(coupang.merchantMatch, "exact");
  assert.ok(coupang.payments.every((p) => p.merchant !== "쿠팡이츠"));
  assert.deepEqual([coupang.totals.gross.amount, coupang.totals.adjustment.amount, coupang.totals.provisional.amount], [123_480, 43_790, 79_690]);
  const eats = summarizePeriod({ from: "2026-12-01", to: TODAY }, data, { merchant: "쿠팡 이츠" });
  assert.deepEqual([eats.merchantMatch, eats.totals.provisional.amount], ["exact", 33_000]);
  // 같은 이름이 없으면 이름 일부로 찾고, 답에 그렇게 찾았다고 적는다
  const partial = summarizePeriod({ from: "2026-12-01", to: TODAY }, data, { merchant: "컬리" });
  assert.equal(partial.merchantMatch, "partial");
  const food = summarizePeriod({ from: "2026-12-01", to: TODAY }, data, { category: "식비" });
  assert.deepEqual([food.totals.provisional.amount, food.totals.provisional.count], [33_000, 1]);
});

test("규칙 조회: 답 한 번, 리포트와 같은 숫자, 결제·원본·리포트 발송 기록은 그대로, 본문은 저장 안 함", async () => {
  const db = await fixturesDb();
  const messenger = fakeMessenger();
  const before = snapshot(db);
  const asks: [string, RegExp][] = [
    ["오늘 얼마 썼어?", /잠정 소비 합계 43,790원 \(3건\)[\s\S]*조정 전 87,580원 \(6건\) - 중복 조정 43,790원 \(3건\)[\s\S]*중복 확인 필요 3건/],
    ["이번 달 얼마 썼어", /이번 달\(12\/1 ~ 12\/6\)[\s\S]*잠정 소비 합계 112,690원 \(5건\)[\s\S]*- 미분류 35,900원 \(1건\)[\s\S]*결제일 미확인 1건 12,500원/],
    ["오늘 결제 내역", /결제 내역[\s\S]*14:41 쿠팡\(쿠페이\) 17,300원 \[미분류\] 문자 #8 \(메일 #4와 같은 결제로 보고 잠정 제외\)/],
    ["미분류 내역", /미분류 결제 1건 35,900원[\s\S]*12\/5 쿠팡\(쿠페이\) 35,900원 문자 #11[\s\S]*판별 불가\(UNKNOWN\) 1건[\s\S]*결제일 미확인 결제 1건/],
    ["최근 수집 내역", /최근 수집 10건[\s\S]*분석 대기 0 · 분석 중 0 · 실패 0/],
    ["수집 상태", /수집 상태[\s\S]*아직 기록된 수집이 없어요[\s\S]*문자\n- 마지막 수신/],
  ];
  for (const [text, expected] of asks) {
    const m = msg(text);
    assert.equal(await handleQuery(db, m, options(messenger)), "answered", text);
    assert.match(messenger.sent.at(-1)!, expected, text);
    assert.deepEqual(getQuery(db, m.id), { status: "answered", method: "rule", intent: getQuery(db, m.id)!.intent, lastError: null });
  }
  assert.equal(messenger.sent.length, asks.length, "질문 하나에 답 하나");
  assert.deepEqual(snapshot(db), before);
  // 처리 기록에는 질문 본문 칸이 없다
  const columns = (db.prepare("PRAGMA table_info(query_messages)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(!columns.includes("text"));
  // 최근 수집 답에는 원문이 없다 (샘플 문자 첫 줄)
  for (const fragment of ["출금", "승인", "[현대카드]"]) assert.ok(!messenger.sent[4]!.includes(fragment), fragment);
});

test("같은 메시지가 다시 와도 한 번만 답한다", async () => {
  const db = await fixturesDb();
  const messenger = fakeMessenger();
  const m = msg("오늘 얼마 썼어");
  assert.equal(await handleQuery(db, m, options(messenger)), "answered");
  assert.equal(await handleQuery(db, m, options(messenger)), "duplicate");
  assert.equal(messenger.sent.length, 1);
});

test("다른 사용자, 봇, 다른 채널의 메시지는 기록도 답도 하지 않는다", async () => {
  const db = await fixturesDb();
  const messenger = fakeMessenger();
  for (const m of [msg("오늘 얼마 썼어", { authorId: OTHER }), msg("오늘 얼마 썼어", { fromBot: true }), msg("오늘 얼마 썼어", { channelId: "100000000000000009" })]) {
    assert.equal(await handleQuery(db, m, options(messenger)), "ignored");
  }
  assert.equal(count(db, "query_messages"), 0);
  assert.equal(messenger.sent.length, 0);
});

test("규칙에 안 맞는 질문만 Ollama로 해석하고, AI 실패면 다시 질문 안내, 조회가 아니면 사용법 안내", async () => {
  const db = await fixturesDb();
  const messenger = fakeMessenger();
  const calls: string[] = [];
  const answers: Record<string, LlmQuery> = {
    "12월 쿠팡 결제 내역": { intent: "list", period_text: "12월", merchant: "쿠팡", category: null },
    "주식 사도 돼?": { intent: "unknown", period_text: null, merchant: null, category: null },
  };
  const interpret: QueryInterpreter = async (text) => {
    calls.push(text);
    return answers[text] ? { ok: true, data: answers[text] } : { ok: false, error: "timeout" };
  };
  const before = snapshot(db);

  const list = msg("12월 쿠팡 결제 내역");
  assert.equal(await handleQuery(db, list, options(messenger, interpret)), "answered");
  assert.match(messenger.sent.at(-1)!, /12\/1 ~ 12\/6\) 쿠팡 결제 내역\n잠정 소비 합계 79,690원 \(4건\)/);
  assert.ok(!messenger.sent.at(-1)!.includes("쿠팡이츠"));
  assert.deepEqual(getQuery(db, list.id), { status: "answered", method: "ai", intent: "list+merchant", lastError: null });

  const unknown = msg("주식 사도 돼?");
  assert.equal(await handleQuery(db, unknown, options(messenger, interpret)), "not_understood");
  assert.match(messenger.sent.at(-1)!, /소비 조회로 알아듣지 못했어요[\s\S]*오늘 얼마 썼어[\s\S]*답장\(Reply\)/);

  const failed = msg("지난주 식비");
  assert.equal(await handleQuery(db, failed, options(messenger, interpret)), "ai_failed");
  assert.match(messenger.sent.at(-1)!, /질문을 분석하지 못했어요. 잠시 뒤 다시 질문해 주세요/);
  assert.equal(getQuery(db, failed.id)!.lastError, "timeout");

  // AI가 예외를 던져도 같은 안내만 보낸다
  const thrown = msg("어제 얼마 썼어");
  assert.equal(await handleQuery(db, thrown, options(messenger, async () => { throw new TypeError("boom"); })), "ai_failed");

  assert.deepEqual(calls, ["12월 쿠팡 결제 내역", "주식 사도 돼?", "지난주 식비"]);
  assert.deepEqual(snapshot(db), before);
});

test("메시지 나누기: 충전 질문에 단 답장은 충전 답장 처리, 나머지는 조회. 조회를 끄면 예전과 같다", async () => {
  const db = freshDb();
  const messenger = fakeMessenger();
  const TOPUP = "[카카오페이] 카카오페이머니 50,000원 충전 완료 12/06 11:30\n잔액 62,000원";
  const extraction = (over: Partial<LlmExtraction>): LlmExtraction => ({
    event_type: "TOP_UP", merchant: "카카오페이머니", payment_method: null, items: [], paid_amount: 50000,
    amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: null, ...over,
  });
  const extract: Extractor = async () => ({ ok: true, data: extraction({}) });
  saveSms(db, { id: "t1", receivedAt: "2026-12-06T02:30:00.000Z", sender: null, text: TOPUP });
  await createProcessor(db, { extract, model: "fake", log: silent, messenger }).enqueueBacklog();
  assert.equal(messenger.sent.length, 1, "충전 질문 m1");
  const topUpId = listEvents(db).find((e) => e.eventType === "TOP_UP")!.id;

  const replyCalls: string[] = [];
  const interpretReply: ReplyInterpreter = async (text) => {
    replyCalls.push(text);
    return { ok: true, data: { intent: "topup_only", payments: [] } };
  };
  const reply = { access, interpret: interpretReply, messenger, log: silent };
  const query = options(messenger);

  // 충전 질문(m1)에 단 답장 → 충전 답장 처리 (조회 아님)
  const answer = msg("그냥 충전만 했어", { replyToId: "m1" });
  assert.equal(await routeIncomingMessage(db, answer, { reply, query }), "topup_only");
  assert.equal(getReply(db, answer.id)!.topUpEventId, topUpId);
  assert.equal(getQuery(db, answer.id), null);

  // 일반 메시지와 다른 메시지에 단 답장 → 조회. 충전 답장 원본(reply_messages)을 만들지 않는다
  for (const m of [msg("오늘 얼마 썼어"), msg("수집 상태", { replyToId: "m999" })]) {
    assert.equal(await routeIncomingMessage(db, m, { reply, query }), "answered");
    assert.equal(getReply(db, m.id), null);
  }
  assert.equal(count(db, "reply_messages"), 1);

  // 답장 없이 충전 사용처를 쓴 메시지는 조회로 처리되지만, 기록되지 않았다는 걸 알 수 있게 답장 방법을 덧붙인다
  const asQuery = { ...query, interpret: (async () => ({ ok: true, data: { intent: "total", period_text: null, merchant: "배민", category: null } })) as QueryInterpreter };
  const unreplied = msg("배민 23,000원");
  assert.equal(await routeIncomingMessage(db, unreplied, { reply, query: asQuery }), "answered");
  assert.match(messenger.sent.at(-1)!, /배민 소비[\s\S]*'충전 #번호' 질문 메시지에 답장\(Reply\)/);
  assert.equal(getReply(db, unreplied.id), null);
  assert.ok(!messenger.sent.find((t) => t.includes("오늘") && t.includes("소비\n"))!.includes("답장(Reply)"), "금액이 없는 조회에는 붙이지 않는다");

  // 조회가 꺼져 있으면 예전처럼 어떤 충전에도 붙이지 않고 답장 방법을 안내한다
  const off = msg("오늘 얼마 썼어");
  assert.equal(await routeIncomingMessage(db, off, { reply, query: null }), "unlinked");
  assert.match(messenger.sent.at(-1)!, /어떤 충전에 대한 답인지 알 수 없어/);
  assert.deepEqual(replyCalls, ["그냥 충전만 했어"]);
});

test("Gmail 수집 상태: 시도·성공·건수·오류 종류·연속 실패를 남기고, 인증 실패는 조회에서 재인증을 안내한다", async () => {
  const db = freshDb();
  const ok = async () => ({ scanned: 0, skipped: 0, orders: [] });
  const auth = async (): Promise<never> => {
    throw new GmailAuthError("Gmail 인증이 만료되었거나 취소되었습니다 (invalid_grant). 비밀값 없음");
  };
  await syncGmailOrders(db, { fetch: ok, days: 3, enqueue: () => {} });
  assert.deepEqual([getGmailSyncStatus(db)!.lastSavedCount, getGmailSyncStatus(db)!.consecutiveFailures], [0, 0]);
  for (let i = 0; i < 2; i++) await assert.rejects(syncGmailOrders(db, { fetch: auth, days: 3, enqueue: () => {} }), GmailAuthError);
  const failed = getGmailSyncStatus(db)!;
  assert.deepEqual([failed.lastErrorKind, failed.consecutiveFailures], ["auth", 2]);
  assert.ok(failed.lastSuccessAt !== null && failed.lastAttemptAt! >= failed.lastSuccessAt);
  // 오류 메시지 원문은 남기지 않는다
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM gmail_sync_status").all()).includes("invalid_grant"));

  const stats = { raw: { pending: 0, processing: 0, processed: 0, failed: 0, duplicate: 0 }, lastSmsAt: null, lastEmailAt: null };
  const view = formatCollectionStatus({ now: ASKED_AT, gmail: failed, gmailSync: { enabled: true, cron: "*/5 * * * *" }, stats });
  assert.match(view, /연속 실패 2회[\s\S]*인증 실패\(토큰 만료 가능성\)[\s\S]*pnpm gmail:auth/);

  await syncGmailOrders(db, { fetch: ok, days: 3, enqueue: () => {} });
  const recovered = getGmailSyncStatus(db)!;
  assert.deepEqual([recovered.consecutiveFailures, recovered.lastErrorKind], [0, "auth"], "성공하면 연속 실패만 0으로, 최근 오류 종류는 남긴다");
  assert.ok(!formatCollectionStatus({ now: ASKED_AT, gmail: recovered, gmailSync: { enabled: true, cron: "*/5 * * * *" }, stats }).includes("gmail:auth"));

  assert.equal(gmailErrorKind(new Error("Gmail API 오류 500: backend")), "http_500");
  assert.equal(gmailErrorKind(new TypeError("fetch failed")), "network");
  assert.equal(gmailErrorKind(Object.assign(new Error("t"), { name: "TimeoutError" })), "timeout");
  assert.equal(gmailErrorKind(new Error("other")), "unknown");
});

test("상세 목록은 30줄까지만 보여 주고 나머지는 건수로 적는다", async () => {
  const db = freshDb();
  const messenger = fakeMessenger();
  const extract: Extractor = async (source) => ({
    ok: true,
    data: {
      event_type: "PAYMENT", merchant: "가상마트", payment_method: null, items: [], paid_amount: Number(/(\d+)원/.exec(source.text)![1]),
      amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: "식비",
    },
  });
  for (let i = 1; i <= 35; i++) {
    saveSms(db, { id: `s${i}`, receivedAt: "2026-12-06T05:00:00.000Z", sender: null, text: `[가상카드] 승인 12/06 13:${String(i).padStart(2, "0")} 가상마트 ${1000 + i}원` });
  }
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();
  assert.equal(await handleQuery(db, msg("오늘 결제 내역"), options(messenger)), "answered");
  const lines = messenger.sent.join("\n").split("\n");
  assert.equal(lines.filter((l) => l.startsWith("- ") && l.includes("가상마트")).length, 30);
  assert.ok(lines.includes("  … 외 5건"));
});

// 타입 확인용: 해석 결과는 정해진 종류뿐이다 (SQL·자유 문장 없음)
const _kinds: SpendingQuery["kind"][] = ["total", "list", "review", "recent_inputs", "collection_status", "help"];
void _kinds;
