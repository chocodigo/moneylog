# MoneyLog

주문내역 이메일과 결제 문자를 자동으로 수집하고, AI가 소비 정보를 추출·분류해 매일 밤 10시(Asia/Seoul)에 메신저 채팅방으로 소비 요약을 전달하는 AI 가계부 에이전트.

- **수집:** 이메일은 Gmail API, 문자는 아이폰 단축어가 서버의 POST API로 전달한다.
- **카카오페이 충전:** 충전은 소비가 아니므로 합계에서 제외하고, 실제 사용처와 금액을 채팅방에서 사용자에게 물어본다.
- **금액 검증:** LLM이 뽑은 금액은 원본에서 따로 뽑은 후보와 대조한다. 맞지 않으면 미확인으로 두고 확정 합계에서 제외한다.
- **중복 후보:** 같은 결제가 메일과 문자로 오면 자동 삭제하지 않고 후보로 표시한다. 시각 차이 5분 이내는 가능성 높음, 60분 이내는 낮음으로 나누며 기준은 실제 데이터로 조정한다.
- **리포트:** 확정 소비, 금액 미확인, 중복 의심을 구분해 보여준다. 미확인 금액은 합계에 넣지 않는다.
- **분류가 모호한 항목:** 채팅방 버튼으로 사용자가 직접 분류한다 (P1).

상세 기획은 `docs/PRD.md`, 일정과 진행 상황은 `docs/ROADMAP.md`를 본다.

## 현재 상태

- **Gmail 연동(Task 2) 완료.** 실제 Gmail에서 쿠팡·네이버페이 결제 메일을 읽고 본문을 추출한다. 익명화 샘플 메일로 단위 테스트한다. 설정은 `docs/gmail-setup.md`.
- **문자 수집 API(Task 3) 구현, 아이폰 실기기 전송 확인.** `pnpm start`로 맥북에서 Express 서버를 띄우면 아이폰 단축어가 `POST /sms`로 문자를 보낸다. Bearer Token 인증과 Zod 검증을 거쳐 원본을 SQLite에 저장한 뒤 `{"result":"saved"}`로 답한다. 설정과 실패 점검은 `docs/sms-shortcut-setup.md`.
- **AI 추출·분류(Task 4) 완료.** 로컬 Ollama(qwen3.5:9b)가 메일·문자에서 소비 정보를 뽑고, 금액은 원문에서 규칙으로 뽑은 후보와 교차 검증한다. 결제 확정(금액·유형)과 분류 상태(분류됨/미분류)는 따로 판단하며, 미분류 결제도 금액이 맞으면 확정 소비에 들어간다.
- **SQLite 저장과 중복 방지(Task 5, 5-1) 구현.** 원본을 먼저 저장하고 응답한 뒤 AI 분석을 한 건씩 돌린다. AI가 실패해도 원본은 `failed`로 남고 서버 재시작 때나 `pnpm db:process`로 다시 처리한다. 같은 출처의 같은 입력은 AI 호출 전에 걸러내고(원본은 보존), 같은 결제의 메일·문자는 중복 후보로 표시만 한다(양쪽 승인 시각 기준 5분 이내 높음, 60분 이내 낮음. 한쪽이라도 결제일·주문일만 있으면 같은 날짜일 때 낮음으로만). 실제 Gmail 15건과 문자 2건으로 전체 흐름(수집 → AI 분석 → 저장 → 재수집 중복 방지)을 확인했다. 리포트에서 중복 후보를 어떻게 셀지는 PRD 9.1장(구현은 Task 8).

- **디스코드 봇(Task 6) 완료.** `pnpm discord:send`로 지정한 채널에 테스트 메시지를 보낸다(실제 채널 수신 확인). 봇 권한은 채널 보기·메시지 보내기 두 개뿐이다. 설정은 `docs/discord-setup.md`.
- **카카오페이 충전 처리(Task 7) 구현, 디스코드 질문 수신 확인, 실제 충전 문자 확인 전.** 충전 문자는 `TOP_UP`·미확인으로 저장해 소비 합계에서 빼고, 디스코드로 사용처와 금액을 묻는다. 질문은 충전당 한 번만 보내고(재처리·재시작·재전송에도), 보내기에 실패해도 충전은 저장된 채 다음 서버 시작이나 `pnpm topup:ask`로 다시 보낸다. 답장 처리는 Task 9.

- **일간 소비 리포트(Task 8) 구현, 디스코드 수신 확인.** `pnpm report`가 한국 시간 기준 하루의 확정 소비(조정 전 합계, 메일·문자 중복 조정액, 잠정 소비 합계), 카테고리별·미분류 금액, 결제 내역, 이번 달 누적, 확인 필요 내역(금액 미확인, 충전, UNKNOWN, 중복 의심, 결제일 미확인, 송금·환불)을 만들어 디스코드로 보낸다. 금액 계산은 전부 코드가 하고, Ollama는 숫자 없는 두 문장 요약만 쓴다(실패해도 리포트는 나감). 2000자를 넘으면 나눠 보낸다.

