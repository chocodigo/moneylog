# Gmail 연동 설정

MoneyLog가 Gmail에서 쿠팡·네이버페이 결제 메일을 읽기 위한 설정과 재인증 방법. 권한은 **읽기 전용(`gmail.readonly`)** 하나만 받는다.

## 1. Google Cloud Console 설정 (최초 1회)

Console 화면의 메뉴 이름은 시기에 따라 조금 다를 수 있다.

1. **프로젝트 만들기:** https://console.cloud.google.com 상단 프로젝트 선택 → 새 프로젝트 → 이름 `moneylog`.
2. **Gmail API 켜기:** API 및 서비스 → 라이브러리 → "Gmail API" → 사용.
3. **OAuth 동의 화면 (Google Auth Platform):** 시작하기 → 앱 이름 `MoneyLog`, 지원 이메일 본인 → 대상 **External(외부)** → 연락처 이메일 → 만들기. 게시 상태는 **Testing**으로 둔다.
4. **테스트 사용자 추가:** 대상(Audience) → Test users → 주문 메일을 받는 본인 Gmail 주소. 빠뜨리면 인증이 `access_denied`로 막힌다.
5. **범위 (선택):** 데이터 액세스 → 범위 추가 → `https://www.googleapis.com/auth/gmail.readonly`.
6. **OAuth 클라이언트:** 클라이언트 → 클라이언트 만들기 → 유형 **데스크톱 앱** → 만들기. Client secret은 생성 직후에만 보일 수 있으니 바로 복사하거나 JSON을 내려받는다.
7. **`.env` 작성:** `cp .env.example .env` 후 `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`을 채운다. 내려받은 `client_secret_*.json`은 프로젝트 폴더 밖에 두거나 지운다 (`.gitignore`에도 등록되어 있다).

## 2. 인증

```bash
pnpm gmail:auth    # 브라우저에서 로그인 → 권한 허용 → .env에 GMAIL_REFRESH_TOKEN 저장
pnpm gmail:check   # 최근 14일 주문 메일 조회 (--days N 으로 기간 변경)
```

- 브라우저에 "Google에서 확인하지 않은 앱" 경고가 뜨면 **고급 → MoneyLog(으)로 이동**을 누른다. 본인이 만든 테스트 앱이라 정상이다.
- 인증 콜백은 맥북 안(`127.0.0.1`의 임의 포트)에서만 받고, PKCE와 state로 요청을 검증한다. 5분 안에 끝내지 않으면 다시 실행한다.
- `gmail:check`는 개인정보 보호를 위해 제목·본문을 출력하지 않고 개수, 발신 도메인, 수신 시각, 본문 길이, 금액 표기 여부만 보여준다.

## 3. 주문 메일 판정 기준

- 제목에 `결제`가 있고, `쿠팡`·`쿠페이` 또는 `네이버페이`가 있으면 주문 메일로 본다 (`src/core/email.ts`).
- 쿠팡 결제 메일은 PG사(나이스정보통신, KICC 이지페이, NHN KCP)가 보내고, 네이버페이 메일은 가족이 전달(FW)한 것도 있어서 발신 주소가 아니라 제목으로 판단한다.
- Gmail 검색은 넓게 하고(`client.ts`의 `ORDER_SEARCH`), 최종 판단은 위 규칙이 한다. Gmail 한국어 검색이 조사가 붙은 단어를 놓칠 수 있어서다.
- 쿠팡이 직접 보내는 주문 완료 메일(`coupang.com`, 제목에 `결제` 없음)은 제외한다. 같은 결제의 PG사 메일이 따로 와서 함께 받으면 이중 집계될 수 있어서다.
- **한계:** 제목에 `결제`가 없는 취소·환불 메일(예: "주문취소")은 걸러진다. 실제 취소 메일 샘플을 확보하면 규칙을 넓힌다.

## 4. 토큰 보안

- **저장 위치:** refresh token은 `.env`에만 저장되고 파일 권한은 600이다. 화면과 로그에 출력하지 않는다. access token은 실행 중 메모리에만 있다.
- **Git 제외:** `.env`, `client_secret*.json`, `credentials.json`, `token.json`은 `.gitignore`에 있다.
- **유출 의심 시:** https://myaccount.google.com/permissions 에서 MoneyLog 접근 권한을 삭제하고, Console에서 클라이언트 secret을 새로 만든 뒤 `.env`를 바꾸고 `pnpm gmail:auth`를 다시 실행한다.

## 5. 토큰 만료와 재인증 (테스트 모드)

OAuth 앱이 **Testing** 상태면 refresh token이 발급 후 **약 7일** 뒤 만료된다.

- **증상:** `pnpm gmail:check` 등에서 `Gmail 인증이 만료되었거나 취소되었습니다 (invalid_grant)`가 출력된다.
- **해결:** `pnpm gmail:auth`를 다시 실행한다. 새 refresh token이 `.env`의 `GMAIL_REFRESH_TOKEN`을 덮어쓴다. 다른 값은 바뀌지 않는다.
- **같은 증상이 나는 다른 경우:** 사용자가 Google 계정에서 권한을 삭제했을 때, Google 계정 비밀번호를 바꿨을 때(Gmail 범위 포함 시), 클라이언트 secret을 교체했을 때.
- **중간 공유 전 권장:** 시연 하루 전쯤 `pnpm gmail:auth`를 한 번 실행해 두면 시연 중 만료를 피할 수 있다.

만료를 없애는 방법(앱을 Production으로 게시, Google Workspace 계정이면 Internal 대상 사용 등)은 검증 절차와 조건을 확인해야 해서 중간 공유 이후(ROADMAP Phase 2 "Gmail 인증 토큰 유지 방식 결정")에 정한다.

## 6. Gmail 연동이 안 될 때

익명화 샘플 메일(`tests/fixtures/emails/*.eml`)을 같은 모양(`EmailMessage`)으로 읽는 `loadSampleEmails()`(`src/integrations/sampleEmails.ts`)가 있다. Gmail 메일과 같은 파서(`parseEmail`)를 쓰므로 Task 4 이후 기능은 샘플로 먼저 개발할 수 있다.
