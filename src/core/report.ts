import { relatedEmailNote } from "./emailFirst.ts";
import type { MessengerError } from "./messenger.ts";
import type { EventType } from "./spending.ts";
import { isSafeToResend } from "./topup.ts";

// 일간 소비 리포트 (PRD 9장, 9.1). 금액·날짜·중복 조정은 전부 여기서 코드로 계산한다
// AI는 이 결과를 보고 짧은 요약 문장만 쓴다. 숫자는 쓰지 못하게 막는다 (acceptAiSummary)

export interface ReportEvent {
  // 메일·문자는 spending_events.id(양수). 답장 결제(Task 9)는 reply_payments.id에 -를 붙인다. 두 테이블 번호가 겹쳐도 중복 조정에서 섞이지 않는다
  id: number;
  // reply: 충전 질문에 대한 사용자 답장으로 확인한 결제 (reply_payments)
  source: "email" | "sms" | "reply";
  eventType: EventType;
  merchant: string | null;
  items: string[];
  // 교차 검증을 통과한 금액. 충전이면 충전 금액이다 (PRD 8장, 소비 아님)
  amount: number | null;
  // AI가 뽑은 금액. 검증 전이라 "AI 참고"로만 보여 준다
  llmAmount: number | null;
  category: string | null;
  countsTowardTotal: boolean;
  // 결제일(KST, YYYY-MM-DD). 승인 시각 → 주문 시각(날짜만 있어도 됨) 순이다. 둘 다 없으면 null (결제일 미확인)
  // 수신·전달 시각은 결제일이 아니다 (네이버페이 전달 메일은 결제 며칠 뒤에 온다)
  paidDate: string | null;
  // 표시용 결제 시각(KST HH:MM). 날짜만 있으면 null
  paidTime: string | null;
  // paidDate를 무엇으로 정했는지. 주문: 결제일을 몰라 주문일로 잠정 집계한 것(결제일로 확정하지 않음, 2026-12-08 사용자 결정)
  paidDateBasis: "결제" | "주문" | null;
  // 수신일(KST). 결제일 미확인 건을 어느 날 리포트에 "확인 필요"로 보여 줄지만 정한다. 합계에는 쓰지 않는다
  receivedDate: string;
  reasons: string[];
  // 충전 사용처 질문 상태 (TOP_UP만)
  topUpQuestion: string | null;
  // 네이버페이 출금 문자(UNKNOWN)와 같은 날짜·금액의 네이버페이 메일 번호. 관련 가능성 표시만 하고 연결하지 않는다 (Task 17)
  relatedEmails?: number[];
}

export interface ReportCandidate {
  emailEventId: number;
  smsEventId: number;
  likelihood: "높음" | "낮음";
  amount: number;
  merchantNormalized: string;
  // 두 이벤트가 지금도 확정 소비인지. 재처리로 바뀌었으면 조정하지 않는다
  bothCounted: boolean;
  // 시각 없이 날짜(결제일·주문일)만 같아서 잡은 후보. 항상 낮음이라 자동 차감하지 않는다
  dateOnly: boolean;
  // 일대일 높음 쌍에서 남길 쪽. 없으면 메일. 쿠팡 ↔ 쿠팡이츠 예외 쌍은 쿠팡이츠 쪽(문자)을 남긴다 (duplicates.ts keptSide)
  keep?: "email" | "sms";
}

// 답장 결제와 메일·문자 결제의 중복 후보. 답장에는 승인 시각이 없어 날짜만 같은 낮음뿐이다 (PRD 7.2). 자동 차감하지 않는다
// 조회할 때 계산한다. 답장 뒤에 들어온 메일·문자와도 비교되도록 따로 저장하지 않는다
export interface ReplyCandidate {
  // ReportEvent.id와 같은 음수 번호
  replyEventId: number;
  eventId: number;
  eventSource: "email" | "sms";
  amount: number;
  merchantNormalized: string;
}

export interface Bucket {
  count: number;
  amount: number;
}

