import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, Messenger } from "../core/messenger.ts";
import {
  QUERY_ERROR_MESSAGE,
  QUERY_LIMITS,
  TOPUP_HINT,
  formatCollectionStatus,
  formatRecentInputs,
  formatReviewAnswer,
  formatSpendingAnswer,
  matchQueryRule,
  mentionsAmount,
  queryAiFailedMessage,
  queryHelpMessage,
  queryIntentName,
  resolveLlmQuery,
  reviewPeriod,
  summarizePeriod,
  type LlmQuery,
  type SpendingData,
  type SpendingQuery,
} from "../core/query.ts";
import { isAcceptedMessage, type ReplyAccess } from "../core/reply.ts";
import { kstDate, splitMessage } from "../core/report.ts";
import { sendReport } from "./dailyReport.ts";
import {
  claimQuery,
  findTopUpByMessage,
  finishQuery,
  getCollectionStats,
  getGmailSyncStatus,
  listRecentInputs,
  listReplyCandidates,
  listReportCandidates,
  listReportEvents,
  type QueryStatus,
} from "./db/repository.ts";
import { handleReply, type ReplyHandlerOptions, type ReplyResult } from "./topupReplies.ts";

export type QueryInterpreter = (text: string) => Promise<{ ok: true; data: LlmQuery } | { ok: false; error: string }>;

export interface QueryHandlerOptions {
  access: ReplyAccess;
  // 규칙으로 해석하지 못한 질문만 부른다 (Ollama: interpretQueryWithOllama)
  interpret: QueryInterpreter;
  messenger: Messenger;
  // 수집 상태 조회에 보여 줄 이 서버의 자동 Gmail 수집 설정
  gmailSync: { enabled: boolean; cron: string | null };
  maxLength: number;
  // 질문 본문·금액·가맹점은 남기지 않는다. 메시지 번호, 해석 방법, 의도, 상태만
  log?: (line: string) => void;
  now?: () => Date;
}

export type QueryResult = "ignored" | "duplicate" | Exclude<QueryStatus, "processing">;

// 조회에 필요한 데이터를 리포트와 같은 함수로 읽는다. 후보는 일대일 판단 때문에 전체를 읽는다 (PRD 9.1)
function spendingData(db: DatabaseSync, from: string, to: string): SpendingData {
  return { events: listReportEvents(db, from, to), candidates: listReportCandidates(db), replyCandidates: listReplyCandidates(db) };
}

// 해석된 조회 하나에 답할 글을 만든다. DB는 읽기만 한다
export function answerQuery(db: DatabaseSync, query: SpendingQuery, { now, gmailSync }: { now: Date; gmailSync: QueryHandlerOptions["gmailSync"] }): string {
  switch (query.kind) {
    case "total":
    case "list":
      return formatSpendingAnswer(query, summarizePeriod(query.period, spendingData(db, query.period.from, query.period.to), query));
    case "review":
      return formatReviewAnswer(query.period, reviewPeriod(query.period, spendingData(db, query.period.from, query.period.to)));
    case "recent_inputs":
      return formatRecentInputs(listRecentInputs(db, QUERY_LIMITS.recentInputs), getCollectionStats(db));
    case "collection_status":
      return formatCollectionStatus({ now: now.toISOString(), gmail: getGmailSyncStatus(db), gmailSync, stats: getCollectionStats(db) });
    case "help":
      return queryHelpMessage(query.reasons, query.requested);
  }
}

// 디스코드 조회 메시지 하나를 처리한다 (Task 16)
// 순서: 허용 확인 → 메시지 번호로 선점(본문 저장 안 함) → 규칙 해석 → 안 되면 Ollama 해석 → 코드로 조회·계산 → 답 보내기
// 결제·충전·분류 요청·리포트 발송 기록은 만들거나 바꾸지 않는다
export async function handleQuery(db: DatabaseSync, message: IncomingMessage, options: QueryHandlerOptions): Promise<QueryResult> {
  const { access, interpret, messenger, gmailSync, maxLength, log = console.log, now = () => new Date() } = options;
  if (!isAcceptedMessage(message, access)) return "ignored";
  if (!claimQuery(db, message)) {
    log(`조회 ${message.id} 이미 받은 메시지라 건너뜀`);
    return "duplicate";
  }

  // 오늘은 질문을 받은 시각의 한국 날짜다 (서버 시계가 아님)
  const today = kstDate(new Date(message.receivedAt));
  let method: "rule" | "ai" | null = null;
  let query = matchQueryRule(message.text, today);
  if (query) method = "rule";
  else if (message.text.trim() === "") query = { kind: "help", reasons: [] };
  else {
    method = "ai";
    let interpreted: Awaited<ReturnType<QueryInterpreter>>;
    try {
      interpreted = await interpret(message.text);
    } catch (error) {
      interpreted = { ok: false, error: (error as Error).name || "exception" };
    }
    if (!interpreted.ok) return finish("ai_failed", null, queryAiFailedMessage(), interpreted.error);
    query = resolveLlmQuery(message.text, today, interpreted.data);
  }

  let text: string;
  try {
    text = answerQuery(db, query, { now: now(), gmailSync });
  } catch (error) {
    return finish("error", queryIntentName(query), QUERY_ERROR_MESSAGE, (error as Error).name || "exception");
  }
  return finish(query.kind === "help" && !query.requested ? "not_understood" : "answered", queryIntentName(query), text, null);

  async function finish(status: Exclude<QueryStatus, "processing">, intent: string | null, reply: string, error: string | null): Promise<QueryResult> {
    // 조회 결과는 저장할 것이 없어 보내기 전에 상태를 닫는다. 보내기 실패는 오류 종류만 덧붙인다
    finishQuery(db, message.id, { status, method, intent, error });
    const text = mentionsAmount(message.text) && !reply.includes(TOPUP_HINT) ? `${reply}\n${TOPUP_HINT}` : reply;
    const sent = await sendReport(messenger, splitMessage(text, maxLength));
    const sendError = sent.error ? `send_${sent.error}` : null;
    if (sendError) finishQuery(db, message.id, { status, method, intent, error: [error, sendError].filter(Boolean).join(" ") });
    log(`조회 ${message.id} ${method ?? "-"} ${intent ?? "-"} ${status}${error ? ` ${error}` : ""}${sendError ? ` ${sendError}` : ""}`);
    return status;
  }
}

// 디스코드 메시지 하나를 충전 답장과 조회로 나눈다
// 충전 질문(또는 그 결과 안내)에 단 답장이면 지금처럼 충전 답장 처리, 그 밖의 메시지는 조회 처리
// 조회가 꺼져 있으면(query null) 모든 메시지가 예전처럼 충전 답장 처리로 간다 (모르는 답장은 unlinked 안내)
export async function routeIncomingMessage(
  db: DatabaseSync,
  message: IncomingMessage,
  { reply, query }: { reply: ReplyHandlerOptions; query: QueryHandlerOptions | null },
): Promise<ReplyResult | QueryResult> {
  if (query && isAcceptedMessage(message, query.access)) {
    // 충전 답장 원본(reply_messages)을 만들기 전에 나눈다. 조회 본문이 답장 원본으로 저장되지 않게
    const topUpId = message.replyToId ? findTopUpByMessage(db, message.replyToId) : null;
    if (topUpId === null) return handleQuery(db, message, query);
  }
  return handleReply(db, message, reply);
}
