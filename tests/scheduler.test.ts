// 자동 실행 (Task 11). 임시 DB, 가짜 메신저, 가짜 Gmail만 쓴다. 실제 DB·채널·Gmail에 닿지 않는다
import { after, before, test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { matchOrderEmail } from "../src/core/email.ts";
import type { Messenger, MessengerError, SendOutcome } from "../src/core/messenger.ts";
import { deliveryStatus } from "../src/core/report.ts";
import { deliverDailyReport, prepareDailyReport } from "../src/integrations/dailyReport.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import {
  claimReportDelivery,
  expireReportRetries,
  getRawInput,
  getReportDelivery,
  listManualReportSends,
  markInterruptedReportDeliveries,
  recordManualReportSend,
  saveSms,
} from "../src/integrations/db/repository.ts";
import type { GmailOrderEmail } from "../src/integrations/gmail/client.ts";
import { syncGmailOrders, type FetchOrderEmails } from "../src/integrations/gmail/sync.ts";
import { createProcessor } from "../src/integrations/processing.ts";
import { loadSampleEmails } from "../src/integrations/sampleEmails.ts";
import { guardJob, schedulerConfigFromEnv, startScheduler } from "../src/integrations/scheduler.ts";
import { answerKeyExtractor, SMS_RECEIVED_AT } from "./fixtureHelpers.ts";

const DATE = "2026-12-08";
let dir: string;
const opened: DatabaseSync[] = [];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-scheduler-"));
});
after(async () => {
  for (const db of opened) if (db.isOpen) db.close();
  await rm(dir, { recursive: true, force: true });
});
let counter = 0;
function freshPath(): string {
  return join(dir, `t${++counter}.db`);
}
function open(path: string): DatabaseSync {
  const db = openDatabase(path);
  opened.push(db);
  return db;
}
const silent = () => {};
const fail = (error: MessengerError): SendOutcome => ({ ok: false, error });

// 정한 순서대로 결과를 돌려주는 가짜 메신저. delayMs로 느린 전송을 흉내 낸다
function fakeMessenger(results: SendOutcome[] = [], delayMs = 0): Messenger & { sent: string[]; calls: number } {
  const state = {
    sent: [] as string[],
    calls: 0,
    async send(text: string): Promise<SendOutcome> {
      state.calls += 1;
      if (delayMs) await sleep(delayMs);
      const next = results.shift() ?? { ok: true };
      if (next.ok) state.sent.push(text);
      return next;
    },
    async close() {},
  };
  return state;
}
const deliver = (db: DatabaseSync, messenger: Messenger, maxLength = 2000) =>
  deliverDailyReport(db, messenger, { date: DATE, summarize: null, maxLength, log: silent });

test("자동 리포트: 같은 날짜는 한 번만 보내고, DB를 다시 열어도(서버 재시작) 기억한다", async () => {
  const path = freshPath();
  const db = open(path);
  const messenger = fakeMessenger();
  assert.equal(await deliver(db, messenger), "sent");
  assert.equal(await deliver(db, messenger), "skipped");
  db.close();

  const reopened = open(path);
  assert.equal(await deliver(reopened, messenger), "skipped");
  assert.equal(messenger.sent.length, 1);
  assert.deepEqual(getReportDelivery(reopened, DATE), { status: "sent", attempts: 1, chunksSent: 1, lastError: null, nextRetryAt: null });
});

test("자동 리포트: 시간 초과는 uncertain으로 두고 다음 실행에서 다시 보내지 않는다", async () => {
  const db = open(freshPath());
  const messenger = fakeMessenger([fail("timeout")]);
  assert.equal(await deliver(db, messenger), "uncertain");
  assert.equal(await deliver(db, messenger), "skipped");
  assert.equal(messenger.calls, 1);
  assert.equal(getReportDelivery(db, DATE)?.lastError, "timeout");
});

test("자동 리포트: 설정·인증 오류는 failed로 두고 정기 실행·재시도 작업 모두 다시 보내지 않는다", async () => {
  for (const error of ["config_missing", "auth_failed"] as const) {
    const db = open(freshPath());
    const messenger = fakeMessenger([fail(error)]);
    assert.equal(await deliver(db, messenger), "failed");
    assert.equal(await deliver(db, messenger), "skipped");
    assert.equal(await deliverDailyReport(db, messenger, { date: DATE, summarize: null, maxLength: 2000, retryOnly: true, log: silent }), "skipped");
    assert.equal(messenger.calls, 1, error);
  }
});

