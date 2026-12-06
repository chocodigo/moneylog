// 실제 Gmail에서 주문 메일을 읽어 오는지 확인한다: pnpm gmail:check [--days 14]
// 개인정보가 화면·로그에 남지 않도록 제목과 본문은 출력하지 않고 개수와 메타데이터만 보여준다.
import { fetchOrderEmails } from "./client.ts";
import { GmailAuthError, loadEnv, readGmailConfig } from "./oauth.ts";

const AMOUNT_PATTERN = /\d{1,3}(,\d{3})+\s*원|\d+\s*원/;

function toKst(iso: string): string {
  return new Date(iso).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" });
}

async function main(): Promise<void> {
  loadEnv();
  const daysIndex = process.argv.indexOf("--days");
  const days = daysIndex > -1 ? Number(process.argv[daysIndex + 1]) : 14;
  if (!Number.isInteger(days) || days < 1) throw new Error("--days는 1 이상의 정수여야 합니다.");

  const { scanned, orders } = await fetchOrderEmails(readGmailConfig(), { days, maxResults: 50 });
  console.log(`최근 ${days}일 검색 ${scanned}건 중 주문 메일 ${orders.length}건`);
  for (const order of orders) {
    const domain = order.email.from.split("@")[1] ?? "(없음)";
    const hasAmount = AMOUNT_PATTERN.test(order.email.bodyText) ? "있음" : "없음";
    console.log(
      `- ${order.rule} | 발신 도메인 ${domain} | 수신 ${toKst(order.receivedAt)} | 본문 ${order.email.bodyText.length}자 | 금액 표기 ${hasAmount} | 원본 ${order.raw.length}B`,
    );
  }
  if (orders.length === 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof GmailAuthError ? error.message : error);
  process.exit(1);
});
