import type { DatabaseSync } from "node:sqlite";
import type { DuplicateConfig } from "../core/duplicates.ts";
import type { Messenger } from "../core/messenger.ts";
import { finalizeExtraction, type ExtractionOutcome, type SpendingSource } from "../core/spending.ts";
import { getRawInput, listProcessable, markFailed, markProcessing, saveProcessed, sourceFromRaw } from "./db/repository.ts";
import { askCategory } from "./categoryButtons.ts";
import { askTopUpQuestion } from "./topupQuestions.ts";

export type Extractor = (source: SpendingSource) => Promise<ExtractionOutcome>;

export interface ProcessorOptions {
  extract: Extractor;
  model: string | null;
  config?: DuplicateConfig;
  // 서버 시작 시 자동 재시도 횟수. 넘으면 failed로 남고 pnpm db:process로 다시 돌린다
  maxAttempts?: number;
  // 본문·가맹점은 남기지 않는다. 원본 ID와 상태만
  log?: (line: string) => void;
  // 있으면 충전(TOP_UP)을 저장한 직후 사용처 질문을 보낸다 (PRD 8장). 없으면 질문은 pending으로 남는다
  messenger?: Messenger;
  // true면 AI가 분류하지 못한 결제를 저장한 직후 카테고리 선택 버튼을 보낸다 (Task 10, DISCORD_BUTTONS_ENABLED)
  askCategories?: boolean;
}

export interface Processor {
  enqueue(id: string): Promise<void>;
  enqueueBacklog(options?: { includeExhausted?: boolean }): Promise<void>;
  idle(): Promise<void>;
}

// 원본 저장과 AI 분석을 떼어 놓는다. 저장은 요청 안에서 끝내고, 분석은 한 건씩 순서대로 한다 (Ollama 한 건 약 5초)
// AI가 실패해도 원본은 failed로 남아 재처리할 수 있고, 판별 불가(UNKNOWN)로 확정 저장하지 않는다
export function createProcessor(db: DatabaseSync, { extract, model, config, maxAttempts = 3, log = console.log, messenger, askCategories = false }: ProcessorOptions): Processor {
  let chain: Promise<void> = Promise.resolve();

  async function processOne(id: string): Promise<void> {
    // 서버 종료(Ctrl+C)로 DB가 닫힌 뒤의 대기분은 건너뛴다. 원본은 pending으로 남아 다음 시작 때 이어서 처리한다
    if (!db.isOpen) return;
    const raw = getRawInput(db, id);
    if (!raw || raw.status === "processed" || raw.status === "duplicate") return;
    markProcessing(db, id);
    const source = sourceFromRaw(raw);
    let outcome: ExtractionOutcome;
    try {
      outcome = await extract(source);
    } catch (error) {
      outcome = { ok: false, error: (error as Error).name || "exception" };
    }
    if (!outcome.ok) {
      markFailed(db, id, outcome.error);
      log(`처리 실패 ${raw.source} ${id} ${outcome.error} (시도 ${raw.attempts + 1}회)`);
      return;
    }
    const record = finalizeExtraction(source, outcome);
    const { eventId, candidates } = saveProcessed(db, { ...raw, attempts: raw.attempts + 1 }, record, model, config);
    log(`처리 완료 ${raw.source} ${id} ${record.eventType} ${record.confirmation} ${record.classification ?? "-"} 중복후보 ${candidates.length}`);
    if (record.eventType === "TOP_UP" && messenger) {
      // 저장은 이미 끝났다. 질문 쪽 오류가 아래 enqueue의 catch로 가면 처리된 원본이 failed로 바뀌므로 여기서 막는다
      try {
        await askTopUpQuestion(db, messenger, eventId, { log });
      } catch (error) {
        log(`충전 질문 #${eventId} 오류 ${(error as Error).name}`);
      }
    }
    if (askCategories && messenger && record.eventType === "PAYMENT" && (record.category === null || record.classification === "미분류")) {
      // 충전 질문과 같은 이유로 여기서 막는다. 요청을 못 보내도 결제는 미분류로 합계에 들어가 있다
      try {
        await askCategory(db, messenger, { kind: "event", id: eventId }, { log });
      } catch (error) {
        log(`분류 요청 #${eventId} 오류 ${(error as Error).name}`);
      }
    }
  }

  const enqueue = (id: string): Promise<void> => {
    chain = chain.then(() => processOne(id)).catch((error: unknown) => {
      // 저장 오류 등 예상 못 한 실패도 원본은 남아 있다. 다음 재처리에서 다시 시도한다
      try {
        markFailed(db, id, (error as Error).name || "exception");
      } catch {}
      log(`처리 오류 ${id} ${(error as Error).name}`);
    });
    return chain;
  };

  return {
    enqueue,
    enqueueBacklog({ includeExhausted = false } = {}) {
      for (const id of listProcessable(db, includeExhausted ? Number.MAX_SAFE_INTEGER : maxAttempts)) void enqueue(id);
      return chain;
    },
    idle: () => chain,
  };
}
