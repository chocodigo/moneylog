import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_HOLD_MINUTES, dueGmailChecks, emailFirstKind, GMAIL_CHECK_MINUTES, holdUntil } from "../core/emailFirst.ts";
import { createHold, finishHold, getRawInput, listExpiredHolds, listHoldsWithGmailChecks, markGmailChecks } from "./db/repository.ts";
import { gmailErrorKind } from "./gmail/sync.ts";

// 쿠팡·네이버페이 이메일 우선 처리 (Task 17, PRD 7.3). 기본 꺼짐(EMAIL_FIRST_ENABLED)
// 문자 원본 저장·분석은 지금처럼 바로 한다. 여기서는 Gmail을 바로·1분·5분 뒤에 확인하고, 쿠팡 결제의 분류 요청을 최대 60분 미룬다
// 상태는 모두 DB(email_first_holds)에 있어 서버를 다시 켜도 남은 확인과 기한 처리를 이어서 한다

export interface EmailFirstConfig {
  enabled: boolean;
  holdMinutes: number;
}

export function emailFirstConfigFromEnv(): EmailFirstConfig {
  const minutes = Number(process.env.EMAIL_FIRST_HOLD_MINUTES);
  return {
    enabled: process.env.EMAIL_FIRST_ENABLED === "true",
    holdMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_HOLD_MINUTES,
  };
}

// 기한 처리에서 부르는 분류 요청. askCategory가 쌍 규칙으로 누구에게 물을지 다시 정한다. 버튼이 꺼져 있으면 없음
export type AskEventCategory = (eventId: number) => Promise<string>;

export interface EmailFirstOptions {
  holdMinutes: number;
  // Gmail 수집. 정기 수집과 같은 runner(createGmailSyncRunner)를 줘서 둘이 동시에 돌지 않게 한다. 실패는 여기서 잡는다
  syncGmail: () => Promise<unknown>;
  askCategory?: AskEventCategory;
  now?: () => Date;
  // 금액·가맹점·본문은 남기지 않는다
  log?: (line: string) => void;
}

export interface EmailFirst {
  // 문자 원본 저장 직후, 분석 대기열에 넣기 전에 부른다. 대상이면 유예 행을 만들고 바로 Gmail 확인을 시작한다. throw하지 않는다
  onSmsSaved(rawInputId: string): void;
  // 때가 된 Gmail 확인과 기한이 지난 유예를 처리한다. 겹쳐 부르면 진행 중인 처리가 끝난 뒤 한 번 더 돈다
  tick(): Promise<void>;
  start(intervalMs?: number): void;
  stop(): void;
}

const CHECKS_BY_KIND = { coupang: GMAIL_CHECK_MINUTES.coupang.length, naverpay: GMAIL_CHECK_MINUTES.naverpay.length };

export function createEmailFirst(db: DatabaseSync, { holdMinutes, syncGmail, askCategory, now = () => new Date(), log = console.log }: EmailFirstOptions): EmailFirst {
  async function runTick(): Promise<void> {
    if (!db.isOpen) return;
    const at = now();
    const due = listHoldsWithGmailChecks(db, CHECKS_BY_KIND).filter((h) => h.gmailChecks < dueGmailChecks(h.kind, h.receivedAt, at));
    if (due.length > 0) {
      // 때가 된 확인은 수집 한 번으로 함께 끝낸다. 실패해도 횟수는 넘긴다: 다음은 정기 수집이 보고, 기한이 지나면 문자로 묻는다
      try {
        await syncGmail();
        log(`[이메일 우선] Gmail 확인 (대상 문자 ${due.length}건)`);
      } catch (error) {
        log(`[이메일 우선] Gmail 확인 실패 ${gmailErrorKind(error)} (대상 문자 ${due.length}건). 문자 저장·분석은 그대로`);
      }
      if (!db.isOpen) return;
      for (const h of due) markGmailChecks(db, h.rawInputId, dueGmailChecks(h.kind, h.receivedAt, at));
    }
    for (const { hold, eventId } of listExpiredHolds(db, now())) {
      if (!db.isOpen) return;
      // 아직 분석 전이면 분석이 끝날 때 처리기가 묻는다(기한이 지나 유예가 아님)
      const outcome = eventId === null ? "not_processed" : askCategory ? await askCategory(eventId) : "buttons_off";
      finishHold(db, hold.rawInputId, outcome);
      log(`[이메일 우선] 유예 끝 ${eventId === null ? "(분석 전)" : `#${eventId}`} ${outcome}`);
    }
  }

  let running: Promise<void> | null = null;
  let again = false;
  const tick = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await runTick();
        } catch (error) {
          log(`[이메일 우선] 처리 오류 ${(error as Error).name}`);
        }
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    onSmsSaved(rawInputId) {
      try {
        const raw = getRawInput(db, rawInputId);
        const kind = raw?.source === "sms" ? emailFirstKind(raw.text) : null;
        if (!raw || !kind) return;
        createHold(db, { rawInputId, kind, receivedAt: raw.receivedAt, holdUntil: holdUntil(kind, raw.receivedAt, holdMinutes) });
        log(`[이메일 우선] 대상 문자 ${rawInputId}: Gmail 바로 확인`);
      } catch (error) {
        // 유예를 못 만들면 지금까지처럼 바로 처리된다. 문자 저장·분석에는 영향 없다
        log(`[이메일 우선] 유예 저장 실패 ${(error as Error).name}`);
        return;
      }
      void tick();
    },
    tick,
    start(intervalMs = 30_000) {
      // 꺼져 있던 동안 지난 확인·기한을 먼저 처리한다
      void tick();
      timer ??= setInterval(() => void tick(), intervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

// 기능을 끈 채로 서버를 켰을 때 남은 유예를 풀어 지금 규칙으로 묻는다. 그대로 두면 기한을 처리할 곳이 없어 묻지 못한다
// 유예를 먼저 끝내야 askCategory가 유예 중으로 보지 않는다
export async function releaseWaitingHolds(db: DatabaseSync, askCategory: AskEventCategory | undefined, log: (line: string) => void = console.log): Promise<number> {
  const holds = listExpiredHolds(db, null);
  for (const { hold, eventId } of holds) {
    finishHold(db, hold.rawInputId, "feature_off");
    if (eventId !== null && askCategory) log(`[이메일 우선] 기능 꺼짐, 유예 풀기 #${eventId} ${await askCategory(eventId)}`);
  }
  return holds.length;
}
