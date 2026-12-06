import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isStrongToken, type SmsRecord } from "../src/core/sms.ts";
import { createSmsApp } from "../src/integrations/sms/app.ts";
import { createSqliteSmsStore, type SmsStore } from "../src/integrations/sms/store.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import type { DatabaseSync } from "node:sqlite";

const TOKEN = "a".repeat(64);
// 가상 문자. 로그에 이 값이 하나라도 나오면 개인정보 노출로 본다
const FAKE_SMS = "[Web발신] 테스트카드 승인 홍*동 12,345원 일시불 12/06 21:30 MONEYLOG-SENTINEL";
const FAKE_SENDER = "SENDER-SENTINEL-0000";

let dir: string;
let db: DatabaseSync;
const logs: string[] = [];
const servers: Server[] = [];
// 응답 뒤에 AI 분석 큐로 넘긴 원본 ID
const queued: string[] = [];

async function listen(store: SmsStore): Promise<string> {
  const server = createSmsApp({ token: TOKEN, store, onSaved: (id) => queued.push(id), log: (line) => logs.push(line) }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let baseUrl: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-sms-"));
  db = openDatabase(join(dir, "private", "test.db"));
  baseUrl = await listen(createSqliteSmsStore(db));
});

after(async () => {
  for (const server of servers) server.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

function post(body: string, headers: Record<string, string> = {}, path = "/sms"): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, ...headers },
    body,
  });
}

async function storedRecords(): Promise<SmsRecord[]> {
  return db.prepare("SELECT id, received_at AS receivedAt, sender, text FROM raw_inputs WHERE source = 'sms' ORDER BY created_at").all().map((row) => ({ ...row }) as unknown as SmsRecord);
}

test("정상 요청은 원본을 저장한 뒤 201과 result: saved를 돌려준다", async () => {
  const response = await post(JSON.stringify({ text: FAKE_SMS, sender: ` ${FAKE_SENDER} ` }));
  assert.equal(response.status, 201);
  const body = (await response.json()) as { result: string; id: string; receivedAt: string; duplicate: boolean };
  assert.equal(body.result, "saved");
  assert.equal(body.duplicate, false);

  const records = await storedRecords();
  assert.equal(records.length, 1);
  assert.deepEqual(records[0], { id: body.id, receivedAt: body.receivedAt, sender: FAKE_SENDER, text: FAKE_SMS });
  assert.deepEqual(queued, [body.id]);
});

test("같은 문자를 다시 보내면 원본은 저장하고 saved로 답하되 AI 분석 큐에는 넣지 않는다", async () => {
  const before = queued.length;
  const response = await post(JSON.stringify({ text: FAKE_SMS, sender: FAKE_SENDER }));
  assert.equal(response.status, 201);
  const body = (await response.json()) as { result: string; id: string; duplicate: boolean };
  assert.deepEqual([body.result, body.duplicate], ["saved", true]);
  const row = db.prepare("SELECT status, duplicate_of FROM raw_inputs WHERE id = ?").get(body.id) as { status: string; duplicate_of: string };
  assert.equal(row.status, "duplicate");
  assert.equal(row.duplicate_of, (await storedRecords())[0]!.id);
  assert.equal(queued.length, before);
});

