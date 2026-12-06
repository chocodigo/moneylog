import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extractAmountCandidates, transactionAmounts, uniqueValues } from "../src/core/amount.ts";
import { extractEmailTimes, extractSmsTimes } from "../src/core/times.ts";
import {
  finalizeExtraction,
  sourceFromEmail,
  sourceFromSms,
  type LlmExtraction,
  type SpendingSource,
} from "../src/core/spending.ts";
import { extractWithOllama, type OllamaOptions } from "../src/integrations/ollama/client.ts";
import { loadSampleEmails } from "../src/integrations/sampleEmails.ts";

// 규칙 기반 부분(금액 후보, 시각)은 LLM 없이 expected.json과 맞춰 본다. 실제 LLM 평가는 pnpm ai:eval
const SMS_RECEIVED_AT = "2026-12-06T23:00:00+09:00";

interface Sample {
  id: string;
  input_file: string;
  expected: {
    event_type: string;
    paid_amount: number | null;
    amount_candidates: number[];
    times: { approved_at?: string | null; ordered_at?: string | null };
  };
}

async function loadSources(): Promise<{ sample: Sample; source: SpendingSource }[]> {
  const read = async (dir: string) =>
    (JSON.parse(await readFile(`tests/fixtures/${dir}/expected.json`, "utf8")) as { samples: Sample[] }).samples;
  const emails = await loadSampleEmails("tests/fixtures/emails");
  const result: { sample: Sample; source: SpendingSource }[] = [];
  for (const sample of await read("emails")) {
    const email = emails.find((e) => e.file === sample.input_file)!;
    result.push({ sample, source: sourceFromEmail(sample.id, email.email) });
  }
  for (const sample of await read("sms")) {
    const text = await readFile(`tests/fixtures/sms/${sample.input_file}`, "utf8");
    result.push({ sample, source: sourceFromSms({ id: sample.id, receivedAt: SMS_RECEIVED_AT, sender: null, text }) });
  }
  return result;
}

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);

test("원문의 금액 후보가 expected.json의 amount_candidates와 같다 (0원, 잔액 제외)", async () => {
  for (const { sample, source } of await loadSources()) {
    const got = uniqueValues(extractAmountCandidates(source.text));
    assert.deepEqual(sorted(got), sorted(sample.expected.amount_candidates), sample.id);
  }
});

test("규칙으로 정한 실제 결제금액이 정답 결제금액 하나뿐이다 (상품 합계, 할인 전 금액과 구분)", async () => {
  for (const { sample, source } of await loadSources()) {
    if (sample.expected.event_type !== "PAYMENT") continue;
    assert.deepEqual(transactionAmounts(extractAmountCandidates(source.text)), [sample.expected.paid_amount], sample.id);
  }
});

test("결제일시·주문일자 라벨과 문자 시각에서 승인·주문 시각을 뽑는다", async () => {
  for (const { sample, source } of await loadSources()) {
    const times = source.kind === "email" ? extractEmailTimes(source.text) : extractSmsTimes(source.text, source.receivedAt);
    assert.equal(times.approvedAt, sample.expected.times.approved_at ?? null, `${sample.id} approved`);
    assert.equal(times.orderedAt, sample.expected.times.ordered_at ?? null, `${sample.id} ordered`);
  }
});

test("연초에 받은 12월 문자는 전년도로 본다", () => {
  const times = extractSmsTimes("[카카오뱅크]\n12/31 23:50\n출금 1,000원\n가게", "2027-01-01T00:10:00+09:00");
  assert.equal(times.approvedAt, "2026-12-31T23:50:00+09:00");
});

// 아래 finalize 테스트의 문자 원문은 규칙 확인용으로 만든 가상 문장이다 (정확도 측정에는 쓰지 않는다)
const sms = (text: string): SpendingSource => ({ kind: "sms", sourceId: "t", text, receivedAt: SMS_RECEIVED_AT });

function llm(overrides: Partial<LlmExtraction>): { ok: true; data: LlmExtraction } {
  return {
    ok: true,
    data: {
      event_type: "PAYMENT",
      merchant: null,
      payment_method: null,
      items: [],
      paid_amount: null,
      amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null },
      category: null,
      ...overrides,
    },
  };
}

