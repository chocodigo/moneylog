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
- **SQLite 저장과 중복 방지(Task 5, 5-1) 구현.** 원본을 먼저 저장하고 응답한 뒤 AI 분석을 한 건씩 돌린다. AI가 실패해도 원본은 `failed`로 남고 서버 재시작 때나 `pnpm db:process`로 다시 처리한다. 같은 출처의 같은 입력은 AI 호출 전에 걸러내고(원본은 보존), 같은 결제의 메일·문자는 중복 후보(승인·주문 시각 기준 5분 이내 높음, 60분 이내 낮음)로 표시만 한다. 실제 Gmail 15건과 문자 2건으로 전체 흐름(수집 → AI 분석 → 저장 → 재수집 중복 방지)을 확인했다. 리포트에서 중복 후보를 어떻게 셀지는 PRD 9.1장(구현은 Task 8).

- **디스코드 봇(Task 6) 완료.** `pnpm discord:send`로 지정한 채널에 테스트 메시지를 보낸다(실제 채널 수신 확인). 봇 권한은 채널 보기·메시지 보내기 두 개뿐이다. 설정은 `docs/discord-setup.md`.
- **카카오페이 충전 처리(Task 7) 구현, 디스코드 질문 수신 확인, 실제 충전 문자 확인 전.** 충전 문자는 `TOP_UP`·미확인으로 저장해 소비 합계에서 빼고, 디스코드로 사용처와 금액을 묻는다. 질문은 충전당 한 번만 보내고(재처리·재시작·재전송에도), 보내기에 실패해도 충전은 저장된 채 다음 서버 시작이나 `pnpm topup:ask`로 다시 보낸다. 답장 처리는 Task 9.

- **일간 소비 리포트(Task 8) 구현, 디스코드 수신 확인.** `pnpm report`가 한국 시간 기준 하루의 확정 소비(조정 전 합계, 메일·문자 중복 조정액, 잠정 소비 합계), 카테고리별·미분류 금액, 결제 내역, 이번 달 누적, 확인 필요 내역(금액 미확인, 충전, UNKNOWN, 중복 의심, 결제일 미확인, 송금·환불)을 만들어 디스코드로 보낸다. 금액 계산은 전부 코드가 하고, Ollama는 숫자 없는 두 문장 요약만 쓴다(실패해도 리포트는 나감). 2000자를 넘으면 나눠 보낸다.

진행 상황의 기준은 `docs/ROADMAP.md`다. 충전 질문 답장 처리, 스케줄러(자동 리포트), 같은 날짜 리포트 중복 발송 방지는 아직 없다.

## 메신저 전략

- **최종 목표: 카카오톡.** KakaoTalk Bot API 제휴 승인 후 연동한다.
- **Discord: 중간 공유(MVP)용 메신저.** 승인 전에도 메시지와 버튼 상호작용을 검증할 수 있어 먼저 사용한다. 카카오톡 연동은 중간 공유 이후(Phase 4)다.
- 메신저는 교체 가능해야 하므로 핵심 로직은 특정 메신저를 모른다. 보내는 쪽은 `src/core/messenger.ts`의 `Messenger`(`send`, `close`)만 쓰고, 디스코드 구현은 `src/integrations/discord/`에 있다. 카카오톡은 같은 모양의 구현을 `src/integrations/kakao/`에 만들고 생성하는 곳만 바꾼다.

## 통합 계획

별도 개발 중인 "우리집 AI" 프로젝트의 하위 에이전트로 통합할 예정이다. 방식(독립 프로세스 / 패키지 import)은 아직 정해지지 않았으므로 어느 쪽이든 가능하게 둔다.

- `src/core`는 외부 서비스에 의존하지 않는 순수 로직만 둔다. 그대로 import하거나 별도 프로세스로 실행할 수 있다.
- 외부 서비스 연동은 모두 `src/integrations`에 둔다.

## 기술 스택

Node.js, TypeScript, pnpm, Gmail API, Express (문자 수신 API), Ollama (qwen3.5:9b), Zod, SQLite, node-cron, Discord Bot, KakaoTalk Bot API (이후)

SQLite는 Node 26 내장 `node:sqlite`를 쓴다. 테이블 4개와 쿼리 몇 개뿐이라 Drizzle ORM은 도입하지 않았다. 설치는 각 Task에서 필요할 때 한다.

현재 설치된 것은 `typescript`, `tsx`, `@types/node`, `postal-mime`(메일 MIME 파싱), `express`·`@types/express`(문자 수신 서버), `zod`(입력 검증), `discord.js`(디스코드 봇)이다. Gmail API, OAuth, Ollama는 라이브러리 없이 `fetch`로 호출한다. 나머지는 필요한 단계에서 설치한다.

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

SQLite 파일 하나(`DATABASE_PATH`, 기본 `data/private/moneylog.db`, 권한 600)에 테이블 5개를 둔다. 상세는 `docs/PRD.md` 3.2, 7장.

