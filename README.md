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
- **문자 수집 API(Task 3) 구현, 아이폰 실기기 전송 확인.** `pnpm start`로 맥북에서 Express 서버를 띄우면 아이폰 단축어가 `POST /sms`로 문자를 보낸다. Bearer Token 인증과 Zod 검증을 거쳐 원본을 `data/private/sms/inbox.jsonl`에 저장한다 (SQLite는 Task 5). 설정과 실패 점검은 `docs/sms-shortcut-setup.md`.

진행 상황의 기준은 `docs/ROADMAP.md`다. AI 추출·분류(Task 4)와 DB 저장(Task 5)은 아직 없다.

## 메신저 전략

- **최종 목표: 카카오톡.** KakaoTalk Bot API 제휴 승인 후 연동한다.
- **Discord: 중간 공유(MVP)용 메신저.** 승인 전에도 메시지와 버튼 상호작용을 검증할 수 있어 먼저 사용한다. 카카오톡 연동은 중간 공유 이후(Phase 4)다.
- 메신저는 교체 가능해야 하므로 핵심 로직은 특정 메신저를 모른다.

## 통합 계획

별도 개발 중인 "우리집 AI" 프로젝트의 하위 에이전트로 통합할 예정이다. 방식(독립 프로세스 / 패키지 import)은 아직 정해지지 않았으므로 어느 쪽이든 가능하게 둔다.

- `src/core`는 외부 서비스에 의존하지 않는 순수 로직만 둔다. 그대로 import하거나 별도 프로세스로 실행할 수 있다.
- 외부 서비스 연동은 모두 `src/integrations`에 둔다.

## 기술 스택

Node.js, TypeScript, pnpm, Gmail API, Express (문자 수신 API), Ollama (qwen3.5:9b), Zod, SQLite, node-cron, Discord Bot, KakaoTalk Bot API (이후)

Drizzle ORM 사용 여부는 Task 5(SQLite)에서 정한다. 설치는 각 Task에서 필요할 때 한다.

현재 설치된 것은 `typescript`, `tsx`, `@types/node`, `postal-mime`(메일 MIME 파싱), `express`·`@types/express`(문자 수신 서버), `zod`(입력 검증)이다. Gmail API와 OAuth는 라이브러리 없이 `fetch`로 호출한다. 나머지는 필요한 단계에서 설치한다.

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
├─ core/           핵심 로직 (분류, 요약). 외부 서비스를 모른다
├─ integrations/   Gmail, Ollama, Discord/카카오 연동
└─ index.ts        진입점
data/
├─ samples/        가상 샘플 이메일·문자 (Git 포함)
└─ private/        실제 이메일·문자 (Git 제외)
```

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
pnpm start       # 문자 수신 서버 실행 (0.0.0.0:3000, 아이폰 단축어용 주소 출력)
pnpm typecheck   # 타입 검사
pnpm test        # 단위 테스트 (샘플 메일 파싱·필터, 문자 API 인증·검증·로그)
pnpm gmail:auth  # Gmail OAuth 인증·재인증 (브라우저 필요)
pnpm gmail:check # 실제 Gmail에서 주문 메일 조회 확인
pnpm sms:token   # 문자 API 토큰 생성 → .env 저장 → 클립보드 복사 (--rotate: 새로 발급)
```

Gmail 설정, 토큰 만료와 재인증은 `docs/gmail-setup.md`, 아이폰 단축어 연결과 요청 실패 점검은 `docs/sms-shortcut-setup.md`를 본다.

인증 정보는 `.env.example`을 복사해 `.env`를 만들고 채운다. 문자 API 토큰(`SMS_API_TOKEN`)은 `pnpm sms:token`이 32바이트 랜덤 값으로 만들어 넣는다. 토큰을 화면에 출력하지 않고 클립보드로만 넘긴다. `.env`는 Git에 포함되지 않는다.
