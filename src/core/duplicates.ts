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

// 승인: 시:분까지 있는 결제(승인) 시각. 결제일·주문일: 날짜만 비교한 것 (2026-12-08 사용자 결정, PRD 7.2)
export type ComparedTimeKind = "승인" | "결제일" | "주문일";

// 날짜만 비교한 후보의 time_gap_seconds. 분 단위 차이를 잴 수 없어서 재지 않았다는 표시다
export const DATE_ONLY_GAP = -1;

// 정확한 결제 시각. 시:분이 있는 승인 시각만 쓴다. 없으면 결제 시각 미확인(null)
// 주문 시각은 시:분이 있어도 결제 시각이 아니다(주문일과 결제일은 근거 없이 같다고 보지 않음)
// 수신 시각도 결제 시각이 아니다: 네이버페이 전달 메일은 전달한 시각(결제 며칠 뒤)이고, 문자도 단축어가 늦게 보낼 수 있다
export function comparableTime(record: Pick<SpendingRecord, "times">): { at: string; kind: "승인" } | null {
  const { approvedAt } = record.times;
  if (approvedAt?.includes("T")) return { at: approvedAt, kind: "승인" };
  return null;
}

// 시각이 없을 때 비교할 KST 날짜. 결제(승인) 날짜 → 주문 날짜 순이고, 수신·전달 날짜는 쓰지 않는다
export function comparableDate(record: Pick<SpendingRecord, "times">): { date: string; kind: "결제일" | "주문일" } | null {
  const { approvedAt, orderedAt } = record.times;
  if (approvedAt) return { date: kstDateOf(approvedAt), kind: "결제일" };
  if (orderedAt) return { date: kstDateOf(orderedAt), kind: "주문일" };
  return null;
}

// "2026-12-06"(이미 한국 날짜) 또는 시각 문자열("...+09:00", "...Z")의 KST 날짜
function kstDateOf(value: string): string {
  if (!value.includes("T")) return value.slice(0, 10);
  return new Date(new Date(value).getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

export interface DuplicateCheckEvent {
  id: number;
  userId: string;
  source: "email" | "sms";
  eventType: EventType;
  // 교차 검증을 통과한 금액만. 미확인 금액은 비교하지 않는다
  amount: number | null;
  merchantNormalized: string | null;
  time: { at: string; kind: "승인" } | null;
  date: { date: string; kind: "결제일" | "주문일" } | null;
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

// 답장 결제(Task 9)와 메일·문자 결제가 같은 결제일 수 있는지. 답장에는 승인 시각이 없어 PRD 7.2의 "한쪽이라도 날짜만 있으면" 규칙을 쓴다:
// 같은 사용자·금액·정규화 가맹점이고 KST 날짜(메일·문자는 결제일 → 주문일)가 같으면 낮음. 결제일을 모르는 답장 결제는 비교하지 않는다
export function isReplyDuplicateCandidate(
  reply: { userId: string; amount: number; merchantNormalized: string; paidDate: string | null },
  other: DuplicateCheckEvent,
): boolean {
  if (reply.paidDate === null || other.eventType !== "PAYMENT" || other.userId !== reply.userId) return false;
  return other.amount === reply.amount && other.merchantNormalized === reply.merchantNormalized && other.date?.date === reply.paidDate;
}

// 새 이벤트 하나와 기존 이벤트들을 비교해 메일·문자 중복 후보를 찾는다. 표시만 하고 지우거나 합치지 않는다
// 양쪽 다 승인 시각이 있으면 시각 차이로 높음/낮음(5분/60분)을 나눈다
// 한쪽이라도 날짜만 있으면(결제일·주문일) 같은 KST 날짜일 때 낮음으로만 표시한다. 날짜만으로는 높음(자동 차감)이 되지 않는다
export function findDuplicateCandidates(
  event: DuplicateCheckEvent,
  others: DuplicateCheckEvent[],
  config: DuplicateConfig = DEFAULT_DUPLICATE_CONFIG,
): DuplicateCandidate[] {
  if (event.eventType !== "PAYMENT" || event.amount === null || !event.merchantNormalized || !event.date) return [];
  const candidates: DuplicateCandidate[] = [];
  for (const other of others) {
    if (other.id === event.id || other.source === event.source || other.userId !== event.userId) continue;
    if (other.eventType !== "PAYMENT" || other.amount !== event.amount || other.merchantNormalized !== event.merchantNormalized) continue;
    const [email, sms] = event.source === "email" ? [event, other] : [other, event];
    const base = { emailEventId: email.id, smsEventId: sms.id, amount: event.amount, merchantNormalized: event.merchantNormalized };
    if (event.time && other.time) {
      const gapSeconds = Math.abs(new Date(event.time.at).getTime() - new Date(other.time.at).getTime()) / 1000;
      if (gapSeconds > config.lowMinutes * 60) continue;
      candidates.push({
        ...base,
        likelihood: gapSeconds <= config.highMinutes * 60 ? "높음" : "낮음",
        timeGapSeconds: Math.round(gapSeconds),
        emailTimeKind: "승인",
        smsTimeKind: "승인",
      });
    } else if (other.date && other.date.date === event.date.date) {
      candidates.push({ ...base, likelihood: "낮음", timeGapSeconds: DATE_ONLY_GAP, emailTimeKind: email.date!.kind, smsTimeKind: sms.date!.kind });
    }
  }
  return candidates;
}
