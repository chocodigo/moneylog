import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  comparableTime,
  DEFAULT_DUPLICATE_CONFIG,
  findDuplicateCandidates,
  normalizeMerchant,
  type DuplicateCheckEvent,
} from "../src/core/duplicates.ts";
import type { ExtractionOutcome, LlmExtraction, SpendingRecord, SpendingSource } from "../src/core/spending.ts";
import { openDatabase } from "../src/integrations/db/database.ts";
import { getRawInput, linkTopUp, listEvents, saveEmail, saveSms, summarize } from "../src/integrations/db/repository.ts";
import { createProcessor, type Extractor } from "../src/integrations/processing.ts";
import { loadSampleEmails } from "../src/integrations/sampleEmails.ts";
import { importLegacyInbox } from "../src/integrations/sms/store.ts";

// 문자 샘플 파일에는 수신 시각이 없다. 샘플 수집일 23:00 KST로 고정한다 (spending.test.ts와 같은 값)
const SMS_RECEIVED_AT = "2026-12-06T14:00:00.000Z";

let dir: string;
const opened: DatabaseSync[] = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "moneylog-db-"));
});
after(async () => {
  for (const db of opened) if (db.isOpen) db.close();
  await rm(dir, { recursive: true, force: true });
});

let counter = 0;
function freshDb(): { db: DatabaseSync; path: string } {
  const path = join(dir, `t${++counter}.db`);
  const db = openDatabase(path);
  opened.push(db);
  return { db, path };
}

const silent = () => {};

interface Sample {
  id: string;
  input_file: string;
  expected: { event_type: LlmExtraction["event_type"]; merchant: string | null; paid_amount: number | null; category: LlmExtraction["category"] };
}
const readSamples = async (folder: string) =>
  (JSON.parse(await readFile(`tests/fixtures/${folder}/expected.json`, "utf8")) as { samples: Sample[] }).samples;

// 정답(expected.json)을 그대로 돌려주는 가짜 AI. 저장·중복 로직만 시험하려고 LLM 오차를 뺀다
async function answerKeyExtractor(): Promise<{ extract: Extractor; calls: string[] }> {
  const byText = new Map<string, Sample>();
  const emails = await loadSampleEmails("tests/fixtures/emails");
  for (const sample of await readSamples("emails")) {
    const email = emails.find((e) => e.file === sample.input_file)!.email;
    // 04·06-forwarded는 본문이 같다. 먼저 받은 04의 정답을 쓴다
    const key = `제목: ${email.subject}\n${email.bodyText}`;
    if (!byText.has(key)) byText.set(key, sample);
  }
  for (const sample of await readSamples("sms")) byText.set(await readFile(`tests/fixtures/sms/${sample.input_file}`, "utf8"), sample);
  const calls: string[] = [];
  const extract: Extractor = async (source: SpendingSource): Promise<ExtractionOutcome> => {
    const sample = byText.get(source.text);
    assert.ok(sample, "원본 텍스트가 저장 중에 바뀌었다");
    calls.push(sample.id);
    const e = sample.expected;
    return {
      ok: true,
      data: {
        event_type: e.event_type,
        merchant: e.merchant,
        payment_method: null,
        items: [],
        paid_amount: e.paid_amount,
        amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null },
        category: e.category,
      },
    };
  };
  return { extract, calls };
}

// 실제 익명화 샘플 13건(메일 6, 문자 7)을 저장한다. 메일은 Gmail ID를 파일 이름으로 둔다
async function ingestFixtures(db: DatabaseSync): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  const emails = await loadSampleEmails("tests/fixtures/emails");
  for (const sample of await readSamples("emails")) {
    const { email } = emails.find((e) => e.file === sample.input_file)!;
    const raw = await readFile(`tests/fixtures/emails/${sample.input_file}`);
    const saved = saveEmail(db, { externalId: `gmail-${sample.id}`, receivedAt: email.sentAt, raw, email });
    ids.set(sample.id, saved!.id);
  }
  for (const sample of await readSamples("sms")) {
    const text = await readFile(`tests/fixtures/sms/${sample.input_file}`, "utf8");
    const saved = saveSms(db, { id: `sms-id-${sample.id}`, receivedAt: SMS_RECEIVED_AT, sender: null, text });
    ids.set(sample.id, saved.id);
  }
  return ids;
}

