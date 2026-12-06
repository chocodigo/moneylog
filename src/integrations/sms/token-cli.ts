// 문자 API 토큰을 만들어 .env에 저장하고 클립보드에 복사한다: pnpm sms:token [--rotate]
// 토큰은 화면에 출력하지 않는다. 이미 있으면 새로 만들지 않고 복사만 한다 (--rotate면 새로 만든다)
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { isStrongToken } from "../../core/sms.ts";
import { loadEnv, setEnvValues } from "../env.ts";

function copyToClipboard(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const pbcopy = spawn("pbcopy");
    pbcopy.on("error", reject);
    pbcopy.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`pbcopy 종료 코드 ${code}`))));
    pbcopy.stdin.end(text);
  });
}

async function main(): Promise<void> {
  loadEnv();
  const rotate = process.argv.includes("--rotate");
  let token = process.env.SMS_API_TOKEN ?? "";

  if (rotate || !isStrongToken(token)) {
    token = randomBytes(32).toString("hex");
    await setEnvValues({
      HOST: process.env.HOST || "0.0.0.0",
      PORT: process.env.PORT || "3000",
      SMS_API_TOKEN: token,
    });
    console.log("새 SMS_API_TOKEN(32바이트, hex 64자)을 .env에 저장했습니다 (권한 600). 실행 중인 서버는 재시작하세요.");
  } else {
    console.log("기존 SMS_API_TOKEN을 그대로 씁니다. 새로 만들려면 --rotate");
  }

  await copyToClipboard(token);
  console.log("토큰을 클립보드에 복사했습니다. 아이폰 단축어의 Authorization 헤더에 'Bearer ' 뒤로 붙여넣으세요.");
  console.log("붙여넣은 뒤에는 맥북 클립보드를 비우세요: pbcopy < /dev/null");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
