# Discord 봇 설정

MoneyLog가 디스코드 채널로 메시지를 보내도록 봇을 만든다. 봇은 **채널 보기, 메시지 보내기** 두 권한만 쓴다.

디스코드 화면의 메뉴 이름은 업데이트로 조금 바뀔 수 있다. 이름이 다르면 비슷한 위치의 항목을 찾는다.

## 1. 테스트용 비공개 서버 만들기 (디스코드 앱)

1. 디스코드 앱 왼쪽 서버 목록 아래 `+` (서버 추가) → **직접 만들기** → **나와 친구들을 위한 서버** → 이름 입력(예: `MoneyLog 테스트`) → 만들기
2. 기본으로 생기는 `#일반` 채널을 써도 되고, 채널 옆 `+`로 텍스트 채널 `#moneylog`를 새로 만들어도 된다
3. 다른 사람을 초대하지 않는다. 소비 내역이 올라오는 방이다

## 2. 애플리케이션 만들기 (Developer Portal)

1. https://discord.com/developers/applications 접속, 디스코드 계정으로 로그인
2. 오른쪽 위 **New Application** → 이름 `MoneyLog` → 약관 동의 → **Create**
3. **General Information** 화면이 열린다. 여기 있는 `Application ID`는 비밀값이 아니다. `Public Key`는 쓰지 않는다

## 3. 설치 링크 끄기 (왼쪽 메뉴 Installation)

봇을 나만 쓰도록 다음 단계에서 **Public Bot**을 끄려면, 먼저 기본 설치 링크를 없애야 한다 (켜져 있으면 Public Bot을 끌 수 없다는 오류가 난다).

1. **Install Link**를 `None`으로 바꾼다
2. **Installation Contexts**에서 `User Install` 체크를 끈다 (`Guild Install`은 그대로)
3. 아래 **Save Changes**

## 4. 봇 설정과 토큰 (왼쪽 메뉴 Bot)

1. **Public Bot**: 끈다 (다른 사람이 내 봇을 서버에 추가하지 못하게)
2. **Requires OAuth2 Code Grant**: 끈 상태로 둔다
3. **Privileged Gateway Intents** 세 개(Presence, Server Members, Message Content): **모두 끈다**. 충전 질문 답장 처리(Task 9)를 쓸 때만 Message Content 하나를 켠다(8장)
4. **Save Changes**
5. 위쪽 **Token** 영역의 **Reset Token** → 확인(2단계 인증 코드가 필요할 수 있음) → 토큰이 **한 번만** 보인다 → **Copy**
6. 프로젝트의 `.env`를 편집기로 열어 `DISCORD_BOT_TOKEN=` 뒤에 붙여넣고 저장한다

토큰 주의:

- 토큰은 봇의 비밀번호다. 이것만 있으면 누구나 내 봇으로 메시지를 보낼 수 있다
- 채팅(AI 포함), 스크린샷, 터미널 출력, Git에 넣지 않는다. `.env`는 Git에서 제외되어 있다
- 새어 나갔다고 의심되면 같은 화면에서 **Reset Token**을 다시 누른다. 이전 토큰은 즉시 무효가 된다
- 공개 GitHub에 토큰이 올라가면 디스코드가 자동으로 토큰을 폐기한다. 그때는 `auth_failed`가 나므로 새로 발급한다
- OAuth2 화면의 `Client Secret`과 헷갈리지 않는다. 봇 토큰은 Bot 화면에서만 나온다

## 5. 봇을 서버에 추가 (왼쪽 메뉴 OAuth2 → OAuth2 URL Generator)

1. **Scopes**에서 `bot`만 체크한다 (`applications.commands`는 지금 필요 없음)
2. 아래 **Bot Permissions**에서 두 개만 체크한다
   - General Permissions → `View Channels`
   - Text Permissions → `Send Messages`
3. `Administrator`는 체크하지 않는다. 맨 아래 생성된 URL의 `permissions=3072`인지 확인한다 (1024 + 2048)
4. **Integration Type**이 보이면 `Guild Install`
5. 생성된 URL을 복사해 브라우저에서 연다 → **서버에 추가**에서 1번의 테스트 서버 선택 → **계속하기** → 권한 두 개 확인 → **승인**
6. 디스코드 서버 멤버 목록에 봇이 오프라인 상태로 보이면 성공이다 (MoneyLog가 실행 중일 때만 온라인)

## 6. 채널 ID 복사 (디스코드 앱)

1. 디스코드 **사용자 설정**(톱니바퀴) → **고급** → **개발자 모드** 켜기
2. 메시지를 받을 텍스트 채널 이름에서 우클릭 → **채널 ID 복사**
3. `.env`의 `DISCORD_CHANNEL_ID=` 뒤에 붙여넣는다 (17~20자리 숫자)

비공개 채널이면 채널 설정 → 권한 → 멤버 또는 역할 추가에서 봇(MoneyLog 역할)을 추가하고 `채널 보기`, `메시지 보내기`를 허용한다.

## 7. 전송 테스트

```bash
pnpm discord:send                   # 연결 확인 문구를 보낸다
pnpm discord:send "안녕하세요 테스트"  # 원하는 문구를 보낸다
```

`전송 성공`이 나오고 채널에 메시지가 보이면 완료다. 실제 소비 내역은 테스트 문구로 쓰지 않는다.

## 8. 충전 질문 답장 받기 (Task 9, 선택)

MoneyLog가 보낸 `충전 #번호 사용처를 알려 주세요` 메시지에 답장(Reply)하면 실제 결제로 기록한다. 기본은 꺼져 있다.