- **충전 질문 답장 처리(Task 9) 구현, 실제 디스코드 답장 확인 전.** 충전 질문 메시지에 디스코드 답장(Reply)으로 "배민 23,000원, 다이소 5천원"처럼 쓰면 Ollama가 사용처·금액·품목·카테고리를 뽑고, 코드가 답장 원문에 그 금액·가맹점이 있는지 확인한 뒤 결제로 저장하고 충전과 연결한다. 불명확하면 저장하지 않고 다시 묻는다. "충전만 했어", "나중에 알려줄게"도 처리한다. 기본 꺼짐(`DISCORD_REPLY_ENABLED`), 켜려면 Developer Portal에서 Message Content 인텐트가 필요하다. 아래 "충전 질문 답장" 참고.

- **카테고리 선택 버튼(Task 10) 구현, 실제 디스코드에서 발송·클릭 저장·재시작 후 클릭 확인 (임시 DB).** AI가 카테고리를 정하지 못한 결제(메일·문자·답장 결제)에 디스코드 버튼 메시지를 한 번 보내고, 사용자가 카테고리(PRD 5.1)와 지출 구분(공동생활비·개인용돈)을 누르면 DB에 저장한다. 다음 리포트부터 고른 카테고리로 집계된다. 기본 꺼짐(`DISCORD_BUTTONS_ENABLED`). 아래 "카테고리 선택 버튼" 참고.

- **자동 실행(Task 11) 구현.** `SCHEDULER_ENABLED=true`로 `pnpm start`를 켜 두면, 서버가 5분마다 Gmail 새 주문 메일을 저장·분석하고 매일 22:00(KST)에 일간 리포트를 보낸다. 같은 날짜 리포트는 한 번만 자동 발송하며 기록은 DB에 남아 재시작해도 유지된다. 실제 서버를 임시 DB·짧은 주기로 돌려 확인했고, 실제 채널로의 22시 자동 발송은 아직 확인 전이다. 아래 "자동 실행" 참고.

진행 상황의 기준은 `docs/ROADMAP.md`다.

## 메신저 전략

- **최종 목표: 카카오톡.** KakaoTalk Bot API 제휴 승인 후 연동한다.
- **Discord: 중간 공유(MVP)용 메신저.** 승인 전에도 메시지와 버튼 상호작용을 검증할 수 있어 먼저 사용한다. 카카오톡 연동은 중간 공유 이후(Phase 4)다.
- 메신저는 교체 가능해야 하므로 핵심 로직은 특정 메신저를 모른다. 보내는 쪽은 `src/core/messenger.ts`의 `Messenger`(`send`, `close`, 버튼이 있는 메신저만 `sendWithButtons`)만 쓰고, 받는 쪽은 메신저 메시지를 공통 모양 `IncomingMessage`로, 버튼 클릭을 `ButtonClick`으로 바꿔 넘긴다. 디스코드 구현은 `src/integrations/discord/`(`client.ts` 보내기, `receiver.ts` 답장 받기, `interactions.ts` 버튼 클릭 받기)에 있다. 카카오톡은 같은 모양의 구현을 `src/integrations/kakao/`에 만들고 생성하는 곳만 바꾼다.

## 통합 계획

별도 개발 중인 "우리집 AI" 프로젝트의 하위 에이전트로 통합할 예정이다. 방식(독립 프로세스 / 패키지 import)은 아직 정해지지 않았으므로 어느 쪽이든 가능하게 둔다.

- `src/core`는 외부 서비스에 의존하지 않는 순수 로직만 둔다. 그대로 import하거나 별도 프로세스로 실행할 수 있다.
- 외부 서비스 연동은 모두 `src/integrations`에 둔다.

## 기술 스택

Node.js, TypeScript, pnpm, Gmail API, Express (문자 수신 API), Ollama (qwen3.5:9b), Zod, SQLite, node-cron, Discord Bot, KakaoTalk Bot API (이후)

SQLite는 Node 26 내장 `node:sqlite`를 쓴다. 테이블 4개와 쿼리 몇 개뿐이라 Drizzle ORM은 도입하지 않았다. 설치는 각 Task에서 필요할 때 한다.

현재 설치된 것은 `typescript`, `tsx`, `@types/node`, `postal-mime`(메일 MIME 파싱), `express`·`@types/express`(문자 수신 서버), `zod`(입력 검증), `discord.js`(디스코드 봇), `node-cron`(자동 실행)이다. Gmail API, OAuth, Ollama는 라이브러리 없이 `fetch`로 호출한다. 나머지는 필요한 단계에서 설치한다.

## 설계 원칙

- 웹 UI는 만들지 않는다.
- 핵심 로직과 외부 서비스 연동을 분리한다.
- 메신저 플랫폼을 교체할 수 있게 설계한다.
- 텔레그램은 사용하지 않는다.
- 과도한 추상화와 불필요한 라이브러리 도입을 피한다.
- 실제 이메일 데이터와 인증 정보는 Git에 포함하지 않는다.

## 폴더 구조

```
src/
├─ core/           핵심 로직 (추출 검증, 금액·시각 규칙, 중복 판정, 메신저 인터페이스). 외부 서비스를 모른다
├─ integrations/   Gmail, Ollama, 문자 서버, SQLite(db/), 분석 큐(processing.ts), Discord(discord/)
└─ index.ts        진입점
data/
├─ samples/        가상 샘플 이메일·문자 (Git 포함)
└─ private/        실제 이메일·문자, SQLite DB (Git 제외)
tests/fixtures/    익명화한 실제 메일·문자 샘플과 정답 (expected.json)
```