test("결제금액이 맞고 카테고리가 있으면 확정, 합계에 포함", () => {
  const record = finalizeExtraction(
    sms("[현대카드] 12,500원 승인 스타벅스"),
    llm({ merchant: "스타벅스", paid_amount: 12500, category: "식비" }),
  );
  assert.equal(record.confirmation, "확정");
  assert.equal(record.classification, "분류됨");
  assert.equal(record.countsTowardConfirmedTotal, true);
  assert.equal(record.amount, 12500);
});

test("AI가 할인 전 주문금액을 고르면 미확인, 합계 제외", async () => {
  const { source } = (await loadSources()).find((s) => s.sample.id === "03-forwarded")!;
  const record = finalizeExtraction(source, llm({ merchant: "무드바이유", paid_amount: 56800, category: "의류" }));
  assert.equal(record.amountStatus, "mismatch");
  assert.equal(record.amount, null);
  assert.equal(record.llmAmount, 56800);
  assert.equal(record.confirmation, "미확인");
  assert.equal(record.countsTowardConfirmedTotal, false);
});

test("원문에서 결제금액을 특정할 수 없으면 미확인", () => {
  const record = finalizeExtraction(
    { kind: "email", sourceId: "t", receivedAt: null, text: "상품금액\n10,000원\n배송비\n3,000원\n상점명\n가게" },
    llm({ merchant: "가게", paid_amount: 10000, category: "생필품" }),
  );
  assert.equal(record.amountStatus, "unverifiable");
  assert.equal(record.confirmation, "미확인");
});

test("충전은 결제로 확정하지 않는다", () => {
  const text = "[카카오페이] 카카오페이머니 50,000원 충전 완료";
  const topUp = finalizeExtraction(sms(text), llm({ event_type: "TOP_UP", paid_amount: 50000 }));
  assert.equal(topUp.eventType, "TOP_UP");
  assert.equal(topUp.confirmation, "미확인");
  assert.equal(topUp.countsTowardConfirmedTotal, false);

  // AI가 결제로 잘못 봐도 충전 문구가 있으면 판별 불가로 내린다
  const wrong = finalizeExtraction(sms(text), llm({ merchant: "카카오페이", paid_amount: 50000, category: "기타" }));
  assert.equal(wrong.eventType, "UNKNOWN");
  assert.equal(wrong.countsTowardConfirmedTotal, false);
});

test("출금 상대가 결제 서비스뿐인 문자는 결제로 확정하지 않는다 (PRD 11장)", () => {
  const record = finalizeExtraction(
    sms("[카카오뱅크]\n12/06 11:59\n출금 23,876원\n네이버페이\n잔액 1,000,000원"),
    llm({ merchant: "네이버페이", paid_amount: 23876, category: "미용" }),
  );
  assert.equal(record.eventType, "UNKNOWN");
  assert.equal(record.merchant, "네이버페이");
  assert.equal(record.countsTowardConfirmedTotal, false);
});

test("취소·이체는 금액이 맞아도 소비 합계에 넣지 않는다", () => {
  const refund = finalizeExtraction(
    sms("[현대카드] 12,500원 승인취소 스타벅스"),
    llm({ event_type: "REFUND", merchant: "스타벅스", paid_amount: 12500 }),
  );
  assert.equal(refund.eventType, "REFUND");
  assert.equal(refund.confirmation, "확정");
  assert.equal(refund.countsTowardConfirmedTotal, false);
});

test("원문에 없는 가맹점·상품은 버리고, 띄어쓰기만 다르면 원문 표기로 되돌린다", () => {
  const text = "[카카오뱅크]\n출금 7,950원\n쿠팡(쿠페이)";
  const invented = finalizeExtraction(
    sms(text),
    llm({ merchant: "이마트", paid_amount: 7950, items: [{ name: "생수", amount: 7950, quantity: 1 }], category: "식비" }),
  );
  assert.equal(invented.merchant, null);
  assert.deepEqual(invented.items, []);

  const spaced = finalizeExtraction(sms(text), llm({ merchant: "쿠팡 ( 쿠페이 )", paid_amount: 7950 }));
  assert.equal(spaced.merchant, "쿠팡(쿠페이)");
});

test("상품 정보 없이 기타로 분류하면 미분류지만, 금액이 맞으면 결제 확정이고 합계에 포함", () => {
  const record = finalizeExtraction(
    sms("[카카오뱅크]\n출금 7,950원\n쿠팡(쿠페이)"),
    llm({ merchant: "쿠팡(쿠페이)", paid_amount: 7950, category: "기타" }),
  );
  assert.equal(record.category, null);
  assert.equal(record.classification, "미분류");
  assert.equal(record.confirmation, "확정");
  assert.equal(record.countsTowardConfirmedTotal, true);
});

