import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler, type Express, type Response } from "express";
import { smsInputSchema, type SmsRecord } from "../../core/sms.ts";
import type { SmsStore } from "./store.ts";

// 단축어는 HTTP 상태 코드를 직접 보기 어려워 응답 본문의 result가 "saved"인지로 성공을 판단한다
type ErrorCode =
  | "auth_missing"
  | "auth_invalid"
  | "json_required"
  | "bad_json"
  | "too_large"
  | "invalid_body"
  | "not_found"
  | "store_failed"
  | "server_error";

export interface SmsAppOptions {
  token: string;
  store: SmsStore;
  // 원본 저장이 끝나고 응답을 보낸 뒤 부른다 (AI 분석 큐). 응답은 분석을 기다리지 않는다
  onSaved?: (id: string) => void;
  // 문자 본문, 발신자, 토큰은 로그에 넘기지 않는다. 상태와 길이 같은 메타데이터만 남긴다
  log?: (line: string) => void;
  now?: () => Date;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

// 본문 검증 실패 원인을 좁히기 위한 요약. 값은 남기지 않고 키 이름(단축어 설정에서 정한 이름)과 타입·길이만 남긴다
function describeBody(body: unknown): string {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return `본문 ${Array.isArray(body) ? "array" : String(body === null ? null : typeof body)}`;
  return Object.entries(body)
    .slice(0, 5)
    .map(([key, value]) => {
      const type = typeof value === "string" ? `string(${value.length}자)` : Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
      return `${key.slice(0, 20)}=${type}`;
    })
    .join(" ");
}

function fail(res: Response, status: number, error: ErrorCode, extra: Record<string, unknown> = {}): void {
  res.locals.outcome = error;
  res.status(status).json({ result: "error", error, ...extra });
}

export function createSmsApp({ token, store, onSaved, log = console.log, now = () => new Date() }: SmsAppOptions): Express {
  const app = express();
  app.disable("x-powered-by");
  const expectedDigest = digest(token);

  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on("finish", () => {
      const detail = res.locals.detail ? ` ${res.locals.detail}` : "";
      log(
        `${now().toISOString()} ${req.method} ${req.path} ${res.statusCode} ${res.locals.outcome ?? ""}${detail} from ${req.ip} ${Date.now() - startedAt}ms`,
      );
    });
    next();
  });

  // 본문을 읽기 전에 인증한다. 길이가 달라도 비교 시간이 같도록 해시끼리 비교한다
  app.use((req, res, next) => {
    const header = req.get("authorization");
    // 인증 방식 이름(Bearer)은 대소문자를 구분하지 않는다 (RFC 7235)
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
    if (!match?.[1]) {
      // 단축어 설정 오류를 좁히도록 형태만 남긴다. 헤더 글자는 토큰일 수 있어 남기지 않는다
      res.locals.detail = header === undefined ? "header 없음" : `Bearer 형식 아님 ${header.length}자`;
      return fail(res, 401, "auth_missing");
    }
    if (!timingSafeEqual(digest(match[1]), expectedDigest)) return fail(res, 401, "auth_invalid");
    next();
  });

  app.use(express.json({ limit: "16kb" }));

  app.post("/sms", async (req, res) => {
    if (!req.is("application/json")) return fail(res, 400, "json_required");
    const parsed = smsInputSchema.safeParse(req.body);
    // 잘못된 필드 이름만 돌려준다. 값에는 문자 본문이 들어 있을 수 있다
    if (!parsed.success) {
      const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "(body)");
      res.locals.detail = `fields ${fields.join(",")} | ${describeBody(req.body)}`;
      return fail(res, 400, "invalid_body", { fields });
    }

    const record: SmsRecord = {
      id: randomUUID(),
      receivedAt: now().toISOString(),
      sender: parsed.data.sender?.trim() || null,
      text: parsed.data.text,
    };
    let saved: Awaited<ReturnType<SmsStore["save"]>>;
    try {
      saved = await store.save(record);
    } catch (error) {
      res.locals.detail = (error as NodeJS.ErrnoException).code ?? "unknown";
      return fail(res, 500, "store_failed");
    }
    // 재전송된 같은 문자도 원본 행은 저장됐으므로 saved다. 단축어가 실패 알림을 띄우지 않게 하고, AI 분석만 건너뛴다
    const duplicate = saved.duplicateOf !== null;
    res.locals.outcome = "saved";
    res.locals.detail = `text ${record.text.length}자 sender ${record.sender ? "있음" : "없음"}${duplicate ? " 중복입력" : ""}`;
    res.status(201).json({ result: "saved", id: record.id, receivedAt: record.receivedAt, duplicate });
    if (!duplicate) onSaved?.(record.id);
  });

  app.use((_req, res) => fail(res, 404, "not_found"));

  // Express 기본 오류 처리기는 JSON 파싱 오류 메시지(본문 일부가 들어 있음)를 응답과 로그에 그대로 내보내므로 대신한다
  const onError: ErrorRequestHandler = (error: { type?: string; name?: string }, _req, res, _next) => {
    if (error.type === "entity.parse.failed") return fail(res, 400, "bad_json");
    if (error.type === "entity.too.large") return fail(res, 413, "too_large");
    res.locals.detail = error.name ?? "unknown";
    fail(res, 500, "server_error");
  };
  app.use(onError);

  return app;
}
