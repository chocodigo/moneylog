import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sourceFromEmail, sourceFromSms, type SpendingRecord, type SpendingSource } from "../../core/spending.ts";
import { loadSampleEmails } from "../sampleEmails.ts";
import { analyzeSpending, extractWithOllama, ollamaOptionsFromEnv } from "./client.ts";

// 익명화 샘플(tests/fixtures)을 실제 Ollama로 분석하고 expected.json과 비교한다
// 결과 파일에는 샘플 내용이 들어가므로 Git 제외 폴더에 쓴다
const FIXTURES = "tests/fixtures";
const OUTPUT = "data/private/eval/ai-extraction.json";
// 문자 샘플 파일에는 수신 시각이 없다. 연도 추출용으로 샘플 수집일을 고정해 쓴다
const SMS_RECEIVED_AT = "2026-12-06T23:00:00+09:00";

interface Expected {
  event_type: string;
  merchant: string | null;
  paid_amount: number | null;
  category: string | null;
  classification: string | null;
  confirmation: string;
  counts_toward_confirmed_total: boolean;
  times: { approved_at?: string | null; ordered_at?: string | null };
}
interface Sample {
  id: string;
  input_file: string;
  provenance: string;
  same_input_as?: string;
  expected: Expected;
}

async function loadExpected(dir: string): Promise<Sample[]> {
  const json = JSON.parse(await readFile(path.join(FIXTURES, dir, "expected.json"), "utf8")) as { samples: Sample[] };
  return json.samples.filter((s) => s.provenance === "real_anonymized");
}

function sameTime(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return (a ?? null) === (b ?? null);
  if (!a.includes("T") || !b.includes("T")) return a === b;
  return new Date(a).getTime() === new Date(b).getTime();
}

// 추출: 원문에서 값을 정확히 뽑았는가 / 분류: 이벤트 유형과 카테고리를 맞췄는가 / 상태: 확정·합계 포함 여부
const EXTRACTION_FIELDS = ["merchant", "paid_amount", "approved_at", "ordered_at"] as const;
const CLASSIFICATION_FIELDS = ["event_type", "category"] as const;
const STATUS_FIELDS = ["classification", "confirmation", "counts_toward_confirmed_total"] as const;
type Field = (typeof EXTRACTION_FIELDS)[number] | (typeof CLASSIFICATION_FIELDS)[number] | (typeof STATUS_FIELDS)[number];

function compare(record: SpendingRecord, expected: Expected): Record<Field, { ok: boolean; got: unknown; want: unknown }> {
  // expected.paid_amount는 결제(PAYMENT)의 실제 결제금액이다. 결제가 아니면 null이 정답
  const paid = record.eventType === "PAYMENT" ? record.amount : null;
  const pairs: Record<Field, [unknown, unknown]> = {
    merchant: [record.merchant, expected.merchant],
    paid_amount: [paid, expected.paid_amount],
    approved_at: [record.times.approvedAt, expected.times.approved_at ?? null],
    ordered_at: [record.times.orderedAt, expected.times.ordered_at ?? null],
    event_type: [record.eventType, expected.event_type],
    category: [record.category, expected.category],
    classification: [record.classification, expected.classification],
    confirmation: [record.confirmation, expected.confirmation],
    counts_toward_confirmed_total: [record.countsTowardConfirmedTotal, expected.counts_toward_confirmed_total],
  };
  return Object.fromEntries(
    Object.entries(pairs).map(([field, [got, want]]) => [
      field,
      { ok: field.endsWith("_at") ? sameTime(got as string, want as string) : got === want, got, want },
    ]),
  ) as Record<Field, { ok: boolean; got: unknown; want: unknown }>;
}