test("실제 샘플 13건: 원본 보존, 06-forwarded 입력 중복, 메일·문자 중복 후보가 pairs/expected.json과 같다", async () => {
  const { db } = freshDb();
  const ids = await ingestFixtures(db);
  const { extract, calls } = await answerKeyExtractor();
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();

  // 원본은 13건 모두 남고, 06은 04의 중복 입력이라 AI를 부르지 않는다
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM raw_inputs").get() as { n: number }).n, 13);
  const dup = getRawInput(db, ids.get("06-forwarded")!)!;
  assert.deepEqual([dup.status, dup.duplicateOf], ["duplicate", ids.get("04-forwarded")]);
  assert.equal(calls.length, 12);
  assert.ok(!calls.includes("06-forwarded"));
  const blob = db.prepare("SELECT raw_mime FROM raw_inputs WHERE id = ?").get(ids.get("05-kcp")!) as { raw_mime: Uint8Array };
  assert.deepEqual(Buffer.from(blob.raw_mime), await readFile("tests/fixtures/emails/05-kcp.eml"), "메일 원본 바이트 보존");

  const pairs = JSON.parse(await readFile("tests/fixtures/pairs/expected.json", "utf8")) as {
    pairs: { pair_id: string; email: string; sms: string; paid_amount: number; merchant_normalized: string; likelihood: string; time_gap_minutes: number }[];
  };
  const eventOf = (sampleId: string) => (db.prepare("SELECT id FROM spending_events WHERE raw_input_id = ?").get(ids.get(sampleId)!) as { id: number }).id;
  const sampleIdOf = (file: string) => file.split("/")[1]!.replace(/\.(eml|txt)$/, "");
  const got = db.prepare("SELECT * FROM duplicate_candidates ORDER BY amount").all() as Record<string, unknown>[];
  assert.equal(got.length, pairs.pairs.length, "후보 수 (not_pairs, 쿠팡이츠·쿠팡은 후보가 아니다)");
  for (const pair of pairs.pairs) {
    const row = got.find((r) => r.email_event_id === eventOf(sampleIdOf(pair.email)) && r.sms_event_id === eventOf(sampleIdOf(pair.sms)));
    assert.ok(row, pair.pair_id);
    assert.equal(row.likelihood, pair.likelihood, pair.pair_id);
    assert.equal(row.amount, pair.paid_amount, pair.pair_id);
    assert.equal(row.merchant_normalized, pair.merchant_normalized, pair.pair_id);
    assert.equal(Math.floor(Number(row.time_gap_seconds) / 60), pair.time_gap_minutes, pair.pair_id);
    assert.deepEqual([row.email_time_kind, row.sms_time_kind], ["승인", "승인"], pair.pair_id);
  }

  // 중복 후보는 표시만 한다: 양쪽 이벤트가 모두 남아 있다
  assert.equal(listEvents(db).length, 12);

  const s = summarize(db);
  assert.deepEqual(s.confirmed, { count: 11, amount: 253_795 });
  // 미분류(sms-02·03·04·06)도 금액이 검증되면 확정 소비에 들어가고, 따로 센다
  assert.deepEqual(s.uncategorized, { count: 4, amount: 79_690 });
  assert.equal(s.unconfirmed.count, 1, "sms-05 네이버페이 출금 (UNKNOWN)");
  assert.deepEqual(s.duplicateCandidates, { high: 3, low: 0, amount: 43_790 });
  assert.equal(s.paymentTimeUnknown, 3, "03·04-forwarded(날짜만 있는 주문일자), sms-01(시각 없음)");
  assert.deepEqual(s.raw, { pending: 0, processing: 0, processed: 12, failed: 0, duplicate: 1 });
});

test("서버를 다시 시작해도(DB를 닫고 다시 열어도) 원본과 처리 결과가 남는다", async () => {
  const { db, path } = freshDb();
  await ingestFixtures(db);
  const { extract } = await answerKeyExtractor();
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();
  const before = summarize(db);
  db.close();

  const reopened = openDatabase(path);
  opened.push(reopened);
  assert.deepEqual(summarize(reopened), before);
  assert.equal((reopened.prepare("SELECT COUNT(*) AS n FROM raw_inputs").get() as { n: number }).n, 13);
});

