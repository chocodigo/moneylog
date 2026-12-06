// 원문에서 금액 후보를 규칙으로 뽑는다. LLM 금액은 여기서 나온 값과 맞춰 본다 (PRD 6장)

// transaction: 실제로 오간 돈 (결제금액, 카드·계좌 결제액, 출금, 승인, 충전, 취소, 이체)
export type AmountKind = "transaction" | "discount" | "shipping" | "items" | "order_total" | "other";

export interface AmountCandidate {
  value: number;
  label: string;
  kind: AmountKind;
}

// "원"이 붙은 숫자만 금액으로 본다. 원 없는 숫자는 전화번호, 사업자번호, 주문번호일 수 있다
const AMOUNT_PATTERN = /([+-]?)(\d{1,3}(?:,\d{3})+|\d+)\s*원/g;

// 순서가 중요하다: "포인트 사용"은 할인, "신용카드"는 결제액 (네이버페이 메일의 결제상세)
const KIND_RULES: { kind: AmountKind; pattern: RegExp }[] = [
  { kind: "discount", pattern: /할인|포인트\s*사용|쿠폰/ },
  { kind: "shipping", pattern: /배송비|배송정보/ },
  { kind: "transaction", pattern: /결제\s*금액|결제액|신용카드|체크카드|출금|승인|충전|취소|환불|이체|송금|입금/ },
  { kind: "items", pattern: /상품\s*금액/ },
  { kind: "order_total", pattern: /주문\s*금액/ },
];

export function extractAmountCandidates(text: string): AmountCandidate[] {
  const lines = text.split("\n");
  const candidates: AmountCandidate[] = [];
  let previous = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    for (const match of line.matchAll(AMOUNT_PATTERN)) {
      const value = Number(match[2]!.replace(/,/g, ""));
      const before = line.slice(0, match.index).trim();
      // "결제금액\n18,540 원"처럼 라벨이 윗줄에 있는 표 형식이 많다
      const label = before || previous;
      const context = `${label} ${line}`;
      // 잔액은 결제 금액이 아니고, 0원(수수료 0원, 쿠폰할인 0원)은 후보로 쓸모가 없다
      if (value === 0 || /잔액/.test(context)) continue;
      const kind = KIND_RULES.find((rule) => rule.pattern.test(label))?.kind
        ?? KIND_RULES.find((rule) => rule.pattern.test(context))?.kind
        ?? "other";
      candidates.push({ value, label, kind });
    }
    previous = line;
  }
  return candidates;
}

export function uniqueValues(candidates: AmountCandidate[]): number[] {
  return [...new Set(candidates.map((c) => c.value))];
}

// 원문만으로 정한 실제 결제금액 후보. 라벨이 있으면 그 값만, 라벨이 없어도 금액이 하나뿐이면 그 값을 쓴다
// (02-easypay처럼 "상품금액" 하나만 적힌 영수증). 그 외에는 상품 합계와 결제금액을 구분할 수 없어 비워 둔다
export function transactionAmounts(candidates: AmountCandidate[]): number[] {
  const labeled = uniqueValues(candidates.filter((c) => c.kind === "transaction"));
  if (labeled.length > 0) return labeled;
  const all = uniqueValues(candidates);
  return all.length === 1 ? all : [];
}

// verified: 원문의 결제금액과 일치
// mismatch: 원문에 결제금액이 있는데 다른 값 (상품 합계나 할인 전 금액을 고른 경우 포함)
// unverifiable: 원문에서 결제금액을 특정할 수 없음
// missing: LLM이 금액을 내지 않음
export type AmountStatus = "verified" | "mismatch" | "unverifiable" | "missing";

export function verifyAmount(llmAmount: number | null, candidates: AmountCandidate[]): AmountStatus {
  if (llmAmount === null) return "missing";
  const allowed = transactionAmounts(candidates);
  if (allowed.length === 0) return "unverifiable";
  return allowed.includes(llmAmount) ? "verified" : "mismatch";
}
