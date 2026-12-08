// 익명화 실제 샘플 13건(메일 6, 문자 7)을 DB에 넣는 테스트 도우미. storage·report 테스트가 같이 쓴다
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import type { ExtractionOutcome, LlmExtraction, SpendingSource } from "../src/core/spending.ts";
import { saveEmail, saveSms } from "../src/integrations/db/repository.ts";
import type { Extractor } from "../src/integrations/processing.ts";
import { loadSampleEmails } from "../src/integrations/sampleEmails.ts";

// 문자 샘플 파일에는 수신 시각이 없다. 샘플 수집일 23:00 KST로 고정한다 (spending.test.ts와 같은 값)
export const SMS_RECEIVED_AT = "2026-12-06T14:00:00.000Z";

interface Sample {
  id: string;
  input_file: string;
  expected: { event_type: LlmExtraction["event_type"]; merchant: string | null; paid_amount: number | null; category: LlmExtraction["category"] };
}
const readSamples = async (folder: string) =>
  (JSON.parse(await readFile(`tests/fixtures/${folder}/expected.json`, "utf8")) as { samples: Sample[] }).samples;

// 정답(expected.json)을 그대로 돌려주는 가짜 AI. 저장·중복 로직만 시험하려고 LLM 오차를 뺀다
export async function answerKeyExtractor(): Promise<{ extract: Extractor; calls: string[] }> {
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
export async function ingestFixtures(db: DatabaseSync): Promise<Map<string, string>> {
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