export interface SpendingTotals {
  // 조정 전 합계: 확정 PAYMENT 전부
  gross: Bucket;
  // 일대일 높음 쌍에서 잠정으로 뺀 문자 쪽 금액
  adjustment: Bucket;
  // 잠정 소비 합계 = 조정 전 − 중복 조정
  provisional: Bucket;
  // 아래 둘은 잠정 소비 합계의 하위 항목이다. 카테고리별 합 + 미분류 = 잠정 소비 합계
  byCategory: { category: string; count: number; amount: number }[];
  uncategorized: Bucket;
  // 잠정 소비 합계 중 결제일을 몰라 주문일로 잠정 집계한 결제 (하위 항목, 추가 합산 아님)
  orderDated: Bucket;
}

const sum = (events: ReportEvent[]): Bucket => ({ count: events.length, amount: events.reduce((t, e) => t + (e.amount ?? 0), 0) });

// 중복 조정 대상(뺄 이벤트 ID)을 후보 테이블 전체로 한 번 정한다 (PRD 9.1)
// 날짜 범위 안에서만 보면 전체로는 다대다인 쌍이 일대일처럼 보여 잘못 빠질 수 있다. 일간·월간이 같은 결과를 쓴다
// 일대일 높음 쌍: 가능성 높음이고 두 이벤트가 다른 어떤 후보에도 없다. 양쪽 다 검증된 금액이므로 메일을 남기고 문자를 뺀다
// 예외 쌍(쿠팡 ↔ 쿠팡이츠)은 실제 사용처인 문자를 남기고 메일을 뺀다 (keep)
// touchedByReplies: 답장 결제와도 후보인 메일·문자 이벤트. 그 이벤트가 걸린 쌍은 일대일이 아니라 다대다다
export function planDuplicateAdjustment(candidates: ReportCandidate[], touchedByReplies: ReadonlySet<number> = new Set()): Map<number, number> {
  const appearances = new Map<number, number>();
  for (const id of touchedByReplies) appearances.set(id, 1);
  for (const c of candidates) {
    appearances.set(c.emailEventId, (appearances.get(c.emailEventId) ?? 0) + 1);
    appearances.set(c.smsEventId, (appearances.get(c.smsEventId) ?? 0) + 1);
  }
  // 뺄 이벤트 ID → 남기는 이벤트 ID
  const deducted = new Map<number, number>();
  for (const c of candidates) {
    if (c.likelihood !== "높음" || !c.bothCounted) continue;
    if (appearances.get(c.emailEventId) !== 1 || appearances.get(c.smsEventId) !== 1) continue;
    if (c.keep === "sms") deducted.set(c.emailEventId, c.smsEventId);
    else deducted.set(c.smsEventId, c.emailEventId);
  }
  return deducted;
}

export function isDeductedPair(c: Pick<ReportCandidate, "emailEventId" | "smsEventId">, deducted: ReadonlyMap<number, number>): boolean {
  return deducted.get(c.smsEventId) === c.emailEventId || deducted.get(c.emailEventId) === c.smsEventId;
}

// 잠정 제외된 결제에 붙이는 설명. 남긴 쪽은 항상 반대 출처다 (후보는 메일 ↔ 문자)
export function deductedNote(e: Pick<ReportEvent, "source">, keptId: number): string {
  return ` (${e.source === "email" ? "문자" : "메일"} #${keptId}와 같은 결제로 보고 잠정 제외)`;
}

export type CandidateKind = "일대일 높음" | "낮음" | "다대다";

export function candidateKind(candidate: ReportCandidate, all: ReportCandidate[], touchedByReplies: ReadonlySet<number> = new Set()): CandidateKind {
  const touches = (id: number) => all.filter((c) => c.emailEventId === id || c.smsEventId === id).length + (touchedByReplies.has(id) ? 1 : 0);
  if (touches(candidate.emailEventId) > 1 || touches(candidate.smsEventId) > 1) return "다대다";
  return candidate.likelihood === "높음" ? "일대일 높음" : "낮음";
}