1. Developer Portal > **Bot** > Privileged Gateway Intents에서 **Message Content Intent**만 켜고 **Save Changes** (Presence, Server Members는 끈 채로). 서버 100개 미만 봇은 신청 없이 켤 수 있다
2. 봇 권한은 그대로(`View Channels`, `Send Messages`, 3072). 결과 안내는 디스코드 답장 기능이 아니라 일반 메시지로 보내서 `Read Message History`가 필요 없다
3. 디스코드 앱 개발자 모드에서 내 프로필 우클릭 → **사용자 ID 복사** → `.env`의 `DISCORD_ALLOWED_USER_IDS=`에 넣는다(여러 명은 쉼표). 이 목록에 없는 사람의 메시지는 저장도 답도 하지 않는다
4. `.env`에 `DISCORD_REPLY_ENABLED=true`를 넣고 `pnpm start`. 로그에 `디스코드 답장 수신 켜짐`이 나오면 된다
5. 질문 메시지에 마우스 오른쪽 → **답장** → `배민 23,000원` 같이 쓰면 결과 안내가 온다

받기는 보내기와 **다른 연결**을 쓴다. Message Content가 꺼져 있으면 디스코드가 로그인을 거절하는데(`disallowed_intents`), 같은 연결이었다면 리포트와 충전 질문 발송까지 막혔을 것이다. 지금은 답장 수신만 꺼지고 나머지는 그대로다.

이 기능 이전에 보낸 충전 질문은 메시지 번호가 저장돼 있지 않아 답장해도 연결되지 않는다(답장 방법 안내만 나감). 소비 조회(10장)를 켜면 이런 메시지와 일반 메시지는 조회로 처리되고, 금액이 적혀 있으면 답장 방법을 덧붙인다.

## 9. 카테고리 선택 버튼 (Task 10, 선택)

AI가 카테고리를 정하지 못한 결제마다 `결제 #번호 분류를 골라 주세요` 메시지에 버튼을 붙여 보낸다. 기본은 꺼져 있다.

1. 내 사용자 ID를 `.env`의 `DISCORD_ALLOWED_USER_IDS=`에 넣는다(8장 3번과 같은 값). 이 목록에 없는 사람이 누르면 본인에게만 보이는 거절 안내가 나가고 아무것도 바뀌지 않는다
2. `.env`에 `DISCORD_BUTTONS_ENABLED=true`를 넣고 `pnpm start`. 로그에 `디스코드 분류 버튼 수신 켜짐`이 나오면 된다
3. 봇 권한(3072)과 인텐트는 그대로 둔다. 버튼 클릭은 특권 인텐트 없이 오고, 메시지 고치기는 클릭 응답으로 하므로 권한이 더 필요 없다
4. 기능을 켜기 전에 저장된 미분류 결제는 `pnpm classify:ask --all`로 한 번 묻는다

버튼 클릭은 보내기·답장 받기와 **또 다른 연결**(`Guilds` 인텐트만)로 받는다. 답장 수신이 `disallowed_intents`로 꺼져 있어도 버튼은 동작한다. 서버가 꺼져 있을 때 누르면 디스코드에 "상호작용 실패"가 뜬다. 서버를 켠 뒤 다시 누르면 된다.

## 10. 소비 조회 (Task 16, 선택)

채널에 `오늘 얼마 썼어`, `이번 달 얼마 썼어`, `오늘 결제 내역`, `미분류 내역`, `최근 수집 내역`, `수집 상태`처럼 쓰면 바로 답한다. `도움말`로 예시를 볼 수 있다. 기본은 꺼져 있다.

1. 8장(답장 받기)을 먼저 마친다. 조회는 답장 수신과 같은 연결을 쓴다
2. 실제 DB를 백업한다. 새 코드가 실제 DB를 처음 열 때(서버 시작이나 DB를 여는 `pnpm` 명령) 새 테이블 2개가 생긴다
3. `.env`에 `DISCORD_QUERY_ENABLED=true`를 넣고 `pnpm start`. 로그에 `디스코드 답장 수신 켜짐 (... 소비 조회 켜짐)`이 나오면 된다

충전 질문(또는 결과 안내)에 **답장**한 메시지는 지금처럼 충전 사용처로 기록하고, 그 밖의 메시지는 조회로 처리한다. 봇 권한·인텐트는 그대로다. 조회는 아무것도 기록·변경하지 않고 답만 보낸다.

테스트는 운영 채널이 아닌 **별도 테스트 채널**에서 한다. 실서버는 설정한 채널의 메시지만 받으므로, 테스트 서버를 다른 채널 ID와 임시 DB로 띄우면 서로 섞이지 않는다.

## 실패 시 점검

실패하면 오류 종류와 점검할 곳만 출력한다. 토큰과 디스코드 원래 오류 메시지는 출력하지 않는다.

| 오류 | 원인과 조치 |
|---|---|
| `config_missing` | `.env`의 토큰이 비었거나 채널 ID가 숫자가 아님. 연결을 시도하지 않는다 |
| `auth_failed` | 토큰이 틀림, 재발급으로 무효, Client Secret을 넣음 → 4장에서 다시 발급 |
| `channel_not_found` | 채널 ID가 틀림, 봇이 서버에 없음(5장), 비공개 채널이라 봇이 못 봄(6장), 음성·카테고리 ID를 넣음 |
| `forbidden` | 채널은 보이지만 `메시지 보내기` 권한이 없음 → 채널 권한에서 봇 허용 |
| `timeout`, `network` | 인터넷 연결 확인. 제한 시간은 `DISCORD_TIMEOUT_MS`(기본 15초) |
| `disallowed_intents` (답장 수신만) | Developer Portal > Bot에서 Message Content Intent가 꺼져 있음 → 8장 |

전송 요청은 자동으로 다시 보내지 않는다. 응답만 늦고 실제로는 전송된 경우 같은 메시지가 두 번 가는 것을 막기 위해서다.
