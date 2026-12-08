// pnpm discord:send [메시지]  디스코드 채널로 테스트 메시지를 보낸다. 메시지를 안 주면 연결 확인 문구를 보낸다
// 토큰과 디스코드 원래 오류는 출력하지 않는다. 실패하면 오류 종류와 점검할 곳만 출력한다
import type { Messenger, MessengerError } from "../../core/messenger.ts";
import { createDiscordMessenger, discordOptionsFromEnv } from "./client.ts";

const HINTS: Record<MessengerError, string> = {
  config_missing: ".env의 DISCORD_BOT_TOKEN이 비어 있거나 DISCORD_CHANNEL_ID가 17~20자리 숫자가 아닙니다.",
  auth_failed: "토큰이 틀렸거나 재발급되어 무효입니다. Developer Portal > Bot > Reset Token으로 새로 받아 .env에 넣으세요 (Client Secret이 아닌 Bot Token).",
  channel_not_found: "채널 ID가 틀렸거나, 봇이 그 서버에 없거나, 비공개 채널이라 봇이 볼 수 없습니다. 텍스트 채널 ID인지 확인하세요.",
  forbidden: "봇이 채널을 볼 수는 있지만 메시지 보내기 권한이 없습니다. 채널 권한에서 봇에 '메시지 보내기'를 허용하세요.",
  message_too_long: "디스코드 메시지는 2000자까지입니다.",
  unavailable: "보내기 전에 디스코드에 연결하지 못했습니다(메시지는 안 나감). 인터넷 연결을 확인하고 다시 시도하세요.",
  timeout: "디스코드 응답이 없습니다. 인터넷 연결을 확인하고 다시 시도하세요.",
  network: "디스코드 서버에 연결하지 못했습니다. 인터넷 연결을 확인하세요.",
  unknown: "알 수 없는 오류입니다. docs/discord-setup.md의 점검 순서를 보세요.",
};

async function main(): Promise<number> {
  const now = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
  const text = process.argv.slice(2).join(" ").trim() || `MoneyLog 연결 테스트 메시지입니다 (${now})`;
  const messenger: Messenger = createDiscordMessenger(discordOptionsFromEnv());
  try {
    const outcome = await messenger.send(text);
    if (outcome.ok) {
      console.log(`전송 성공 (${text.length}자)`);
      return 0;
    }
    console.error(`전송 실패: ${outcome.error}\n${HINTS[outcome.error]}`);
    return 1;
  } finally {
    await messenger.close();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    // 원래 오류 객체에는 요청 본문이 들어 있을 수 있어 이름만 출력한다
    console.error(`예상하지 못한 오류: ${(error as Error)?.name ?? "unknown"}`);
    process.exit(1);
  });
