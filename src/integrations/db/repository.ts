import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  comparableDate,
  comparableMerchants,
  comparableTime,
  DATE_ONLY_GAP,
  DEFAULT_DUPLICATE_CONFIG,
  findDuplicateCandidates,
  inputFingerprint,
  isReplyDuplicateCandidate,
  keptSide,
  normalizeMerchant,
  type DuplicateCandidate,
  type DuplicateCheckEvent,
  type DuplicateConfig,
} from "../../core/duplicates.ts";
import type { EmailMessage } from "../../core/email.ts";
import type { ReplyPayment } from "../../core/reply.ts";
import { planDuplicateAdjustment, type ReplyCandidate, type ReportCandidate, type ReportEvent } from "../../core/report.ts";
import type { SmsRecord } from "../../core/sms.ts";
import type { IncomingMessage } from "../../core/messenger.ts";
import type { Category, EventType, SpendingRecord, SpendingScope, SpendingSource } from "../../core/spending.ts";
import {
  decideCategoryQuestion,
  linkedPairs,
  pairedCategory,
  type CategoryTarget,
  type ParsedButton,
  type QuestionDecision,
  type QuestionSide,
  type TargetKind,
} from "../../core/classification.ts";
import { emailFirstKind, isNaverPayEmail, type EmailFirstKind } from "../../core/emailFirst.ts";
import type { CollectionStats, GmailStatusView, RecentInput } from "../../core/query.ts";
import { DEFAULT_USER_ID, transaction } from "./database.ts";

export type RawStatus = "pending" | "processing" | "processed" | "failed" | "duplicate";

export interface RawInput {
  id: string;
  userId: string;
  source: "email" | "sms";
  externalId: string | null;
  receivedAt: string;
  sender: string | null;
  text: string;
  duplicateOf: string | null;
  status: RawStatus;
  attempts: number;
  lastError: string | null;
}

export interface SaveRawResult {
  id: string;
  // 같은 출처의 같은 입력이면 처음 받은 원본 ID. 이 행은 저장되지만 AI 처리 대상이 아니다
  duplicateOf: string | null;
}

type Row = Record<string, SQLInputValue>;

function toRawInput(row: Row): RawInput {
  return {
    id: row.id as string,
    userId: row.user_id as string,
    source: row.source as RawInput["source"],
    externalId: (row.external_id as string | null) ?? null,
    receivedAt: row.received_at as string,
    sender: (row.sender as string | null) ?? null,
    text: row.text as string,
    duplicateOf: (row.duplicate_of as string | null) ?? null,
    status: row.status as RawStatus,
    attempts: Number(row.attempts),
    lastError: (row.last_error as string | null) ?? null,
  };
}

// 같은 지문의 처음 원본을 찾는다. since가 있으면 그 시각 이후에 받은 것만 본다 (문자 재전송 판정)
function findOriginal(db: DatabaseSync, source: string, fingerprint: string, since: string | null): string | null {
  const row = db
    .prepare(
      `SELECT id FROM raw_inputs WHERE source = ? AND fingerprint = ? AND duplicate_of IS NULL
       AND (? IS NULL OR received_at >= ?) ORDER BY received_at LIMIT 1`,
    )
    .get(source, fingerprint, since, since) as Row | undefined;
  return (row?.id as string | undefined) ?? null;
}

function insertRaw(
  db: DatabaseSync,
  raw: Omit<RawInput, "status" | "attempts" | "lastError" | "duplicateOf" | "userId"> & { rawMime?: Uint8Array | null; fingerprint: string },
  duplicateOf: string | null,
  now: Date,
): void {
  db.prepare(
    `INSERT INTO raw_inputs (id, user_id, source, external_id, received_at, sender, text, raw_mime, fingerprint, duplicate_of, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    raw.id,
    DEFAULT_USER_ID,
    raw.source,
    raw.externalId,
    raw.receivedAt,
    raw.sender,
    raw.text,
    raw.rawMime ?? null,
    raw.fingerprint,
    duplicateOf,
    duplicateOf ? "duplicate" : "pending",
    now.toISOString(),
  );
}

// 문자 원본 저장. 단축어 재전송처럼 같은 본문·발신자가 짧은 시간 안에 다시 오면 중복 입력으로 표시한다
export function saveSms(db: DatabaseSync, record: SmsRecord, config: DuplicateConfig = DEFAULT_DUPLICATE_CONFIG): SaveRawResult {
  const fingerprint = inputFingerprint("sms", record.text, record.sender);
  const since = new Date(new Date(record.receivedAt).getTime() - config.smsInputMinutes * 60_000).toISOString();
  return transaction(db, () => {
    const duplicateOf = findOriginal(db, "sms", fingerprint, since);
    insertRaw(db, { ...record, source: "sms", externalId: null, fingerprint }, duplicateOf, new Date());
    return { id: record.id, duplicateOf };
  });
}

export function hasExternalId(db: DatabaseSync, source: "email" | "sms", externalId: string): boolean {
  return db.prepare("SELECT 1 FROM raw_inputs WHERE source = ? AND external_id = ?").get(source, externalId) !== undefined;
}

// 메일 원본 저장. 같은 Gmail 메시지는 다시 저장하지 않고(null), 다른 메시지라도 제목·본문이 같으면 중복 입력으로 표시한다
export function saveEmail(
  db: DatabaseSync,
  input: { externalId: string | null; receivedAt: string | null; raw: Uint8Array; email: EmailMessage },
): SaveRawResult | null {
  const text = `제목: ${input.email.subject}\n${input.email.bodyText}`;
  const fingerprint = inputFingerprint("email", text);
  const receivedAt = input.receivedAt ?? input.email.sentAt ?? new Date().toISOString();
  return transaction(db, () => {
    if (input.externalId && hasExternalId(db, "email", input.externalId)) return null;
    const id = randomUUID();
    const duplicateOf = findOriginal(db, "email", fingerprint, null);
    insertRaw(
      db,
      { id, source: "email", externalId: input.externalId, receivedAt, sender: input.email.from || null, text, rawMime: input.raw, fingerprint },
      duplicateOf,
      new Date(),
    );
    return { id, duplicateOf };
  });
}

export function getRawInput(db: DatabaseSync, id: string): RawInput | null {
  const row = db.prepare("SELECT * FROM raw_inputs WHERE id = ?").get(id) as Row | undefined;
  return row ? toRawInput(row) : null;
}

export function sourceFromRaw(raw: RawInput): SpendingSource {
  return { kind: raw.source, sourceId: raw.id, text: raw.text, receivedAt: raw.receivedAt };
}

// AI 처리가 필요한 원본: 대기, 처리 중 멈춘 것(서버가 꺼진 경우), 실패했지만 재시도 횟수가 남은 것
export function listProcessable(db: DatabaseSync, maxAttempts: number): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM raw_inputs WHERE status IN ('pending', 'processing') OR (status = 'failed' AND attempts < ?)
       ORDER BY received_at`,
    )
    .all(maxAttempts) as Row[];
  return rows.map((row) => row.id as string);
}

export function markProcessing(db: DatabaseSync, id: string): void {
  db.prepare("UPDATE raw_inputs SET status = 'processing', attempts = attempts + 1 WHERE id = ?").run(id);
}

export function markFailed(db: DatabaseSync, id: string, error: string): void {
  db.prepare("UPDATE raw_inputs SET status = 'failed', last_error = ? WHERE id = ?").run(error, id);
}

function toCheckEvent(row: Row): DuplicateCheckEvent {
  const detail = JSON.parse(row.detail as string) as SpendingRecord;
  return {
    id: Number(row.id),
    userId: row.user_id as string,
    source: row.source as "email" | "sms",
    eventType: row.event_type as EventType,
    amount: row.amount === null ? null : Number(row.amount),
    merchantNormalized: (row.merchant_normalized as string | null) ?? null,
    time: comparableTime(detail),
    date: comparableDate(detail),
  };
}

