import { z } from "zod";
import { loadEnv } from "../env.ts";
import { QUERY_SYSTEM_PROMPT, buildQueryUserPrompt, llmQuerySchema, type LlmQuery } from "../../core/query.ts";
import { REPLY_SYSTEM_PROMPT, buildReplyUserPrompt, llmReplySchema, type LlmReply } from "../../core/reply.ts";
import {
  EXTRACTION_SYSTEM_PROMPT,
  buildExtractionUserPrompt,
  finalizeExtraction,
  llmExtractionSchema,
  type ExtractionOutcome,
  type SpendingRecord,
  type SpendingSource,
} from "../../core/spending.ts";

export interface OllamaOptions {
  host: string;
  model: string;
  timeoutMs: number;
  // 테스트에서 가짜 fetch를 넣는다
  fetch?: typeof fetch;
}

export function ollamaOptionsFromEnv(): OllamaOptions {
  loadEnv();
  return {
    host: process.env.OLLAMA_HOST || "http://localhost:11434",
    model: process.env.OLLAMA_MODEL || "qwen3.5:9b",
    timeoutMs: Number(process.env.OLLAMA_TIMEOUT_MS) || 60_000,
  };
}

const responseFormat = z.toJSONSchema(llmExtractionSchema);

export type ExtractionResult = ExtractionOutcome & { durationMs: number };

// 형식 오류(깨진 JSON, 스키마 불일치)는 한 번만 다시 묻는다. 타임아웃과 연결 오류는 다시 묻지 않는다
const RETRYABLE = new Set(["invalid_json", "schema_mismatch", "empty_response"]);

export async function extractWithOllama(source: SpendingSource, options: OllamaOptions): Promise<ExtractionResult> {
  const started = Date.now();
  let outcome = await requestOnce(source, options);
  if (!outcome.ok && RETRYABLE.has(outcome.error)) outcome = await requestOnce(source, options);
  return { ...outcome, durationMs: Date.now() - started };
}

function requestOnce(source: SpendingSource, options: OllamaOptions): Promise<ExtractionOutcome> {
  return chatJson(llmExtractionSchema, responseFormat, EXTRACTION_SYSTEM_PROMPT, buildExtractionUserPrompt(source), options);
}

// 형식을 강제한 JSON 응답 한 번. 결제 추출, 답장 해석(Task 9), 조회 해석(Task 16)이 같이 쓴다
async function chatJson<T>(
  schema: z.ZodType<T>,
  format: unknown,
  system: string,
  user: string,
  options: OllamaOptions,
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${options.host}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs),
      body: JSON.stringify({
        model: options.model,
        stream: false,
        // qwen3.5는 사고 과정을 먼저 쓰면 응답이 몇 배 느려진다. 형식은 format으로 강제한다
        think: false,
        format,
        options: { temperature: 0, seed: 42, num_ctx: 8192 },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
  } catch (error) {
    const name = (error as Error).name;
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_failed" };
  }

  if (!response.ok) return { ok: false, error: `http_${response.status}` };

  let content: unknown;
  try {
    const body = (await response.json()) as { message?: { content?: unknown } };
    content = body.message?.content;
  } catch (error) {
    // 본문을 읽는 도중에도 타임아웃이 날 수 있다
    return { ok: false, error: (error as Error).name === "TimeoutError" ? "timeout" : "invalid_response" };
  }
  if (typeof content !== "string" || content.trim() === "") return { ok: false, error: "empty_response" };

  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return { ok: false, error: "schema_mismatch" };
  return { ok: true, data: parsed.data };
}

const replyFormat = z.toJSONSchema(llmReplySchema);

// 충전 질문에 대한 답장을 구조화한다 (Task 9). 형식 오류만 한 번 다시 묻는다. 값 검증은 core/reply.ts의 decideReply가 한다
export async function interpretReplyWithOllama(text: string, options: OllamaOptions): Promise<{ ok: true; data: LlmReply } | { ok: false; error: string }> {
  const ask = () => chatJson(llmReplySchema, replyFormat, REPLY_SYSTEM_PROMPT, buildReplyUserPrompt(text), options);
  const first = await ask();
  return !first.ok && RETRYABLE.has(first.error) ? ask() : first;
}

const queryFormat = z.toJSONSchema(llmQuerySchema);

// 소비 조회 질문에서 의도·조건만 뽑는다 (Task 16). 규칙으로 해석하지 못한 질문만 온다. 값 검증은 core/query.ts의 resolveLlmQuery가 한다
export async function interpretQueryWithOllama(text: string, options: OllamaOptions): Promise<{ ok: true; data: LlmQuery } | { ok: false; error: string }> {
  const ask = () => chatJson(llmQuerySchema, queryFormat, QUERY_SYSTEM_PROMPT, buildQueryUserPrompt(text), options);
  const first = await ask();
  return !first.ok && RETRYABLE.has(first.error) ? ask() : first;
}

// 리포트 요약 문장을 쓴다. 형식 강제 없이 글만 받는다. 실패해도 throw하지 않고 오류 종류를 돌려준다
export async function generateText(
  system: string,
  user: string,
  options: OllamaOptions,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const doFetch = options.fetch ?? fetch;
  try {
    const response = await doFetch(`${options.host}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs),
      body: JSON.stringify({
        model: options.model,
        stream: false,
        think: false,
        options: { temperature: 0, seed: 42 },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
    if (!response.ok) return { ok: false, error: `http_${response.status}` };
    const body = (await response.json()) as { message?: { content?: unknown } };
    const content = body.message?.content;
    return typeof content === "string" && content.trim() !== "" ? { ok: true, text: content } : { ok: false, error: "empty_response" };
  } catch (error) {
    const name = (error as Error).name;
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_failed" };
  }
}

// 메일·문자 한 건을 AI로 분석하고 원문과 교차 검증한 소비 데이터를 만든다
export async function analyzeSpending(
  source: SpendingSource,
  options: OllamaOptions,
): Promise<{ record: SpendingRecord; durationMs: number }> {
  const result = await extractWithOllama(source, options);
  return { record: finalizeExtraction(source, result), durationMs: result.durationMs };
}