async function main() {
  const options = ollamaOptionsFromEnv();
  const emails = await loadSampleEmails(path.join(FIXTURES, "emails"));
  const cases: { sample: Sample; source: SpendingSource }[] = [];

  for (const sample of await loadExpected("emails")) {
    const email = emails.find((e) => e.file === sample.input_file);
    if (!email) throw new Error(`${sample.input_file} 없음`);
    cases.push({ sample, source: sourceFromEmail(sample.id, email.email) });
  }
  for (const sample of await loadExpected("sms")) {
    const text = await readFile(path.join(FIXTURES, "sms", sample.input_file), "utf8");
    cases.push({ sample, source: sourceFromSms({ id: sample.id, receivedAt: SMS_RECEIVED_AT, sender: null, text }) });
  }

  // 첫 호출은 모델 로딩 시간이 들어가므로 따로 잰다
  const warmup = await extractWithOllama(cases[0]!.source, options);
  console.log(`모델 ${options.model}, 첫 호출(모델 로딩 포함) ${warmup.durationMs}ms, 결과 ${warmup.ok ? "ok" : warmup.error}\n`);

  const results: {
    id: string;
    durationMs: number;
    failed: Field[];
    skipped: Field[];
    fields: ReturnType<typeof compare>;
    record: SpendingRecord;
  }[] = [];
  for (const { sample, source } of cases) {
    const { record, durationMs } = await analyzeSpending(source, options);
    const fields = compare(record, sample.expected);
    // 06-forwarded의 합계 제외는 저장 단계의 입력 중복 방지(src/integrations/db) 몫이라 추출 채점에서 뺀다
    const skipped: Field[] = sample.same_input_as ? ["counts_toward_confirmed_total"] : [];
    const failed = (Object.keys(fields) as Field[]).filter((f) => !fields[f].ok && !skipped.includes(f));
    results.push({ id: sample.id, durationMs, failed, skipped, fields, record });

    console.log(`${failed.length === 0 ? "PASS" : "FAIL"} ${sample.id.padEnd(13)} ${String(durationMs).padStart(6)}ms  ${record.eventType} ${record.merchant ?? "-"} ${record.amount ?? `(${record.llmAmount ?? "-"}, ${record.amountStatus})`} ${record.category ?? "-"} ${record.confirmation}`);
    for (const f of failed) console.log(`     ${f}: got ${JSON.stringify(fields[f].got)}, want ${JSON.stringify(fields[f].want)}`);
    if (skipped.length) console.log(`     (채점 제외: ${skipped.join(", ")} — 입력 중복 방지는 저장 단계)`);
  }

  const rate = (fields: readonly Field[]) => {
    let ok = 0;
    let total = 0;
    for (const r of results) {
      for (const f of fields) {
        if (r.skipped.includes(f)) continue;
        total += 1;
        if (r.fields[f].ok) ok += 1;
      }
    }
    return { ok, total, pct: total ? Math.round((ok / total) * 1000) / 10 : 0 };
  };
  const perField = Object.fromEntries(
    ([...EXTRACTION_FIELDS, ...CLASSIFICATION_FIELDS, ...STATUS_FIELDS] as Field[]).map((f) => [f, rate([f])]),
  );
  // 코드 가드 전 LLM 원래 판단의 정확도
  const raw = {
    event_type: results.filter((r) => r.record.llm.eventType === r.fields.event_type.want).length,
    paid_amount: results.filter((r) => {
      const want = r.fields.paid_amount.want;
      return want === null ? true : r.record.llmAmount === want;
    }).length,
  };
  const durations = results.map((r) => r.durationMs).sort((a, b) => a - b);
  const summary = {
    samples: results.length,
    passed: results.filter((r) => r.failed.length === 0).length,
    extraction: rate(EXTRACTION_FIELDS),
    classification: rate(CLASSIFICATION_FIELDS),
    status: rate(STATUS_FIELDS),
    perField,
    rawLlm: raw,
    latencyMs: {
      warmup: warmup.durationMs,
      avg: Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
      median: durations[Math.floor(durations.length / 2)],
      max: durations.at(-1),
    },
  };

  console.log(`\n통과 ${summary.passed}/${summary.samples}`);
  console.log(`추출 정확도 ${summary.extraction.ok}/${summary.extraction.total} (${summary.extraction.pct}%)  [가맹점명, 결제금액, 승인 시각, 주문 시각]`);
  console.log(`분류 정확도 ${summary.classification.ok}/${summary.classification.total} (${summary.classification.pct}%)  [이벤트 유형, 카테고리]`);
  console.log(`상태 정확도 ${summary.status.ok}/${summary.status.total} (${summary.status.pct}%)  [확정 상태, 합계 포함]`);
  for (const [f, r] of Object.entries(perField)) console.log(`  ${f.padEnd(30)} ${r.ok}/${r.total}`);
  console.log(`코드 가드 전 LLM: 이벤트 유형 ${raw.event_type}/${results.length}, 결제금액(PAYMENT 정답 기준) ${raw.paid_amount}/${results.length}`);
  console.log(`응답 시간: 평균 ${summary.latencyMs.avg}ms, 중앙값 ${summary.latencyMs.median}ms, 최대 ${summary.latencyMs.max}ms (첫 호출 ${warmup.durationMs}ms)`);

  await mkdir(path.dirname(OUTPUT), { recursive: true, mode: 0o700 });
  await writeFile(OUTPUT, JSON.stringify({ model: options.model, at: new Date().toISOString(), summary, results }, null, 2), { mode: 0o600 });
  console.log(`\n상세 결과: ${OUTPUT}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
