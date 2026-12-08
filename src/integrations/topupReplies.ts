import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, Messenger } from "../core/messenger.ts";
import {
  aiFailedMessage,
  decideReply,
  isAcceptedMessage,
  laterMessage,
  needsInfoMessage,
  recordedMessage,
  saveFailedMessage,
  topUpOnlyMessage,
  UNLINKED_MESSAGE,
  type LlmReply,
  type ReplyAccess,
} from "../core/reply.ts";
import {
  claimReply,
  findTopUpByMessage,
  finishReply,
  listReplyCandidates,
  recordTopUpMessage,
  saveReplyPayments,
  type ReplyStatus,
} from "./db/repository.ts";
import { askCategory } from "./categoryButtons.ts";

export type ReplyInterpreter = (text: string) => Promise<{ ok: true; data: LlmReply } | { ok: false; error: string }>;

export interface ReplyHandlerOptions {
  access: ReplyAccess;
  interpret: ReplyInterpreter;
  // 결과 안내는 공통 메신저로 보낸다. 받는 쪽(디스코드 수신)은 처리 내용을 모른다
  messenger: Messenger;
  // 답장 본문·금액·가맹점은 남기지 않는다. 메시지 번호, 충전 번호, 상태만
  log?: (line: string) => void;
  // true면 카테고리 없이 저장된 답장 결제에 카테고리 선택 버튼을 보낸다 (Task 10)
  askCategories?: boolean;
}

export type ReplyResult = "ignored" | "duplicate" | Exclude<ReplyStatus, "processing">;

// 충전 질문에 대한 사용자 답장 하나를 처리한다 (Task 9)
// 순서: 허용 확인 → 원본 저장(메시지 번호로 선점) → 질문 연결 → AI 해석 → 코드 검증 → 한 트랜잭션 저장 → 저장이 끝난 뒤 결과 안내
export async function handleReply(db: DatabaseSync, message: IncomingMessage, { access, interpret, messenger, log = console.log, askCategories = false }: ReplyHandlerOptions): Promise<ReplyResult> {
  if (!isAcceptedMessage(message, access)) return "ignored";

  const topUpId = message.replyToId ? findTopUpByMessage(db, message.replyToId) : null;
  if (!claimReply(db, message, topUpId)) {
    log(`답장 ${message.id} 이미 받은 메시지라 건너뜀`);
    return "duplicate";
  }

  // 결과 안내도 같은 충전에 묶어 두면, 사용자가 안내 메시지에 답장해도 같은 충전으로 이어진다
  const respond = async (text: string): Promise<void> => {
    try {
      const outcome = await messenger.send(text);
      if (outcome.ok && outcome.messageId && topUpId !== null) recordTopUpMessage(db, outcome.messageId, topUpId, "response");
      if (!outcome.ok) log(`답장 ${message.id} 결과 안내 실패 ${outcome.error}`);
    } catch (error) {
      log(`답장 ${message.id} 결과 안내 오류 ${(error as Error).name}`);
    }
  };
  const finish = async (status: Exclude<ReplyStatus, "processing" | "recorded">, text: string, error: string | null = null): Promise<ReplyResult> => {
    finishReply(db, message.id, status, error);
    log(`답장 ${message.id} 충전 #${topUpId ?? "-"} ${status}${error ? ` ${error}` : ""}`);
    await respond(text);
    return status;
  };

  // 어느 질문에 대한 답인지 모르면 아무 충전에도 붙이지 않는다
  if (topUpId === null) return finish("unlinked", UNLINKED_MESSAGE);
  if (message.text.trim() === "") return finish("needs_info", needsInfoMessage(topUpId, ["글로 된 답장이 없어요"]));

  let interpreted: Awaited<ReturnType<ReplyInterpreter>>;
  try {
    interpreted = await interpret(message.text);
  } catch (error) {
    interpreted = { ok: false, error: (error as Error).name || "exception" };
  }
  if (!interpreted.ok) return finish("ai_failed", aiFailedMessage(topUpId), interpreted.error);

  const decision = decideReply(message.text, message.receivedAt, interpreted.data);
  if (decision.kind === "topup_only") return finish("topup_only", topUpOnlyMessage(topUpId));
  if (decision.kind === "later") return finish("later", laterMessage(topUpId));
  if (decision.kind === "needs_info") return finish("needs_info", needsInfoMessage(topUpId, decision.reasons));

  let ids: number[];
  try {
    ids = saveReplyPayments(db, message.id, topUpId, decision.payments);
  } catch (error) {
    // 트랜잭션이 되돌려져 결제·연결은 하나도 남지 않았다. 기록 완료라고 말하지 않는다
    return finish("save_failed", saveFailedMessage(topUpId), (error as Error).name || "exception");
  }
  log(`답장 ${message.id} 충전 #${topUpId} recorded 결제 ${ids.length}건`);
  const duplicates = listReplyCandidates(db).filter((c) => ids.includes(-c.replyEventId)).length;
  await respond(recordedMessage(topUpId, decision.payments, duplicates));
  if (askCategories) {
    // 결제는 이미 저장됐다. 요청 실패가 답장 처리 결과를 바꾸지 않는다
    for (const id of ids.filter((_, i) => decision.payments[i]!.category === null)) {
      try {
        await askCategory(db, messenger, { kind: "reply", id }, { log });
      } catch (error) {
        log(`분류 요청 #R${id} 오류 ${(error as Error).name}`);
      }
    }
  }
  return "recorded";
}
