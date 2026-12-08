import type { DatabaseSync } from "node:sqlite";
import type { Messenger, MessengerError, SendOutcome } from "../core/messenger.ts";
import {
  acceptAiSummary,
  buildDailyReport,
  buildReportSummaryPrompt,
  deliveryStatus,
  formatDailyReport,
  REPORT_RETRY,
  REPORT_SUMMARY_SYSTEM_PROMPT,
  splitMessage,
  type DailyReport,
  type DeliveryStatus,
} from "../core/report.ts";
import { claimReportDelivery, finishReportDelivery, getReportDelivery, listReplyCandidates, listReportCandidates, listReportEvents } from "./db/repository.ts";

// 요약 문장을 쓰는 AI. 실패해도 throw하지 않고 오류 종류를 돌려준다 (Ollama: generateText)
export type Summarizer = (system: string, user: string) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;

export interface PreparedReport {
  report: DailyReport;
  chunks: string[];
  // ok: 요약 붙임, skipped: AI 안 씀 또는 오늘 결제 없음, rejected: 숫자가 들어가 버림, 그 밖: AI 오류 종류
  ai: string;
}

// DB 조회(SQL) → 집계(core) → AI 요약(선택) → 메신저 길이에 맞춰 나누기. 보내지는 않는다
export async function prepareDailyReport(
  db: DatabaseSync,
  { date, summarize, maxLength }: { date: string; summarize: Summarizer | null; maxLength: number },
): Promise<PreparedReport> {
  const report = buildDailyReport({
    date,
    events: listReportEvents(db, `${date.slice(0, 7)}-01`, date),
    candidates: listReportCandidates(db),
    replyCandidates: listReplyCandidates(db),
  });

  let summary: string | null = null;
  let ai = "skipped";
  if (summarize && report.payments.length > 0) {
    try {
      const result = await summarize(REPORT_SUMMARY_SYSTEM_PROMPT, buildReportSummaryPrompt(report));
      if (result.ok) {
        summary = acceptAiSummary(result.text);
        ai = summary ? "ok" : "rejected";
      } else ai = result.error;
    } catch (error) {
      // 요약은 덤이다. 어떤 오류가 나도 기본 리포트는 나가야 한다
      ai = (error as Error).name || "exception";
    }
  }
  return { report, chunks: splitMessage(formatDailyReport(report, summary), maxLength), ai };
}

// 나눈 메시지를 순서대로 보낸다. 하나라도 실패하면 거기서 멈춘다
// 자동 재시도는 하지 않는다. 시간 초과는 실제로 전달됐을 수 있어 다시 보내면 중복이 된다 (PRD 10장)
export async function sendReport(messenger: Messenger, chunks: string[]): Promise<{ sent: number; error: MessengerError | null }> {
  let sent = 0;
  for (const chunk of chunks) {
    // Messenger는 throw하지 않기로 했지만, 던지면 전달 여부를 모르는 unknown으로 본다
    const outcome = await messenger.send(chunk).catch((): SendOutcome => ({ ok: false, error: "unknown" }));
    if (!outcome.ok) return { sent, error: outcome.error };
    sent += 1;
  }
  return { sent, error: null };
}

export type DeliveryResult = DeliveryStatus | "skipped";

// 정기(자동) 리포트 (Task 11). 같은 날짜는 한 번만 보내고, 결과를 report_deliveries에 남겨 재시작 뒤에도 기억한다
// retryOnly: 재시도 작업(1분마다)용. 오늘 날짜가 retry이고 재시도 시각이 됐을 때만 보낸다. 행이 없으면 보내지 않는다(22시 전 발송 방지)
// 상태 규칙은 core의 deliveryStatus. 연결 전 일시적 실패만 5분 뒤 재시도(최대 3회), 나머지 실패는 자동으로 다시 보내지 않는다
export async function deliverDailyReport(
  db: DatabaseSync,
  messenger: Messenger,
  {
    date,
    summarize,
    maxLength,
    retryOnly = false,
    now = () => new Date(),
    log = console.log,
  }: { date: string; summarize: Summarizer | null; maxLength: number; retryOnly?: boolean; now?: () => Date; log?: (line: string) => void },
): Promise<DeliveryResult> {
  const before = getReportDelivery(db, date);
  const due = before?.status === "retry" && before.nextRetryAt !== null && before.nextRetryAt <= now().toISOString();
  // 보낼 차례가 아니면 AI 요약(수 초)을 만들지 않고 바로 끝낸다. 최종 판단은 아래 선점(claim)이 한다
  if (retryOnly ? !due : before && !due) {
    if (!retryOnly) log(`${date} 자동 리포트 건너뜀: 이미 ${before!.status}`);
    return "skipped";
  }
  const prepared = await prepareDailyReport(db, { date, summarize, maxLength });
  if (!claimReportDelivery(db, date, now())) {
    log(`${date} 자동 리포트 건너뜀: 다른 실행이 먼저 보냄`);
    return "skipped";
  }
  const attempts = (before?.attempts ?? 0) + 1;
  const { sent, error } = await sendReport(messenger, prepared.chunks);
  const status = deliveryStatus(sent, error, REPORT_RETRY.maxRetries - (attempts - 1));
  const nextRetryAt = status === "retry" ? new Date(now().getTime() + REPORT_RETRY.delayMinutes * 60_000).toISOString() : null;
  finishReportDelivery(db, date, { status, chunksSent: sent, error, nextRetryAt });
  const retry = nextRetryAt ? `, 재시도 ${attempts}/${REPORT_RETRY.maxRetries} 예정` : "";
  log(`${date} 자동 리포트 ${status} (발송 ${attempts}회째): 메시지 ${sent}/${prepared.chunks.length}개, AI 요약 ${prepared.ai}${error ? `, 오류 ${error}` : ""}${retry}`);
  return status;
}