test("응답은 AI 분석을 기다리지 않는다", async () => {
  // 분석이 끝나지 않는 상황: onSaved가 영원히 끝나지 않는 작업을 시작해도 응답은 바로 온다
  const server = createSmsApp({ token: TOKEN, store: createSqliteSmsStore(db), onSaved: () => void new Promise(() => {}), log: () => {} }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push(server);
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/sms`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ text: "가상 문자 분석 대기" }),
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 201);
  const row = db.prepare("SELECT status FROM raw_inputs WHERE text = ?").get("가상 문자 분석 대기") as { status: string };
  assert.equal(row.status, "pending");
});

test("발신자 없이 본문만 와도 저장한다", async () => {
  const response = await post(JSON.stringify({ text: "가상 문자 본문", sender: "" }));
  assert.equal(response.status, 201);
  assert.equal((await storedRecords()).at(-1)?.sender, null);
});

test("토큰이 없거나 틀리면 401이고 저장하지 않는다", async () => {
  const before = (await storedRecords()).length;
  const cases: [Record<string, string>, string][] = [
    [{ Authorization: "" }, "auth_missing"],
    [{ Authorization: TOKEN }, "auth_missing"],
    [{ Authorization: `Bearer ${"b".repeat(64)}` }, "auth_invalid"],
    [{ Authorization: `Bearer ${TOKEN.slice(1)}` }, "auth_invalid"],
    [{ Authorization: `Bearer ${TOKEN}x` }, "auth_invalid"],
  ];
  for (const [headers, error] of cases) {
    const response = await post(JSON.stringify({ text: FAKE_SMS }), headers);
    assert.equal(response.status, 401, error);
    assert.deepEqual(await response.json(), { result: "error", error });
  }
  // 인증은 본문 파싱보다 먼저 한다
  const broken = await post("{not json", { Authorization: "Bearer wrong" });
  assert.equal(broken.status, 401);
  assert.equal((await storedRecords()).length, before);
});

test("잘못된 본문은 400이고 응답에 값 대신 필드 이름만 담는다", async () => {
  const before = (await storedRecords()).length;
  const cases: [string, Record<string, string>, string][] = [
    [JSON.stringify({}), {}, "invalid_body"],
    [JSON.stringify({ text: "   " }), {}, "invalid_body"],
    [JSON.stringify({ text: 12345 }), {}, "invalid_body"],
    [JSON.stringify({ text: "가상", sender: 1 }), {}, "invalid_body"],
    [JSON.stringify([FAKE_SMS]), {}, "invalid_body"],
    [`{"text": "${FAKE_SMS}"`, {}, "bad_json"],
    [`text=${FAKE_SMS}`, { "Content-Type": "application/x-www-form-urlencoded" }, "json_required"],
  ];
  for (const [body, headers, error] of cases) {
    const response = await post(body, headers);
    assert.equal(response.status, 400, `${error}: ${body.slice(0, 20)}`);
    const json = (await response.json()) as { result: string; error: string };
    assert.equal(json.result, "error");
    assert.equal(json.error, error);
    assert.ok(!JSON.stringify(json).includes("SENTINEL"));
  }
  assert.equal((await storedRecords()).length, before);
});

test("너무 큰 본문은 413, 없는 경로는 404다", async () => {
  assert.equal((await post(JSON.stringify({ text: "가".repeat(20_000) }))).status, 413);
  assert.equal((await post(JSON.stringify({ text: "가상" }), {}, "/other")).status, 404);
});

test("저장에 실패하면 2xx를 주지 않는다", async () => {
  const failingUrl = await listen({
    save: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  });
  const response = await fetch(`${failingUrl}/sms`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ text: FAKE_SMS }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { result: "error", error: "store_failed" });
});

test("로그에는 문자 본문, 발신자, 토큰이 남지 않는다", () => {
  assert.ok(logs.length >= 10);
  for (const line of logs) {
    assert.ok(!line.includes("SENTINEL"), line);
    assert.ok(!line.includes(TOKEN.slice(0, 16)), line);
  }
  assert.ok(logs.some((line) => line.includes("POST /sms 201 saved")));
  assert.ok(logs.some((line) => line.includes("401 auth_invalid")));
  // Bearer 없이 토큰만 넣은 경우 길이만 남는다
  assert.ok(logs.some((line) => line.includes("401 auth_missing Bearer 형식 아님 64자")));
  // 본문 오류는 필드 이름과 타입만 남긴다
  assert.ok(logs.some((line) => line.includes("400 invalid_body fields text | text=number")));
  assert.ok(logs.some((line) => line.includes("400 invalid_body fields text | text=string(3자)")));
  assert.ok(logs.some((line) => line.includes("400 invalid_body fields (body) | 본문 array")));
});

test("Bearer는 대소문자를 구분하지 않는다", async () => {
  for (const scheme of ["bearer", "BEARER"]) {
    const response = await post(JSON.stringify({ text: "가상 문자 본문" }), { Authorization: `${scheme} ${TOKEN}` });
    assert.equal(response.status, 201, scheme);
  }
});

test("토큰은 32바이트 이상 랜덤 값 길이여야 한다", () => {
  assert.equal(isStrongToken(""), false);
  assert.equal(isStrongToken("f".repeat(63)), false);
  assert.equal(isStrongToken("f".repeat(64)), true);
  assert.equal(isStrongToken("A_-".repeat(14)), false);
  assert.equal(isStrongToken("A_-".repeat(15)), true);
  assert.equal(isStrongToken("짧은 토큰 아님 ".repeat(10)), false);
});