| 테이블 | 내용 |
|---|---|
| `raw_inputs` | 수집 원본 (문자 본문, 메일 원본 바이트·Gmail ID), 처리 상태(대기·처리·실패·중복 입력), 시도 횟수 |
| `spending_events` | 원본당 AI 추출·교차 검증 결과 (이벤트 유형, 검증 금액, 카테고리, 결제 확정, 분류 상태, 시각) |
| `duplicate_candidates` | 메일·문자 중복 후보 (가능성, 시각 차이, 비교한 시각 종류). 표시만 하고 지우지 않는다 |
| `topup_payment_links` | 충전↔결제 다대다 연결 (사용자 응답으로만 기록, Task 9) |
| `topup_questions` | 충전 사용처 질문 발송 상태 (충전당 한 행) |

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

- **맥북이 켜져 있어야 한다.** Ollama와 서버를 맥북에서 돌리므로, 꺼지거나 잠자기면 수집과 자동 리포트가 멈춘다. 리포트는 수동 실행도 가능하다.
- **같은 Wi-Fi에서만 문자 수집이 된다.** 서버는 `0.0.0.0`에 바인딩하고 Bearer Token으로 보호한다. 평문 HTTP이므로 **집의 개인 Wi-Fi 또는 개인 핫스팟에서만** 테스트하고 공용 Wi-Fi는 쓰지 않는다.
- **단축어 주소.** 먼저 맥북의 `.local` 호스트명(`scutil --get LocalHostName`으로 확인, 예: `http://<이름>.local:3000`)을 쓴다. 아이폰에서 접근이 안 되면 맥북의 로컬 IP(`ipconfig getifaddr en0`)로 바꾼다. IP는 바뀔 수 있어 그때마다 단축어 주소를 고쳐야 한다.
- **단축어 실패 확인.** 서버는 저장에 성공했을 때만 2xx와 `{"result":"saved"}`를 응답한다. 단축어는 상태 코드를 직접 읽기 어려워서 `result`가 `saved`가 아니면 아이폰에 알림을 띄우도록 설정한다. 서버 로그에는 문자 본문·발신자·토큰이 남지 않는다.
- **Gmail 재인증이 필요할 수 있다.** OAuth 앱이 테스트 모드면 refresh token이 약 7일 뒤 만료된다. 그때는 `invalid_grant` 오류가 나며, 다시 인증해 `GMAIL_REFRESH_TOKEN`을 바꿔야 한다.
- **잔액 결제는 자동으로 못 잡는다.** 카카오페이 충전 문자만 감지하므로, 이미 충전된 잔액으로 한 결제는 누락된다.

## 실행

```bash
pnpm install
pnpm start       # 문자 수신 서버 실행 (0.0.0.0:3000, 아이폰 단축어용 주소 출력). 남은 분석 대기·실패 원본을 이어서 처리
pnpm typecheck   # 타입 검사
pnpm test        # 단위 테스트 (메일 파싱, 문자 API, 금액·시각 규칙, 저장·중복 방지)
pnpm gmail:auth  # Gmail OAuth 인증·재인증 (브라우저 필요)
pnpm gmail:check # 실제 Gmail에서 주문 메일 조회 확인 (저장 안 함)
pnpm gmail:sync  # 최근 14일 주문 메일을 DB에 저장하고 분석 (이미 저장한 메일은 건너뜀, --days N)
pnpm db:process  # 대기·실패 원본 재처리 (Ollama 필요, 서버를 끈 상태에서만 실행)
pnpm db:summary  # 저장된 소비 요약 (확정, 미분류, 미확인, 충전, 중복 후보, 결제 시각 미확인 건수·금액)
pnpm ai:eval     # 익명화 샘플로 실제 Ollama 추출 정확도 측정
pnpm sms:token   # 문자 API 토큰 생성 → .env 저장 → 클립보드 복사 (--rotate: 새로 발급)
pnpm discord:send ["문구"]  # 디스코드 채널로 테스트 메시지 전송 (문구 생략 시 연결 확인 문구)
pnpm topup:ask [--resend-uncertain]  # 못 보낸 충전 사용처 질문 발송 (옵션: 전달 여부를 모르는 질문도 다시 보냄, 중복 가능)
pnpm report [--date YYYY-MM-DD] [--dry-run] [--no-ai]  # 일간 리포트 발송 (기본 KST 오늘). --dry-run: 보내지 않고 화면 출력, --no-ai: 요약 없이
```

`pnpm report`는 다시 실행하면 같은 날짜 리포트를 다시 보낸다. 중간에 실패하면 멈추고 자동으로 다시 보내지 않으므로 디스코드를 확인한 뒤 다시 실행한다.

### 일간 리포트 흐름

1. **SQL** (`listReportEvents`): 저장된 시각 형식이 섞여 있어(`+09:00`, `Z`, 날짜만) `date(x, '+9 hours')`로 KST 결제일을 만든 뒤 이번 달 1일~리포트 날짜를 조회한다. 결제일은 승인 → 주문 시각이고 수신 시각은 쓰지 않는다. 중복 후보는 전체를 읽는다(`listReportCandidates`).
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

인증 정보는 `.env.example`을 복사해 `.env`를 만들고 채운다. 문자 API 토큰(`SMS_API_TOKEN`)은 `pnpm sms:token`이 32바이트 랜덤 값으로 만들어 넣는다. 토큰을 화면에 출력하지 않고 클립보드로만 넘긴다. `.env`는 Git에 포함되지 않는다.