## 데이터 저장 구조

SQLite 파일 하나(`DATABASE_PATH`, 기본 `data/private/moneylog.db`, 권한 600)에 테이블 13개를 둔다. 상세는 `docs/PRD.md` 3.2, 7장.

| 테이블 | 내용 |
|---|---|
| `raw_inputs` | 수집 원본 (문자 본문, 메일 원본 바이트·Gmail ID), 처리 상태(대기·처리·실패·중복 입력), 시도 횟수 |
| `spending_events` | 원본당 AI 추출·교차 검증 결과 (이벤트 유형, 검증 금액, 카테고리, 결제 확정, 분류 상태, 시각) |
| `duplicate_candidates` | 메일·문자 중복 후보 (가능성, 시각 차이, 비교한 시각 종류). 표시만 하고 지우지 않는다 |
| `topup_payment_links` | 충전↔결제 다대다 연결 (사용자 응답으로만 기록, Task 9) |
| `topup_questions` | 충전 사용처 질문 발송 상태 (충전당 한 행) |
| `report_deliveries` | 정기(자동) 일간 리포트 발송 상태·재시도 횟수 (날짜당 한 행) |
| `manual_report_sends` | 수동 `pnpm report` 발송 이력 (보낼 때마다 한 행, `--dry-run`은 안 남김) |
| `topup_messages` | 봇이 보낸 충전 질문·결과 안내의 메시지 번호 → 충전 (답장 연결용, Task 9) |
| `reply_messages` | 사용자 답장 원본과 처리 상태 (메시지 번호당 한 행, 중복 처리 방지) |
| `reply_payments` | 답장으로 확인한 실제 결제 (PAYMENT, 사용자가 말한 결제일, 없으면 결제일 미확인) |
| `topup_reply_links` | 충전↔답장 결제 다대다 연결 |
| `category_requests` | 카테고리 선택 버튼 요청 발송 상태와 보낸 메시지 번호 (결제당 한 행, Task 10) |
| `category_overrides` | 사용자가 버튼으로 고른 카테고리·지출 구분, 누가·언제 (AI 분류와 따로 보관, Task 10) |

답장 결제는 기존 `raw_inputs`·`spending_events`(출처가 메일·문자로 고정)를 바꾸지 않으려고 별도 테이블에 둔다. 리포트와 `pnpm db:summary`는 조회할 때 두 쪽을 같은 모양으로 합쳐 같은 정책(확정 결제만, 결제일 기준, 중복 조정)을 적용한다. 하나로 합치는 마이그레이션은 ROADMAP P2.

`data/`는 샘플 데이터를 만드는 단계(Task 1)에서 생성한다. 실제 이메일과 문자는 `data/private/`에만 둔다.

## 개발 계획

일정은 `docs/ROADMAP.md`가 기준이다. 중간 공유 마감은 2026-12-09 06:00, 내부 제출 목표는 12-08 23:00이다.

1. **12/06 (P0):** Gmail 연동, 문자 수집 API, AI 추출·분류(Zod 검증), SQLite 저장
2. **12/07:** Discord 봇, 카카오페이 충전 처리, 일간 리포트 (P0). 자연어 응답 처리, 분류 버튼 (P1)
3. **12/08:** 스케줄러 (P1), 통합 테스트, README 정리와 제출 (P0)
4. **중간 공유 이후 (P2):** 안정화, 배포, 부부 사용자 구분, 카카오톡 연동, 우리집 AI 통합

Gmail 인증이 지연되면 익명화한 샘플 이메일로 AI 분석을 먼저 개발한다.

## 현재 제약사항

자세한 내용은 `docs/PRD.md` 11장을 본다.

- **맥북이 켜져 있고 깨어 있어야 한다.** Ollama, 서버, 스케줄러가 모두 맥북의 `pnpm start` 프로세스 안에서 돈다. 맥북이 꺼지거나 잠자기(뚜껑 닫힘 포함)면 Gmail 수집과 자동 리포트가 멈추고, **22:00에 잠자고 있었다면 그날 자동 리포트는 깨어난 뒤에도 보내지 않는다**(놓친 실행을 몰아서 하지 않음). 그때는 `pnpm report`로 직접 보낸다. Gmail은 깨어난 뒤 다음 주기에 최근 3일을 다시 훑으므로 3일 안의 메일은 놓치지 않는다. 더 오래 꺼져 있었다면 `pnpm gmail:sync --days 14`.
- **같은 Wi-Fi에서만 문자 수집이 된다.** 서버는 `0.0.0.0`에 바인딩하고 Bearer Token으로 보호한다. 평문 HTTP이므로 **집의 개인 Wi-Fi 또는 개인 핫스팟에서만** 테스트하고 공용 Wi-Fi는 쓰지 않는다.
- **단축어 주소.** 먼저 맥북의 `.local` 호스트명(`scutil --get LocalHostName`으로 확인, 예: `http://<이름>.local:3000`)을 쓴다. 아이폰에서 접근이 안 되면 맥북의 로컬 IP(`ipconfig getifaddr en0`)로 바꾼다. IP는 바뀔 수 있어 그때마다 단축어 주소를 고쳐야 한다.
- **단축어 실패 확인.** 서버는 저장에 성공했을 때만 2xx와 `{"result":"saved"}`를 응답한다. 단축어는 상태 코드를 직접 읽기 어려워서 `result`가 `saved`가 아니면 아이폰에 알림을 띄우도록 설정한다. 서버 로그에는 문자 본문·발신자·토큰이 남지 않는다.
- **Gmail 재인증이 필요할 수 있다.** OAuth 앱이 테스트 모드면 refresh token이 약 7일 뒤 만료된다. 그때는 `invalid_grant` 오류가 나며, 다시 인증해 `GMAIL_REFRESH_TOKEN`을 바꿔야 한다.
- **잔액 결제는 자동으로 못 잡는다.** 카카오페이 충전 문자만 감지하므로, 이미 충전된 잔액으로 한 결제는 누락된다.