// 확정 PAYMENT만 합계에 넣는다. 미분류도 금액이 검증됐으면 들어간다. TOP_UP·TRANSFER·REFUND·UNKNOWN·미확인 결제는 빠진다
export function summarizeSpending(events: ReportEvent[], deducted: ReadonlyMap<number, number>): SpendingTotals {
  const counted = events.filter((e) => e.eventType === "PAYMENT" && e.countsTowardTotal && e.amount !== null);
  const kept = counted.filter((e) => !deducted.has(e.id));
  const categories = new Map<string, ReportEvent[]>();
  for (const e of kept) if (e.category !== null) categories.set(e.category, [...(categories.get(e.category) ?? []), e]);
  return {
    gross: sum(counted),
    adjustment: sum(counted.filter((e) => deducted.has(e.id))),
    provisional: sum(kept),
    byCategory: [...categories]
      .map(([category, list]) => ({ category, ...sum(list) }))
      .sort((a, b) => b.amount - a.amount),
    uncategorized: sum(kept.filter((e) => e.category === null)),
    orderDated: sum(kept.filter((e) => e.paidDateBasis === "주문")),
  };
}

export interface DailyReport {
  date: string;
  monthStart: string;
  today: SpendingTotals;
  month: SpendingTotals;
  // 오늘 결제일인 확정 결제 (중복 조정으로 빠진 문자도 표시만 한다)
  payments: (ReportEvent & { deductedFor: number | null })[];
  unconfirmedPayments: ReportEvent[];
  topUps: ReportEvent[];
  unknowns: ReportEvent[];
  // 송금·환불. 합계 제외. 환불 상세 정산(소비에서 빼기)은 P2
  transfers: ReportEvent[];
  refunds: ReportEvent[];
  // 오늘 결제와 관련된 중복 후보. 사용자 확인 기능(Task 9·10) 전이라 모두 확인 필요다
  duplicates: (ReportCandidate & { kind: CandidateKind; deducted: boolean })[];
  // 오늘 결제와 관련된 답장 결제 ↔ 메일·문자 후보. 모두 낮음이라 양쪽 다 집계한다
  replyDuplicates: ReplyCandidate[];
  // 결제일을 모르는 확정 결제. 날짜를 정할 수 없어 일간·월간 합계에서 빼고 수신일 리포트에 따로 보여 준다
  undatedToday: ReportEvent[];
  undatedMonth: Bucket;
}

export interface DailyReportInput {
  date: string;
  // 이번 달 1일 ~ date 사이에 결제일이 있는 이벤트와, 그 사이에 받은 결제일 미확인 이벤트
  events: ReportEvent[];
  // 후보 테이블 전체
  candidates: ReportCandidate[];
  // 답장 결제 후보 전체
  replyCandidates?: ReplyCandidate[];
}

export function buildDailyReport({ date, events, candidates, replyCandidates = [] }: DailyReportInput): DailyReport {
  const monthStart = `${date.slice(0, 7)}-01`;
  const touchedByReplies = new Set(replyCandidates.map((c) => c.eventId));
  const deducted = planDuplicateAdjustment(candidates, touchedByReplies);
  const inMonth = events.filter((e) => e.paidDate !== null && e.paidDate >= monthStart && e.paidDate <= date);
  const today = inMonth.filter((e) => e.paidDate === date);
  const undated = events.filter((e) => e.paidDate === null && e.eventType === "PAYMENT" && e.countsTowardTotal && e.receivedDate >= monthStart && e.receivedDate <= date);
  const todayIds = new Set(today.map((e) => e.id));
  // 합계와 상관없는 확인 목록은 결제일이 없으면 받은 날 리포트에 보여 준다. 그러지 않으면 어느 리포트에도 안 나온다
  const listed = (type: EventType) => events.filter((e) => e.eventType === type && (e.paidDate ?? e.receivedDate) === date);
  return {
    date,
    monthStart,
    today: summarizeSpending(today, deducted),
    month: summarizeSpending(inMonth, deducted),
    payments: today
      .filter((e) => e.eventType === "PAYMENT" && e.countsTowardTotal)
      .map((e) => ({ ...e, deductedFor: deducted.get(e.id) ?? null })),
    unconfirmedPayments: listed("PAYMENT").filter((e) => !e.countsTowardTotal),
    topUps: listed("TOP_UP"),
    unknowns: listed("UNKNOWN"),
    transfers: listed("TRANSFER"),
    refunds: listed("REFUND"),
    duplicates: candidates
      .filter((c) => todayIds.has(c.emailEventId) || todayIds.has(c.smsEventId))
      .map((c) => ({ ...c, kind: candidateKind(c, candidates, touchedByReplies), deducted: isDeductedPair(c, deducted) })),
    replyDuplicates: replyCandidates.filter((c) => todayIds.has(c.replyEventId) || todayIds.has(c.eventId)),
    undatedToday: undated.filter((e) => e.receivedDate === date),
    undatedMonth: sum(undated),
  };
}

