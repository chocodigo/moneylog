import type { DatabaseSync } from "node:sqlite";
import {
  alreadyChosenText,
  buildCategoryMessage,
  INVALID_BUTTON_TEXT,
  isAllowedClick,
  NOT_ALLOWED_TEXT,
  NOT_FOUND_TEXT,
  parseButtonId,
  SAVE_FAILED_TEXT,
  targetLabel,
  type ButtonAccess,
} from "../core/classification.ts";
import type { ButtonClick, ButtonResponder, Messenger } from "../core/messenger.ts";
import { isSafeToResend } from "../core/topup.ts";
import {
  claimCategoryRequest,
  createMissingCategoryRequests,
  ensureCategoryRequest,
  finishCategoryRequest,
  getCategoryRequest,
  getCategoryTarget,
  listSendableCategoryRequests,
  saveUserChoice,
  type CategoryRequestStatus,
  type CategoryTargetRef,
} from "./db/repository.ts";

export interface CategoryAskOptions {
  // 전달 여부를 모르는 요청도 다시 보낸다. 중복으로 갈 수 있어 수동 명령에서만 쓴다
  includeUncertain?: boolean;
  // 금액·가맹점은 남기지 않는다. 결제 번호와 상태만
  log?: (line: string) => void;
}

// 미분류 결제 하나에 분류 요청(버튼 메시지)을 보낸다. 충전 질문(askTopUpQuestion)과 같은 선점 → 전송 → 상태 기록
// 결제당 한 번만 보낸다. 실패는 throw하지 않고 상태로 남기고, 결제 데이터는 그대로다
export async function askCategory(
  db: DatabaseSync,
  messenger: Messenger,
  target: CategoryTargetRef,
  { includeUncertain = false, log = console.log }: CategoryAskOptions = {},
): Promise<CategoryRequestStatus | "skipped"> {
  if (!messenger.sendWithButtons) return "skipped";
  ensureCategoryRequest(db, target);
  const info = getCategoryTarget(db, target);
  if (!info || !claimCategoryRequest(db, target, { includeUncertain })) return "skipped";
  const { text, rows } = buildCategoryMessage(info);
  const outcome = await messenger.sendWithButtons(text, rows);
  const status = outcome.ok ? "sent" : isSafeToResend(outcome.error) ? "failed" : "uncertain";
  finishCategoryRequest(db, target, { status, error: outcome.ok ? null : outcome.error, messageId: outcome.ok ? (outcome.messageId ?? null) : null });
  log(`분류 요청 ${targetLabel(info)} ${status}${outcome.ok ? "" : ` ${outcome.error}`}`);
  return status;
}

// 아직 못 보낸 요청을 보낸다. createMissing: 기능 이전에 저장된 미분류 결제까지 요청을 만든다(수동 명령 --all)
export async function askPendingCategoryRequests(
  db: DatabaseSync,
  messenger: Messenger,
  options: CategoryAskOptions & { createMissing?: boolean } = {},
): Promise<Record<CategoryRequestStatus | "skipped", number>> {
  if (options.createMissing) createMissingCategoryRequests(db);
  const counts = { pending: 0, sending: 0, sent: 0, failed: 0, uncertain: 0, skipped: 0 };
  for (const target of listSendableCategoryRequests(db, options)) counts[await askCategory(db, messenger, target, options)] += 1;
  return counts;
}

export type ButtonResult = "rejected" | "invalid" | "not_found" | "saved" | "already" | "save_failed";

// 버튼 클릭 하나를 처리한다. Ollama는 부르지 않는다
// 순서: 사용자·채널 확인 → 버튼 값 확인 → defer(3초 제한) → DB 저장(처음 값만) → 저장이 끝난 뒤 메시지 고침
export async function handleCategoryButton(
  db: DatabaseSync,
  click: ButtonClick,
  { access, respond, log = console.log }: { access: ButtonAccess; respond: ButtonResponder; log?: (line: string) => void },
): Promise<ButtonResult> {
  if (!isAllowedClick(click, access)) {
    log(`분류 버튼 거절: 허용하지 않은 사용자·채널 (클릭 ${click.interactionId})`);
    await respond.reject(NOT_ALLOWED_TEXT);
    return "rejected";
  }
  const choice = parseButtonId(click.buttonId);
  if (!choice) {
    log(`분류 버튼 거절: 알 수 없는 버튼 (클릭 ${click.interactionId})`);
    await respond.reject(INVALID_BUTTON_TEXT);
    return "invalid";
  }
  const target = { kind: choice.kind, id: choice.targetId };
  // 요청 메시지 번호를 알면 그 메시지의 버튼만 받는다. 다른 메시지에 같은 모양 버튼이 있어도 엉뚱한 결제를 바꾸지 않는다
  const request = getCategoryRequest(db, target);
  if (request?.messageId && request.messageId !== click.messageId) {
    log(`분류 버튼 거절: 요청 메시지가 아님 ${targetLabel(target)}`);
    await respond.reject(INVALID_BUTTON_TEXT);
    return "invalid";
  }

  await respond.defer();
  let result: ReturnType<typeof saveUserChoice>;
  try {
    result = saveUserChoice(db, choice, click.userId);
  } catch (error) {
    // 트랜잭션이 되돌려졌다. 버튼은 그대로 두어 다시 누를 수 있게 한다
    log(`분류 버튼 저장 실패 ${targetLabel(target)} ${(error as Error).name}`);
    await respond.notice(SAVE_FAILED_TEXT);
    return "save_failed";
  }
  if (result.status === "not_found") {
    log(`분류 버튼 대상 없음 ${targetLabel(target)}`);
    await respond.notice(NOT_FOUND_TEXT);
    return "not_found";
  }
  // 저장한 경우와 이미 저장돼 있던 경우 모두 DB 상태로 메시지를 다시 그린다. 고른 줄의 버튼은 사라진다
  const info = getCategoryTarget(db, target);
  if (info) {
    const { text, rows } = buildCategoryMessage(info);
    await respond.update(text, rows);
  }
  if (result.status === "already") {
    log(`분류 버튼 ${targetLabel(target)} ${choice.field} 이미 저장됨`);
    await respond.notice(alreadyChosenText(choice.field, result.current));
    return "already";
  }
  log(`분류 버튼 ${targetLabel(target)} ${choice.field} 저장`);
  return "saved";
}
