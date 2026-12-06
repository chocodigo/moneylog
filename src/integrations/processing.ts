import type { DatabaseSync } from "node:sqlite";
import type { DuplicateConfig } from "../core/duplicates.ts";
import { finalizeExtraction, type ExtractionOutcome, type SpendingSource } from "../core/spending.ts";
import { getRawInput, listProcessable, markFailed, markProcessing, saveProcessed, sourceFromRaw } from "./db/repository.ts";

export type Extractor = (source: SpendingSource) => Promise<ExtractionOutcome>;

export interface ProcessorOptions {
  extract: Extractor;
  model: string | null;
  config?: DuplicateConfig;
  // 서버 시작 시 자동 재시도 횟수. 넘으면 failed로 남고 pnpm db:process로 다시 돌린다
  maxAttempts?: number;
  // 본문·가맹점은 남기지 않는다. 원본 ID와 상태만
  log?: (line: string) => void;
}

export interface Processor {
  enqueue(id: string): Promise<void>;
  enqueueBacklog(options?: { includeExhausted?: boolean }): Promise<void>;
  idle(): Promise<void>;
}

// 원본 저장과 AI 분석을 떼어 놓는다. 저장은 요청 안에서 끝내고, 분석은 한 건씩 순서대로 한다 (Ollama 한 건 약 5초)
// AI가 실패해도 원본은 failed로 남아 재처리할 수 있고, 판별 불가(UNKNOWN)로 확정 저장하지 않는다
export function createProcessor(db: DatabaseSync, { extract, model, config, maxAttempts = 3, log = console.log }: ProcessorOptions): Processor {
  let chain: Promise<void> = Promise.resolve();

  async function processOne(id: string): Promise<void> {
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
    const { candidates } = saveProcessed(db, { ...raw, attempts: raw.attempts + 1 }, record, model, config);
    log(`처리 완료 ${raw.source} ${id} ${record.eventType} ${record.confirmation} ${record.classification ?? "-"} 중복후보 ${candidates.length}`);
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