function insertCandidate(db: DatabaseSync, c: DuplicateCandidate): void {
  db.prepare(
    `INSERT OR REPLACE INTO duplicate_candidates (email_event_id, sms_event_id, likelihood, time_gap_seconds, email_time_kind,
       sms_time_kind, amount, merchant_normalized, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(c.emailEventId, c.smsEventId, c.likelihood, c.timeGapSeconds, c.emailTimeKind, c.smsTimeKind, c.amount, c.merchantNormalized, new Date().toISOString());
}

// 추출 결과를 저장하고 메일·문자 중복 후보를 다시 계산한다. 원본 상태도 같은 트랜잭션에서 바꾼다
export function saveProcessed(
  db: DatabaseSync,
  raw: RawInput,
  record: SpendingRecord,
  model: string | null,
  config: DuplicateConfig = DEFAULT_DUPLICATE_CONFIG,
): { eventId: number; candidates: DuplicateCandidate[] } {
  const merchantNormalized = normalizeMerchant(record.merchant);
  return transaction(db, () => {
    const row = db
      .prepare(
        `INSERT INTO spending_events (raw_input_id, user_id, source, event_type, merchant, merchant_normalized, amount, llm_amount,
           amount_status, category, classification, confirmation, counts_toward_total, spending_scope, ordered_at, approved_at,
           received_at, detail, model, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (raw_input_id) DO UPDATE SET
           event_type = excluded.event_type, merchant = excluded.merchant, merchant_normalized = excluded.merchant_normalized,
           amount = excluded.amount, llm_amount = excluded.llm_amount, amount_status = excluded.amount_status,
           category = excluded.category, classification = excluded.classification, confirmation = excluded.confirmation,
           counts_toward_total = excluded.counts_toward_total, spending_scope = excluded.spending_scope,
           ordered_at = excluded.ordered_at, approved_at = excluded.approved_at, received_at = excluded.received_at,
           detail = excluded.detail, model = excluded.model, processed_at = excluded.processed_at
         RETURNING *`,
      )
      .get(
        raw.id,
        raw.userId,
        raw.source,
        record.eventType,
        record.merchant,
        merchantNormalized,
        record.amount,
        record.llmAmount,
        record.amountStatus,
        record.category,
        record.classification,
        record.confirmation,
        record.countsTowardConfirmedTotal ? 1 : 0,
        record.spendingScope,
        record.times.orderedAt,
        record.times.approvedAt,
        record.times.receivedAt,
        JSON.stringify(record),
        model,
        new Date().toISOString(),
      ) as Row;
    const event = toCheckEvent(row);

    // 재처리로 금액·가맹점이 바뀌었을 수 있어 이 이벤트의 후보를 지우고 다시 찾는다
    db.prepare("DELETE FROM duplicate_candidates WHERE email_event_id = ? OR sms_event_id = ?").run(event.id, event.id);
    let candidates: DuplicateCandidate[] = [];
    if (event.amount !== null && event.merchantNormalized) {
      // 같은 이름과 메일·문자 비교 예외 상대(쿠팡 ↔ 쿠팡이츠)까지 읽는다. 예외 쌍인지는 findDuplicateCandidates가 시각까지 보고 정한다
      const names = comparableMerchants(event.merchantNormalized);
      const others = (
        db
          .prepare(
            `SELECT * FROM spending_events WHERE user_id = ? AND event_type = 'PAYMENT' AND amount = ?
             AND merchant_normalized IN (${names.map(() => "?").join(", ")}) AND source <> ?`,
          )
          .all(event.userId, event.amount, ...names, event.source) as Row[]
      ).map(toCheckEvent);
      candidates = findDuplicateCandidates(event, others, config);
    }
    for (const c of candidates) insertCandidate(db, c);
    // 충전이면 사용처 질문을 같은 트랜잭션에서 예약한다. 충전은 저장됐는데 질문이 없는 상태가 생기지 않는다
    // 재처리하면 이미 있는 행이라 무시되어 질문이 두 번 생기지 않는다
    if (record.eventType === "TOP_UP") {
      db.prepare("INSERT OR IGNORE INTO topup_questions (topup_event_id, status, created_at) VALUES (?, 'pending', ?)").run(
        event.id,
        new Date().toISOString(),
      );
    }
    db.prepare("UPDATE raw_inputs SET status = 'processed', last_error = NULL WHERE id = ?").run(raw.id);
    return { eventId: event.id, candidates };
  });
}

export function linkTopUp(db: DatabaseSync, topUpEventId: number, paymentEventId: number, amount: number | null): void {
  db.prepare(
    "INSERT OR REPLACE INTO topup_payment_links (topup_event_id, payment_event_id, amount, created_at) VALUES (?, ?, ?, ?)",
  ).run(topUpEventId, paymentEventId, amount, new Date().toISOString());
}

export type TopUpQuestionStatus = "pending" | "sending" | "sent" | "failed" | "uncertain";

// 지금 보낼 수 있는 충전 질문. 재처리로 충전이 아닌 유형이 된 이벤트는 빠진다
// includeUncertain: 전달 여부를 모르는 질문(uncertain, 처리 중 멈춘 sending)도 다시 보낸다. 수동 명령에서만 쓴다
export function listSendableTopUpQuestions(db: DatabaseSync, { includeUncertain = false } = {}): number[] {
  const statuses = includeUncertain ? "'pending', 'failed', 'uncertain', 'sending'" : "'pending', 'failed'";
  const rows = db
    .prepare(
      `SELECT q.topup_event_id AS id FROM topup_questions q JOIN spending_events e ON e.id = q.topup_event_id
       WHERE e.event_type = 'TOP_UP' AND q.status IN (${statuses}) ORDER BY q.topup_event_id`,
    )
    .all() as Row[];
  return rows.map((row) => Number(row.id));
}

// 보내기 전에 행을 sending으로 바꿔 선점한다. 바꾼 행이 없으면(이미 보냈거나 다른 쪽이 보내는 중) false
// SQLite UPDATE는 한 번에 한 쪽만 성공하므로 서버와 수동 명령이 동시에 돌아도 한 번만 보낸다
export function claimTopUpQuestion(db: DatabaseSync, eventId: number, { includeUncertain = false } = {}): boolean {
  const statuses = includeUncertain ? "'pending', 'failed', 'uncertain', 'sending'" : "'pending', 'failed'";
  const result = db
    .prepare(
      `UPDATE topup_questions SET status = 'sending', attempts = attempts + 1
       WHERE topup_event_id = ? AND status IN (${statuses})
       AND EXISTS (SELECT 1 FROM spending_events e WHERE e.id = topup_event_id AND e.event_type = 'TOP_UP')`,
    )
    .run(eventId);
  return Number(result.changes) === 1;
}

export function finishTopUpQuestion(db: DatabaseSync, eventId: number, status: "sent" | "failed" | "uncertain", error: string | null): void {
  db.prepare(
    "UPDATE topup_questions SET status = ?, last_error = ?, sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END WHERE topup_event_id = ?",
  ).run(status, error, status, new Date().toISOString(), eventId);
}

export function getTopUpQuestionTarget(
  db: DatabaseSync,
  eventId: number,
): { eventId: number; merchant: string | null; amount: number | null; approvedAt: string | null; receivedAt: string | null } | null {
  const row = db.prepare("SELECT * FROM spending_events WHERE id = ? AND event_type = 'TOP_UP'").get(eventId) as Row | undefined;
  if (!row) return null;
  return {
    eventId,
    merchant: (row.merchant as string | null) ?? null,
    amount: row.amount === null ? null : Number(row.amount),
    approvedAt: (row.approved_at as string | null) ?? null,
    receivedAt: (row.received_at as string | null) ?? null,
  };
}

export function getTopUpQuestion(db: DatabaseSync, eventId: number): { status: TopUpQuestionStatus; attempts: number; lastError: string | null } | null {
  const row = db.prepare("SELECT * FROM topup_questions WHERE topup_event_id = ?").get(eventId) as Row | undefined;
  if (!row) return null;
  return { status: row.status as TopUpQuestionStatus, attempts: Number(row.attempts), lastError: (row.last_error as string | null) ?? null };
}

// 봇이 보낸 충전 관련 메시지 번호를 남긴다. 사용자가 이 메시지에 답장하면 이 충전에 대한 답으로 본다 (Task 9)
export function recordTopUpMessage(db: DatabaseSync, messageId: string, topUpEventId: number, kind: "question" | "response"): void {
  db.prepare("INSERT OR IGNORE INTO topup_messages (message_id, topup_event_id, kind, created_at) VALUES (?, ?, ?, ?)").run(
    messageId,
    topUpEventId,
    kind,
    new Date().toISOString(),
  );
}

// 답장한 원래 메시지가 봇의 충전 메시지이고, 그 이벤트가 지금도 충전일 때만 충전 번호를 돌려준다
export function findTopUpByMessage(db: DatabaseSync, messageId: string): number | null {
  const row = db
    .prepare(
      `SELECT m.topup_event_id AS id FROM topup_messages m JOIN spending_events e ON e.id = m.topup_event_id
       WHERE m.message_id = ? AND e.event_type = 'TOP_UP'`,
    )
    .get(messageId) as Row | undefined;
  return row ? Number(row.id) : null;
}

export type ReplyStatus = "processing" | "recorded" | "topup_only" | "later" | "needs_info" | "unlinked" | "ai_failed" | "save_failed";

// 답장 원본을 저장하며 선점한다. 같은 메시지 번호가 이미 있으면(재전달, 동시 처리) false라 다시 처리하지 않는다
export function claimReply(db: DatabaseSync, message: IncomingMessage, topUpEventId: number | null): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO reply_messages (message_id, channel_id, author_id, reply_to_id, topup_event_id, text, received_at, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'processing', ?)`,
    )
    .run(message.id, message.channelId, message.authorId, message.replyToId, topUpEventId, message.text, message.receivedAt, new Date().toISOString());
  return Number(result.changes) === 1;
}

export function finishReply(db: DatabaseSync, messageId: string, status: Exclude<ReplyStatus, "processing" | "recorded">, error: string | null = null): void {
  db.prepare("UPDATE reply_messages SET status = ?, last_error = ?, processed_at = ? WHERE message_id = ?").run(status, error, new Date().toISOString(), messageId);
}

// 답장 하나의 결제 전부와 충전 연결, 답장 상태를 한 트랜잭션으로 저장한다. 하나라도 실패하면 아무것도 남지 않는다
// 같은 답장으로 다시 불려도 (답장, 순서)가 유일해서 결제가 늘지 않는다
export function saveReplyPayments(db: DatabaseSync, messageId: string, topUpEventId: number, payments: ReplyPayment[]): number[] {
  return transaction(db, () => {
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO reply_payments (reply_message_id, item_index, user_id, merchant, merchant_normalized, amount, items, category, classification,
         paid_date, date_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (reply_message_id, item_index) DO UPDATE SET item_index = excluded.item_index
       RETURNING id`,
    );
    const link = db.prepare("INSERT OR IGNORE INTO topup_reply_links (topup_event_id, reply_payment_id, amount, created_at) VALUES (?, ?, ?, ?)");
    const ids = payments.map((p, i) => {
      const row = insert.get(messageId, i, DEFAULT_USER_ID, p.merchant, p.merchantNormalized, p.amount, JSON.stringify(p.items), p.category, p.classification, p.paidDate, p.dateText, now) as Row;
      link.run(topUpEventId, Number(row.id), p.amount, now);
      return Number(row.id);
    });
    db.prepare("UPDATE reply_messages SET status = 'recorded', last_error = NULL, processed_at = ? WHERE message_id = ?").run(now, messageId);
    return ids;
  });
}

export function getReply(db: DatabaseSync, messageId: string): { status: ReplyStatus; topUpEventId: number | null; lastError: string | null } | null {
  const row = db.prepare("SELECT * FROM reply_messages WHERE message_id = ?").get(messageId) as Row | undefined;
  if (!row) return null;
  return {
    status: row.status as ReplyStatus,
    topUpEventId: row.topup_event_id === null ? null : Number(row.topup_event_id),
    lastError: (row.last_error as string | null) ?? null,
  };
}

export function listReplyPayments(db: DatabaseSync): { id: number; replyMessageId: string; merchant: string; amount: number; category: string | null; paidDate: string | null; topUpEventIds: number[] }[] {
  const rows = db
    .prepare(
      `SELECT p.*, (SELECT group_concat(topup_event_id) FROM topup_reply_links l WHERE l.reply_payment_id = p.id) AS topups
       FROM reply_payments p ORDER BY p.id`,
    )
    .all() as Row[];
  return rows.map((row) => ({
    id: Number(row.id),
    replyMessageId: row.reply_message_id as string,
    merchant: row.merchant as string,
    amount: Number(row.amount),
    category: (row.category as string | null) ?? null,
    paidDate: (row.paid_date as string | null) ?? null,
    topUpEventIds: row.topups === null ? [] : String(row.topups).split(",").map(Number),
  }));
}

// ── 카테고리 선택 버튼 (Task 10) ──

export type CategoryRequestStatus = "pending" | "sending" | "sent" | "failed" | "uncertain";
export interface CategoryTargetRef {
  kind: TargetKind;
  id: number;
}

// 분류를 물어야 하는 실제 결제: PAYMENT인데 AI가 카테고리를 못 정했고, 사용자도 아직 고르지 않았다
// 금액 미확인 결제도 포함한다 (분류는 해도 합계에는 그대로 안 들어간다). col은 대상 번호를 가리키는 SQL 식
function needsCategory(kind: TargetKind, col: string): string {
  const target =
    kind === "event"
      ? `EXISTS (SELECT 1 FROM spending_events x WHERE x.id = ${col} AND x.event_type = 'PAYMENT' AND (x.category IS NULL OR x.classification = '미분류'))`
      : `EXISTS (SELECT 1 FROM reply_payments x JOIN reply_messages m ON m.message_id = x.reply_message_id WHERE x.id = ${col} AND m.status = 'recorded' AND x.category IS NULL)`;
  return `${target} AND NOT EXISTS (SELECT 1 FROM category_overrides o WHERE o.target_kind = '${kind}' AND o.target_id = ${col} AND o.category IS NOT NULL)`;
}

// 대상이 지금도 분류할 수 있는 결제인지 (잘못된 번호, 재처리로 결제가 아니게 된 이벤트, 저장 안 된 답장은 false)
function categoryTargetExists(db: DatabaseSync, { kind, id }: CategoryTargetRef): boolean {
  const sql =
    kind === "event"
      ? "SELECT 1 FROM spending_events WHERE id = ? AND event_type = 'PAYMENT'"
      : "SELECT 1 FROM reply_payments p JOIN reply_messages m ON m.message_id = p.reply_message_id WHERE p.id = ? AND m.status = 'recorded'";
  return db.prepare(sql).get(id) !== undefined;
}

// 분류 요청 행을 만든다. 대상당 한 행이라 여러 번 불려도 요청은 하나다. 분류가 필요 없는 대상이면 만들지 않는다
export function ensureCategoryRequest(db: DatabaseSync, { kind, id }: CategoryTargetRef): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO category_requests (target_kind, target_id, status, created_at)
       SELECT ?, ?, 'pending', ? WHERE ${needsCategory(kind, "?")}`,
    )
    .run(kind, id, new Date().toISOString(), id, id);
  return Number(result.changes) === 1;
}

// 요청 행이 없는 미분류 결제 (기능 이전에 저장된 것 등). 수동 명령(pnpm classify:ask --all)에서만 쓴다
// 행은 여기서 만들지 않는다. 같은 결제로 보이는 메일·문자 쌍은 한쪽에만 묻도록 askCategory가 고른 쪽에만 만든다 (Task 17)
export function listMissingCategoryTargets(db: DatabaseSync): CategoryTargetRef[] {
  const missing = (kind: TargetKind, table: string) =>
    (db
      .prepare(
        `SELECT s.id FROM ${table} s WHERE ${needsCategory(kind, "s.id")}
         AND NOT EXISTS (SELECT 1 FROM category_requests r WHERE r.target_kind = '${kind}' AND r.target_id = s.id) ORDER BY s.id`,
      )
      .all() as Row[]).map((row) => ({ kind, id: Number(row.id) }));
  return [...missing("event", "spending_events"), ...missing("reply", "reply_payments")];
}

// ── 같은 결제로 보이는 메일·문자 쌍 (Task 17, PRD 7.3) ──

// 지금 일대일 높음 쌍인 이벤트 → 짝, 남기는 쪽. 리포트의 중복 조정(planDuplicateAdjustment)과 같은 계산이다
// 후보 전체와 답장 후보로 매번 계산하고 저장하지 않는다. 재처리·재계산으로 쌍이 풀리면 바로 각자 따로 보인다
export function listLinkedPairs(db: DatabaseSync): Map<number, { partnerId: number; keptId: number }> {
  const touchedByReplies = new Set(listReplyCandidates(db).map((c) => c.eventId));
  return linkedPairs(planDuplicateAdjustment(listReportCandidates(db), touchedByReplies));
}

function questionSide(db: DatabaseSync, id: number, now: Date): QuestionSide | null {
  const row = db
    .prepare(
      `SELECT e.id, CASE WHEN e.classification = '미분류' THEN NULL ELSE e.category END AS ai_category, o.category AS user_category,
         q.status AS request_status,
         EXISTS (SELECT 1 FROM email_first_holds h WHERE h.raw_input_id = e.raw_input_id AND h.status = 'waiting' AND h.hold_until > ?) AS held
       FROM spending_events e
       LEFT JOIN category_overrides o ON o.target_kind = 'event' AND o.target_id = e.id
       LEFT JOIN category_requests q ON q.target_kind = 'event' AND q.target_id = e.id
       WHERE e.id = ? AND e.event_type = 'PAYMENT'`,
    )
    .get(now.toISOString(), id) as Row | undefined;
  if (!row) return null;
  return {
    id,
    aiCategory: (row.ai_category as string | null) ?? null,
    userCategory: (row.user_category as string | null) ?? null,
    request: (row.request_status as QuestionSide["request"]) ?? null,
    held: Number(row.held) === 1,
  };
}

// 메일·문자 결제 하나의 분류를 지금 누구에게 물을지 (core/classification.ts decideCategoryQuestion). 읽기만 한다
// 결제가 아니면 null. 저장된 짝이 결제가 아니게 됐으면(재처리) 쌍이 아닌 것으로 본다
export function decideEventQuestion(db: DatabaseSync, eventId: number, now: Date = new Date()): QuestionDecision | null {
  const self = questionSide(db, eventId, now);
  if (!self) return null;
  const link = listLinkedPairs(db).get(eventId);
  const partner = link ? questionSide(db, link.partnerId, now) : null;
  return decideCategoryQuestion(self, link && partner ? { partner, keptId: link.keptId } : null);
}

// ── 이메일 우선 유예 (Task 17, PRD 7.3) ──

export interface EmailFirstHold {
  rawInputId: string;
  kind: EmailFirstKind;
  receivedAt: string;
  holdUntil: string;
  gmailChecks: number;
  status: "waiting" | "done";
}

function toHold(row: Row): EmailFirstHold {
  return {
    rawInputId: row.raw_input_id as string,
    kind: row.kind as EmailFirstKind,
    receivedAt: row.received_at as string,
    holdUntil: row.hold_until as string,
    gmailChecks: Number(row.gmail_checks),
    status: row.status as EmailFirstHold["status"],
  };
}

// 문자 원본당 한 행. 같은 원본으로 여러 번 불려도(재시작, 재처리) 처음 행이 그대로다
export function createHold(db: DatabaseSync, hold: Omit<EmailFirstHold, "gmailChecks" | "status">): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO email_first_holds (raw_input_id, kind, received_at, hold_until, gmail_checks, status, outcome, created_at, resolved_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      hold.rawInputId,
      hold.kind,
      hold.receivedAt,
      hold.holdUntil,
      // 네이버페이는 분류를 묻지 않아 정할 것이 없다. Gmail 확인만 한다
      hold.kind === "naverpay" ? "done" : "waiting",
      hold.kind === "naverpay" ? "naverpay" : null,
      new Date().toISOString(),
      hold.kind === "naverpay" ? new Date().toISOString() : null,
    );
  return Number(result.changes) === 1;
}

export function getHold(db: DatabaseSync, rawInputId: string): (EmailFirstHold & { outcome: string | null }) | null {
  const row = db.prepare("SELECT * FROM email_first_holds WHERE raw_input_id = ?").get(rawInputId) as Row | undefined;
  return row ? { ...toHold(row), outcome: (row.outcome as string | null) ?? null } : null;
}

// Gmail 확인이 남은 행. checksByKind: 종류별 전체 확인 횟수. 몇 번째 확인이 때가 됐는지는 호출하는 쪽이 시각으로 정한다(dueGmailChecks)
export function listHoldsWithGmailChecks(db: DatabaseSync, checksByKind: Record<EmailFirstKind, number>): EmailFirstHold[] {
  return (db
    .prepare("SELECT * FROM email_first_holds WHERE gmail_checks < CASE kind WHEN 'coupang' THEN ? ELSE ? END ORDER BY received_at")
    .all(checksByKind.coupang, checksByKind.naverpay) as Row[]).map(toHold);
}

export function markGmailChecks(db: DatabaseSync, rawInputId: string, checks: number): void {
  db.prepare("UPDATE email_first_holds SET gmail_checks = MAX(gmail_checks, ?) WHERE raw_input_id = ?").run(checks, rawInputId);
}

// 기한이 지났는데 아직 정하지 않은 유예와, 그 문자의 이벤트(분석 전이면 null). now가 null이면 기한과 상관없이 전부
export function listExpiredHolds(db: DatabaseSync, now: Date | null): { hold: EmailFirstHold; eventId: number | null }[] {
  const rows = db
    .prepare(
      `SELECT h.*, e.id AS event_id FROM email_first_holds h LEFT JOIN spending_events e ON e.raw_input_id = h.raw_input_id
       WHERE h.status = 'waiting' AND (? IS NULL OR h.hold_until <= ?) ORDER BY h.hold_until`,
    )
    .all(now?.toISOString() ?? null, now?.toISOString() ?? null) as Row[];
  return rows.map((row) => ({ hold: toHold(row), eventId: row.event_id === null ? null : Number(row.event_id) }));
}

export function finishHold(db: DatabaseSync, rawInputId: string, outcome: string): void {
  db.prepare("UPDATE email_first_holds SET status = 'done', outcome = ?, resolved_at = ? WHERE raw_input_id = ? AND status = 'waiting'").run(
    outcome,
    new Date().toISOString(),
    rawInputId,
  );
}

const REQUEST_STILL_NEEDED = `((target_kind = 'event' AND ${needsCategory("event", "category_requests.target_id")})
  OR (target_kind = 'reply' AND ${needsCategory("reply", "category_requests.target_id")}))`;

// 보낼 수 있는 요청. 그사이 분류가 정해진 결제(재처리로 AI가 분류, 사용자가 이미 고름)는 빠진다
export function listSendableCategoryRequests(db: DatabaseSync, { includeUncertain = false } = {}): CategoryTargetRef[] {
  const statuses = includeUncertain ? "'pending', 'failed', 'uncertain', 'sending'" : "'pending', 'failed'";
  const rows = db
    .prepare(`SELECT target_kind, target_id FROM category_requests WHERE status IN (${statuses}) AND ${REQUEST_STILL_NEEDED} ORDER BY created_at, target_id`)
    .all() as Row[];
  return rows.map((row) => ({ kind: row.target_kind as TargetKind, id: Number(row.target_id) }));
}

// 충전 질문과 같은 선점 방식. 바꾼 행이 없으면 이미 보냈거나 다른 쪽이 보내는 중이다
export function claimCategoryRequest(db: DatabaseSync, { kind, id }: CategoryTargetRef, { includeUncertain = false } = {}): boolean {
  const statuses = includeUncertain ? "'pending', 'failed', 'uncertain', 'sending'" : "'pending', 'failed'";
  const result = db
    .prepare(
      `UPDATE category_requests SET status = 'sending', attempts = attempts + 1
       WHERE target_kind = ? AND target_id = ? AND status IN (${statuses}) AND ${REQUEST_STILL_NEEDED}`,
    )
    .run(kind, id);
  return Number(result.changes) === 1;
}

export function finishCategoryRequest(
  db: DatabaseSync,
  { kind, id }: CategoryTargetRef,
  { status, error, messageId }: { status: "sent" | "failed" | "uncertain"; error: string | null; messageId: string | null },
): void {
  db.prepare(
    `UPDATE category_requests SET status = ?, last_error = ?, message_id = COALESCE(?, message_id),
       sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END WHERE target_kind = ? AND target_id = ?`,
  ).run(status, error, messageId, status, new Date().toISOString(), kind, id);
}

export function getCategoryRequest(db: DatabaseSync, { kind, id }: CategoryTargetRef): { status: CategoryRequestStatus; attempts: number; messageId: string | null } | null {
  const row = db.prepare("SELECT * FROM category_requests WHERE target_kind = ? AND target_id = ?").get(kind, id) as Row | undefined;
  if (!row) return null;
  return { status: row.status as CategoryRequestStatus, attempts: Number(row.attempts), messageId: (row.message_id as string | null) ?? null };
}

// 메시지에 보여 줄 결제 정보와 사용자가 고른 값. 결제가 아니거나 없으면 null
export function getCategoryTarget(db: DatabaseSync, { kind, id }: CategoryTargetRef): CategoryTarget | null {
  const override = db.prepare("SELECT * FROM category_overrides WHERE target_kind = ? AND target_id = ?").get(kind, id) as Row | undefined;
  const user = {
    userCategory: (override?.category as Category | null | undefined) ?? null,
    userScope: (override?.spending_scope as SpendingScope | null | undefined) ?? null,
  };
  if (kind === "event") {
    const row = db
      .prepare(`SELECT e.*, COALESCE(${KST_DATE("e.approved_at")}, ${KST_DATE("e.ordered_at")}) AS paid_date FROM spending_events e WHERE e.id = ? AND e.event_type = 'PAYMENT'`)
      .get(id) as Row | undefined;
    if (!row) return null;
    const detail = JSON.parse(row.detail as string) as SpendingRecord;
    return {
      kind,
      id,
      merchant: (row.merchant as string | null) ?? null,
      items: detail.items.map((item) => item.name),
      amount: row.amount === null ? null : Number(row.amount),
      aiAmount: row.llm_amount === null ? null : Number(row.llm_amount),
      counted: row.counts_toward_total === 1,
      paidDate: (row.paid_date as string | null) ?? null,
      ...user,
    };
  }
  const row = db
    .prepare("SELECT p.* FROM reply_payments p JOIN reply_messages m ON m.message_id = p.reply_message_id WHERE p.id = ? AND m.status = 'recorded'")
    .get(id) as Row | undefined;
  if (!row) return null;
  return {
    kind,
    id,
    merchant: row.merchant as string,
    items: JSON.parse(row.items as string) as string[],
    amount: Number(row.amount),
    aiAmount: Number(row.amount),
    counted: true,
    paidDate: (row.paid_date as string | null) ?? null,
    ...user,
  };
}

export type ChoiceResult = { status: "saved" } | { status: "already"; current: string } | { status: "not_found" };

// 버튼 선택 저장. 처음 고른 값만 남는다(이미 값이 있으면 바꾸지 않음). 한 문장 upsert라 동시에 눌러도 한 번만 저장된다
// 금액·결제일·이벤트 유형·확정 여부·원래 AI 분류는 건드리지 않는다
export function saveUserChoice(db: DatabaseSync, choice: ParsedButton, userId: string): ChoiceResult {
  const target = { kind: choice.kind, id: choice.targetId };
  const [column, by, at, value] =
    choice.field === "category" ? ["category", "category_by", "category_at", choice.category] : ["spending_scope", "scope_by", "scope_at", choice.scope];
  return transaction(db, () => {
    if (!categoryTargetExists(db, target)) return { status: "not_found" };
    const result = db
      .prepare(
        `INSERT INTO category_overrides (target_kind, target_id, ${column}, ${by}, ${at}) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (target_kind, target_id) DO UPDATE SET ${column} = excluded.${column}, ${by} = excluded.${by}, ${at} = excluded.${at}
         WHERE category_overrides.${column} IS NULL`,
      )
      .run(target.kind, target.id, value, userId, new Date().toISOString());
    if (Number(result.changes) === 1) return { status: "saved" };
    const row = db.prepare(`SELECT ${column} AS value FROM category_overrides WHERE target_kind = ? AND target_id = ?`).get(target.kind, target.id) as Row;
    return { status: "already", current: row.value as string };
  });
}

export type ReportDeliveryStatus = "sending" | "sent" | "retry" | "failed" | "uncertain";

export interface ReportDelivery {
  status: ReportDeliveryStatus;
  attempts: number;
  chunksSent: number;
  lastError: string | null;
  nextRetryAt: string | null;
}

export function getReportDelivery(db: DatabaseSync, date: string): ReportDelivery | null {
  const row = db.prepare("SELECT * FROM report_deliveries WHERE report_date = ?").get(date) as Row | undefined;
  if (!row) return null;
  return {
    status: row.status as ReportDeliveryStatus,
    attempts: Number(row.attempts),
    chunksSent: Number(row.chunks_sent),
    lastError: (row.last_error as string | null) ?? null,
    nextRetryAt: (row.next_retry_at as string | null) ?? null,
  };
}

// 정기 리포트 선점. 처음 보내는 날짜이거나, retry이고 재시도 시각(next_retry_at)이 지났을 때만 sending으로 바꾸고 true
// 한 문장(upsert)이라 두 쪽이 동시에 불러도 한 쪽만 성공한다
export function claimReportDelivery(db: DatabaseSync, date: string, now: Date = new Date()): boolean {
  const result = db
    .prepare(
      `INSERT INTO report_deliveries (report_date, status, attempts, created_at) VALUES (?, 'sending', 1, ?)
       ON CONFLICT (report_date) DO UPDATE SET status = 'sending', attempts = attempts + 1, chunks_sent = 0, last_error = NULL, next_retry_at = NULL
       WHERE report_deliveries.status = 'retry' AND report_deliveries.next_retry_at <= ?`,
    )
    .run(date, now.toISOString(), now.toISOString());
  return Number(result.changes) === 1;
}

export function finishReportDelivery(
  db: DatabaseSync,
  date: string,
  { status, chunksSent, error, nextRetryAt = null }: { status: Exclude<ReportDeliveryStatus, "sending">; chunksSent: number; error: string | null; nextRetryAt?: string | null },
): void {
  db.prepare(
    `UPDATE report_deliveries SET status = ?, chunks_sent = ?, last_error = ?, next_retry_at = ?, sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END
     WHERE report_date = ?`,
  ).run(status, chunksSent, error, nextRetryAt, status, new Date().toISOString(), date);
}

// 서버 시작 때 부른다. 보내는 중에 꺼진 리포트는 전달됐는지 모르므로 uncertain으로 두고 자동으로 다시 보내지 않는다
export function markInterruptedReportDeliveries(db: DatabaseSync): number {
  const result = db.prepare("UPDATE report_deliveries SET status = 'uncertain', last_error = 'interrupted' WHERE status = 'sending'").run();
  return Number(result.changes);
}

// 날짜가 지난 retry는 다시 보내지 않는다. 상태가 남아 있으면 헷갈리므로 failed(expired)로 닫는다
export function expireReportRetries(db: DatabaseSync, today: string): number {
  const result = db
    .prepare("UPDATE report_deliveries SET status = 'failed', last_error = 'expired', next_retry_at = NULL WHERE status = 'retry' AND report_date < ?")
    .run(today);
  return Number(result.changes);
}

// 수동 리포트 발송 이력. 정기 발송 기록(report_deliveries)과 따로 둔다
export function recordManualReportSend(
  db: DatabaseSync,
  { date, status, chunksSent, chunkCount, error }: { date: string; status: "sent" | "failed" | "uncertain"; chunksSent: number; chunkCount: number; error: string | null },
): void {
  db.prepare(
    "INSERT INTO manual_report_sends (report_date, status, chunks_sent, chunk_count, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(date, status, chunksSent, chunkCount, error, new Date().toISOString());
}

export function listManualReportSends(db: DatabaseSync, date: string): { status: string; chunksSent: number; lastError: string | null }[] {
  return (db.prepare("SELECT * FROM manual_report_sends WHERE report_date = ? ORDER BY id").all(date) as Row[]).map((row) => ({
    status: row.status as string,
    chunksSent: Number(row.chunks_sent),
    lastError: (row.last_error as string | null) ?? null,
  }));
}

export interface StoredEvent {
  id: number;
  rawInputId: string;
  source: "email" | "sms";
  eventType: EventType;
  merchant: string | null;
  merchantNormalized: string | null;
  amount: number | null;
  llmAmount: number | null;
  category: string | null;
  classification: "분류됨" | "미분류" | null;
  confirmation: "확정" | "미확인";
  countsTowardTotal: boolean;
}

export function listEvents(db: DatabaseSync): StoredEvent[] {
  return (db.prepare("SELECT * FROM spending_events ORDER BY COALESCE(approved_at, ordered_at, received_at)").all() as Row[]).map((row) => ({
    id: Number(row.id),
    rawInputId: row.raw_input_id as string,
    source: row.source as StoredEvent["source"],
    eventType: row.event_type as EventType,
    merchant: (row.merchant as string | null) ?? null,
    merchantNormalized: (row.merchant_normalized as string | null) ?? null,
    amount: row.amount === null ? null : Number(row.amount),
    llmAmount: row.llm_amount === null ? null : Number(row.llm_amount),
    category: (row.category as string | null) ?? null,
    classification: (row.classification as StoredEvent["classification"]) ?? null,
    confirmation: row.confirmation as StoredEvent["confirmation"],
    countsTowardTotal: row.counts_toward_total === 1,
  }));
}

// 리포트용 이벤트 조회 (PRD 9장). 날짜 계산은 SQL에서 한 번만 한다
// 저장된 시각은 형식이 섞여 있다: 승인 시각 "...+09:00", 날짜만 있는 주문일자 "2026-12-06", 수신 시각 "...Z"(UTC)
// 문자열 그대로 범위 비교하면 틀리므로 date(x, '+9 hours')로 KST 날짜 하나를 만든 뒤 그 값으로 거른다
// 날짜만 있는 값은 이미 한국 날짜라 그대로 쓴다. 결제일은 승인 → 주문 시각이고, 수신 시각은 결제일로 쓰지 않는다
const KST_DATE = (column: string) => `CASE WHEN ${column} LIKE '%T%' THEN date(${column}, '+9 hours') ELSE date(${column}) END`;
const KST_TIME = (column: string) => `CASE WHEN ${column} LIKE '%T%' THEN strftime('%H:%M', ${column}, '+9 hours') END`;

// from~to(KST, 양끝 포함)에 결제일이 있는 이벤트와, 결제일이 없지만 그 사이에 받은 이벤트
export function listReportEvents(db: DatabaseSync, from: string, to: string): ReportEvent[] {
  // 답장 결제(Task 9)는 다른 테이블이라 따로 조회해 같은 모양으로 붙인다. 합산·중복 조정은 리포트 계산(core/report.ts)이 똑같이 한다
  const merged = [...listSpendingReportEvents(db, from, to), ...listReplyReportEvents(db, from, to)];
  const key = (e: ReportEvent) => `${e.paidDate ?? ""} ${e.paidTime ?? ""}`;
  return merged.sort((a, b) => key(a).localeCompare(key(b)) || a.id - b.id);
}

function listSpendingReportEvents(db: DatabaseSync, from: string, to: string): ReportEvent[] {
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT e.*, q.status AS question_status, r.text AS raw_text,
           -- 사용자가 버튼으로 고른 카테고리(Task 10)가 AI 분류보다 먼저다. 같은 결제로 보이는 쌍의 공유는 아래에서 한다
           o.category AS user_category,
           COALESCE(${KST_DATE("e.approved_at")}, ${KST_DATE("e.ordered_at")}) AS paid_date,
           COALESCE(${KST_TIME("e.approved_at")}, ${KST_TIME("e.ordered_at")}) AS paid_time,
           CASE WHEN e.approved_at IS NOT NULL THEN '결제' WHEN e.ordered_at IS NOT NULL THEN '주문' END AS paid_date_basis,
           date(r.received_at, '+9 hours') AS received_date
         FROM spending_events e
         JOIN raw_inputs r ON r.id = e.raw_input_id
         LEFT JOIN topup_questions q ON q.topup_event_id = e.id
         LEFT JOIN category_overrides o ON o.target_kind = 'event' AND o.target_id = e.id
       )
       WHERE paid_date BETWEEN ? AND ? OR (paid_date IS NULL AND received_date BETWEEN ? AND ?)
       ORDER BY paid_date, paid_time, id`,
    )
    .all(from, to, from, to) as Row[];
  // 일대일 높음 쌍은 상대가 고른 카테고리를 함께 쓴다(Task 17). 상대 AI 분류는 쓰지 않고, 저장하지 않고 조회할 때만 합친다
  // 짝은 날짜 범위 밖(자정 넘김)일 수 있어 번호로 따로 읽는다
  const pairs = listLinkedPairs(db);
  const userCategoryOf = db.prepare("SELECT category FROM category_overrides WHERE target_kind = 'event' AND target_id = ?");
  const partnerUser = (id: number): string | null => {
    const link = pairs.get(id);
    return link ? (((userCategoryOf.get(link.partnerId) as Row | undefined)?.category as string | null | undefined) ?? null) : null;
  };
  return rows.map((row) => {
    const detail = JSON.parse(row.detail as string) as SpendingRecord;
    const id = Number(row.id);
    const own = { user: (row.user_category as string | null) ?? null, ai: (row.category as string | null) ?? null };
    const related = row.source === "sms" && row.event_type === "UNKNOWN" ? relatedNaverPayEmails(db, row) : [];
    return {
      id: Number(row.id),
      source: row.source as ReportEvent["source"],
      eventType: row.event_type as EventType,
      merchant: (row.merchant as string | null) ?? null,
      items: detail.items.map((item) => item.name),
      amount: row.amount === null ? null : Number(row.amount),
      llmAmount: row.llm_amount === null ? null : Number(row.llm_amount),
      category: pairedCategory(own, partnerUser(id)),
      countsTowardTotal: row.counts_toward_total === 1,
      paidDate: (row.paid_date as string | null) ?? null,
      paidTime: (row.paid_time as string | null) ?? null,
      paidDateBasis: (row.paid_date_basis as ReportEvent["paidDateBasis"]) ?? null,
      receivedDate: row.received_date as string,
      reasons: detail.unconfirmedReasons,
      topUpQuestion: (row.question_status as string | null) ?? null,
      ...(related.length > 0 ? { relatedEmails: related } : {}),
    };
  });
}

// 네이버페이 출금 문자(UNKNOWN)와 같은 결제일·같은 금액의 네이버페이 결제 메일 (Task 17, 2026-12-09 사용자 결정)
// "관련 가능성" 표시만 한다. 연결·확정·중복 차감은 하지 않고 UNKNOWN·합계 제외는 그대로다. 여럿이면 하나를 고르지 않는다
function relatedNaverPayEmails(db: DatabaseSync, sms: Row): number[] {
  if (sms.amount === null || sms.paid_date === null || emailFirstKind(sms.raw_text as string) !== "naverpay") return [];
  const rows = db
    .prepare(
      `SELECT e.id, r.text FROM spending_events e JOIN raw_inputs r ON r.id = e.raw_input_id
       WHERE e.source = 'email' AND e.event_type = 'PAYMENT' AND e.user_id = ? AND e.amount = ?
       AND COALESCE(${KST_DATE("e.approved_at")}, ${KST_DATE("e.ordered_at")}) = ? ORDER BY e.id`,
    )
    .all(sms.user_id as string, Number(sms.amount), sms.paid_date as string) as Row[];
  return rows.filter((row) => isNaverPayEmail(row.text as string)).map((row) => Number(row.id));
}

// 답장 결제. 결제일은 사용자가 말한 날짜뿐이고 시각은 없다. 결제일이 없으면 답장을 받은 날 리포트에 "결제일 미확인"으로 나온다
function listReplyReportEvents(db: DatabaseSync, from: string, to: string): ReportEvent[] {
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT p.*, date(m.received_at, '+9 hours') AS received_date, COALESCE(o.category, p.category) AS effective_category
         FROM reply_payments p JOIN reply_messages m ON m.message_id = p.reply_message_id
         LEFT JOIN category_overrides o ON o.target_kind = 'reply' AND o.target_id = p.id
         WHERE m.status = 'recorded'
       )
       WHERE paid_date BETWEEN ? AND ? OR (paid_date IS NULL AND received_date BETWEEN ? AND ?)`,
    )
    .all(from, to, from, to) as Row[];
  return rows.map((row) => ({
    id: -Number(row.id),
    source: "reply",
    eventType: "PAYMENT",
    merchant: row.merchant as string,
    items: JSON.parse(row.items as string) as string[],
    amount: Number(row.amount),
    llmAmount: Number(row.amount),
    category: (row.effective_category as string | null) ?? null,
    // 답장 원문에서 금액·가맹점을 확인한 것만 저장하므로 모두 결제 확정이다
    countsTowardTotal: true,
    paidDate: (row.paid_date as string | null) ?? null,
    paidTime: null,
    paidDateBasis: row.paid_date === null ? null : "결제",
    receivedDate: row.received_date as string,
    reasons: [],
    topUpQuestion: null,
  }));
}

// 답장 결제 ↔ 메일·문자 결제 후보 전체. 조회할 때마다 계산해서, 답장 뒤에 들어온 메일·문자도 비교된다
export function listReplyCandidates(db: DatabaseSync): ReplyCandidate[] {
  const replies = db
    .prepare("SELECT p.* FROM reply_payments p JOIN reply_messages m ON m.message_id = p.reply_message_id WHERE m.status = 'recorded' AND p.paid_date IS NOT NULL")
    .all() as Row[];
  const find = db.prepare(
    "SELECT * FROM spending_events WHERE user_id = ? AND event_type = 'PAYMENT' AND counts_toward_total = 1 AND amount = ? AND merchant_normalized = ?",
  );
  const candidates: ReplyCandidate[] = [];
  for (const r of replies) {
    const reply = { userId: r.user_id as string, amount: Number(r.amount), merchantNormalized: r.merchant_normalized as string, paidDate: r.paid_date as string };
    for (const other of (find.all(reply.userId, reply.amount, reply.merchantNormalized) as Row[]).map(toCheckEvent)) {
      if (!isReplyDuplicateCandidate(reply, other)) continue;
      candidates.push({ replyEventId: -Number(r.id), eventId: other.id, eventSource: other.source, amount: reply.amount, merchantNormalized: reply.merchantNormalized });
    }
  }
  return candidates;
}

// 중복 후보 전체. 일대일인지 다대다인지는 전체를 봐야 알 수 있어 날짜로 거르지 않는다
export function listReportCandidates(db: DatabaseSync): ReportCandidate[] {
  const rows = db.prepare("SELECT * FROM duplicate_candidates ORDER BY email_event_id, sms_event_id").all() as Row[];
  return toReportCandidates(db, rows.map(fromCandidateRow));
}

function fromCandidateRow(row: Row): DuplicateCandidate {
  return {
    emailEventId: Number(row.email_event_id),
    smsEventId: Number(row.sms_event_id),
    likelihood: row.likelihood as DuplicateCandidate["likelihood"],
    timeGapSeconds: Number(row.time_gap_seconds),
    emailTimeKind: row.email_time_kind as DuplicateCandidate["emailTimeKind"],
    smsTimeKind: row.sms_time_kind as DuplicateCandidate["smsTimeKind"],
    amount: Number(row.amount),
    merchantNormalized: row.merchant_normalized as string,
  };
}

// 저장된(또는 다시 계산한) 후보에 두 이벤트의 지금 상태를 붙인다: 둘 다 확정 소비인지, 일대일 높음이면 어느 쪽을 남길지
function toReportCandidates(db: DatabaseSync, candidates: DuplicateCandidate[]): ReportCandidate[] {
  const get = db.prepare("SELECT counts_toward_total, merchant_normalized FROM spending_events WHERE id = ?");
  return candidates.flatMap((c) => {
    const email = get.get(c.emailEventId) as Row | undefined;
    const sms = get.get(c.smsEventId) as Row | undefined;
    if (!email || !sms) return [];
    return [{
      emailEventId: c.emailEventId,
      smsEventId: c.smsEventId,
      likelihood: c.likelihood,
      amount: c.amount,
      merchantNormalized: c.merchantNormalized,
      bothCounted: email.counts_toward_total === 1 && sms.counts_toward_total === 1,
      dateOnly: c.timeGapSeconds === DATE_ONLY_GAP,
      keep: keptSide((email.merchant_normalized as string | null) ?? null, (sms.merchant_normalized as string | null) ?? null),
    }];
  });
}

// 기존 데이터의 메일·문자 중복 후보를 지금 규칙으로 다시 계산한다 (2026-12-09, 쿠팡 ↔ 쿠팡이츠 예외 추가 때)
// 후보는 이벤트를 저장할 때만 계산돼서, 규칙을 바꾸기 전에 저장한 이벤트는 다시 계산해야 반영된다. AI는 다시 부르지 않는다
// plan은 읽기만 한다. 적용(applyDuplicateRecompute)은 사용자 승인 뒤에 따로 한다. 원본·이벤트는 건드리지 않고 후보 표만 바꾼다
export interface DuplicateRecomputePlan {
  added: DuplicateCandidate[];
  removed: DuplicateCandidate[];
  changed: { before: DuplicateCandidate; after: DuplicateCandidate }[];
  // 적용 뒤 후보 전체 (리포트 미리보기용)
  next: DuplicateCandidate[];
}

export function planDuplicateRecompute(db: DatabaseSync, config: DuplicateConfig = DEFAULT_DUPLICATE_CONFIG): DuplicateRecomputePlan {
  const events = (db.prepare("SELECT * FROM spending_events WHERE event_type = 'PAYMENT' ORDER BY id").all() as Row[]).map(toCheckEvent);
  const emails = events.filter((e) => e.source === "email");
  const next = events.filter((e) => e.source === "sms").flatMap((sms) => findDuplicateCandidates(sms, emails, config));
  const key = (c: DuplicateCandidate) => `${c.emailEventId}:${c.smsEventId}`;
  const current = new Map((db.prepare("SELECT * FROM duplicate_candidates").all() as Row[]).map(fromCandidateRow).map((c) => [key(c), c]));
  const nextKeys = new Set(next.map(key));
  const fields = ["likelihood", "timeGapSeconds", "emailTimeKind", "smsTimeKind", "amount", "merchantNormalized"] as const;
  const same = (a: DuplicateCandidate, b: DuplicateCandidate) => fields.every((f) => a[f] === b[f]);
  return {
    added: next.filter((c) => !current.has(key(c))),
    removed: [...current.values()].filter((c) => !nextKeys.has(key(c))),
    changed: next.flatMap((after) => {
      const before = current.get(key(after));
      return before && !same(before, after) ? [{ before, after }] : [];
    }),
    next,
  };
}

export function reportCandidatesAfter(db: DatabaseSync, plan: DuplicateRecomputePlan): ReportCandidate[] {
  return toReportCandidates(db, plan.next);
}

// 계획대로 후보 표만 고친다. 바뀌지 않은 후보 행은 그대로 둔다. 한 트랜잭션이라 중간에 실패하면 아무것도 바뀌지 않는다
export function applyDuplicateRecompute(db: DatabaseSync, plan: DuplicateRecomputePlan): void {
  transaction(db, () => {
    const remove = db.prepare("DELETE FROM duplicate_candidates WHERE email_event_id = ? AND sms_event_id = ?");
    for (const c of plan.removed) remove.run(c.emailEventId, c.smsEventId);
    for (const c of [...plan.added, ...plan.changed.map((x) => x.after)]) insertCandidate(db, c);
  });
}

interface Bucket {
  count: number;
  amount: number;
}

// 소비 조회 요약. 버킷끼리 서로 빼거나 합치지 않는다 (PRD 9장).
// 미분류는 확정 소비의 일부이고, 중복 의심은 확정 소비와 별개로 센다 (쌍의 양쪽이 모두 확정이면 둘 다 확정 소비에 들어 있다)
export interface SpendingSummary {
  confirmed: Bucket;
  uncategorized: Bucket;
  byCategory: Record<string, Bucket>;
  // 금액 검증 실패·판별 불가 등 미확인 결제. 금액은 AI 값이라 참고용
  unconfirmed: { count: number; llmAmount: number };
  topUps: Bucket;
  duplicateCandidates: { high: number; low: number; amount: number };
  // 승인 시각도 시:분 있는 주문 시각도 없는 결제. 결제 시각 미확인이라 메일·문자 중복 후보 비교에서 빠진다
  paymentTimeUnknown: number;
  raw: Record<RawStatus, number>;
  // 충전 사용처 질문 발송 상태별 건수 (지금도 충전인 이벤트만)
  topUpQuestions: Record<TopUpQuestionStatus, number>;
  // 답장으로 확인한 결제 (Task 9). 위 확정 소비(메일·문자)와 따로 센다. 결제일 미확인은 리포트 합계에서도 빠진다
  replyPayments: { dated: Bucket; undated: Bucket; duplicateCandidates: number };
  replies: Partial<Record<ReplyStatus, number>>;
  // 카테고리 선택 버튼 (Task 10). 요청 발송 상태별 건수와 사용자가 고른 분류 건수(메일·문자·답장 결제 전체)
  categoryRequests: Record<CategoryRequestStatus, number>;
  userChoices: { category: number; scope: number };
}

export function summarize(db: DatabaseSync): SpendingSummary {
  const bucket = (sql: string): Bucket => {
    const row = db.prepare(sql).get() as Row;
    return { count: Number(row.count), amount: Number(row.amount ?? 0) };
  };
  const confirmedWhere = "event_type = 'PAYMENT' AND counts_toward_total = 1";
  // 카테고리는 사용자가 버튼으로 고른 값(Task 10)이 AI 분류보다 먼저다. 확정 여부(counts_toward_total)는 분류와 상관없다
  const withOverride = "FROM spending_events e LEFT JOIN category_overrides o ON o.target_kind = 'event' AND o.target_id = e.id WHERE e.event_type = 'PAYMENT' AND e.counts_toward_total = 1";
  const byCategory: Record<string, Bucket> = {};
  for (const row of db
    .prepare(`SELECT COALESCE(o.category, e.category) AS category, COUNT(*) AS count, SUM(e.amount) AS amount ${withOverride} AND COALESCE(o.category, e.category) IS NOT NULL GROUP BY 1`)
    .all() as Row[]) {
    byCategory[row.category as string] = { count: Number(row.count), amount: Number(row.amount) };
  }
  const unconfirmed = db
    .prepare("SELECT COUNT(*) AS count, SUM(llm_amount) AS amount FROM spending_events WHERE confirmation = '미확인' AND event_type IN ('PAYMENT', 'UNKNOWN')")
    .get() as Row;
  const dup = db
    .prepare("SELECT SUM(likelihood = '높음') AS high, SUM(likelihood = '낮음') AS low, SUM(amount) AS amount FROM duplicate_candidates")
    .get() as Row;
  const raw = { pending: 0, processing: 0, processed: 0, failed: 0, duplicate: 0 } as Record<RawStatus, number>;
  for (const row of db.prepare("SELECT status, COUNT(*) AS count FROM raw_inputs GROUP BY status").all() as Row[]) {
    raw[row.status as RawStatus] = Number(row.count);
  }
  const topUpQuestions: Record<TopUpQuestionStatus, number> = { pending: 0, sending: 0, sent: 0, failed: 0, uncertain: 0 };
  for (const row of db
    .prepare(
      `SELECT q.status, COUNT(*) AS count FROM topup_questions q JOIN spending_events e ON e.id = q.topup_event_id
       WHERE e.event_type = 'TOP_UP' GROUP BY q.status`,
    )
    .all() as Row[]) {
    topUpQuestions[row.status as TopUpQuestionStatus] = Number(row.count);
  }
  const replyWhere = "FROM reply_payments p JOIN reply_messages m ON m.message_id = p.reply_message_id WHERE m.status = 'recorded'";
  const replies: Partial<Record<ReplyStatus, number>> = {};
  for (const row of db.prepare("SELECT status, COUNT(*) AS count FROM reply_messages GROUP BY status").all() as Row[]) {
    replies[row.status as ReplyStatus] = Number(row.count);
  }
  const categoryRequests: Record<CategoryRequestStatus, number> = { pending: 0, sending: 0, sent: 0, failed: 0, uncertain: 0 };
  for (const row of db.prepare("SELECT status, COUNT(*) AS count FROM category_requests GROUP BY status").all() as Row[]) {
    categoryRequests[row.status as CategoryRequestStatus] = Number(row.count);
  }
  const choices = db.prepare("SELECT COUNT(category) AS category, COUNT(spending_scope) AS scope FROM category_overrides").get() as Row;
  return {
    categoryRequests,
    userChoices: { category: Number(choices.category), scope: Number(choices.scope) },
    replyPayments: {
      dated: bucket(`SELECT COUNT(*) AS count, SUM(p.amount) AS amount ${replyWhere} AND p.paid_date IS NOT NULL`),
      undated: bucket(`SELECT COUNT(*) AS count, SUM(p.amount) AS amount ${replyWhere} AND p.paid_date IS NULL`),
      duplicateCandidates: listReplyCandidates(db).length,
    },
    replies,
    confirmed: bucket(`SELECT COUNT(*) AS count, SUM(amount) AS amount FROM spending_events WHERE ${confirmedWhere}`),
    uncategorized: bucket(`SELECT COUNT(*) AS count, SUM(e.amount) AS amount ${withOverride} AND e.classification = '미분류' AND o.category IS NULL`),
    byCategory,
    unconfirmed: { count: Number(unconfirmed.count), llmAmount: Number(unconfirmed.amount ?? 0) },
    topUps: bucket("SELECT COUNT(*) AS count, SUM(COALESCE(amount, llm_amount)) AS amount FROM spending_events WHERE event_type = 'TOP_UP'"),
    duplicateCandidates: { high: Number(dup.high ?? 0), low: Number(dup.low ?? 0), amount: Number(dup.amount ?? 0) },
    // comparableTime과 같은 기준: 시:분이 있는 승인 시각만 결제 시각이다. 주문 시각·날짜만 있는 값은 결제 시각 미확인
    paymentTimeUnknown: bucket(
      "SELECT COUNT(*) AS count FROM spending_events WHERE event_type = 'PAYMENT' AND COALESCE(approved_at, '') NOT LIKE '%T%'",
    ).count,
    raw,
    topUpQuestions,
  };
}

// 아래는 실시간 조회 (Task 16). 조회는 읽기만 하고, 쓰는 곳은 조회 처리 기록(query_messages)과 Gmail 수집 상태뿐이다

export type QueryStatus = "processing" | "answered" | "not_understood" | "ai_failed" | "error";

// 조회 메시지를 선점한다. 같은 메시지 번호가 이미 있으면(재전달) false라 다시 답하지 않는다. 본문은 저장하지 않는다
export function claimQuery(db: DatabaseSync, message: IncomingMessage): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO query_messages (message_id, channel_id, author_id, received_at, status, created_at)
       VALUES (?, ?, ?, ?, 'processing', ?)`,
    )
    .run(message.id, message.channelId, message.authorId, message.receivedAt, new Date().toISOString());
  return Number(result.changes) === 1;
}

export function finishQuery(
  db: DatabaseSync,
  messageId: string,
  { status, method, intent, error }: { status: Exclude<QueryStatus, "processing">; method: "rule" | "ai" | null; intent: string | null; error: string | null },
): void {
  db.prepare("UPDATE query_messages SET status = ?, method = ?, intent = ?, last_error = ?, processed_at = ? WHERE message_id = ?").run(
    status,
    method,
    intent,
    error,
    new Date().toISOString(),
    messageId,
  );
}

export function getQuery(db: DatabaseSync, messageId: string): { status: QueryStatus; method: string | null; intent: string | null; lastError: string | null } | null {
  const row = db.prepare("SELECT * FROM query_messages WHERE message_id = ?").get(messageId) as Row | undefined;
  if (!row) return null;
  return {
    status: row.status as QueryStatus,
    method: (row.method as string | null) ?? null,
    intent: (row.intent as string | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
  };
}

export type GmailSyncStatus = GmailStatusView;

// 수집 한 번의 결과를 남긴다. 성공하면 연속 실패를 0으로, 실패하면 1 늘린다. 최근 오류 종류는 성공해도 지우지 않는다
export function recordGmailSync(
  db: DatabaseSync,
  { attemptAt, outcome }: { attemptAt: string; outcome: { ok: true; saved: number } | { ok: false; errorKind: string } },
): void {
  const now = new Date().toISOString();
  if (outcome.ok) {
    db.prepare(
      `INSERT INTO gmail_sync_status (id, last_attempt_at, last_success_at, last_saved_count, consecutive_failures, updated_at)
       VALUES (1, ?, ?, ?, 0, ?)
       ON CONFLICT (id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
         last_saved_count = excluded.last_saved_count, consecutive_failures = 0, updated_at = excluded.updated_at`,
    ).run(attemptAt, now, outcome.saved, now);
  } else {
    db.prepare(
      `INSERT INTO gmail_sync_status (id, last_attempt_at, last_error_kind, last_error_at, consecutive_failures, updated_at)
       VALUES (1, ?, ?, ?, 1, ?)
       ON CONFLICT (id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, last_error_kind = excluded.last_error_kind,
         last_error_at = excluded.last_error_at, consecutive_failures = gmail_sync_status.consecutive_failures + 1, updated_at = excluded.updated_at`,
    ).run(attemptAt, outcome.errorKind, now, now);
  }
}

export function getGmailSyncStatus(db: DatabaseSync): GmailSyncStatus | null {
  const row = db.prepare("SELECT * FROM gmail_sync_status WHERE id = 1").get() as Row | undefined;
  if (!row) return null;
  return {
    lastAttemptAt: (row.last_attempt_at as string | null) ?? null,
    lastSuccessAt: (row.last_success_at as string | null) ?? null,
    lastSavedCount: row.last_saved_count === null ? null : Number(row.last_saved_count),
    lastErrorKind: (row.last_error_kind as string | null) ?? null,
    lastErrorAt: (row.last_error_at as string | null) ?? null,
    consecutiveFailures: Number(row.consecutive_failures),
  };
}

// 최근에 저장한 원본과 분석 결과. 원문(text, raw_mime)은 읽지 않는다
export function listRecentInputs(db: DatabaseSync, limit: number): RecentInput[] {
  const rows = db
    .prepare(
      `SELECT r.source, r.received_at, r.status, e.id AS event_id, e.event_type, e.merchant, e.amount, e.llm_amount, e.counts_toward_total,
         COALESCE(o.category, e.category) AS category
       FROM raw_inputs r
       LEFT JOIN spending_events e ON e.raw_input_id = r.id
       LEFT JOIN category_overrides o ON o.target_kind = 'event' AND o.target_id = e.id
       ORDER BY r.created_at DESC, r.rowid DESC
       LIMIT ?`,
    )
    .all(limit) as Row[];
  return rows.map((row) => ({
    source: row.source as RecentInput["source"],
    receivedAt: row.received_at as string,
    status: row.status as RawStatus,
    eventId: row.event_id === null ? null : Number(row.event_id),
    eventType: (row.event_type as EventType | null) ?? null,
    merchant: (row.merchant as string | null) ?? null,
    amount: row.amount === null ? null : Number(row.amount),
    llmAmount: row.llm_amount === null ? null : Number(row.llm_amount),
    countsTowardTotal: row.counts_toward_total === 1,
    category: (row.category as string | null) ?? null,
  }));
}

// 원본 상태별 건수와 출처별 마지막 수신 시각
export function getCollectionStats(db: DatabaseSync): CollectionStats {
  const raw = { pending: 0, processing: 0, processed: 0, failed: 0, duplicate: 0 } as Record<RawStatus, number>;
  for (const row of db.prepare("SELECT status, COUNT(*) AS count FROM raw_inputs GROUP BY status").all() as Row[]) {
    raw[row.status as RawStatus] = Number(row.count);
  }
  const last = (source: string) =>
    ((db.prepare("SELECT MAX(received_at) AS at FROM raw_inputs WHERE source = ?").get(source) as Row).at as string | null) ?? null;
  return { raw, lastSmsAt: last("sms"), lastEmailAt: last("email") };
}
