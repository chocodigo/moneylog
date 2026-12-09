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

-- 아래 넷은 사용자 답장 처리 (Task 9). 기존 테이블(raw_inputs·spending_events는 source가 email·sms로 고정)을 바꾸지 않으려고 따로 둔다
-- 나중에 raw_inputs·spending_events가 reply 같은 새 출처를 받도록 통합하는 것은 ROADMAP P2

-- 봇이 보낸 충전 관련 메시지 번호 → 충전 이벤트. 사용자가 이 메시지에 답장하면 어느 충전에 대한 답인지 여기서 찾는다
CREATE TABLE IF NOT EXISTS topup_messages (
  message_id     TEXT PRIMARY KEY,
  topup_event_id INTEGER NOT NULL REFERENCES spending_events(id),
  -- question: 사용처 질문, response: 답장 처리 결과 안내
  kind           TEXT NOT NULL CHECK (kind IN ('question', 'response')),
  created_at     TEXT NOT NULL
);

-- 사용자 답장 원본. 메시지 번호가 기본 키라 같은 답장은 한 번만 처리한다. AI 실패·저장 실패여도 원본은 남는다
CREATE TABLE IF NOT EXISTS reply_messages (
  message_id     TEXT PRIMARY KEY,
  channel_id     TEXT NOT NULL,
  author_id      TEXT NOT NULL,
  reply_to_id    TEXT,
  -- 연결된 충전. 원래 질문을 찾지 못하면 NULL
  topup_event_id INTEGER REFERENCES spending_events(id),
  text           TEXT NOT NULL,
  received_at    TEXT NOT NULL,
  -- processing: 처리 중(멈췄으면 결과 모름), recorded: 결제 저장, topup_only: 충전만 함, later: 나중에 알려 줌,
  -- needs_info: 금액·사용처 불명확(저장 안 함), unlinked: 원래 질문 모름, ai_failed, save_failed
  status         TEXT NOT NULL CHECK (status IN ('processing', 'recorded', 'topup_only', 'later', 'needs_info', 'unlinked', 'ai_failed', 'save_failed')),
  last_error     TEXT,
  created_at     TEXT NOT NULL,
  processed_at   TEXT
);

-- 답장으로 확인한 실제 결제 (PAYMENT). 충전과 독립된 결제이고, 금액·가맹점은 답장 원문에 있는 값만 저장한다
CREATE TABLE IF NOT EXISTS reply_payments (
  id                  INTEGER PRIMARY KEY,
  reply_message_id    TEXT NOT NULL REFERENCES reply_messages(message_id),
  -- 답장 안 순서. (답장, 순서)가 유일해서 같은 답장을 다시 저장해도 결제가 늘지 않는다
  item_index          INTEGER NOT NULL,
  user_id             TEXT NOT NULL,
  event_type          TEXT NOT NULL DEFAULT 'PAYMENT' CHECK (event_type = 'PAYMENT'),
  merchant            TEXT NOT NULL,
  merchant_normalized TEXT NOT NULL,
  amount              INTEGER NOT NULL,
  items               TEXT NOT NULL,
  category            TEXT,
  classification      TEXT NOT NULL CHECK (classification IN ('분류됨', '미분류')),
  -- 사용자가 말한 결제일(KST YYYY-MM-DD). 말하지 않았으면 NULL(결제일 미확인, 합계 제외). 답장 시각·충전일로 채우지 않는다
  paid_date           TEXT,
  date_text           TEXT,
  created_at          TEXT NOT NULL,
  UNIQUE (reply_message_id, item_index)
);

-- 충전 ↔ 답장 결제 다대다 연결. topup_payment_links는 spending_events만 가리킬 수 있어 따로 둔다. 잔액 계산·자동 배분은 하지 않는다
CREATE TABLE IF NOT EXISTS topup_reply_links (
  topup_event_id   INTEGER NOT NULL REFERENCES spending_events(id),
  reply_payment_id INTEGER NOT NULL REFERENCES reply_payments(id),
  amount           INTEGER,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (topup_event_id, reply_payment_id)
);

-- 아래 둘은 카테고리 선택 버튼 (Task 10). target_kind 'event'는 spending_events.id, 'reply'는 reply_payments.id
-- 외래 키를 걸 수 없어(두 테이블을 가리킴) 대상이 실제 결제인지는 저장할 때 코드가 확인한다

-- 분류 요청 메시지 발송 상태. 결제당 한 행이라 재처리·재시작해도 요청은 한 번만 보낸다 (상태 의미는 topup_questions와 같음)
CREATE TABLE IF NOT EXISTS category_requests (
  target_kind TEXT NOT NULL CHECK (target_kind IN ('event', 'reply')),
  target_id   INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  -- 보낸 메시지 번호. 버튼 클릭이 이 메시지에서 왔는지 확인한다
  message_id  TEXT,
  created_at  TEXT NOT NULL,
  sent_at     TEXT,
  PRIMARY KEY (target_kind, target_id)
);

