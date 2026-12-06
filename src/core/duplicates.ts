import { createHash } from "node:crypto";
import type { EventType, SpendingRecord } from "./spending.ts";

// 중복 판정 시간 기준을 한 곳에 모은다. 모두 임시값이며 실제 데이터로 조정한다 (PRD 7장)
export interface DuplicateConfig {
  // 메일·문자 중복 후보: 이 안이면 가능성 높음 / 낮음. 경계값은 포함한다
  highMinutes: number;
  lowMinutes: number;
  // 같은 문자가 다시 들어온 것(단축어 재전송)으로 보는 수신 시각 차이. 승인 시각이 없는 짧은 문자는
  // 다른 날 같은 가게·같은 금액이면 본문이 같으므로, 시간 제한 없이 막으면 실제 소비를 잃는다
  smsInputMinutes: number;
}

export const DEFAULT_DUPLICATE_CONFIG: DuplicateConfig = { highMinutes: 5, lowMinutes: 60, smsInputMinutes: 10 };

// 같은 출처로 같은 입력이 다시 들어왔는지 보는 지문. 공백 차이는 무시한다
// 메일은 받는 주소·전달 시각이 달라도 제목과 본문이 같으면 같은 입력이다 (04·06-forwarded)
export function inputFingerprint(source: "email" | "sms", text: string, sender: string | null = null): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(`${source}\n${sender ?? ""}\n${normalized}`).digest("hex");
}

// PRD 7장 가맹점명 정규화: 공백·법인 표기 제거, 이름 끝 괄호 표기 제거. 괄호 없이 붙은 글자(쿠팡이츠)는 남긴다
export function normalizeMerchant(merchant: string | null): string | null {
  if (!merchant) return null;
  let name = merchant.replace(/\s+/g, "").replace(/\(주\)|㈜|주식회사/g, "");
  while (/\([^()]*\)$/.test(name)) name = name.replace(/\([^()]*\)$/, "");
  return name || null;
}

export type ComparedTimeKind = "승인" | "주문";

// 비교에 쓸 결제 시각. 승인 시각을 우선하고, 그다음 시:분이 있는 주문 시각이다. 둘 다 없으면 결제 시각 미확인(null)이고 후보를 만들지 않는다
// 수신 시각은 결제 시각이 아니다: 네이버페이 전달 메일은 전달한 시각(결제 며칠 뒤)이고, 문자도 단축어가 늦게 보낼 수 있다
// 날짜만 있는 주문일자(네이버페이 전달 메일)는 분 단위 차이를 잴 수 없어 쓰지 않는다
export function comparableTime(record: Pick<SpendingRecord, "times">): { at: string; kind: ComparedTimeKind } | null {
  const { approvedAt, orderedAt } = record.times;
  if (approvedAt?.includes("T")) return { at: approvedAt, kind: "승인" };
  if (orderedAt?.includes("T")) return { at: orderedAt, kind: "주문" };
  return null;
}

export interface DuplicateCheckEvent {
  id: number;
  userId: string;
  source: "email" | "sms";
  eventType: EventType;
  // 교차 검증을 통과한 금액만. 미확인 금액은 비교하지 않는다
  amount: number | null;
  merchantNormalized: string | null;
  time: { at: string; kind: ComparedTimeKind } | null;
}

export interface DuplicateCandidate {
  emailEventId: number;
  smsEventId: number;
  likelihood: "높음" | "낮음";
  timeGapSeconds: number;
  emailTimeKind: ComparedTimeKind;
  smsTimeKind: ComparedTimeKind;
  amount: number;
  merchantNormalized: string;
}

// 새 이벤트 하나와 기존 이벤트들을 비교해 메일·문자 중복 후보를 찾는다. 표시만 하고 지우거나 합치지 않는다
export function findDuplicateCandidates(
  event: DuplicateCheckEvent,
  others: DuplicateCheckEvent[],
  config: DuplicateConfig = DEFAULT_DUPLICATE_CONFIG,
): DuplicateCandidate[] {
  if (event.eventType !== "PAYMENT" || event.amount === null || !event.merchantNormalized || !event.time) return [];
  const candidates: DuplicateCandidate[] = [];
  for (const other of others) {
    if (other.id === event.id || other.source === event.source || other.userId !== event.userId) continue;
    if (other.eventType !== "PAYMENT" || other.amount !== event.amount || other.merchantNormalized !== event.merchantNormalized) continue;
    if (!other.time) continue;
    const gapSeconds = Math.abs(new Date(event.time.at).getTime() - new Date(other.time.at).getTime()) / 1000;
    if (gapSeconds > config.lowMinutes * 60) continue;
    const [email, sms] = event.source === "email" ? [event, other] : [other, event];
    candidates.push({
      emailEventId: email.id,
      smsEventId: sms.id,
      likelihood: gapSeconds <= config.highMinutes * 60 ? "높음" : "낮음",
      timeGapSeconds: Math.round(gapSeconds),
      emailTimeKind: email.time!.kind,
      smsTimeKind: sms.time!.kind,
      amount: event.amount,
      merchantNormalized: event.merchantNormalized,
    });
  }
  return candidates;
}
