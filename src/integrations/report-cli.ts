// pnpm report [--date YYYY-MM-DD] [--dry-run] [--no-ai]
//   일간 소비 리포트를 만들어 디스코드로 보낸다. 날짜를 안 주면 한국 시간 기준 오늘이다
//   --dry-run: 보내지 않고 화면에만 출력한다 (실제 가맹점·품목이 화면에 나온다)
//   --no-ai: Ollama 요약 없이 만든다
// 같은 날짜를 다시 실행하면 다시 보낸다. 같은 날짜 중복 발송 방지는 자동 실행(Task 11)과 함께 만든다
import type { Messenger } from "../core/messenger.ts";
import { isValidDate, kstDate } from "../core/report.ts";
import { DISCORD_MAX_LENGTH, createDiscordMessenger, discordOptionsFromEnv } from "./discord/client.ts";
import { openDatabase } from "./db/database.ts";
import { databasePathFromEnv, loadEnv } from "./env.ts";
import { generateText, ollamaOptionsFromEnv } from "./ollama/client.ts";
import { prepareDailyReport, sendReport } from "./dailyReport.ts";

function option(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
}

async function main(): Promise<number> {
  loadEnv();
  const date = option("--date") ?? kstDate();
  if (!isValidDate(date)) {
    console.error("--date는 YYYY-MM-DD 형식이어야 합니다");
    return 1;
  }
  const dryRun = process.argv.includes("--dry-run");
  const ollama = ollamaOptionsFromEnv();
  const db = openDatabase(databasePathFromEnv());
  let messenger: Messenger | null = null;
  try {
    const prepared = await prepareDailyReport(db, {
      date,
      summarize: process.argv.includes("--no-ai") ? null : (system, user) => generateText(system, user, ollama),
      maxLength: DISCORD_MAX_LENGTH,
    });
    // 본문은 dry-run일 때만 출력한다. 발송 로그에는 건수와 상태만 남긴다
    const status = `${date} 리포트: 메시지 ${prepared.chunks.length}개, AI 요약 ${prepared.ai}`;
    if (dryRun) {
      prepared.chunks.forEach((chunk, i) => console.log(`----- ${i + 1}/${prepared.chunks.length} (${chunk.length}자) -----\n${chunk}`));
      console.log(`${status} (dry-run, 보내지 않음)`);
      return 0;
    }
    messenger = createDiscordMessenger(discordOptionsFromEnv());
    const result = await sendReport(messenger, prepared.chunks);
    if (result.error) {
      console.error(`${status}, ${result.sent}개 보낸 뒤 실패: ${result.error} (자동으로 다시 보내지 않음. 디스코드를 확인하고 필요하면 다시 실행)`);
      return 1;
    }
    console.log(`${status}, 전송 완료`);
    return 0;
  } finally {
    await messenger?.close();
    db.close();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(`예상하지 못한 오류: ${(error as Error)?.name ?? "unknown"}`);
    process.exit(1);
  });