-- 사용자가 버튼으로 고른 분류. AI 분류(spending_events.category 등)는 그대로 두고 여기에만 쓴다
-- spending_events는 재처리 때 덮어써서 거기에 쓰면 사용자 값이 사라진다. 조회할 때 이 값이 AI 값보다 먼저다
-- 금액·결제일·이벤트 유형·확정 여부는 여기에 없다. 분류는 합계 포함 여부를 바꾸지 않는다
CREATE TABLE IF NOT EXISTS category_overrides (
  target_kind    TEXT NOT NULL CHECK (target_kind IN ('event', 'reply')),
  target_id      INTEGER NOT NULL,
  category       TEXT,
  category_by    TEXT,
  category_at    TEXT,
  spending_scope TEXT CHECK (spending_scope IN ('공동생활비', '개인용돈')),
  scope_by       TEXT,
  scope_at       TEXT,
  PRIMARY KEY (target_kind, target_id)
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

-- 아래 둘은 실시간 조회 (Task 16, 2026-12-09 사용자 결정). 기존 테이블은 바꾸지 않고 새로 만든다

-- 디스코드 조회 메시지 처리 기록. 메시지 번호가 기본 키라 같은 메시지는 한 번만 답한다
-- 질문 본문은 저장하지 않는다. 조회는 결제를 만들지 않으므로 reply_messages(충전 답장 원본)와 따로 둔다
CREATE TABLE IF NOT EXISTS query_messages (
  message_id   TEXT PRIMARY KEY,
  channel_id   TEXT NOT NULL,
  author_id    TEXT NOT NULL,
  received_at  TEXT NOT NULL,
  -- rule: 규칙으로 해석, ai: Ollama로 해석
  method       TEXT CHECK (method IN ('rule', 'ai')),
  intent       TEXT,
  -- processing: 처리 중(멈췄으면 결과 모름), answered: 조회 결과를 만듦, not_understood: 조회로 알아듣지 못함(안내 보냄),
  -- ai_failed: Ollama 실패(다시 질문 안내), error: 조회 중 오류
  status       TEXT NOT NULL CHECK (status IN ('processing', 'answered', 'not_understood', 'ai_failed', 'error')),
  -- 오류 종류만 (Ollama·메신저 오류 이름). 본문·금액은 남기지 않는다
  last_error   TEXT,
  created_at   TEXT NOT NULL,
  processed_at TEXT
);

-- Gmail 수집 상태 (한 행). 재시작 뒤에도 조회에서 마지막 수집과 인증 만료를 확인하려고 둔다
-- 토큰·메일 원문·오류 메시지는 넣지 않는다. 오류는 종류(auth, timeout, network, http_NNN, unknown)만
CREATE TABLE IF NOT EXISTS gmail_sync_status (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  last_attempt_at      TEXT,
  last_success_at      TEXT,
  -- 마지막으로 성공한 수집에서 새로 저장한 주문 메일 수
  last_saved_count     INTEGER,
  last_error_kind      TEXT,
  last_error_at        TEXT,
  -- 성공하면 0으로 돌아간다
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at           TEXT NOT NULL
);

-- 쿠팡·네이버페이 이메일 우선 처리 (Task 17, PRD 7.3). 대상 문자 원본당 한 행. 기존 테이블은 바꾸지 않는다
-- category_requests에 '유예' 상태를 넣으면 CHECK 때문에 테이블을 다시 만들어야 해서 따로 둔다. 유예 중인 문자에는 분류 요청 행을 만들지 않는다
CREATE TABLE IF NOT EXISTS email_first_holds (
  raw_input_id TEXT PRIMARY KEY REFERENCES raw_inputs(id),
  kind         TEXT NOT NULL CHECK (kind IN ('coupang', 'naverpay')),
  -- 문자 수신 시각. Gmail 재확인(0·1·5분)과 유예 기한의 기준
  received_at  TEXT NOT NULL,
  -- 이 시각 전에는 이 문자로 분류를 묻지 않는다. 네이버페이는 received_at과 같다(유예 없음)
  hold_until   TEXT NOT NULL,
  -- 끝낸 Gmail 확인 횟수. DB에 있어서 서버를 다시 켜도 남은 확인만 한다
  gmail_checks INTEGER NOT NULL DEFAULT 0,
  -- waiting: 기한이 지나면 분류 요청 여부를 정함, done: 정함
  status       TEXT NOT NULL CHECK (status IN ('waiting', 'done')),
  -- 정한 결과 (asked, skip 사유, not_processed). 금액·가맹점은 넣지 않는다
  outcome      TEXT,
  created_at   TEXT NOT NULL,
  resolved_at  TEXT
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
