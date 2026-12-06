import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import type { DuplicateConfig } from "../../core/duplicates.ts";
import type { SmsRecord } from "../../core/sms.ts";
import { getRawInput, saveSms, type SaveRawResult } from "../db/repository.ts";

// Task 5 전까지 문자 원본을 덧붙이던 파일. 지우지 않고 SQLite로 한 번 옮겨 온다
export const LEGACY_SMS_INBOX_PATH = "data/private/sms/inbox.jsonl";

export interface SmsStore {
  // 원본이 디스크에 기록된 뒤에만 끝난다. 실패하면 throw
  save(record: SmsRecord): Promise<SaveRawResult>;
}

export function createSqliteSmsStore(db: DatabaseSync, config?: DuplicateConfig): SmsStore {
  return {
    async save(record) {
      return saveSms(db, record, config);
    },
  };
}

// JSONL에 있던 문자를 같은 ID로 옮긴다. 이미 옮긴 ID는 건너뛰어 여러 번 실행해도 된다
export async function importLegacyInbox(db: DatabaseSync, path = LEGACY_SMS_INBOX_PATH): Promise<number> {
  const content = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  let imported = 0;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    const record = JSON.parse(line) as SmsRecord;
    if (getRawInput(db, record.id)) continue;
    saveSms(db, record);
    imported += 1;
  }
  return imported;
}