## 실행

```bash
pnpm install
pnpm start       # 문자 수신 서버 실행 (0.0.0.0:3000, 아이폰 단축어용 주소 출력). 남은 분석 대기·실패 원본을 이어서 처리. SCHEDULER_ENABLED=true면 자동 실행도
pnpm typecheck   # 타입 검사
pnpm test        # 단위 테스트 (메일 파싱, 문자 API, 금액·시각 규칙, 저장·중복 방지, 리포트, 스케줄러, 답장 처리, 분류 버튼)
pnpm gmail:auth  # Gmail OAuth 인증·재인증 (브라우저 필요)
pnpm gmail:check # 실제 Gmail에서 주문 메일 조회 확인 (저장 안 함)
pnpm gmail:sync  # 최근 14일 주문 메일을 DB에 저장하고 분석 (이미 저장한 메일은 건너뜀, --days N)
pnpm db:process  # 대기·실패 원본 재처리 (Ollama 필요, 서버를 끈 상태에서만 실행)
pnpm db:summary  # 저장된 소비 요약 (확정, 미분류, 미확인, 충전, 중복 후보, 결제 시각 미확인, 답장 결제 건수·금액)
pnpm ai:eval     # 익명화 샘플로 실제 Ollama 추출 정확도 측정
pnpm sms:token   # 문자 API 토큰 생성 → .env 저장 → 클립보드 복사 (--rotate: 새로 발급)
pnpm discord:send ["문구"]  # 디스코드 채널로 테스트 메시지 전송 (문구 생략 시 연결 확인 문구)
pnpm topup:ask [--resend-uncertain]  # 못 보낸 충전 사용처 질문 발송 (옵션: 전달 여부를 모르는 질문도 다시 보냄, 중복 가능)
pnpm classify:ask [--all] [--resend-uncertain]  # 못 보낸 카테고리 선택 버튼 발송. --all: 기능 이전에 저장된 미분류 결제에도 보냄
pnpm report [--date YYYY-MM-DD] [--dry-run] [--no-ai]  # 일간 리포트 발송 (기본 KST 오늘). --dry-run: 보내지 않고 화면 출력, --no-ai: 요약 없이
```

`pnpm report`는 다시 실행하면 같은 날짜 리포트를 다시 보낸다. 중간에 실패하면 멈추고 자동으로 다시 보내지 않으므로 디스코드를 확인한 뒤 다시 실행한다. 수동 발송 이력은 `manual_report_sends`에 따로 남고 22시 정기 리포트를 막지 않는다(수동으로 보낸 날도 22시 리포트는 나간다). `--dry-run`은 어떤 이력도 바꾸지 않는다.

### 자동 실행 (Task 11)

`.env`에 다음을 넣고 `pnpm start`를 켜 두면 서버 안에서 돈다. 기본은 꺼짐이다(테스트·수동 명령 중에 실제 채널로 나가지 않게).

```bash
SCHEDULER_ENABLED=true
GMAIL_SYNC_CRON=*/5 * * * *    # 5분마다 Gmail 수집 (비우면 끔)
DAILY_REPORT_CRON=0 22 * * *   # 매일 22:00 일간 리포트 (비우면 끔)
```

**cron 표현식:** 칸은 `분 시 일 월 요일`이고 시간대는 Asia/Seoul로 고정했다. `*/5 * * * *`는 "분이 5로 나누어떨어질 때마다", `0 22 * * *`는 "매일 22시 0분"이다. 맨 앞에 초 칸을 더한 6칸도 되므로 테스트할 때는 `*/20 * * * * *`(20초마다)처럼 짧게 준다. 표현식이 틀리면 서버가 시작하지 않는다.

**호출 흐름:**