test("미분류 결제도 금액 검증에 실패하면 미확인, 합계 제외", () => {
  const record = finalizeExtraction(
    sms("[카카오뱅크]\n출금 7,950원\n쿠팡(쿠페이)"),
    llm({ merchant: "쿠팡(쿠페이)", paid_amount: 7590 }),
  );
  assert.equal(record.classification, "미분류");
  assert.equal(record.confirmation, "미확인");
  assert.equal(record.countsTowardConfirmedTotal, false);
});

test("결제가 아닌 이벤트는 분류 상태가 없다", () => {
  const topUp = finalizeExtraction(sms("[카카오페이] 카카오페이머니 50,000원 충전 완료"), llm({ event_type: "TOP_UP", paid_amount: 50000 }));
  assert.equal(topUp.classification, null);
});

test("AI 응답 오류면 판별 불가·미확인이고 규칙 기반 값은 남긴다", () => {
  const record = finalizeExtraction(sms("[카카오뱅크]\n12/06 14:42\n출금 7,950원\n쿠팡(쿠페이)"), { ok: false, error: "timeout" });
  assert.equal(record.eventType, "UNKNOWN");
  assert.equal(record.confirmation, "미확인");
  assert.deepEqual(record.amountCandidates, [7950]);
  assert.equal(record.times.approvedAt, "2026-12-06T14:42:00+09:00");
  assert.ok(record.unconfirmedReasons.includes("AI 응답 오류: timeout"));
});

// Ollama 클라이언트: 가짜 fetch로 오류 처리를 확인한다
const VALID = llm({ merchant: "스타벅스", paid_amount: 12500, category: "식비" }).data;

function fakeOllama(handler: (call: number, signal: AbortSignal) => Promise<Response>): { options: OllamaOptions; calls: () => number } {
  let calls = 0;
  const fetch = (async (_url: string, init: RequestInit) => handler(++calls, init.signal!)) as unknown as typeof globalThis.fetch;
  return { options: { host: "http://ollama.test", model: "m", timeoutMs: 50, fetch }, calls: () => calls };
}
const chatResponse = (content: string) => Response.json({ message: { role: "assistant", content } });
const source = sms("[현대카드] 12,500원 승인 스타벅스");

test("Ollama 정상 응답은 스키마 검증 후 그대로 쓴다", async () => {
  const { options } = fakeOllama(async () => chatResponse(JSON.stringify(VALID)));
  const result = await extractWithOllama(source, options);
  assert.ok(result.ok);
  assert.equal(result.data.paid_amount, 12500);
});

test("Ollama 타임아웃", async () => {
  const { options, calls } = fakeOllama(
    (_call, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
  );
  const result = await extractWithOllama(source, options);
  assert.deepEqual([result.ok, !result.ok && result.error], [false, "timeout"]);
  assert.equal(calls(), 1, "타임아웃은 다시 묻지 않는다");
});

test("Ollama 연결 실패와 HTTP 오류", async () => {
  const refused = fakeOllama(async () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(await extractWithOllama(source, refused.options).then((r) => !r.ok && r.error), "connection_failed");

  const http = fakeOllama(async () => new Response("model not found", { status: 404 }));
  assert.deepEqual(await extractWithOllama(source, http.options).then((r) => !r.ok && r.error), "http_404");
});

test("깨진 JSON과 스키마 불일치는 한 번 다시 묻고, 그래도 안 되면 실패", async () => {
  const broken = fakeOllama(async () => chatResponse('{"event_type": "PAYMENT", '));
  assert.equal(await extractWithOllama(source, broken.options).then((r) => !r.ok && r.error), "invalid_json");
  assert.equal(broken.calls(), 2);

  const wrongShape = fakeOllama(async () => chatResponse(JSON.stringify({ ...VALID, category: "간식", paid_amount: "12,500" })));
  assert.equal(await extractWithOllama(source, wrongShape.options).then((r) => !r.ok && r.error), "schema_mismatch");

  // 첫 응답만 깨지고 다시 물었을 때 정상이면 성공
  const flaky = fakeOllama(async (call) => chatResponse(call === 1 ? "not json" : JSON.stringify(VALID)));
  const result = await extractWithOllama(source, flaky.options);
  assert.ok(result.ok);
  assert.equal(flaky.calls(), 2);
});
