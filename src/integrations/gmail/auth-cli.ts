// Gmail OAuth 최초 인증·재인증. 브라우저 동의가 필요해 사용자가 직접 실행한다: pnpm gmail:auth
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { buildAuthUrl, exchangeCode, GmailAuthError, loadEnv, readClientConfig } from "./oauth.ts";

const ENV_PATH = ".env";
const TIMEOUT_MS = 5 * 60 * 1000;

// refresh token은 화면에 출력하지 않고 .env(Git 제외)에만 쓴다. 다른 값은 그대로 둔다
async function saveRefreshToken(token: string): Promise<void> {
  let env: string;
  try {
    env = await readFile(ENV_PATH, "utf8");
  } catch {
    env = await readFile(".env.example", "utf8");
  }
  const line = `GMAIL_REFRESH_TOKEN=${token}`;
  env = /^GMAIL_REFRESH_TOKEN=.*$/m.test(env) ? env.replace(/^GMAIL_REFRESH_TOKEN=.*$/m, line) : `${env.trimEnd()}\n${line}\n`;
  await writeFile(ENV_PATH, env, { mode: 0o600 });
  await chmod(ENV_PATH, 0o600);
}

async function main(): Promise<void> {
  loadEnv();
  const client = readClientConfig();

  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(16).toString("hex");

  // 콜백은 이 맥북에서만 받는다. 문자 서버용 HOST(0.0.0.0)와 무관하다
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const codePromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new GmailAuthError("5분 안에 인증이 끝나지 않았습니다. 다시 실행하세요.")), TIMEOUT_MS);
    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", redirectUri);
      if (url.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      clearTimeout(timer);
      if (error) {
        res.end(`MoneyLog 인증 실패: ${error}`);
        reject(new GmailAuthError(`Google이 인증을 거부했습니다: ${error} (테스트 사용자에 본인 주소를 추가했는지 확인)`));
      } else if (url.searchParams.get("state") !== state || !code) {
        res.end("MoneyLog 인증 실패: 잘못된 요청");
        reject(new GmailAuthError("state가 일치하지 않거나 code가 없습니다. 다시 실행하세요."));
      } else {
        res.end("MoneyLog 인증 완료. 이 창을 닫고 터미널로 돌아가세요.");
        resolve(code);
      }
    });
  });

  const authUrl = buildAuthUrl(client.clientId, redirectUri, state, codeChallenge);
  console.log("브라우저에서 Google 로그인 후 권한을 허용하세요. 창이 안 열리면 아래 주소를 직접 여세요.\n");
  console.log(authUrl, "\n");
  execFile("open", [authUrl], () => {});

  try {
    const code = await codePromise;
    const refreshToken = await exchangeCode(client, code, redirectUri, codeVerifier);
    await saveRefreshToken(refreshToken);
    console.log("GMAIL_REFRESH_TOKEN을 .env에 저장했습니다 (권한 600). 다음: pnpm gmail:check");
  } finally {
    server.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof GmailAuthError ? error.message : error);
  process.exit(1);
});