// 자동 리포트 재시도 (2026-12-08 사용자 결정). 보내지 않은 게 확실한 일시적 오류(unavailable)만 5분 간격으로 최대 3회
export const REPORT_RETRY = { maxRetries: 3, delayMinutes: 5 } as const;

export type DeliveryStatus = "sent" | "retry" | "failed" | "uncertain";

// 발송 결과를 상태로 바꾼다
// - 한 조각이라도 나갔으면 다시 보내면 중복이라 uncertain
// - unavailable(연결 전 실패)은 재시도가 남았으면 retry, 다 썼으면 failed
// - 설정·인증·채널·권한·길이 오류는 다시 해도 같으므로 failed (자동 재시도 없음)
// - 시간 초과·네트워크·알 수 없음은 전달됐을 수 있어 uncertain
export function deliveryStatus(sent: number, error: MessengerError | null, retriesLeft: number): DeliveryStatus {
  if (error === null) return "sent";
  if (sent > 0) return "uncertain";
  if (error === "unavailable") return retriesLeft > 0 ? "retry" : "failed";
  return isSafeToResend(error) ? "failed" : "uncertain";
}

// 한국 시간 기준 오늘 날짜(YYYY-MM-DD). toISOString()은 UTC라 KST 0~9시에 전날이 된다
export function kstDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

export const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
export function dateLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return `${m}월 ${d}일(${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
}
export const sourceLabel = (e: Pick<ReportEvent, "source">) => (e.source === "email" ? "메일" : e.source === "sms" ? "문자" : "답장");
// 답장 결제는 음수 번호라 R을 붙여 양수로 보여 준다
export const idOf = (e: Pick<ReportEvent, "id" | "source">) => (e.source === "reply" ? `#R${-e.id}` : `#${e.id}`);
export const merchantOf = (e: Pick<ReportEvent, "merchant">) => e.merchant ?? "가맹점 모름";
export function itemsOf(e: Pick<ReportEvent, "items">): string {
  if (e.items.length === 0) return "";
  return ` · ${e.items[0]}${e.items.length > 1 ? ` 외 ${e.items.length - 1}개` : ""}`;
}
// 미확인 금액은 사실처럼 보이지 않게 "AI 참고"를 붙인다
export const aiAmount = (e: Pick<ReportEvent, "llmAmount">) => (e.llmAmount !== null ? `AI 참고 ${won(e.llmAmount)}` : "금액 모름");

function totalsLines(t: SpendingTotals, needsReview: number | null): string[] {
  const lines = [
    `조정 전 합계 ${won(t.gross.amount)} (${t.gross.count}건)`,
    `중복 조정액 ${t.adjustment.amount > 0 ? "-" : ""}${won(t.adjustment.amount)} (${t.adjustment.count}건)`,
    `잠정 소비 합계 ${won(t.provisional.amount)} (${t.provisional.count}건)`,
  ];
  if (t.orderDated.count > 0) lines.push(`  그중 주문일 기준 잠정 ${won(t.orderDated.amount)} (${t.orderDated.count}건, 결제일 미확인)`);
  // PRD 9.1 네 번째 값. 사용자 확인 기능(Task 9·10) 전이라 관련 후보 전부다
  if (needsReview !== null) lines.push(`중복 확인 필요 ${needsReview}건`);
  return lines;
}

