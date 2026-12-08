import { z } from "zod";
import type { EmailMessage } from "./email.ts";
import type { SmsRecord } from "./sms.ts";
import { extractAmountCandidates, uniqueValues, verifyAmount, type AmountStatus } from "./amount.ts";
import { extractEmailTimes, extractSmsTimes, type TimePrecision } from "./times.ts";

// PRD 4장. 확정 소비 합계에는 PAYMENT만 들어간다
export const EVENT_TYPES = ["PAYMENT", "TOP_UP", "TRANSFER", "REFUND", "UNKNOWN"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

// PRD 5.1. 맞는 카테고리가 없으면 기타로 뭉치지 말고 PRD에 추가한다
export const CATEGORIES = ["식비", "생필품", "의류", "미용", "반려동물", "교통비", "주거비", "의료 및 건강", "여가", "기타"] as const;
export type Category = (typeof CATEGORIES)[number];

// 결제 확정(실제 소비인지, 금액이 맞는지)과 분류 상태(카테고리가 정해졌는지)는 따로 본다 (PRD 5.2)
export type Confirmation = "확정" | "미확인";
export type Classification = "분류됨" | "미분류";
// PRD 5.2. 부부 사용자 구분은 P2라 MVP에서는 항상 null
export type SpendingScope = "공동생활비" | "개인용돈";

// 메일과 문자를 같은 모양으로 AI 분석에 넘긴다. 원문(text)은 다듬지 않는다
export interface SpendingSource {
  kind: "email" | "sms";
  sourceId: string;
  text: string;
  // 문자는 서버 수신 시각, 메일은 Date 헤더(발송 시각)
  receivedAt: string | null;
}

export function sourceFromEmail(sourceId: string, email: EmailMessage): SpendingSource {
  return { kind: "email", sourceId, text: `제목: ${email.subject}\n${email.bodyText}`, receivedAt: email.sentAt };
}

export function sourceFromSms(record: SmsRecord): SpendingSource {
  return { kind: "sms", sourceId: record.id, text: record.text, receivedAt: record.receivedAt };
}

const nullableInt = z.number().int().nonnegative().nullable();

// LLM 응답 형식. Ollama의 format에 JSON Schema로 넘겨 출력 형식을 강제하고, 받은 뒤 한 번 더 검증한다
export const llmExtractionSchema = z.object({
  event_type: z.enum(EVENT_TYPES),
  merchant: z.string().nullable(),
  payment_method: z.string().nullable(),
  items: z.array(z.object({ name: z.string(), amount: nullableInt, quantity: nullableInt })),
  paid_amount: nullableInt,
  amount_breakdown: z.object({
    items_total: nullableInt,
    discount: nullableInt,
    shipping_fee: nullableInt,
    order_total: nullableInt,
  }),
  category: z.enum(CATEGORIES).nullable(),
});
export type LlmExtraction = z.infer<typeof llmExtractionSchema>;

export const EXTRACTION_SYSTEM_PROMPT = `너는 한국어 결제 메일과 결제 문자에서 소비 정보를 뽑는 도구다. 지정된 JSON 형식으로만 답한다.

원칙
- 원문에 적힌 내용만 쓴다. 원문에 없는 값은 추측하지 말고 null로 둔다.
- 금액은 원 단위 정수로 쓴다. 쉼표와 "원"은 뺀다.

event_type
- PAYMENT: 상품·서비스 결제 (카드 승인, 계좌 출금으로 가맹점에 결제)
- TOP_UP: 페이머니·선불 충전 (예: 카카오페이머니 충전). 충전은 결제가 아니다.
- TRANSFER: 사람이나 계좌로 송금·이체
- REFUND: 결제 취소, 환불
- UNKNOWN: 위 중 무엇인지 원문만으로 알 수 없을 때.
- 은행 출금 문자는 출금 금액 아래 줄의 이름이 돈을 받은 곳이다. 가게 이름이 있으면 PAYMENT다. 이름 뒤 괄호 안의 결제수단 표기(예: "쿠팡(쿠페이)")는 가게 이름의 일부일 뿐이다.

merchant
- 실제로 돈을 받은 가게 이름을 원문 표기 그대로, 띄어쓰기도 바꾸지 말고 복사한다. 괄호와 법인 표기도 지우지 않는다. 예: "쿠팡(주)", "쿠팡(쿠페이)".
- 메일에 상점명, 상호, 구매상점명 칸이 있으면 그 값을 쓴다. 결제대행사(NICEPAY, KCP, 이지페이)나 카드사는 가맹점이 아니다.
- 네이버페이 주문 메일은 상품 아래 "판매자명 | 사업자명 : ..." 줄의 첫 번째 | 앞 판매자명만 가맹점이다.

paid_amount
- 실제로 카드나 계좌에서 빠져나간 최종 결제금액이다. 할인·포인트 사용을 뺀 뒤의 금액이다.
- "결제금액", 결제상세의 "신용카드", 문자의 "출금", "승인" 금액이 여기에 해당한다.
- 상품금액, 주문금액(할인 전 합계), 배송비, 할인액, 잔액은 paid_amount가 아니다.
- TOP_UP이면 충전된 금액을 paid_amount에 쓴다. 충전 후 잔액은 아니다.

amount_breakdown
- items_total: 상품금액 합계, discount: 쿠폰 할인과 포인트 사용 합계, shipping_fee: 배송비, order_total: 주문금액(할인 전). 원문에 없으면 null.

items
- 원문에 적힌 상품명을 그대로 쓴다. 상품명이 없으면 빈 배열.

category
- 상품명이 있으면 상품명으로, 없으면 가맹점 업종으로 고른다.
  - 식비: 식재료, 음식, 음료, 카페, 음식 배달 (예: 스타벅스, 쿠팡이츠)
  - 생필품: 주방·욕실·청소·세탁 용품, 휴지, 샴푸·세제 같은 소모품
  - 의류: 옷, 속옷, 잠옷, 신발, 가방, 옷에 쓰는 소품
  - 미용: 미용실, 네일, 화장품
  - 반려동물: 사료, 간식, 동물병원
  - 교통비: 대중교통, 택시, 주유, 주차
  - 주거비: 월세, 관리비, 공과금
  - 의료 및 건강: 병원, 약국, 영양제
  - 여가: 영화, 공연, 여행, 취미, 구독
  - 기타: 상품이 무엇인지는 분명하지만 위 어디에도 맞지 않을 때만
- 쿠팡, 네이버페이처럼 무엇이든 파는 곳인데 상품명이 없으면 판단 근거가 없으므로 null이다.`;

// 메일 본문이 길어도 결제 정보는 앞부분에 있다. 컨텍스트 초과로 잘리는 일을 막으려고 길이를 제한한다
const MAX_SOURCE_CHARS = 6000;

export function buildExtractionUserPrompt(source: SpendingSource): string {
  const kind = source.kind === "email" ? "결제 메일" : "결제 문자";
  return `다음 ${kind}에서 소비 정보를 뽑아라.\n\n<원문>\n${source.text.slice(0, MAX_SOURCE_CHARS)}\n</원문>`;
}

// 결제 서비스 이름만 있는 은행 출금 문자는 가맹점과 결제/충전 구분을 알 수 없다 (PRD 11장, 네이버페이 예약결제)
const PAYMENT_SERVICE_NAMES = new Set(["네이버페이", "카카오페이", "토스페이", "토스", "페이코", "삼성페이"]);

export type ExtractionFailure = { ok: false; error: string };
export type ExtractionOutcome = { ok: true; data: LlmExtraction } | ExtractionFailure;

export interface SpendingRecord {
  source: SpendingSource["kind"];
  sourceId: string;
  eventType: EventType;
  merchant: string | null;
  paymentMethod: string | null;
  items: { name: string; amount: number | null; quantity: number | null }[];
  // 교차 검증을 통과한 금액만 들어간다. 그 외에는 null이고 llmAmount로 원래 값을 남긴다
  amount: number | null;
  llmAmount: number | null;
  amountStatus: AmountStatus;
  amountCandidates: number[];
  amountBreakdown: LlmExtraction["amount_breakdown"];
  category: Category | null;
  // PAYMENT만 값이 있다. 미분류 결제도 확정이면 합계에 들어가고, 나중에 사용자에게 분류를 묻는다
  classification: Classification | null;
  spendingScope: SpendingScope | null;
  confirmation: Confirmation;
  countsTowardConfirmedTotal: boolean;
  unconfirmedReasons: string[];
  times: {
    orderedAt: string | null;
    approvedAt: string | null;
    receivedAt: string | null;
    precision: TimePrecision | null;
    yearSource: "text" | "received_at" | null;
  };
  // 코드 가드가 바꾸기 전 LLM 원래 판단 (정확도 측정과 디버깅용)
  llm: { eventType: EventType | null; merchant: string | null; category: Category | null; error: string | null };
}

const compact = (s: string) => s.replace(/\s+/g, "");

// LLM이 띄어쓰기를 바꿔 쓰는 경우("쿠팡 ( 주 )")가 있어, 공백을 무시하고 원문에서 같은 글자를 찾아 원문 표기를 돌려준다
export function findInText(text: string, value: string): string | null {
  const chars = [...compact(value)];
  if (chars.length === 0) return null;
  const pattern = chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
  return new RegExp(pattern).exec(text)?.[0] ?? null;
}

// LLM 응답과 원문을 맞춰 보고 확정 여부를 정한다. 금액 판단은 전부 코드에서 한다
export function finalizeExtraction(source: SpendingSource, outcome: ExtractionOutcome): SpendingRecord {
  const candidates = extractAmountCandidates(source.text);
  const times = source.kind === "email" ? extractEmailTimes(source.text) : extractSmsTimes(source.text, source.receivedAt);
  const reasons: string[] = [];
  const textCompact = compact(source.text);
  // 0원은 후보에서 빠지지만 내역(배송비 0원, 할인 0원)으로는 원문에 있는 값이다
  const amountsInText = new Set([0, ...uniqueValues(candidates)]);
  const fromText = (n: number | null) => (n !== null && amountsInText.has(n) ? n : null);

  const llm = outcome.ok ? outcome.data : null;
  if (!outcome.ok) reasons.push(`AI 응답 오류: ${outcome.error}`);

  let eventType: EventType = llm?.event_type ?? "UNKNOWN";

  // 네이버페이 메일의 판매자 줄 "무드바이유 | 사업자명 : ..."에서 앞부분만 가맹점명이다
  const llmMerchant = llm?.merchant?.split("|")[0]?.trim() || null;
  const merchant = llmMerchant ? findInText(source.text, llmMerchant) : null;
  if (llmMerchant && !merchant) reasons.push("가맹점명이 원문에 없음");

  const paymentMethod = llm?.payment_method && textCompact.includes(compact(llm.payment_method)) ? llm.payment_method : null;
  const items = (llm?.items ?? [])
    .filter((item) => textCompact.includes(compact(item.name)))
    .map((item) => ({ name: item.name, amount: fromText(item.amount), quantity: item.quantity }));

  // 충전 문구가 있는데 결제로 본 경우: 충전을 소비로 확정하면 안 된다 (PRD 8장)
  if (eventType === "PAYMENT" && /충전/.test(source.text)) {
    reasons.push("충전 문구가 있어 결제로 확정할 수 없음");
    eventType = "UNKNOWN";
  }
  if (eventType === "PAYMENT" && source.kind === "sms" && merchant && PAYMENT_SERVICE_NAMES.has(compact(merchant))) {
    reasons.push("출금 상대가 결제 서비스뿐이라 가맹점과 결제·충전 구분 불가");
    eventType = "UNKNOWN";
  }
  if (eventType === "UNKNOWN" && outcome.ok) reasons.push("이벤트 유형 판별 불가");

  const llmAmount = llm?.paid_amount ?? null;
  const amountStatus = verifyAmount(llmAmount, candidates);
  if (amountStatus === "mismatch") reasons.push("AI 금액이 원문의 결제금액과 다름");
  if (amountStatus === "unverifiable") reasons.push("원문에서 결제금액을 특정할 수 없음");
  if (amountStatus === "missing" && outcome.ok) reasons.push("금액 정보 없음");

  // 기타는 "무엇을 샀는지는 알지만 맞는 칸이 없다"는 뜻이다. 상품명 없이 기타로 두면 분류 실패를 확정으로 숨기게 된다 (PRD 5.2)
  let category = llm?.category ?? null;
  if (category === "기타" && items.length === 0) category = null;

  // 결제 확정에는 카테고리가 필요 없다. 미분류여도 실제 결제이고 금액이 맞으면 소비 합계에 넣는다
  const verified = amountStatus === "verified";
  let confirmed: boolean;
  switch (eventType) {
    case "PAYMENT":
    case "REFUND":
    case "TRANSFER":
      confirmed = verified;
      break;
    default:
      // 충전과 판별 불가는 사용자 확인 전까지 항상 미확인 (PRD 8장)
      confirmed = false;
  }
  if (eventType === "TOP_UP") reasons.push("충전은 사용처 확인 전까지 미확인");

  return {
    source: source.kind,
    sourceId: source.sourceId,
    eventType,
    merchant,
    paymentMethod,
    items,
    amount: verified ? llmAmount : null,
    llmAmount,
    amountStatus,
    amountCandidates: uniqueValues(candidates),
    amountBreakdown: {
      items_total: fromText(llm?.amount_breakdown.items_total ?? null),
      discount: fromText(llm?.amount_breakdown.discount ?? null),
      shipping_fee: fromText(llm?.amount_breakdown.shipping_fee ?? null),
      order_total: fromText(llm?.amount_breakdown.order_total ?? null),
    },
    category,
    classification: eventType === "PAYMENT" ? (category === null ? "미분류" : "분류됨") : null,
    spendingScope: null,
    confirmation: confirmed ? "확정" : "미확인",
    countsTowardConfirmedTotal: eventType === "PAYMENT" && confirmed,
    unconfirmedReasons: confirmed ? [] : reasons,
    times: { ...times, receivedAt: source.receivedAt },
    llm: {
      eventType: llm?.event_type ?? null,
      merchant: llm?.merchant ?? null,
      category: llm?.category ?? null,
      error: outcome.ok ? null : outcome.error,
    },
  };
}
