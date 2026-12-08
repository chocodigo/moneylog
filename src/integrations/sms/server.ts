import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { isStrongToken } from "../../core/sms.ts";
import { openDatabase } from "../db/database.ts";
import { createDiscordMessenger, discordOptionsFromEnv, hasValidDiscordConfig } from "../discord/client.ts";
import { databasePathFromEnv, duplicateConfigFromEnv, loadEnv } from "../env.ts";
import { extractWithOllama, ollamaOptionsFromEnv } from "../ollama/client.ts";
import { createProcessor } from "../processing.ts";
import { askPendingTopUpQuestions } from "../topupQuestions.ts";
import { createSmsApp } from "./app.ts";
import { createSqliteSmsStore, importLegacyInbox } from "./store.ts";

export function readSmsServerConfig(): { host: string; port: number; token: string } {
  const host = process.env.HOST || "0.0.0.0";
  const port = Number(process.env.PORT || 3000);
  const token = process.env.SMS_API_TOKEN ?? "";
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PORT가 올바르지 않습니다: ${process.env.PORT}`);
  if (!isStrongToken(token)) {
    throw new Error("SMS_API_TOKEN이 없거나 짧습니다 (32바이트 이상 랜덤 값 필요). pnpm sms:token 으로 만드세요.");
  }
  return { host, port, token };
}

// 아이폰 단축어에 넣을 주소 후보. .local 호스트명을 먼저 쓰고, 안 되면 로컬 IP를 쓴다
async function shortcutUrls(port: number): Promise<string[]> {
  const urls: string[] = [];
  if (process.platform === "darwin") {
    const { stdout } = await promisify(execFile)("scutil", ["--get", "LocalHostName"]).catch(() => ({ stdout: "" }));
    if (stdout.trim()) urls.push(`http://${stdout.trim()}.local:${port}/sms  (우선)`);
  }
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) urls.push(`http://${address.address}:${port}/sms  (${name}, .local이 안 될 때)`);
    }
  }
  return urls;
}

export async function startSmsServer(): Promise<void> {
  loadEnv();
  const { host, port, token } = readSmsServerConfig();
  const databasePath = databasePathFromEnv();
  const db = openDatabase(databasePath);
  const config = duplicateConfigFromEnv();
  const imported = await importLegacyInbox(db);
  const ollama = ollamaOptionsFromEnv();
  // 충전 사용처 질문용. 디스코드 설정이 없으면 질문은 failed(config_missing)로 남고 충전 데이터는 그대로 저장된다
  const discord = discordOptionsFromEnv();
  const messenger = createDiscordMessenger(discord);
  const processor = createProcessor(db, { extract: (source) => extractWithOllama(source, ollama), model: ollama.model, config, messenger });
  const app = createSmsApp({ token, store: createSqliteSmsStore(db, config), onSaved: (id) => void processor.enqueue(id) });

  const server = app.listen(port, host);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });

  console.log(`MoneyLog 문자 수신 서버: ${host}:${port}, 저장 위치 ${databasePath}`);
  if (imported > 0) console.log(`이전 JSONL 문자 ${imported}건을 DB로 옮겼습니다 (원래 파일은 그대로 둡니다).`);
  if (host === "127.0.0.1" || host === "localhost") console.log("HOST가 이 맥북 전용이라 아이폰에서는 접속할 수 없습니다. 0.0.0.0으로 바꾸세요.");
  console.log("아이폰 단축어 주소 (같은 Wi-Fi):");
  for (const url of await shortcutUrls(port)) console.log(`  ${url}`);
  console.log("평문 HTTP입니다. 집의 개인 Wi-Fi나 개인 핫스팟에서만 켜 두고, 다른 네트워크에서는 끄세요 (Ctrl+C).\n");
  if (!hasValidDiscordConfig(discord)) console.log("디스코드 설정이 없어 충전 질문을 보내지 못합니다 (충전은 저장됨). docs/discord-setup.md");

  // 서버가 꺼져 있는 동안 남은 대기·실패 원본을 이어서 처리하고, 못 보낸 충전 질문을 보낸다
  void processor
    .enqueueBacklog()
    .then(() => askPendingTopUpQuestions(db, messenger))
    .catch((error: unknown) => console.error(`충전 질문 오류 ${(error as Error).name}`));

  process.once("SIGINT", () => {
    server.close();
    void messenger.close().finally(() => {
      db.close();
      console.log("\n서버를 종료했습니다.");
    });
  });
}
