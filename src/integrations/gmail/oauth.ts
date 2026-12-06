const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
// 읽기 전용 권한만 받는다. 메일 수정·발송 권한은 쓰지 않는다
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

export const REAUTH_HINT = "`pnpm gmail:auth`로 다시 인증하세요 (테스트 모드 앱은 약 7일마다 필요). 절차: docs/gmail-setup.md";

export class GmailAuthError extends Error {}

export interface GmailConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export function loadEnv(): void {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function readClientConfig(): Omit<GmailConfig, "refreshToken"> {
  const clientId = process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GMAIL_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new GmailAuthError(".env에 GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET이 없습니다. docs/gmail-setup.md 1~7단계를 먼저 진행하세요.");
  }
  return { clientId, clientSecret };
}

export function readGmailConfig(): GmailConfig {
  const client = readClientConfig();
  const refreshToken = process.env.GMAIL_REFRESH_TOKEN;
  if (!refreshToken) throw new GmailAuthError(`.env에 GMAIL_REFRESH_TOKEN이 없습니다. ${REAUTH_HINT}`);
  return { ...client, refreshToken };
}

export function buildAuthUrl(clientId: string, redirectUri: string, state: string, codeChallenge: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GMAIL_SCOPE,
    // offline + consent가 없으면 재인증 때 refresh token이 다시 발급되지 않는다
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `${AUTH_URL}?${params}`;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

async function requestToken(params: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams(params) });
  const body = (await response.json()) as TokenResponse;
  if (!response.ok && !body.error) body.error = `HTTP ${response.status}`;
  return body;
}

export async function exchangeCode(
  client: Omit<GmailConfig, "refreshToken">,
  code: string,
  redirectUri: string,
  codeVerifier: string,
): Promise<string> {
  const body = await requestToken({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  if (body.error) throw new GmailAuthError(`인증 코드 교환 실패: ${body.error} ${body.error_description ?? ""}`.trim());
  if (!body.refresh_token) throw new GmailAuthError("refresh token이 발급되지 않았습니다. 다시 시도하세요.");
  return body.refresh_token;
}

export async function getAccessToken(config: GmailConfig): Promise<string> {
  const body = await requestToken({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
    grant_type: "refresh_token",
  });
  if (body.error === "invalid_grant") {
    throw new GmailAuthError(`Gmail 인증이 만료되었거나 취소되었습니다 (invalid_grant). ${REAUTH_HINT}`);
  }
  if (body.error || !body.access_token) {
    throw new GmailAuthError(`access token 발급 실패: ${body.error ?? "응답에 토큰 없음"} ${body.error_description ?? ""}`.trim());
  }
  return body.access_token;
}
