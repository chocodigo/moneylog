import type { DatabaseSync } from "node:sqlite";
import type { Messenger, MessengerError } from "../core/messenger.ts";
import {
  acceptAiSummary,
  buildDailyReport,
  buildReportSummaryPrompt,
  formatDailyReport,
  REPORT_SUMMARY_SYSTEM_PROMPT,
  splitMessage,
  type DailyReport,
} from "../core/report.ts";
import { listReportCandidates, listReportEvents } from "./db/repository.ts";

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
    const outcome = await messenger.send(chunk);
    if (!outcome.ok) return { sent, error: outcome.error };
    sent += 1;
  }
  return { sent, error: null };
}