1. `src/index.ts` → `startSmsServer()` (`src/integrations/sms/server.ts`): DB를 열고, 분석 대기열(`createProcessor`)과 디스코드 메신저를 하나씩 만든 뒤 포트를 연다.
2. 포트를 연 뒤 `startServerScheduler()`: 설정을 읽고(`schedulerConfigFromEnv`), 보내는 중에 꺼진 리포트를 `uncertain`으로 바꾼 뒤(`markInterruptedReportDeliveries`), 작업 세 개(Gmail 수집, 일간 리포트, 리포트 재시도)를 `startScheduler()`(`src/integrations/scheduler.ts`)에 등록한다. 서버가 이미 떠 있으면 포트 열기에서 실패하므로 스케줄러가 두 벌 돌지 않는다.
3. 각 작업은 `guardJob()`으로 감싼다. 이전 실행이 안 끝났으면 이번 실행은 건너뛰고, 오류는 종류만 로그로 남기고 삼켜서 서버는 계속 돈다.
4. **Gmail 수집:** `syncGmailOrders()`(`src/integrations/gmail/sync.ts`, `pnpm gmail:sync`와 같은 함수)가 최근 3일 주문 메일 중 처음 보는 것만 원본 저장(`saveEmail`) → 문자와 **같은** 분석 대기열에 넣고 → 분석이 끝날 때까지 기다린다(`processor.idle()`).
5. **일간 리포트:** `deliverDailyReport()`(`src/integrations/dailyReport.ts`): 오늘 날짜 행이 이미 있으면(재시도 시각이 된 `retry` 제외) 끝 → 리포트 생성(`prepareDailyReport`, Task 8) → 행 선점(`claimReportDelivery`, `sending`) → 전송(`sendReport`) → 상태 결정(`deliveryStatus`, `src/core/report.ts`) → 결과 기록(`finishReportDelivery`).
6. **리포트 재시도:** 1분마다(`REPORT_RETRY_CRON`) 날짜가 지난 `retry`를 `failed`로 닫고(`expireReportRetries`), 오늘 날짜가 `retry`이고 `next_retry_at`이 지났을 때만 `deliverDailyReport(..., { retryOnly: true })`로 다시 보낸다. 행이 없으면 아무것도 안 하므로 22시 전에 리포트가 나가지 않는다.

**리포트 발송 상태 (`report_deliveries`):**

| 상태 | 뜻 | 다음 실행 |
|---|---|---|
| `sent` | 보냄 | 건너뜀 |
| `retry` | 보내기 전 연결 단계에서 네트워크 오류·시간 초과(`unavailable`). 안 나간 게 확실하고 일시적 | 5분 뒤 다시 보냄. 최대 3회, 같은 날짜만 |
| `failed` | 안 나간 게 확실하지만 다시 해도 같음 (설정 없음, 인증·채널·권한, 길이 초과), 재시도 소진, 날짜 지난 `retry`(`expired`) | 자동으로 안 보냄. 고친 뒤 `pnpm report` |
| `uncertain` | 전달 여부를 모름 (보내는 중 시간 초과·네트워크, 알 수 없음, 일부만 나감, 보내는 중 꺼짐) | 자동으로 안 보냄. 디스코드 확인 후 필요하면 `pnpm report` |

재시도 횟수(`attempts`)와 다음 시각(`next_retry_at`)은 DB에 있어 서버를 다시 켜도 이어진다. **설정·인증 오류는 자동 재시도하지 않는다.** 예를 들어 디스코드 토큰을 재발급하고 `.env`를 안 고치면 22시에 `auth_failed`로 그날 리포트가 나가지 않고 서버 터미널 로그에만 남는다. 그때는 설정을 고친 뒤 `pnpm report`로 보낸다.

**실제 발송을 미리 확인하려면** 임시 DB(`DATABASE_PATH=<임시 경로>`)로 `DAILY_REPORT_CRON`을 1~2분 뒤로 잡는다. 실제 DB로 하면 그날 날짜에 `sent`가 기록되어 그날 22시 리포트는 건너뛴다.

**동시 실행:** Node는 한 스레드에서 돌고 `node:sqlite`는 동기라서 SQL 문장이 서로 끼어들지 않는다. 문제는 `await` 사이에 끼어드는 다른 작업인데, 문자·Gmail·재시작 대기분의 AI 분석이 모두 한 대기열에서 한 건씩 돌아서 같은 원본을 두 번 분석하지 않는다. 리포트는 행 선점이 한 문장(upsert)이라 두 실행이 겹쳐도 한 번만 보낸다. **남은 문제:** 서버가 켜진 채로 `pnpm db:process`를 돌리면 대기열이 두 개가 되어 같은 원본을 두 번 분석할 수 있다(저장은 원본당 하나라 중복 이벤트는 안 생김). `pnpm db:process`는 서버를 끄고 실행한다.

**setInterval과 node-cron:** `setInterval(fn, 5분)`은 "켜진 시점부터 5분 간격"이라 서버를 켠 시각에 따라 실행 시각이 달라지고, "매일 22시"를 표현하려면 직접 시각을 계산해야 한다. node-cron(4.6.0)은 표현식에 맞는 다음 벽시계 시각(시간대 반영)을 계산해 그때까지 `setTimeout`으로 기다리고, 실행 뒤 다시 다음 시각을 계산한다. 그래서 "정각 22:00", "5분 단위"를 그대로 쓸 수 있다. 예정 시각보다 1초 넘게 늦게 깨어나면(잠자기 등) 그 실행은 "놓침"으로 로그만 남기고 실행하지 않는다. 둘 다 프로세스 안의 타이머라, 프로세스가 꺼지거나 맥북이 잠들면 실행되지 않는 한계는 같다(OS의 `launchd`·`cron`과 다름).

**종료와 재시작:** Ctrl+C를 누르면 앞으로의 실행을 멈추고(`scheduler.stop`) 서버와 DB를 닫는다. 이미 돌던 작업은 끝까지 가지 못할 수 있다. 분석 대기 중이던 원본은 `pending`·`processing`으로 남아 다음 시작 때 이어서 처리하고, 이때 로그에 `처리 오류 ... Error`가 한 줄 남을 수 있다(DB가 먼저 닫혀서). 재시작하면 날짜별 발송 기록이 남아 있어 이미 보낸 날짜는 다시 보내지 않는다.

