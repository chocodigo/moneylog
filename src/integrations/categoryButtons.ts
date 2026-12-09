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
import { transaction } from "./db/database.ts";
import {
  claimCategoryRequest,
  decideEventQuestion,
  ensureCategoryRequest,
  finishCategoryRequest,
  getCategoryRequest,
  getCategoryTarget,
  listMissingCategoryTargets,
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
  // 이메일 우선 유예(Task 17)가 끝났는지 볼 시각. 테스트에서 시계를 바꾼다
  now?: () => Date;
}

// 미분류 결제 하나에 분류 요청(버튼 메시지)을 보낸다. 충전 질문(askTopUpQuestion)과 같은 선점 → 전송 → 상태 기록
// 결제당 한 번만 보낸다. 실패는 throw하지 않고 상태로 남기고, 결제 데이터는 그대로다
// 메일·문자 결제는 같은 결제로 보이는 쌍에 한 번만 묻는다(Task 17): 짝에게 이미 물었거나 분류가 끝났으면 보내지 않고,
// 남기는 쪽이 짝이면 짝에게 보낸다. 고르기와 선점을 한 트랜잭션으로 해서 서버와 수동 명령이 겹쳐도 쌍에 하나만 나간다
export async function askCategory(
  db: DatabaseSync,
  messenger: Messenger,
  target: CategoryTargetRef,
  { includeUncertain = false, log = console.log, now = () => new Date() }: CategoryAskOptions = {},
): Promise<CategoryRequestStatus | "skipped"> {
  if (!messenger.sendWithButtons) return "skipped";
  const claimed = transaction(db, () => {
    let chosen = target;
    if (target.kind === "event") {
      const decision = decideEventQuestion(db, target.id, now());
      if (!decision) return null;
      if ("skip" in decision) {
        log(`분류 요청 ${targetLabel(target)} 보내지 않음: ${decision.skip}`);
        return null;
      }
      chosen = { kind: "event", id: decision.ask };
      if (chosen.id !== target.id) log(`분류 요청 ${targetLabel(target)} → 같은 결제로 보이는 ${targetLabel(chosen)}에 묻기`);
    }
    // 고른 쪽에만 요청 행을 만든다. 묻지 않은 쪽에는 행이 없어 서버를 다시 켜도 다시 보내지 않는다
    ensureCategoryRequest(db, chosen);
    const info = getCategoryTarget(db, chosen);
    return info && claimCategoryRequest(db, chosen, { includeUncertain }) ? { ref: chosen, info } : null;
  });
  if (!claimed) return "skipped";
  const { ref, info } = claimed;
  const { text, rows } = buildCategoryMessage(info);
  const outcome = await messenger.sendWithButtons(text, rows);
  const status = outcome.ok ? "sent" : isSafeToResend(outcome.error) ? "failed" : "uncertain";
  finishCategoryRequest(db, ref, { status, error: outcome.ok ? null : outcome.error, messageId: outcome.ok ? (outcome.messageId ?? null) : null });
  log(`분류 요청 ${targetLabel(info)} ${status}${outcome.ok ? "" : ` ${outcome.error}`}`);
  return status;
}

// 아직 못 보낸 요청을 보낸다. createMissing: 기능 이전에 저장된 미분류 결제까지 묻는다(수동 명령 --all)
export async function askPendingCategoryRequests(
  db: DatabaseSync,
  messenger: Messenger,
  options: CategoryAskOptions & { createMissing?: boolean } = {},
): Promise<Record<CategoryRequestStatus | "skipped", number>> {
  const counts = { pending: 0, sending: 0, sent: 0, failed: 0, uncertain: 0, skipped: 0 };
  const targets = [...listSendableCategoryRequests(db, options), ...(options.createMissing ? listMissingCategoryTargets(db) : [])];
  for (const target of targets) counts[await askCategory(db, messenger, target, options)] += 1;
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