test("같은 Gmail 메시지는 다시 저장하지 않는다", async () => {
  const { db } = freshDb();
  const { email } = (await loadSampleEmails("tests/fixtures/emails"))[0]!;
  const raw = new Uint8Array([1, 2, 3]);
  assert.ok(saveEmail(db, { externalId: "m1", receivedAt: null, raw, email }));
  assert.equal(saveEmail(db, { externalId: "m1", receivedAt: null, raw, email }), null);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM raw_inputs").get() as { n: number }).n, 1);
});

test("같은 문자는 수신 시각 10분 안에 다시 오면 중복 입력, 그 뒤면 새 결제로 본다", () => {
  const { db } = freshDb();
  // 승인 시각이 없는 짧은 형식(sms-01과 같은 모양의 가상 문장): 다른 날 같은 결제면 본문이 같다
  const text = "[현대카드] 12,500원 승인 가상카페";
  const first = saveSms(db, { id: "a", receivedAt: "2026-12-06T01:00:00.000Z", sender: "1588", text });
  const resend = saveSms(db, { id: "b", receivedAt: "2026-12-06T01:10:00.000Z", sender: "1588", text });
  const nextDay = saveSms(db, { id: "c", receivedAt: "2026-12-07T01:00:00.000Z", sender: "1588", text });
  const otherSender = saveSms(db, { id: "d", receivedAt: "2026-12-07T01:01:00.000Z", sender: "1577", text });
  assert.equal(first.duplicateOf, null);
  assert.equal(resend.duplicateOf, "a");
  assert.equal(nextDay.duplicateOf, null);
  assert.equal(otherSender.duplicateOf, null);
  assert.equal(getRawInput(db, "b")!.status, "duplicate");
});

test("AI 처리에 실패하면 원본은 failed로 남고, 다시 처리할 수 있다", async () => {
  const { db } = freshDb();
  saveSms(db, { id: "s1", receivedAt: SMS_RECEIVED_AT, sender: null, text: "[현대카드] 12,500원 승인 가상카페" });
  const failing = createProcessor(db, { extract: async () => ({ ok: false, error: "timeout" }), model: "fake", log: silent });
  await failing.enqueue("s1");
  let raw = getRawInput(db, "s1")!;
  assert.deepEqual([raw.status, raw.attempts, raw.lastError], ["failed", 1, "timeout"]);
  assert.equal(listEvents(db).length, 0, "실패를 판별 불가 이벤트로 저장하지 않는다");

  // 예외가 나도 같다
  const throwing = createProcessor(db, { extract: async () => { throw new TypeError("boom"); }, model: "fake", log: silent });
  await throwing.enqueueBacklog();
  assert.equal(getRawInput(db, "s1")!.attempts, 2);

  // 자동 재시도 횟수(기본 3)를 넘기면 서버 시작 시에는 건너뛰고, 수동 재처리(db:process)에서만 다시 한다
  await failing.enqueueBacklog();
  assert.equal(getRawInput(db, "s1")!.attempts, 3);
  await failing.enqueueBacklog();
  assert.equal(getRawInput(db, "s1")!.attempts, 3);

  const ok = createProcessor(db, {
    extract: async () => ({
      ok: true,
      data: {
        event_type: "PAYMENT", merchant: "가상카페", payment_method: null, items: [], paid_amount: 12500,
        amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: "식비",
      },
    }),
    model: "fake",
    log: silent,
  });
  await ok.enqueueBacklog({ includeExhausted: true });
  raw = getRawInput(db, "s1")!;
  assert.deepEqual([raw.status, raw.lastError], ["processed", null]);
  assert.equal(summarize(db).confirmed.amount, 12500);
});

test("재처리하면 같은 이벤트를 덮어쓰고 중복 후보를 두 번 만들지 않는다", async () => {
  const { db } = freshDb();
  const ids = await ingestFixtures(db);
  const { extract } = await answerKeyExtractor();
  const processor = createProcessor(db, { extract, model: "fake", log: silent });
  await processor.enqueueBacklog();
  const eventsBefore = listEvents(db).map((e) => e.id);
  db.prepare("UPDATE raw_inputs SET status = 'pending' WHERE id = ?").run(ids.get("sms-04")!);
  await processor.enqueueBacklog();
  assert.deepEqual(listEvents(db).map((e) => e.id), eventsBefore);
  assert.equal(summarize(db).duplicateCandidates.high, 3);
});

