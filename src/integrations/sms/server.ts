import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Messenger } from "../../core/messenger.ts";
import { kstDate } from "../../core/report.ts";
import { isStrongToken } from "../../core/sms.ts";
import { deliverDailyReport } from "../dailyReport.ts";
import { openDatabase } from "../db/database.ts";
import { expireReportRetries, markInterruptedReportDeliveries } from "../db/repository.ts";
import { createDiscordMessenger, DISCORD_MAX_LENGTH, discordOptionsFromEnv, hasValidDiscordConfig, type DiscordOptions } from "../discord/client.ts";
import { buttonsEnabledFromEnv, createDiscordButtonReceiver } from "../discord/interactions.ts";
import { createDiscordReceiver, replyReceiverConfigFromEnv, type Receiver } from "../discord/receiver.ts";
import { databasePathFromEnv, duplicateConfigFromEnv, loadEnv } from "../env.ts";
import { fetchOrderEmails } from "../gmail/client.ts";
import { GmailAuthError, readGmailConfig, type GmailConfig } from "../gmail/oauth.ts";
import { createGmailSyncRunner, syncGmailOrders, type GmailSyncResult } from "../gmail/sync.ts";
import { extractWithOllama, generateText, interpretQueryWithOllama, interpretReplyWithOllama, ollamaOptionsFromEnv } from "../ollama/client.ts";
import { createProcessor, type Processor } from "../processing.ts";
import { REPORT_RETRY_CRON, startScheduler, schedulerConfigFromEnv, type Job, type Scheduler } from "../scheduler.ts";
import { askCategory, askPendingCategoryRequests, handleCategoryButton } from "../categoryButtons.ts";
import { createEmailFirst, emailFirstConfigFromEnv, releaseWaitingHolds, type AskEventCategory, type EmailFirst } from "../emailFirst.ts";
import { askPendingTopUpQuestions } from "../topupQuestions.ts";
import { routeIncomingMessage, type QueryHandlerOptions } from "../spendingQuery.ts";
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

// 최근 며칠을 다시 훑는다. 이미 저장한 메일은 ID만 보고 넘기므로 겹쳐도 싸다. 더 오래 꺼져 있었다면 pnpm gmail:sync --days 14
const SCHEDULED_GMAIL_DAYS = 3;

// Gmail 수집 하나. 정기 수집과 이메일 우선 즉시 수집(Task 17)이 같은 runner를 써서 동시에 돌지 않는다. Gmail 설정이 없으면 null
function createServerGmailSync(db: DatabaseSync, processor: Processor): (() => Promise<GmailSyncResult>) | null {
  let gmail: GmailConfig;
  try {
    gmail = readGmailConfig();
  } catch {
    return null;
  }
  return createGmailSyncRunner(() =>
    syncGmailOrders(db, { fetch: (options) => fetchOrderEmails(gmail, options), days: SCHEDULED_GMAIL_DAYS, enqueue: processor.enqueue }),
  );
}

// Gmail 수집과 일간 리포트 자동 실행. 꺼져 있으면 null
// 분석은 문자와 같은 processor 대기열 하나로 한 건씩 돌아, 같은 원본을 두 번 분석하지 않는다
function startServerScheduler({ db, processor, messenger, ollama, syncGmail }: {
  db: DatabaseSync;
  processor: Processor;
  messenger: Messenger;
  ollama: ReturnType<typeof ollamaOptionsFromEnv>;
  syncGmail: (() => Promise<GmailSyncResult>) | null;
}): Scheduler | null {
  const config = schedulerConfigFromEnv();
  if (!config.enabled) {
    console.log("자동 실행 꺼짐 (SCHEDULER_ENABLED=true로 켬). 수집·리포트는 수동 명령으로 실행하세요.");
    return null;
  }
  const interrupted = markInterruptedReportDeliveries(db);
  if (interrupted > 0) console.log(`보내는 중에 꺼진 자동 리포트 ${interrupted}건은 전달 여부를 몰라 다시 보내지 않습니다 (필요하면 pnpm report).`);

  const jobs: Job[] = [];
  if (config.gmailSyncCron) {
    if (!syncGmail) console.log("Gmail 설정이 없어 자동 수집을 끕니다. docs/gmail-setup.md");
    else {
      jobs.push({
        name: "Gmail 수집",
        cron: config.gmailSyncCron,
        run: async () => {
          try {
            const result = await syncGmail();
            if (result.saved > 0) console.log(`[자동] Gmail 새 주문 메일 ${result.saved}건 (중복 ${result.duplicates}), 분석 ${result.queued.length}건`);
          } catch (error) {
            // 인증 만료(테스트 모드 약 7일)는 재인증 안내를 보여 준다. 다음 실행에서 또 시도한다
            if (error instanceof GmailAuthError) console.log(`[자동] Gmail 수집 실패: ${error.message}`);
            else throw error;
          }
          // 분석까지 끝나야 다음 수집을 시작한다 (guardJob이 겹친 실행을 건너뜀)
          await processor.idle();
        },
      });
    }
  }
  if (config.dailyReportCron) {
    const report = (retryOnly: boolean) =>
      deliverDailyReport(db, messenger, {
        date: kstDate(),
        summarize: (system, user) => generateText(system, user, ollama),
        maxLength: DISCORD_MAX_LENGTH,
        retryOnly,
      });
    jobs.push({ name: "일간 리포트", cron: config.dailyReportCron, run: async () => void (await report(false)) });
    // 연결 전 일시적 실패(retry)만 다시 보낸다. 오늘 날짜만 보고, 날짜가 지난 retry는 failed로 닫는다. 할 일이 없으면 DB 조회 한 번
    jobs.push({
      name: "리포트 재시도",
      cron: REPORT_RETRY_CRON,
      run: async () => {
        expireReportRetries(db, kstDate());
        await report(true);
      },
    });
  }
  return startScheduler(jobs);
}

