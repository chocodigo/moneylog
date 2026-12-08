import type { DatabaseSync } from "node:sqlite";
import type { Messenger } from "../core/messenger.ts";
import { buildTopUpQuestion, isSafeToResend } from "../core/topup.ts";
import {
  claimTopUpQuestion,
  finishTopUpQuestion,
  getTopUpQuestionTarget,
  listSendableTopUpQuestions,
  recordTopUpMessage,
  type TopUpQuestionStatus,
} from "./db/repository.ts";

export interface AskOptions {
  // 전달 여부를 모르는 질문도 다시 보낸다. 중복으로 갈 수 있어 수동 명령(pnpm topup:ask --resend-uncertain)에서만 쓴다
  includeUncertain?: boolean;
  // 금액·가맹점은 남기지 않는다. 이벤트 번호와 상태만
  log?: (line: string) => void;
}

// 충전 질문 하나를 보낸다. 선점(sending)에 실패하면 이미 보냈거나 다른 쪽이 보내는 중이라 보내지 않는다
// 보내기 실패는 throw하지 않고 상태로 남긴다. 충전 이벤트와 원본은 이 결과와 상관없이 그대로다
export async function askTopUpQuestion(
  db: DatabaseSync,
  messenger: Messenger,
  eventId: number,
  { includeUncertain = false, log = console.log }: AskOptions = {},
): Promise<TopUpQuestionStatus | "skipped"> {
  const target = getTopUpQuestionTarget(db, eventId);
  if (!target || !claimTopUpQuestion(db, eventId, { includeUncertain })) return "skipped";
  const outcome = await messenger.send(buildTopUpQuestion(target));
  const status = outcome.ok ? "sent" : isSafeToResend(outcome.error) ? "failed" : "uncertain";
  finishTopUpQuestion(db, eventId, status, outcome.ok ? null : outcome.error);
  // 사용자가 이 질문에 답장하면 메시지 번호로 충전을 찾는다 (Task 9). 번호를 주지 않는 메신저면 답장을 연결할 수 없다
  if (outcome.ok && outcome.messageId) recordTopUpMessage(db, outcome.messageId, eventId, "question");
  log(`충전 질문 #${eventId} ${status}${outcome.ok ? "" : ` ${outcome.error}`}`);
  return status;
}

// 아직 못 보낸 질문(pending, 보내지 않은 게 확실한 failed)을 보낸다. 서버 시작 때와 수동 명령에서 부른다
export async function askPendingTopUpQuestions(db: DatabaseSync, messenger: Messenger, options: AskOptions = {}): Promise<Record<TopUpQuestionStatus | "skipped", number>> {
  const counts = { pending: 0, sending: 0, sent: 0, failed: 0, uncertain: 0, skipped: 0 };
  for (const id of listSendableTopUpQuestions(db, options)) counts[await askTopUpQuestion(db, messenger, id, options)] += 1;
  return counts;
}