### 충전 질문 답장 (Task 9)

`.env`에 다음을 넣고 `pnpm start`를 켜 두면 서버가 디스코드 채널의 메시지를 받는다. 기본은 꺼짐이다.

```bash
DISCORD_REPLY_ENABLED=true
DISCORD_ALLOWED_USER_IDS=123456789012345678   # 답장을 처리할 내 디스코드 사용자 ID (쉼표로 여러 명)
```

먼저 Developer Portal > Bot에서 **Message Content Intent**를 켠다(`docs/discord-setup.md` 8장). 꺼져 있으면 서버 로그에 `disallowed_intents`가 나오고 답장 수신만 꺼진다. 받기는 보내기와 다른 디스코드 연결을 써서, 이 설정이 틀려도 22시 리포트와 충전 질문 발송은 그대로 나간다.

**사용법:** MoneyLog의 `충전 #번호 사용처를 알려 주세요` 메시지(또는 그 뒤의 결과 안내 메시지)에 마우스 오른쪽 > **답장**으로 쓴다. 답장이 아닌 일반 메시지는 어느 충전인지 몰라 기록하지 않고 답장 방법을 안내한다.

| 답장 예 | 처리 |
|---|---|
| `배민에서 23,000원 썼어` | 결제 1건 저장, 충전과 연결, 결제일 미확인 |
| `배민 23000원, 다이소 5천원` | 결제 2건을 한 번에 저장 |
| `어제 배민 23,000원` | 결제일 어제(답장 받은 날 기준)로 저장, 그날 합계에 들어감 |
| `그냥 충전만 했어` / `나중에 알려줄게` | 결제 없이 상태만 기록, 충전은 미확인 그대로 |
| `스타벅스에서 커피 마셨어` / `5000원 썼어` | 금액 또는 사용처가 없어 저장하지 않고 다시 물음 |
| `배민 23000` / `5만원 충전해서 배민 23000원` | 다시 물음: 금액은 "원"이 붙어야 하고, 결제가 아닌 금액(충전액 등)이 함께 있으면 놓친 결제로 본다 |

**흐름** (`src/integrations/topupReplies.ts`의 `handleReply`):

1. `createDiscordReceiver`(`discord/receiver.ts`)가 `messageCreate` 이벤트를 받아 `toIncomingMessage`로 공통 모양으로 바꾼다. 답장은 서버 안에서 한 건씩 순서대로 처리한다.
2. `isAcceptedMessage`(`core/reply.ts`): 봇·웹훅, 다른 채널, 허용하지 않은 사용자는 저장도 답도 하지 않는다.
3. `findTopUpByMessage`: 답장한 원래 메시지 번호(`replyToId`)를 `topup_messages`에서 찾는다. 질문을 보낼 때 디스코드가 준 메시지 번호를 저장해 둔다(`askTopUpQuestion`).
4. `claimReply`: 답장 원본을 `reply_messages`에 먼저 저장한다. 메시지 번호가 기본 키라 같은 답장이 두 번 와도 한 번만 처리한다.
5. `interpretReplyWithOllama`: 의도(`payments`·`topup_only`·`later`·`unclear`)와 결제 목록을 JSON 형식을 강제해 받는다. 답장 안의 명령문은 데이터로만 본다.
6. `decideReply`(`core/reply.ts`): AI가 낸 가맹점·금액·날짜 표현이 답장 원문에 실제로 있는지 확인한다(`5천원`은 `5000원`으로 바꿔 기존 금액 후보 추출 재사용). 하나라도 불명확하거나 답장의 금액 중 빠진 것이 있으면 **하나도 저장하지 않고** 다시 묻는다.
7. `saveReplyPayments`: 결제 전부, 충전 연결, 답장 상태를 한 트랜잭션으로 저장한다. 실패하면 아무것도 남지 않고 "기록하지 않았어요"로 안내한다.
8. 저장이 끝난 뒤에만 `Messenger.send`로 결과를 알린다. 결과 안내도 같은 충전에 묶어 두어 거기에 답장해도 이어진다.

**지키는 것:** 충전 금액에서 소비를 빼 잔액을 계산하지 않는다. 한 번 답했다고 그 충전의 사용처가 다 확인됐다고 보지 않는다(충전은 계속 미확인, 추가 답장 가능). 결제일을 말하지 않으면 답장 시각이나 충전일로 채우지 않고 결제일 미확인(합계 제외)으로 둔다. 결제일이 있는 답장 결제는 같은 날짜·가맹점·금액의 메일·문자 결제와 "낮음, 날짜만 같음" 중복 후보로 표시되고 자동으로 빼지 않는다(PRD 7.2).

### 카테고리 선택 버튼 (Task 10)

`.env`에 다음을 넣고 `pnpm start`를 켜 두면, AI가 카테고리를 정하지 못한 결제에 버튼 메시지를 보내고 클릭을 받는다. 기본은 꺼짐이다. Message Content 인텐트는 필요 없다.

```bash
DISCORD_BUTTONS_ENABLED=true
DISCORD_ALLOWED_USER_IDS=123456789012345678   # 버튼을 누를 수 있는 내 디스코드 사용자 ID (답장 처리와 같은 값)
```