test("자동 리포트: 연결 전 일시적 실패(unavailable)만 5분 간격으로 최대 3회 재시도하고, 재시작해도 횟수를 기억한다", async () => {
  const path = freshPath();
  let db = open(path);
  let clock = new Date("2026-12-08T13:00:00.000Z"); // 22:00 KST
  const messenger = fakeMessenger([fail("unavailable"), fail("unavailable"), fail("unavailable"), fail("unavailable")]);
  const retry = () => deliverDailyReport(db, messenger, { date: DATE, summarize: null, maxLength: 2000, retryOnly: true, now: () => clock, log: silent });
  const later = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));

  assert.equal(await deliverDailyReport(db, messenger, { date: DATE, summarize: null, maxLength: 2000, now: () => clock, log: silent }), "retry");
  assert.equal(getReportDelivery(db, DATE)?.nextRetryAt, "2026-12-08T13:05:00.000Z");
  later(4);
  assert.equal(await retry(), "skipped", "5분 전에는 보내지 않는다");
  assert.equal(
    await deliverDailyReport(db, messenger, { date: DATE, summarize: null, maxLength: 2000, now: () => clock, log: silent }),
    "skipped",
    "정기 실행이 다시 불려도 재시도 시각 전에는 안 보낸다",
  );
  later(1);
  assert.equal(await retry(), "retry"); // 재시도 1
  db.close();
  db = open(path); // 서버 재시작
  later(5);
  assert.equal(await retry(), "retry"); // 재시도 2
  later(5);
  assert.equal(await retry(), "failed"); // 재시도 3, 소진
  later(5);
  assert.equal(await retry(), "skipped");
  assert.equal(messenger.calls, 4, "첫 발송 1 + 재시도 3");
  assert.deepEqual(getReportDelivery(db, DATE), { status: "failed", attempts: 4, chunksSent: 0, lastError: "unavailable", nextRetryAt: null });
});

test("자동 리포트: 재시도 중 성공하면 sent로 끝나고, 재시도 작업은 행이 없는 날짜를 먼저 보내지 않는다", async () => {
  const db = open(freshPath());
  let clock = new Date("2026-12-08T13:00:00.000Z");
  const messenger = fakeMessenger([fail("unavailable")]);
  const opts = (retryOnly: boolean) => ({ date: DATE, summarize: null, maxLength: 2000, retryOnly, now: () => clock, log: silent });
  assert.equal(await deliverDailyReport(db, messenger, opts(true)), "skipped", "22시 전 재시도 작업은 리포트를 만들지 않는다");
  assert.equal(messenger.calls, 0);
  assert.equal(await deliverDailyReport(db, messenger, opts(false)), "retry");
  clock = new Date(clock.getTime() + 5 * 60_000);
  assert.equal(await deliverDailyReport(db, messenger, opts(true)), "sent");
  assert.equal(await deliverDailyReport(db, messenger, opts(true)), "skipped");
  assert.equal(messenger.sent.length, 1);
});

test("자동 리포트: 날짜가 지난 retry는 다시 보내지 않고 failed(expired)로 닫는다", async () => {
  const db = open(freshPath());
  const clock = new Date("2026-12-08T14:58:00.000Z"); // 23:58 KST
  await deliverDailyReport(db, fakeMessenger([fail("unavailable")]), { date: DATE, summarize: null, maxLength: 2000, now: () => clock, log: silent });
  assert.equal(getReportDelivery(db, DATE)?.status, "retry");
  assert.equal(expireReportRetries(db, DATE), 0, "같은 날짜는 그대로");
  assert.equal(expireReportRetries(db, "2026-12-09"), 1);
  assert.deepEqual(getReportDelivery(db, DATE), { status: "failed", attempts: 1, chunksSent: 0, lastError: "expired", nextRetryAt: null });
});

test("deliveryStatus: 일부 발송·시간 초과는 uncertain, unavailable만 재시도, 설정·인증은 failed", () => {
  assert.equal(deliveryStatus(1, null, 3), "sent");
  assert.equal(deliveryStatus(0, "unavailable", 3), "retry");
  assert.equal(deliveryStatus(0, "unavailable", 0), "failed");
  assert.equal(deliveryStatus(1, "unavailable", 3), "uncertain", "한 조각이라도 나갔으면 다시 보내지 않는다");
  for (const error of ["config_missing", "auth_failed", "channel_not_found", "forbidden", "message_too_long"] as const) assert.equal(deliveryStatus(0, error, 3), "failed", error);
  for (const error of ["timeout", "network", "unknown"] as const) assert.equal(deliveryStatus(0, error, 3), "uncertain", error);
});