export function formatDailyReport(report: DailyReport, aiSummary: string | null): string {
  const r = report;
  const lines: string[] = [`[MoneyLog] ${dateLabel(r.date)} 소비 리포트`, ""];

  lines.push("■ 오늘 소비");
  if (r.payments.length === 0) lines.push("오늘 결제일로 기록된 확정 결제가 없어요.");
  else lines.push(...totalsLines(r.today, r.duplicates.length + r.replyDuplicates.length));
  lines.push("");

  if (aiSummary) lines.push("■ 요약 (AI)", aiSummary, "");

  if (r.payments.length > 0) {
    lines.push("■ 카테고리별 (잠정 소비 합계 기준)");
    for (const c of r.today.byCategory) lines.push(`- ${c.category} ${won(c.amount)} (${c.count}건)`);
    if (r.today.uncategorized.count > 0) lines.push(`- 미분류 ${won(r.today.uncategorized.amount)} (${r.today.uncategorized.count}건)`);
    lines.push("");

    lines.push("■ 결제 내역");
    for (const e of r.payments) {
      const ordered = e.paidDateBasis === "주문";
      const time = e.paidTime ? `${ordered ? "주문 " : ""}${e.paidTime} ` : "";
      const note =
        (ordered ? " (주문일 기준 잠정)" : "") + (e.deductedFor !== null ? deductedNote(e, e.deductedFor) : "");
      lines.push(`- ${time}${merchantOf(e)}${itemsOf(e)} ${won(e.amount!)} [${e.category ?? "미분류"}] ${sourceLabel(e)} ${idOf(e)}${note}`);
    }
    lines.push("");
  }

  lines.push(`■ 이번 달 누적 (${Number(r.monthStart.slice(5, 7))}/1 ~ ${Number(r.date.slice(5, 7))}/${Number(r.date.slice(8))})`);
  lines.push(...totalsLines(r.month, null));
  if (r.undatedMonth.count > 0) lines.push(`결제일 미확인 ${r.undatedMonth.count}건 ${won(r.undatedMonth.amount)}은 날짜를 몰라 누적에서 뺐어요`);
  lines.push("");

  const review: string[] = [];
  if (r.today.uncategorized.count > 0) {
    review.push(`미분류 결제 ${r.today.uncategorized.count}건 (이미 소비 합계에 포함, 카테고리만 미정)`);
    for (const e of r.payments.filter((p) => p.category === null && p.deductedFor === null)) review.push(`  · ${merchantOf(e)} ${won(e.amount!)} ${idOf(e)}`);
  }
  if (r.unconfirmedPayments.length > 0) {
    review.push(`금액 미확인 결제 ${r.unconfirmedPayments.length}건 (합계 제외)`);
    for (const e of r.unconfirmedPayments) review.push(`  · ${merchantOf(e)} ${aiAmount(e)} #${e.id}${e.reasons[0] ? ` - ${e.reasons[0]}` : ""}`);
  }
  if (r.topUps.length > 0) {
    review.push(`미확인 충전 ${r.topUps.length}건 (소비 아님, 합계 제외)`);
    for (const e of r.topUps) {
      const amount = e.amount !== null ? won(e.amount) : "금액 확인 필요";
      review.push(`  · 충전 #${e.id} ${merchantOf(e)} ${amount}${e.topUpQuestion ? ` (사용처 질문 ${e.topUpQuestion})` : ""}`);
    }
  }
  if (r.unknowns.length > 0) {
    review.push(`판별 불가(UNKNOWN) ${r.unknowns.length}건 (합계 제외)`);
    for (const e of r.unknowns) review.push(`  · ${merchantOf(e)} ${aiAmount(e)} #${e.id}${relatedEmailNote(e.relatedEmails ?? [])}`);
  }
  if (r.duplicates.length > 0) {
    review.push(`메일·문자 중복 의심 ${r.duplicates.length}건`);
    for (const c of r.duplicates) {
      const how = c.deducted ? "잠정 한 번만 집계" : "양쪽 모두 집계";
      const basis = c.dateOnly ? ", 날짜만 같음" : "";
      const keep = c.deducted ? `, ${c.keep === "sms" ? "문자" : "메일"} 기준` : "";
      review.push(`  · ${c.merchantNormalized} ${won(c.amount)} 메일 #${c.emailEventId} ↔ 문자 #${c.smsEventId} (${c.kind}${basis}, ${how}${keep})`);
    }
  }
  if (r.replyDuplicates.length > 0) {
    review.push(`답장·메일/문자 중복 의심 ${r.replyDuplicates.length}건`);
    for (const c of r.replyDuplicates) {
      const other = c.eventSource === "email" ? "메일" : "문자";
      review.push(`  · ${c.merchantNormalized} ${won(c.amount)} 답장 ${idOf({ id: c.replyEventId, source: "reply" })} ↔ ${other} #${c.eventId} (낮음, 날짜만 같음, 양쪽 모두 집계)`);
    }
  }
  if (r.undatedToday.length > 0) {
    review.push(`결제일 미확인 결제 ${r.undatedToday.length}건 (오늘 수신, 날짜를 몰라 합계 제외)`);
    for (const e of r.undatedToday) review.push(`  · ${merchantOf(e)} ${won(e.amount!)} ${sourceLabel(e)} ${idOf(e)}`);
  }
  if (r.transfers.length + r.refunds.length > 0) {
    review.push(`송금 ${r.transfers.length}건, 취소·환불 ${r.refunds.length}건 (합계 제외. 환불을 소비에서 빼는 정산은 아직 지원 안 함)`);
  }
  lines.push(`■ 확인 필요${review.length === 0 ? " 없음" : ""}`, ...review);

  return lines.join("\n").trimEnd();
}