// 수집 상태 조회(Task 16)에 보여 줄 이 서버의 자동 Gmail 수집 설정. startServerScheduler와 같은 조건이다
function gmailSyncInfo(): QueryHandlerOptions["gmailSync"] {
  const config = schedulerConfigFromEnv();
  if (!config.enabled || !config.gmailSyncCron) return { enabled: false, cron: null };
  try {
    readGmailConfig();
    return { enabled: true, cron: config.gmailSyncCron };
  } catch {
    return { enabled: false, cron: null };
  }
}

// 충전 질문에 대한 사용자 답장 수신 (Task 9). DISCORD_REPLY_ENABLED=true이고 허용 사용자가 있을 때만 켠다
// DISCORD_QUERY_ENABLED=true면 충전 질문에 단 답장이 아닌 메시지를 소비 조회(Task 16)로 처리한다. 같은 수신 연결·같은 순서 대기열을 쓴다
// 수신 접속이 실패해도(인텐트 꺼짐 등) 서버, 문자 수집, 리포트·질문 발송은 그대로 돈다
function startReplyReceiver({ db, messenger, discord, ollama, askCategories }: {
  db: DatabaseSync;
  messenger: Messenger;
  discord: DiscordOptions;
  ollama: ReturnType<typeof ollamaOptionsFromEnv>;
  askCategories: boolean;
}): Receiver | null {
  const config = replyReceiverConfigFromEnv();
  if (!config.enabled) {
    if (config.queryEnabled) console.log("소비 조회는 DISCORD_REPLY_ENABLED=true일 때만 동작합니다 (같은 수신 연결을 씀).");
    return null;
  }
  if (config.allowedUserIds.size === 0) {
    console.log("DISCORD_ALLOWED_USER_IDS가 비어 있어 답장 수신을 끕니다. docs/discord-setup.md");
    return null;
  }
  const access = { channelId: discord.channelId, allowedUserIds: config.allowedUserIds };
  const reply = { access, interpret: (text: string) => interpretReplyWithOllama(text, ollama), messenger, askCategories };
  const query: QueryHandlerOptions | null = config.queryEnabled
    ? { access, interpret: (text) => interpretQueryWithOllama(text, ollama), messenger, gmailSync: gmailSyncInfo(), maxLength: DISCORD_MAX_LENGTH }
    : null;
  let chain: Promise<void> = Promise.resolve();
  const receiver = createDiscordReceiver(discord, (message) => {
    // 답장은 받은 순서대로 한 건씩 처리한다. 종료로 DB가 닫힌 뒤 들어온 것은 처리하지 않는다(원본도 저장 안 됨)
    chain = chain
      .then(async () => {
        if (db.isOpen) await routeIncomingMessage(db, message, { reply, query });
      })
      .catch((error: unknown) => console.error(`답장 처리 오류 ${(error as Error).name}`));
  });
  receiver
    .start()
    .then(() => console.log(`디스코드 답장 수신 켜짐 (허용 사용자 ${config.allowedUserIds.size}명, 소비 조회 ${query ? "켜짐" : "꺼짐"})`))
    .catch((error: unknown) => {
      const reason = (error as Error).message;
      const hint = reason === "disallowed_intents" ? " Developer Portal > Bot에서 Message Content Intent를 켜세요." : "";
      console.log(`디스코드 답장 수신을 켜지 못했습니다: ${reason}.${hint} 리포트·질문 발송은 영향 없음`);
    });
  return receiver;
}