test("충전은 결제와 따로 저장되고 합계에서 빠지며, 충전·결제는 다대다로 연결할 수 있다", async () => {
  const { db } = freshDb();
  const fake = (id: string, text: string, data: Partial<LlmExtraction>) => {
    saveSms(db, { id, receivedAt: SMS_RECEIVED_AT, sender: null, text });
    return { id, data };
  };
  // 가상 문장 (충전 실제 샘플은 아직 없다)
  const inputs = [
    fake("t1", "[카카오페이] 카카오페이머니 50,000원 충전 완료", { event_type: "TOP_UP", paid_amount: 50000 }),
    fake("t2", "[카카오페이] 카카오페이머니 30,000원 충전 완료", { event_type: "TOP_UP", paid_amount: 30000 }),
    fake("p1", "[카카오페이] 가상식당 결제 승인 45,000원", { merchant: "가상식당", paid_amount: 45000, category: "식비" }),
    fake("p2", "[카카오페이] 가상마트 결제 승인 20,000원", { merchant: "가상마트", paid_amount: 20000 }),
  ];
  const byId = new Map(inputs.map((i) => [i.id, i.data]));
  const extract: Extractor = async (source) => ({
    ok: true,
    data: {
      event_type: "PAYMENT", merchant: null, payment_method: null, items: [], paid_amount: null,
      amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: null,
      ...byId.get(source.sourceId),
    },
  });
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();

  const s = summarize(db);
  assert.deepEqual(s.topUps, { count: 2, amount: 80000 });
  assert.deepEqual(s.confirmed, { count: 2, amount: 65000 }, "충전 금액은 소비 합계에 없다");
  assert.deepEqual(s.uncategorized, { count: 1, amount: 20000 });

  const event = (raw: string) => listEvents(db).find((e) => e.rawInputId === raw)!.id;
  linkTopUp(db, event("t1"), event("p1"), 40000);
  linkTopUp(db, event("t2"), event("p1"), 5000);
  linkTopUp(db, event("t1"), event("p2"), null);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM topup_payment_links").get() as { n: number }).n, 3);
  assert.deepEqual(summarize(db).confirmed, s.confirmed, "연결해도 합계는 그대로 (자동 배분 없음)");
});

test("가맹점명 정규화 (PRD 7장)", () => {
  assert.equal(normalizeMerchant("쿠팡(주)"), "쿠팡");
  assert.equal(normalizeMerchant("쿠팡(쿠페이)"), "쿠팡");
  assert.equal(normalizeMerchant("쿠팡 ( 쿠페이 )"), "쿠팡");
  assert.equal(normalizeMerchant("㈜컬리"), "컬리");
  assert.equal(normalizeMerchant("주식회사 컬리"), "컬리");
  assert.equal(normalizeMerchant("쿠팡이츠"), "쿠팡이츠");
  assert.equal(normalizeMerchant(null), null);
});

test("중복 후보 시간 기준: 5분 이내 높음, 60분 이내 낮음, 그 밖은 후보 아님 (경계 포함, 설정 가능)", () => {
  const base = "2026-12-06T12:00:00+09:00";
  const at = (seconds: number) => new Date(new Date(base).getTime() + seconds * 1000).toISOString();
  const ev = (id: number, source: "email" | "sms", seconds: number, over: Partial<DuplicateCheckEvent> = {}): DuplicateCheckEvent => ({
    id, userId: "me", source, eventType: "PAYMENT", amount: 10000, merchantNormalized: "쿠팡", time: { at: at(seconds), kind: "승인" }, ...over,
  });
  const email = ev(1, "email", 0);
  const likelihood = (other: DuplicateCheckEvent, config = DEFAULT_DUPLICATE_CONFIG) => findDuplicateCandidates(email, [other], config)[0]?.likelihood ?? null;
  assert.equal(likelihood(ev(2, "sms", 300)), "높음");
  assert.equal(likelihood(ev(2, "sms", -301)), "낮음");
  assert.equal(likelihood(ev(2, "sms", 3600)), "낮음");
  assert.equal(likelihood(ev(2, "sms", 3601)), null);
  assert.equal(likelihood(ev(2, "email", 0)), null, "같은 출처끼리는 후보가 아니다");
  assert.equal(likelihood(ev(2, "sms", 0, { userId: "other" })), null, "다른 사용자");
  assert.equal(likelihood(ev(2, "sms", 0, { amount: 10001 })), null, "금액 다름");
  assert.equal(likelihood(ev(2, "sms", 0, { amount: null })), null, "미확인 금액은 비교하지 않는다");
  assert.equal(likelihood(ev(2, "sms", 0, { merchantNormalized: "쿠팡이츠" })), null);
  assert.equal(likelihood(ev(2, "sms", 0, { eventType: "TOP_UP" })), null);
  assert.equal(likelihood(ev(2, "sms", 0, { time: null })), null, "날짜만 있는 주문일자 등 비교할 시각이 없으면 후보 아님");
  assert.equal(likelihood(ev(2, "sms", 120), { ...DEFAULT_DUPLICATE_CONFIG, highMinutes: 1 }), "낮음");
});