test("수동 리포트: 이력은 따로 남고 정기 발송을 막지 않으며, --dry-run은 이력을 남기지 않는다", async () => {
  const path = freshPath();
  const db = open(path);
  recordManualReportSend(db, { date: DATE, status: "sent", chunksSent: 1, chunkCount: 1, error: null });
  assert.equal(getReportDelivery(db, DATE), null);
  assert.equal(await deliver(db, fakeMessenger()), "sent", "수동으로 보낸 날도 정기 리포트는 나간다");
  assert.equal(listManualReportSends(db, DATE).length, 1);

  // 실제 CLI를 임시 DB로 dry-run (보내지 않음, 디스코드 설정 비움)
  const { status } = spawnSync(process.execPath, ["--import", "tsx", "src/integrations/report-cli.ts", "--date", DATE, "--dry-run", "--no-ai"], {
    env: { ...process.env, DATABASE_PATH: path, DISCORD_BOT_TOKEN: "", DISCORD_CHANNEL_ID: "" },
    encoding: "utf8",
  });
  assert.equal(status, 0);
  assert.equal(listManualReportSends(db, DATE).length, 1, "dry-run이 이력을 남겼다");
  assert.equal(getReportDelivery(db, DATE)?.attempts, 1, "dry-run이 정기 기록을 바꿨다");
});

test("자동 리포트: 나눠 보내다 두 번째 조각에서 실패하면 오류 종류와 상관없이 uncertain", async () => {
  const db = open(freshPath());
  const { chunks } = await prepareDailyReport(db, { date: DATE, summarize: null, maxLength: 80 });
  assert.ok(chunks.length >= 2, "테스트 전제: 리포트가 두 조각 이상");
  const messenger = fakeMessenger([{ ok: true }, fail("forbidden")]);
  assert.equal(await deliver(db, messenger, 80), "uncertain");
  assert.equal(await deliver(db, messenger, 80), "skipped");
  assert.deepEqual(getReportDelivery(db, DATE), { status: "uncertain", attempts: 1, chunksSent: 1, lastError: "forbidden", nextRetryAt: null });
});

test("자동 리포트: 두 실행이 동시에 돌아도 한 번만 보낸다", async () => {
  const db = open(freshPath());
  const messenger = fakeMessenger([], 30);
  const results = await Promise.all([deliver(db, messenger), deliver(db, messenger)]);
  assert.deepEqual(results.sort(), ["sent", "skipped"]);
  assert.equal(messenger.sent.length, 1);
});

test("자동 리포트: 보내는 중에 서버가 꺼졌으면 시작 때 uncertain으로 바꾸고 다시 보내지 않는다", async () => {
  const db = open(freshPath());
  assert.ok(claimReportDelivery(db, DATE));
  assert.equal(markInterruptedReportDeliveries(db), 1);
  const messenger = fakeMessenger();
  assert.equal(await deliver(db, messenger), "skipped");
  assert.equal(messenger.calls, 0);
  assert.deepEqual(getReportDelivery(db, DATE), { status: "uncertain", attempts: 1, chunksSent: 0, lastError: "interrupted", nextRetryAt: null });
});

test("guardJob: 이전 실행이 안 끝났으면 건너뛰고, 실패해도 throw하지 않으며 다음 실행은 돈다", async () => {
  let runs = 0;
  let shouldThrow = false;
  const logs: string[] = [];
  const job = guardJob(
    "테스트",
    async () => {
      runs += 1;
      await sleep(20);
      if (shouldThrow) throw new TypeError("boom");
    },
    (line) => logs.push(line),
  );
  assert.deepEqual(await Promise.all([job(), job()]), ["done", "skipped"]);
  shouldThrow = true;
  assert.equal(await job(), "failed");
  shouldThrow = false;
  assert.equal(await job(), "done");
  assert.equal(runs, 3);
  // 오류 메시지가 아니라 종류만 남긴다
  assert.ok(logs.some((line) => line.endsWith("실패: TypeError")));
  assert.ok(logs.every((line) => !line.includes("boom")));
});