// 분류 버튼 클릭 수신 (Task 10). DISCORD_BUTTONS_ENABLED=true이고 허용 사용자가 있을 때만 켠다. Ollama는 쓰지 않는다
// 수신 접속이 실패해도 서버, 문자 수집, 리포트·질문 발송, 답장 수신은 그대로 돈다
function startButtonReceiver({ db, discord }: { db: DatabaseSync; discord: DiscordOptions }): Receiver {
  const { allowedUserIds } = replyReceiverConfigFromEnv();
  const access = { channelId: discord.channelId, allowedUserIds };
  const receiver = createDiscordButtonReceiver(discord, async (click, respond) => {
    // 종료로 DB가 닫힌 뒤의 클릭은 처리하지 않는다. 디스코드에는 "상호작용 실패"로 보이고 다시 누르면 된다
    if (db.isOpen) await handleCategoryButton(db, click, { access, respond });
  });
  receiver
    .start()
    .then(() => console.log(`디스코드 분류 버튼 수신 켜짐 (허용 사용자 ${allowedUserIds.size}명)`))
    .catch((error: unknown) => console.log(`디스코드 분류 버튼 수신을 켜지 못했습니다: ${(error as Error).message}. 리포트·질문 발송은 영향 없음`));
  return receiver;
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
  // 누를 사람이 없거나 디스코드 설정이 없으면 버튼을 보내지 않는다. 아무도 처리할 수 없는 버튼은 "상호작용 실패"만 남긴다
  const askCategories = buttonsEnabledFromEnv() && replyReceiverConfigFromEnv().allowedUserIds.size > 0 && hasValidDiscordConfig(discord);
  if (buttonsEnabledFromEnv() && !askCategories) console.log("DISCORD_ALLOWED_USER_IDS 또는 디스코드 설정이 없어 분류 버튼을 끕니다. docs/discord-setup.md 9장");
  const processor = createProcessor(db, { extract: (source) => extractWithOllama(source, ollama), model: ollama.model, config, messenger, askCategories });
  const syncGmail = createServerGmailSync(db, processor);
  const askEventCategory: AskEventCategory | undefined = askCategories ? (id) => askCategory(db, messenger, { kind: "event", id }) : undefined;
  // 쿠팡·네이버페이 이메일 우선 처리 (Task 17). Gmail로 메일을 받아야 의미가 있어 Gmail 설정이 없으면 끈다
  const emailFirstConfig = emailFirstConfigFromEnv();
  let emailFirst: EmailFirst | null = null;
  if (emailFirstConfig.enabled && !syncGmail) console.log("Gmail 설정이 없어 이메일 우선 처리(EMAIL_FIRST_ENABLED)를 끕니다. docs/gmail-setup.md");
  else if (emailFirstConfig.enabled && syncGmail) {
    emailFirst = createEmailFirst(db, { holdMinutes: emailFirstConfig.holdMinutes, syncGmail, askCategory: askEventCategory });
  }
  const app = createSmsApp({
    token,
    store: createSqliteSmsStore(db, config),
    // 유예 행을 분석 대기열보다 먼저 만든다. 분석이 끝났을 때 이 문자가 유예 중인지 알 수 있게
    onSaved: (id) => {
      emailFirst?.onSmsSaved(id);
      void processor.enqueue(id);
    },
  });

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
    // 못 보낸 분류 요청만 다시 보낸다. 기능 이전에 저장된 미분류 결제는 pnpm classify:ask --all로만 묻는다(한꺼번에 쏟아지지 않게)
    .then(() => (askCategories ? askPendingCategoryRequests(db, messenger) : undefined))
    // 이메일 우선 처리를 끄고 서버를 켰으면 남은 유예를 풀어 지금 규칙으로 묻는다 (기한을 처리할 곳이 없어서)
    .then(() => (emailFirst ? undefined : releaseWaitingHolds(db, askEventCategory)))
    .catch((error: unknown) => console.error(`충전 질문·분류 요청 오류 ${(error as Error).name}`));

  // 포트를 잡은 뒤에 켠다. 서버가 이미 떠 있으면 위 listen에서 실패하므로 스케줄러가 두 벌 돌지 않는다
  const scheduler = startServerScheduler({ db, processor, messenger, ollama, syncGmail });
  // 꺼져 있던 동안 지난 Gmail 확인·유예 기한을 바로 처리하고, 그 뒤 30초마다 확인한다
  emailFirst?.start();
  if (emailFirst) console.log(`이메일 우선 처리 켜짐: 쿠팡·네이버페이 문자에 Gmail 즉시 확인, 쿠팡 결제 분류 요청 최대 ${emailFirstConfig.holdMinutes}분 유예`);
  const receiver = startReplyReceiver({ db, messenger, discord, ollama, askCategories });
  const buttons = askCategories ? startButtonReceiver({ db, discord }) : null;

  process.once("SIGINT", () => {
    void scheduler?.stop();
    emailFirst?.stop();
    server.close();
    void Promise.all([receiver?.close(), buttons?.close(), messenger.close()]).finally(() => {
      db.close();
      console.log("\n서버를 종료했습니다.");
    });
  });
}
