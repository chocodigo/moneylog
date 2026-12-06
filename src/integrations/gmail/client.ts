import { matchOrderEmail, parseEmail, type EmailMessage, type OrderEmailRuleId } from "../../core/email.ts";
import { getAccessToken, GmailAuthError, REAUTH_HINT, type GmailConfig } from "./oauth.ts";

const API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

// Gmail 한국어 검색은 조사가 붙은 단어를 놓칠 수 있어 넓게 찾고, 최종 판단은 core의 matchOrderEmail이 한다
const ORDER_SEARCH = "{subject:쿠팡 subject:쿠페이 subject:네이버페이 from:nicepg.co.kr from:easypay.co.kr from:kcp.co.kr}";

export interface GmailOrderEmail {
  gmailId: string;
  // Gmail이 메일을 받은 시각 (수신 시각)
  receivedAt: string;
  // 원본 RFC 822 바이트. 가공 결과가 틀려도 다시 처리할 수 있게 DB에 보존한다
  raw: Uint8Array;
  rule: OrderEmailRuleId;
  email: EmailMessage;
}

async function gmailGet<T>(accessToken: string, pathAndQuery: string): Promise<T> {
  const response = await fetch(`${API_BASE}${pathAndQuery}`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (response.ok) return (await response.json()) as T;

  const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
  const detail = body.error?.message ?? "";
  if (response.status === 401) throw new GmailAuthError(`Gmail 인증 실패 (401). ${REAUTH_HINT}`);
  if (response.status === 403) {
    throw new GmailAuthError(`Gmail 접근 거부 (403): ${detail}. Gmail API 사용 설정과 gmail.readonly 권한을 확인하세요.`);
  }
  throw new Error(`Gmail API 오류 ${response.status}: ${detail}`);
}

async function listMessageIds(accessToken: string, query: string, maxResults: number): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ q: query, maxResults: String(Math.min(maxResults - ids.length, 100)) });
    if (pageToken) params.set("pageToken", pageToken);
    const page = await gmailGet<{ messages?: { id: string }[]; nextPageToken?: string }>(accessToken, `/messages?${params}`);
    ids.push(...(page.messages ?? []).map((message) => message.id));
    pageToken = page.nextPageToken;
  } while (pageToken && ids.length < maxResults);
  return ids;
}

// 최근 days일 안에 받은 쿠팡·네이버페이 결제 메일을 가져온다.
// skip으로 이미 저장한 메시지 ID를 넘기면 본문을 다시 받지 않는다 (증분 조회)
export async function fetchOrderEmails(
  config: GmailConfig,
  options: { days: number; maxResults: number; skip?: (gmailId: string) => boolean },
): Promise<{ scanned: number; skipped: number; orders: GmailOrderEmail[] }> {
  const accessToken = await getAccessToken(config);
  const ids = await listMessageIds(accessToken, `newer_than:${options.days}d ${ORDER_SEARCH}`, options.maxResults);

  const orders: GmailOrderEmail[] = [];
  let skipped = 0;
  for (const id of ids) {
    if (options.skip?.(id)) {
      skipped += 1;
      continue;
    }
    const message = await gmailGet<{ id: string; internalDate: string; raw: string }>(accessToken, `/messages/${id}?format=raw`);
    const raw = Buffer.from(message.raw, "base64url");
    const email = await parseEmail(raw);
    const rule = matchOrderEmail(email);
    if (!rule) continue;
    orders.push({ gmailId: message.id, receivedAt: new Date(Number(message.internalDate)).toISOString(), raw, rule, email });
  }
  return { scanned: ids.length, skipped, orders };
}
