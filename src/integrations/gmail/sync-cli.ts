// 실제 Gmail의 주문 메일 원본을 DB에 저장하고 AI로 분석한다: pnpm gmail:sync [--days 14]
// 이미 저장한 Gmail 메시지는 다시 받지 않는다. 화면에는 개수와 상태만 출력한다
import { openDatabase } from "../db/database.ts";
import { databasePathFromEnv, duplicateConfigFromEnv } from "../env.ts";
import { extractWithOllama, ollamaOptionsFromEnv } from "../ollama/client.ts";
import { createProcessor } from "../processing.ts";
import { fetchOrderEmails } from "./client.ts";
import { GmailAuthError, loadEnv, readGmailConfig } from "./oauth.ts";
import { syncGmailOrders } from "./sync.ts";

async function main(): Promise<void> {
  loadEnv();
  const daysIndex = process.argv.indexOf("--days");
  const days = daysIndex > -1 ? Number(process.argv[daysIndex + 1]) : 14;
  if (!Number.isInteger(days) || days < 1) throw new Error("--days는 1 이상의 정수여야 합니다.");

  const db = openDatabase(databasePathFromEnv());
  try {
    const config = readGmailConfig();
    const ollama = ollamaOptionsFromEnv();
    const processor = createProcessor(db, { extract: (source) => extractWithOllama(source, ollama), model: ollama.model, config: duplicateConfigFromEnv() });
    // 방금 저장한 메일만 분석한다. 서버가 켜져 있으면 나머지 대기 원본은 서버가 처리 중일 수 있어 건드리지 않는다
    const { scanned, skipped, saved, duplicates } = await syncGmailOrders(db, {
      fetch: (options) => fetchOrderEmails(config, options),
      days,
      enqueue: processor.enqueue,
    });
    console.log(`최근 ${days}일 검색 ${scanned}건: 이미 저장 ${skipped}, 새 주문 메일 ${saved} (그중 같은 내용 중복 ${duplicates})`);
    await processor.idle();
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof GmailAuthError ? error.message : error);
  process.exit(1);
});