test("승인·주문 시:분이 없으면 결제 시각 미확인: 수신·전달 시각으로 중복 후보를 만들지 않는다", async () => {
  const times = (over: Partial<SpendingRecord["times"]>): Pick<SpendingRecord, "times"> => ({
    times: { orderedAt: null, approvedAt: null, receivedAt: "2026-12-03T13:19:58.000Z", precision: null, yearSource: null, ...over },
  });
  assert.equal(comparableTime(times({ orderedAt: "2026-11-21" })), null, "네이버페이 전달 메일: 날짜만 있는 주문일자 + 전달 시각");
  assert.equal(comparableTime(times({})), null, "시각 없는 문자(sms-01 형식)");
  assert.deepEqual(comparableTime(times({ orderedAt: "2026-12-06T12:00:00+09:00" })), { at: "2026-12-06T12:00:00+09:00", kind: "주문" });
  assert.deepEqual(comparableTime(times({ approvedAt: "2026-12-06T12:01:00+09:00", orderedAt: "2026-12-06T12:00:00+09:00" }))?.kind, "승인");

  // 실제 전달 메일(04-forwarded)과, 그 전달 시각에 승인된 같은 가맹점·금액 문자. 이전 규칙(수신 시각 대체)이면 높음 후보였다
  const { db } = freshDb();
  const { email } = (await loadSampleEmails("tests/fixtures/emails")).find((e) => e.file === "04-forwarded.eml")!;
  const raw = await readFile("tests/fixtures/emails/04-forwarded.eml");
  saveEmail(db, { externalId: "gmail-04", receivedAt: email.sentAt, raw, email });
  saveSms(db, { id: "sms-same", receivedAt: "2026-12-03T13:20:00.000Z", sender: null, text: "[Web발신]\n컬리N마트 28,890원 승인 12/03 22:19" });
  const extract: Extractor = async () => ({
    ok: true,
    data: {
      event_type: "PAYMENT", merchant: "컬리N마트", payment_method: null, items: [], paid_amount: 28890,
      amount_breakdown: { items_total: null, discount: null, shipping_fee: null, order_total: null }, category: "식비",
    },
  });
  await createProcessor(db, { extract, model: "fake", log: silent }).enqueueBacklog();
  // 가맹점·금액·출처 조건은 모두 맞는다. 후보가 없는 이유는 결제 시각뿐이다
  assert.deepEqual(
    listEvents(db).map((e) => [e.source, e.merchantNormalized, e.amount]).sort(),
    [["email", "컬리N마트", 28890], ["sms", "컬리N마트", 28890]],
  );
  const s = summarize(db);
  assert.equal(s.confirmed.count, 2, "결제 시각이 미확인이어도 금액이 검증되면 결제 확정");
  assert.deepEqual(s.duplicateCandidates, { high: 0, low: 0, amount: 0 });
  assert.equal(s.paymentTimeUnknown, 1, "전달 메일 한 건");
});

test("이전 JSONL 문자를 같은 ID로 한 번만 옮긴다", async () => {
  const { db } = freshDb();
  const path = join(dir, "legacy", "inbox.jsonl");
  await mkdir(join(dir, "legacy"));
  const lines = [
    { id: "old-1", receivedAt: "2026-12-06T09:41:00.000Z", sender: null, text: "가상 문자 1" },
    { id: "old-2", receivedAt: "2026-12-06T09:42:00.000Z", sender: "1588", text: "가상 문자 2" },
  ];
  await writeFile(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  assert.equal(await importLegacyInbox(db, path), 2);
  assert.equal(await importLegacyInbox(db, path), 0);
  assert.equal(getRawInput(db, "old-2")!.text, "가상 문자 2");
  assert.equal(await importLegacyInbox(db, join(dir, "none.jsonl")), 0);
});
