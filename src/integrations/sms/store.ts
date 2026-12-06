import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import type { SmsRecord } from "../../core/sms.ts";

// 실제 문자 원본은 Git 제외 폴더에만 둔다
export const SMS_INBOX_PATH = "data/private/sms/inbox.jsonl";

export interface SmsStore {
  save(record: SmsRecord): Promise<void>;
}

// SQLite(Task 5) 전까지 쓰는 임시 저장소. 한 줄에 한 건씩 원본을 덧붙이고, 디스크 기록이 끝난 뒤에야 성공으로 본다
export function createJsonlStore(path: string): SmsStore {
  return {
    async save(record) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const file = await open(path, "a", 0o600);
      try {
        await file.appendFile(`${JSON.stringify(record)}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
    },
  };
}
