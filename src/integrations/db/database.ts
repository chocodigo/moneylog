import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// 실제 메일·문자 원본이 들어가므로 Git 제외 폴더에 둔다
export const DEFAULT_DATABASE_PATH = "data/private/moneylog.db";

// 단일 사용자 MVP. 부부 사용자 구분(P2) 전까지 모든 행이 이 값이다. 중복 후보는 같은 사용자끼리만 비교한다
export const DEFAULT_USER_ID = "me";

const SCHEMA = `
-- 수집한 원본. AI 처리 결과와 상관없이 먼저 저장하고 지우지 않는다
CREATE TABLE IF NOT EXISTS raw_inputs (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  source       TEXT NOT NULL CHECK (source IN ('email', 'sms')),
  -- 출처의 고유 ID (Gmail 메시지 ID). 문자는 없어서 NULL이고, NULL끼리는 UNIQUE에 걸리지 않는다
  external_id  TEXT,
  -- 수신 시각: 문자는 서버가 받은 시각, 메일은 Gmail 수신 시각(없으면 Date 헤더)
  received_at  TEXT NOT NULL,
  sender       TEXT,
  -- AI 입력 원문. 문자는 받은 그대로, 메일은 "제목: ...\\n" + 본문 텍스트
  text         TEXT NOT NULL,
  -- 메일 RFC 822 원본 바이트 (EUC-KR 등 다시 디코딩할 수 있게)
  raw_mime     BLOB,
  fingerprint  TEXT NOT NULL,
  -- 같은 출처로 같은 입력이 다시 들어오면 원본은 남기되 처음 받은 행을 가리키고 AI 처리는 하지 않는다
  duplicate_of TEXT REFERENCES raw_inputs(id),
  status       TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'processed', 'failed', 'duplicate')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (source, external_id)
);
CREATE INDEX IF NOT EXISTS raw_inputs_fingerprint ON raw_inputs (source, fingerprint);
CREATE INDEX IF NOT EXISTS raw_inputs_status ON raw_inputs (status);

-- AI 추출과 교차 검증 결과. 원본 한 건에 하나이고, 재처리하면 덮어쓴다
CREATE TABLE IF NOT EXISTS spending_events (
  id                  INTEGER PRIMARY KEY,
  raw_input_id        TEXT NOT NULL UNIQUE REFERENCES raw_inputs(id),
  user_id             TEXT NOT NULL,
  source              TEXT NOT NULL CHECK (source IN ('email', 'sms')),
  event_type          TEXT NOT NULL CHECK (event_type IN ('PAYMENT', 'TOP_UP', 'TRANSFER', 'REFUND', 'UNKNOWN')),
  merchant            TEXT,
  merchant_normalized TEXT,
  -- 교차 검증을 통과한 금액. 통과 못 하면 NULL이고 llm_amount에 AI 값을 남긴다
  amount              INTEGER,
  llm_amount          INTEGER,
  amount_status       TEXT NOT NULL CHECK (amount_status IN ('verified', 'mismatch', 'unverifiable', 'missing')),
  category            TEXT,
  -- 결제 확정(금액·유형)과 분류 상태는 따로 둔다. classification은 PAYMENT만 값이 있다
  classification      TEXT CHECK (classification IN ('분류됨', '미분류')),
  confirmation        TEXT NOT NULL CHECK (confirmation IN ('확정', '미확인')),
  counts_toward_total INTEGER NOT NULL CHECK (counts_toward_total IN (0, 1)),
  spending_scope      TEXT CHECK (spending_scope IN ('공동생활비', '개인용돈')),
  ordered_at          TEXT,
  approved_at         TEXT,
  received_at         TEXT,
  -- 상품, 금액 후보, 금액 내역, 미확인 사유, 코드 가드 전 LLM 판단 등 나머지 필드 (SpendingRecord JSON)
  detail              TEXT NOT NULL,
  model               TEXT,
  processed_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS spending_events_match ON spending_events (user_id, event_type, amount, merchant_normalized);

-- 메일·문자 중복 후보 (PRD 7장). 표시만 하고 두 이벤트와 원본은 그대로 둔다
CREATE TABLE IF NOT EXISTS duplicate_candidates (
  email_event_id      INTEGER NOT NULL REFERENCES spending_events(id),
  sms_event_id        INTEGER NOT NULL REFERENCES spending_events(id),
  likelihood          TEXT NOT NULL CHECK (likelihood IN ('높음', '낮음')),
  time_gap_seconds    INTEGER NOT NULL,
  email_time_kind     TEXT NOT NULL,
  sms_time_kind       TEXT NOT NULL,
  amount              INTEGER NOT NULL,
  merchant_normalized TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (email_event_id, sms_event_id)
);

-- 충전과 실제 결제의 다대다 연결 (PRD 8장). 사용자 응답(Task 9)으로만 기록하고 잔액 추적·자동 배분은 하지 않는다
CREATE TABLE IF NOT EXISTS topup_payment_links (
  topup_event_id   INTEGER NOT NULL REFERENCES spending_events(id),
  payment_event_id INTEGER NOT NULL REFERENCES spending_events(id),
  -- 사용자가 알려준 금액. 모르면 NULL
  amount           INTEGER,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (topup_event_id, payment_event_id)
);

-- 충전 사용처 질문 (PRD 8장). 충전 이벤트당 한 행이라 재처리·재시작해도 질문은 한 번만 만든다
-- 이벤트 행을 재처리 때 덮어쓰므로(saveProcessed) 발송 상태는 spending_events가 아닌 여기에 둔다
CREATE TABLE IF NOT EXISTS topup_questions (
  topup_event_id INTEGER PRIMARY KEY REFERENCES spending_events(id),
  -- pending: 보낼 차례, sending: 보내는 중(이 상태로 멈췄으면 전달됐는지 모름), sent: 보냄,
  -- failed: 보내지 않은 게 확실한 실패(설정·권한 등, 다시 보냄), uncertain: 시간 초과 등 전달 여부를 모름(자동으로 다시 보내지 않음)
  status         TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  created_at     TEXT NOT NULL,
  sent_at        TEXT
);

-- 정기(자동) 일간 리포트 발송 기록 (Task 11). 날짜당 한 행이라 서버를 다시 켜도 같은 날짜는 한 번만 자동 발송한다
-- 수동 실행(pnpm report)은 manual_report_sends에 따로 남기고 이 표는 건드리지 않는다
CREATE TABLE IF NOT EXISTS report_deliveries (
  report_date   TEXT PRIMARY KEY,
  -- sending: 보내는 중(서버 시작 때 남아 있으면 uncertain으로 바꿈), sent: 보냄,
  -- retry: 연결 전 일시적 실패라 next_retry_at에 다시 보냄(같은 날짜만, 최대 3회),
  -- failed: 안 나간 게 확실하지만 자동으로 다시 보내지 않음(설정·인증 오류, 재시도 소진, 날짜 지남),
  -- uncertain: 전달 여부를 모름(자동으로 다시 보내지 않음)
  status        TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'retry', 'failed', 'uncertain')),
  -- 보낸 횟수(첫 발송 포함). 재시도 횟수는 attempts - 1
  attempts      INTEGER NOT NULL DEFAULT 0,
  -- 나눠 보낸 메시지 중 성공한 개수 (2000자 분할)
  chunks_sent   INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  next_retry_at TEXT,
  created_at    TEXT NOT NULL,
  sent_at       TEXT
);

-- 수동 리포트(pnpm report) 발송 이력. 보낼 때마다 한 행이고 정기 발송을 막지 않는다. --dry-run은 남기지 않는다
CREATE TABLE IF NOT EXISTS manual_report_sends (
  id          INTEGER PRIMARY KEY,
  report_date TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'uncertain')),
  chunks_sent INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  last_error  TEXT,
  created_at  TEXT NOT NULL
);
`;

export function openDatabase(path: string = DEFAULT_DATABASE_PATH): DatabaseSync {
  // 나중에 생기는 -wal, -shm 파일에도 원본이 들어간다. 폴더가 이미 있으면 mode가 안 먹으므로 umask로 막는다
  process.umask(0o077);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ":memory:") chmodSync(path, 0o600);
  // 저장 성공을 응답하기 전에 디스크에 기록되도록 synchronous=FULL (JSONL 저장소의 fsync와 같은 보장)
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
