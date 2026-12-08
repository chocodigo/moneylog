import type { MessengerError } from "./messenger.ts";

// 충전 사용처 질문 (PRD 8장). 충전은 소비가 아니어서 사용자가 실제로 어디에 얼마 썼는지 알려 줘야 소비로 남는다
// 답장 처리(자연어)와 충전·결제 연결은 Task 9다. 여기서는 질문 문구만 만든다

export interface TopUpQuestionInput {
  // 답장을 이 충전과 연결할 때(Task 9) 쓰는 번호. spending_events.id
  eventId: number;
  merchant: string | null;
  // 교차 검증을 통과한 금액만. AI 값만 있으면 사실처럼 보여 주지 않는다
  amount: number | null;
  approvedAt: string | null;
  receivedAt: string | null;
}

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;

// 날짜만 있는 값(T 없음)은 시각이 아니다
function kstTime(iso: string | null): string | null {
  if (!iso?.includes("T")) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

export function buildTopUpQuestion(input: TopUpQuestionInput): string {
  const what = `${input.merchant ? `${input.merchant} ` : ""}충전`;
  const amount = input.amount !== null ? won(input.amount) : "금액 확인 필요";
  const approved = kstTime(input.approvedAt);
  const when = approved ? `${approved} 승인` : kstTime(input.receivedAt) ? `${kstTime(input.receivedAt)} 수신` : "시각 모름";
  return [
    `[MoneyLog] 충전 #${input.eventId} 사용처를 알려 주세요`,
    `${what} ${amount} (${when})`,
    "충전은 소비 합계에 넣지 않았어요. 이 돈으로 어디에 얼마를 썼나요?",
    "예) 가상식당 45,000원, 가상마트 5,000원",
  ].join("\n");
}

// 메시지가 나가지 않은 게 확실한 실패. 연결·전송 전에 거절됐으므로 다시 보내도 중복이 아니다
// timeout, network, unknown은 메신저가 받았는데 응답만 못 받았을 수 있어 자동으로 다시 보내지 않는다 (PRD 10장 중복 발송 방지)
const NOT_SENT_ERRORS: ReadonlySet<MessengerError> = new Set(["config_missing", "auth_failed", "channel_not_found", "forbidden", "message_too_long", "unavailable"]);

export function isSafeToResend(error: MessengerError): boolean {
  return NOT_SENT_ERRORS.has(error);
}
