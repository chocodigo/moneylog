import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  comparableDate,
  comparableTime,
  DATE_ONLY_GAP,
  DEFAULT_DUPLICATE_CONFIG,
  findDuplicateCandidates,
  inputFingerprint,
  isReplyDuplicateCandidate,
  normalizeMerchant,
  type DuplicateCandidate,
  type DuplicateCheckEvent,
  type DuplicateConfig,
} from "../../core/duplicates.ts";
import type { EmailMessage } from "../../core/email.ts";
import type { ReplyPayment } from "../../core/reply.ts";
import type { ReplyCandidate, ReportCandidate, ReportEvent } from "../../core/report.ts";
import type { SmsRecord } from "../../core/sms.ts";
import type { IncomingMessage } from "../../core/messenger.ts";
import type { EventType, SpendingRecord, SpendingSource } from "../../core/spending.ts";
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
      const others = (
        db
          .prepare(
            `SELECT * FROM spending_events WHERE user_id = ? AND event_type = 'PAYMENT' AND amount = ? AND merchant_normalized = ?
             AND source <> ?`,
          )
          .all(event.userId, event.amount, event.merchantNormalized, event.source) as Row[]
      ).map(toCheckEvent);
      candidates = findDuplicateCandidates(event, others, config);
    }
    const insert = db.prepare(
      `INSERT OR REPLACE INTO duplicate_candidates (email_event_id, sms_event_id, likelihood, time_gap_seconds, email_time_kind,
         sms_time_kind, amount, merchant_normalized, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of candidates) {
      insert.run(c.emailEventId, c.smsEventId, c.likelihood, c.timeGapSeconds, c.emailTimeKind, c.smsTimeKind, c.amount, c.merchantNormalized, new Date().toISOString());
    }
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
         SELECT e.*, q.status AS question_status,
           COALESCE(${KST_DATE("e.approved_at")}, ${KST_DATE("e.ordered_at")}) AS paid_date,
           COALESCE(${KST_TIME("e.approved_at")}, ${KST_TIME("e.ordered_at")}) AS paid_time,
           CASE WHEN e.approved_at IS NOT NULL THEN '결제' WHEN e.ordered_at IS NOT NULL THEN '주문' END AS paid_date_basis,
           date(r.received_at, '+9 hours') AS received_date
         FROM spending_events e
         JOIN raw_inputs r ON r.id = e.raw_input_id
         LEFT JOIN topup_questions q ON q.topup_event_id = e.id
       )
       WHERE paid_date BETWEEN ? AND ? OR (paid_date IS NULL AND received_date BETWEEN ? AND ?)
       ORDER BY paid_date, paid_time, id`,
    )
    .all(from, to, from, to) as Row[];
  return rows.map((row) => {
    const detail = JSON.parse(row.detail as string) as SpendingRecord;
    return {
      id: Number(row.id),
      source: row.source as ReportEvent["source"],
      eventType: row.event_type as EventType,
      merchant: (row.merchant as string | null) ?? null,
      items: detail.items.map((item) => item.name),
      amount: row.amount === null ? null : Number(row.amount),
      llmAmount: row.llm_amount === null ? null : Number(row.llm_amount),
      category: (row.category as string | null) ?? null,
      countsTowardTotal: row.counts_toward_total === 1,
      paidDate: (row.paid_date as string | null) ?? null,
      paidTime: (row.paid_time as string | null) ?? null,
      paidDateBasis: (row.paid_date_basis as ReportEvent["paidDateBasis"]) ?? null,
      receivedDate: row.received_date as string,
      reasons: detail.unconfirmedReasons,
      topUpQuestion: (row.question_status as string | null) ?? null,
    };
  });
}

// 답장 결제. 결제일은 사용자가 말한 날짜뿐이고 시각은 없다. 결제일이 없으면 답장을 받은 날 리포트에 "결제일 미확인"으로 나온다
function listReplyReportEvents(db: DatabaseSync, from: string, to: string): ReportEvent[] {
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT p.*, date(m.received_at, '+9 hours') AS received_date
         FROM reply_payments p JOIN reply_messages m ON m.message_id = p.reply_message_id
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
    category: (row.category as string | null) ?? null,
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
  const rows = db
    .prepare(
      `SELECT c.*, (em.counts_toward_total = 1 AND sm.counts_toward_total = 1) AS both_counted
       FROM duplicate_candidates c
       JOIN spending_events em ON em.id = c.email_event_id
       JOIN spending_events sm ON sm.id = c.sms_event_id
       ORDER BY c.email_event_id, c.sms_event_id`,
    )
    .all() as Row[];
  return rows.map((row) => ({
    emailEventId: Number(row.email_event_id),
    smsEventId: Number(row.sms_event_id),
    likelihood: row.likelihood as ReportCandidate["likelihood"],
    amount: Number(row.amount),
    merchantNormalized: row.merchant_normalized as string,
    bothCounted: row.both_counted === 1,
    dateOnly: Number(row.time_gap_seconds) === DATE_ONLY_GAP,
  }));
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
}

export function summarize(db: DatabaseSync): SpendingSummary {
  const bucket = (sql: string): Bucket => {
    const row = db.prepare(sql).get() as Row;
    return { count: Number(row.count), amount: Number(row.amount ?? 0) };
  };
  const confirmedWhere = "event_type = 'PAYMENT' AND counts_toward_total = 1";
  const byCategory: Record<string, Bucket> = {};
  for (const row of db
    .prepare(`SELECT category, COUNT(*) AS count, SUM(amount) AS amount FROM spending_events WHERE ${confirmedWhere} AND category IS NOT NULL GROUP BY category`)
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
  return {
    replyPayments: {
      dated: bucket(`SELECT COUNT(*) AS count, SUM(p.amount) AS amount ${replyWhere} AND p.paid_date IS NOT NULL`),
      undated: bucket(`SELECT COUNT(*) AS count, SUM(p.amount) AS amount ${replyWhere} AND p.paid_date IS NULL`),
      duplicateCandidates: listReplyCandidates(db).length,
    },
    replies,
    confirmed: bucket(`SELECT COUNT(*) AS count, SUM(amount) AS amount FROM spending_events WHERE ${confirmedWhere}`),
    uncategorized: bucket(`SELECT COUNT(*) AS count, SUM(amount) AS amount FROM spending_events WHERE ${confirmedWhere} AND classification = '미분류'`),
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