test("startScheduler: 실제 node-cron이 초 단위 표현식으로 작업을 부르고, stop 뒤에는 부르지 않는다", async () => {
  let runs = 0;
  const scheduler = startScheduler([{ name: "테스트", cron: "* * * * * *", run: async () => void (runs += 1) }], silent);
  await sleep(2300);
  await scheduler.stop();
  const atStop = runs;
  assert.ok(atStop >= 1, `1초마다 실행돼야 함 (실행 ${atStop}회)`);
  await sleep(1200);
  assert.equal(runs, atStop);
});

test("schedulerConfigFromEnv: 기본은 꺼짐, 기본 주기 5분·22시, 빈 값은 그 작업만 끔, 틀린 표현식은 시작 거부", () => {
  const saved = { ...process.env };
  try {
    delete process.env.SCHEDULER_ENABLED;
    delete process.env.GMAIL_SYNC_CRON;
    delete process.env.DAILY_REPORT_CRON;
    assert.deepEqual(schedulerConfigFromEnv(), { enabled: false, gmailSyncCron: "*/5 * * * *", dailyReportCron: "0 22 * * *" });
    process.env.SCHEDULER_ENABLED = "true";
    process.env.GMAIL_SYNC_CRON = "";
    process.env.DAILY_REPORT_CRON = "*/20 * * * * *";
    assert.deepEqual(schedulerConfigFromEnv(), { enabled: true, gmailSyncCron: null, dailyReportCron: "*/20 * * * * *" });
    process.env.DAILY_REPORT_CRON = "매일 밤";
    assert.throws(() => schedulerConfigFromEnv(), /DAILY_REPORT_CRON/);
  } finally {
    process.env = saved;
  }
});

// 익명화 샘플 메일로 만든 가짜 Gmail. skip(이미 저장한 ID)을 실제처럼 지킨다
async function fakeGmail(): Promise<{ fetch: FetchOrderEmails; calls: number }> {
  const orders: GmailOrderEmail[] = [];
  for (const { file, email } of await loadSampleEmails("tests/fixtures/emails")) {
    orders.push({ gmailId: file, receivedAt: email.sentAt ?? SMS_RECEIVED_AT, raw: await readFile(`tests/fixtures/emails/${file}`), rule: matchOrderEmail(email)!, email });
  }
  const state = {
    calls: 0,
    fetch: (async ({ skip }) => {
      state.calls += 1;
      const fresh = orders.filter((o) => !skip?.(o.gmailId));
      return { scanned: orders.length, skipped: orders.length - fresh.length, orders: fresh };
    }) as FetchOrderEmails,
  };
  return state;
}

test("Gmail 수집과 문자가 같은 대기열을 쓰면: 겹쳐 돌아도 같은 원본을 두 번 분석하지 않고, 다시 수집해도 저장하지 않는다", async () => {
  const db = open(freshPath());
  const { extract, calls } = await answerKeyExtractor();
  // 느린 AI. 수집 작업이 분석을 기다리는 동안 다음 수집이 겹치게 한다
  const processor = createProcessor(db, { extract: async (s) => (await sleep(5), extract(s)), model: "fake", log: silent });
  const gmail = await fakeGmail();
  const job = guardJob(
    "Gmail 수집",
    async () => {
      await syncGmailOrders(db, { fetch: gmail.fetch, days: 3, enqueue: processor.enqueue });
      await processor.idle();
    },
    silent,
  );

  const sms = await readFile("tests/fixtures/sms/sms-02.txt", "utf8");
  const first = job();
  // 수집 도중 문자 도착 + 서버 시작 대기열 처리 + 다음 수집 주기가 겹친다
  saveSms(db, { id: "sms-02", receivedAt: SMS_RECEIVED_AT, sender: null, text: sms });
  void processor.enqueue("sms-02");
  void processor.enqueueBacklog();
  const second = job();
  assert.deepEqual(await Promise.all([first, second]), ["done", "skipped"]);
  await processor.idle();

  // 메일 6건 중 06-forwarded는 04와 같은 내용이라 AI를 부르지 않는다. 메일 5 + 문자 1
  assert.equal(calls.length, 6);
  assert.equal(new Set(calls).size, calls.length, "같은 원본을 두 번 분석함");
  assert.equal(getRawInput(db, "sms-02")?.status, "processed");

  assert.equal(await job(), "done");
  assert.equal(gmail.calls, 2);
  assert.equal(calls.length, 6, "이미 저장한 메일을 다시 분석함");
});