// 메신저 한 건 길이 제한에 맞춰 줄 단위로 나눈다. 한 줄이 너무 길면 그 줄만 자른다
export function splitMessage(text: string, maxLength: number): string[] {
  const marker = (i: number) => `(이어서 ${i})\n`;
  const budget = maxLength - marker(99).length;
  const chunks: string[] = [];
  let current = "";
  for (let line of text.split("\n")) {
    while (line.length > budget) {
      if (current) chunks.push(current);
      current = "";
      chunks.push(line.slice(0, budget));
      line = line.slice(budget);
    }
    const next = current ? `${current}\n${line}` : line;
    if (next.length > budget) {
      chunks.push(current);
      current = line;
    } else current = next;
  }
  if (current) chunks.push(current);
  return chunks.map((c, i) => (i === 0 ? c : `${marker(i + 1)}${c}`));
}

// AI 요약 프롬프트. 계산이 끝난 사실만 넘기고, 숫자는 쓰지 말라고 한다
export const REPORT_SUMMARY_SYSTEM_PROMPT = `너는 가계부 리포트에 붙일 짧은 한국어 요약을 쓴다.
- 주어진 사실만 쓴다. 계산하거나 추측하지 않는다.
- 금액, 건수, 날짜 등 숫자는 절대 쓰지 않는다. 숫자는 리포트 본문에 이미 있다.
- 두 문장 이내, 존댓말로 쓴다. 어떤 카테고리에 많이 썼는지, 확인할 내역이 있는지 정도만 말한다.`;

// 숫자를 아예 넘기지 않는다. 숫자를 주면 모델이 그대로 옮겨 적거나 다시 계산한다 (qwen3.5:9b 실측)
export function buildReportSummaryPrompt(report: DailyReport): string {
  const t = report.today;
  const review = [
    [report.unconfirmedPayments.length, "금액 미확인 결제"],
    [report.topUps.length, "사용처를 모르는 충전"],
    [report.unknowns.length, "결제인지 알 수 없는 출금"],
    [report.duplicates.length + report.replyDuplicates.length, "메일·문자 중복 의심"],
    [report.undatedToday.length, "결제일을 모르는 결제"],
  ] as const;
  const facts = [
    `카테고리(많이 쓴 순): ${t.byCategory.map((c) => c.category).join(", ") || "없음"}`,
    `카테고리가 정해지지 않은 결제: ${t.uncategorized.count > 0 ? "있음" : "없음"}`,
    `확인이 필요한 내역: ${review.filter(([n]) => n > 0).map(([, label]) => label).join(", ") || "없음"}`,
  ];
  return `아래 사실로 요약을 써라.\n${facts.join("\n")}`;
}

// AI가 금액을 새로 만들거나 바꾸지 못하게, 숫자가 들어간 요약은 버린다
export function acceptAiSummary(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? "";
  if (trimmed === "" || trimmed.length > 300 || /[0-9０-９]/.test(trimmed)) return null;
  return trimmed;
}