**언제 보내나:** 메일·문자 결제를 분석해 저장한 직후(`createProcessor`, `askCategories`), 답장 결제를 저장한 직후(`handleReply`) 카테고리가 없으면 보낸다. 서버를 켤 때는 못 보낸 요청(`pending`·`failed`)만 다시 보낸다. 기능을 켜기 전에 저장된 미분류 결제는 한꺼번에 쏟아지지 않게 `pnpm classify:ask --all`로만 묻는다(실제 DB 사본 기준 1건).

**버튼:** 카테고리 10개(5개씩 2줄) + 지출 구분 2개(1줄). 고른 줄의 버튼은 메시지에서 사라지고, 둘 다 고르면 "분류 완료"와 함께 버튼이 모두 없어진다. 처음 고른 값만 저장되고 바꾸지 않는다(분류 수정 UI는 범위 밖).

**지키는 것:** 버튼 처리에는 Ollama를 부르지 않는다. 금액·결제일·이벤트 유형·결제 확정 여부는 건드리지 않는다. 금액 미확인 결제도 분류할 수 있지만 **분류만으로 합계에 들어가지 않는다**(메시지에도 그렇게 적힌다). AI 분류 원래 값(`spending_events.category`, `reply_payments.category`)은 그대로 두고 사용자 값은 `category_overrides`에만 쓴다. 리포트·`db:summary`는 사용자 값을 먼저 쓴다. 지출 구분은 저장만 하고 리포트 집계에는 아직 쓰지 않는다.

**흐름** (`src/integrations/categoryButtons.ts`):

1. `askCategory`: 요청 행을 만들고(`ensureCategoryRequest`, 결제당 한 행) `sending`으로 선점(`claimCategoryRequest`)한 쪽만 `buildCategoryMessage`(`core/classification.ts`)로 만든 메시지를 `Messenger.sendWithButtons`로 보낸다. 디스코드가 준 메시지 번호를 저장한다(`finishCategoryRequest`). 실패 상태 규칙은 충전 질문과 같다(확실히 안 나감 → `failed` 재발송, 모름 → `uncertain` 자동 재발송 없음).
2. `createDiscordButtonReceiver`(`discord/interactions.ts`): `Guilds` 인텐트 하나로 따로 접속해 `interactionCreate` 이벤트를 받고, `ml:`로 시작하는 버튼만 `toButtonClick`으로 공통 모양으로 바꿔 넘긴다.
3. `handleCategoryButton`: 허용 사용자·채널(`isAllowedClick`) → 버튼 값(`parseButtonId`) → 요청 메시지 번호와 같은지 확인. 하나라도 틀리면 누른 사람에게만 보이는 안내(`reject`)를 보내고 끝낸다.
4. `defer()`(디스코드 `deferUpdate`): 디스코드는 3초 안에 응답해야 해서 저장 전에 "받았다"고 먼저 알린다.
5. `saveUserChoice`: 대상이 실제 결제인지 확인하고, 아직 값이 없을 때만 저장한다(한 문장 upsert). 실패하면 버튼을 그대로 두고 "저장하지 못했어요"만 알린다.
6. 저장이 끝난 뒤 DB 상태로 메시지를 다시 그려(`buildCategoryMessage`) 원래 메시지를 고친다(`update`, 디스코드 `editReply`).

**배울 점 (실제 코드 기준):**

- **메시지 이벤트 vs Interaction 이벤트.** 답장 처리(`receiver.ts`)는 `messageCreate`를 받는다. 채널에 올라온 모든 메시지가 오고, 봇이 본문을 읽으려면 특권 인텐트 Message Content가 필요하며, 봇이 "답"할 의무가 없다. 버튼 처리(`interactions.ts`)는 `interactionCreate`를 받는다. 사용자가 **봇이 만든** 버튼을 눌렀을 때만 오고, 누가·어느 메시지의·어떤 버튼(`customId`)인지가 들어 있다. 특권 인텐트가 필요 없지만 **3초 안에 응답**하지 않으면 사용자 화면에 "상호작용 실패"가 뜬다. 그래서 `toButtonResponder`가 `reply`(거절)·`deferUpdate`·`editReply`·`followUp`을 나눠 쓴다.
- **디스코드 버튼 vs React onClick.** React의 `onClick`은 같은 브라우저 메모리 안의 함수 참조다. 버튼과 처리 함수가 함께 살아 있고, 페이지를 새로 고치면 사라진다. 디스코드 버튼은 디스코드 서버에 저장된 **데이터**(`customId`라는 문자열)일 뿐이고, 누르면 디스코드가 그 문자열을 봇에 이벤트로 보낸다. 버튼과 처리 코드 사이에 함수 참조가 없어서, 클로저에 대상 정보를 담아 둘 수 없고 문자열에 담아야 한다.
- **customId의 역할.** 눌린 버튼이 "어느 결제에 무엇을" 뜻하는지를 혼자 다 담는다. `ml:c:e:123:food` = MoneyLog / 카테고리 / 메일·문자 결제 / 이벤트 123 / 식비 (`categoryButtonId`, `scopeButtonId`). 한글 대신 고정 영문 코드라 카테고리 순서가 바뀌거나 추가돼도 이미 보낸 버튼의 뜻이 바뀌지 않는다. 사용자가 보낼 수 없는 값이지만(봇만 버튼을 만든다) 그래도 믿지 않고 `parseButtonId`가 모양·코드·번호를 검사하고, `saveUserChoice`가 대상이 실제 결제인지 다시 본다.
- **서버 재시작 후에도 버튼이 동작하는 원리.** 처리에 필요한 것이 메모리에 없다. 디스코드 메시지의 버튼은 서버가 꺼져도 남아 있고, 누르면 `customId`가 오고, 나머지 상태(이미 골랐는지, 요청 메시지 번호)는 SQLite에 있다. discord.js의 `createMessageComponentCollector`(메모리에서 기다리는 방식)를 쓰지 않은 이유다. 단, 서버가 꺼져 있는 동안 누른 클릭은 디스코드가 쌓아 두지 않아 "상호작용 실패"로 끝난다. 서버를 켠 뒤 다시 누르면 된다.
- **중복 이벤트 처리 방지.** 세 겹이다. (1) 요청: `category_requests`가 결제당 한 행이고 `sending` 선점이 한 문장 UPDATE라 재처리·재시작·동시 실행에도 한 번만 보낸다. (2) 클릭: `saveUserChoice`의 `INSERT ... ON CONFLICT DO UPDATE ... WHERE 값 IS NULL` 한 문장이라 같은 버튼을 두 번 누르거나 두 사람이 동시에 눌러도 처음 하나만 바뀌고 나머지는 "이미 저장됨" 안내만 받는다(Node는 한 스레드이고 `node:sqlite`는 동기라 문장끼리 끼어들지 않는다). (3) 화면: 저장 뒤 고른 줄의 버튼을 메시지에서 없앤다. 같은 클릭 이벤트가 다시 와도 (2)에서 바뀌는 것이 없다.

