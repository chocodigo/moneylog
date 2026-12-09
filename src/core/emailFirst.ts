// 쿠팡·네이버페이 이메일 우선 처리 (Task 17, PRD 7.3). 문자 원문만 보고 정하는 규칙과 시간 계산
// Gmail 수집·분류 요청 발송은 integrations/emailFirst.ts가 한다

export type EmailFirstKind = "coupang" | "naverpay";

const COUPANG = /쿠팡|COUPANG/i;
const NAVERPAY = /네이버\s*페이|NAVER\s*PAY/i;
// 충전·취소·환불 문자는 결제가 아니라 대상에서 뺀다. AI 결과가 PAYMENT인지는 분류 요청 때 다시 본다
const NOT_PAYMENT = /충전|취소|환불/;

// 쿠팡이츠도 쿠팡에 포함된다 (2026-12-09 사용자 결정, 메일이 쿠팡(주)로 와서 7.2 예외로 연결)
export function emailFirstKind(smsText: string): EmailFirstKind | null {
  if (NOT_PAYMENT.test(smsText)) return null;
  if (COUPANG.test(smsText)) return "coupang";
  if (NAVERPAY.test(smsText)) return "naverpay";
  return null;
}

// 문자 수신 시각 기준 Gmail 확인 시점(분). 쿠팡: 바로, 1분, 5분 뒤. 네이버페이: 바로 한 번. 그 뒤는 정기 수집(5분마다)
export const GMAIL_CHECK_MINUTES: Record<EmailFirstKind, readonly number[]> = { coupang: [0, 1, 5], naverpay: [0] };

export const DEFAULT_HOLD_MINUTES = 60;

// 지금까지 끝났어야 할 Gmail 확인 횟수. 서버가 꺼져 있던 동안 지난 확인은 한 번의 수집으로 몰아서 끝낸다
export function dueGmailChecks(kind: EmailFirstKind, receivedAt: string, now: Date): number {
  const elapsedMinutes = (now.getTime() - new Date(receivedAt).getTime()) / 60_000;
  return GMAIL_CHECK_MINUTES[kind].filter((m) => m <= elapsedMinutes).length;
}

// 분류 요청을 미루는 기한. 네이버페이는 출금 문자가 UNKNOWN이라 분류를 묻지 않으므로 유예가 없다
export function holdUntil(kind: EmailFirstKind, receivedAt: string, holdMinutes: number): string {
  const minutes = kind === "coupang" ? holdMinutes : 0;
  return new Date(new Date(receivedAt).getTime() + minutes * 60_000).toISOString();
}

// 네이버페이 결제 메일인지. 메일 원문 첫 줄이 "제목: ..."이다
export function isNaverPayEmail(text: string): boolean {
  return NAVERPAY.test(text.split("\n", 1)[0] ?? "");
}

// 네이버페이 출금 문자와 같은 날짜·같은 금액의 네이버페이 메일. 여럿이면 하나를 고르지 않고 모두 적는다 (2026-12-09 사용자 결정)
export function relatedEmailNote(emailIds: readonly number[]): string {
  if (emailIds.length === 0) return "";
  if (emailIds.length === 1) return ` - 관련 가능성: 네이버페이 메일 #${emailIds[0]} (확정 아님)`;
  return ` - 관련 가능성 있는 네이버페이 메일 ${emailIds.length}건 (${emailIds.map((id) => `#${id}`).join(", ")}, 하나로 정하지 않음)`;
}