### 일간 리포트 흐름

1. **SQL** (`listReportEvents`): 저장된 시각 형식이 섞여 있어(`+09:00`, `Z`, 날짜만) `date(x, '+9 hours')`로 KST 결제일을 만든 뒤 이번 달 1일~리포트 날짜를 조회한다. 결제일은 승인 시각이고, 없으면 주문일로 **잠정** 집계한다(리포트에 "주문일 기준 잠정"으로 구분, 결제일로 확정하지 않음). 수신 시각은 쓰지 않는다. 답장 결제(`reply_payments`)도 같은 모양으로 붙인다(번호는 음수, 리포트에 `답장 #R번호`). 중복 후보는 전체를 읽는다(`listReportCandidates`, 답장 후보는 `listReplyCandidates`가 조회 때 계산).
2. **TypeScript core** (`src/core/report.ts`): 중복 조정 대상을 후보 전체로 한 번 정하고(일대일 높음 쌍의 문자 쪽), 확정 `PAYMENT`만 합산해 조정 전·조정액·잠정 합계와 카테고리별·미분류를 계산한다. 일간과 월간이 같은 함수를 쓴다.
3. **Ollama** (선택): 숫자 없는 사실(카테고리 순서, 확인 필요 항목 이름)로 두 문장 요약. 숫자가 들어가면 버린다.
4. **메신저**: 2000자 이하로 나눠 `Messenger.send`로 보낸다. 디스코드를 모르는 공통 인터페이스라 카카오톡으로 바꿔도 리포트 코드는 그대로다.

Gmail 설정, 토큰 만료와 재인증은 `docs/gmail-setup.md`, 아이폰 단축어 연결과 요청 실패 점검은 `docs/sms-shortcut-setup.md`를 본다.

### Discord 설정

자세한 화면별 안내와 오류 점검표는 `docs/discord-setup.md`에 있다. 요약:

1. 디스코드 앱에서 테스트용 비공개 서버와 텍스트 채널을 만든다
2. Developer Portal에서 애플리케이션을 만들고, Installation의 설치 링크를 `None`으로 바꾼 뒤 Bot 화면에서 Public Bot과 특권 인텐트 3개를 모두 끈다
3. Bot 화면의 **Reset Token** 값을 `.env`의 `DISCORD_BOT_TOKEN`에 편집기로 직접 넣는다 (채팅·스크린샷·Git 금지)
4. OAuth2 URL Generator에서 scope `bot`, 권한 `View Channels`·`Send Messages`만(`permissions=3072`) 골라 테스트 서버에 추가한다
5. 디스코드 개발자 모드를 켜고 채널 ID를 복사해 `DISCORD_CHANNEL_ID`에 넣는다
6. `pnpm discord:send`로 `전송 성공`과 채널 메시지를 확인한다
7. (답장 처리를 쓸 때만) Bot 화면에서 **Message Content Intent**를 켜고, 내 사용자 ID를 `DISCORD_ALLOWED_USER_IDS`에 넣는다
8. (분류 버튼을 쓸 때만) 내 사용자 ID를 `DISCORD_ALLOWED_USER_IDS`에 넣고 `DISCORD_BUTTONS_ENABLED=true`. 인텐트·봇 권한 추가는 필요 없다

인증 정보는 `.env.example`을 복사해 `.env`를 만들고 채운다. 문자 API 토큰(`SMS_API_TOKEN`)은 `pnpm sms:token`이 32바이트 랜덤 값으로 만들어 넣는다. 토큰을 화면에 출력하지 않고 클립보드로만 넘긴다. `.env`는 Git에 포함되지 않는다.
