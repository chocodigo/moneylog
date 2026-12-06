import PostalMime from "postal-mime";

// Gmail과 샘플 .eml이 같은 모양으로 들어오도록 하는 공통 메일 타입
export interface EmailMessage {
  from: string;
  fromName: string;
  subject: string;
  // Date 헤더는 메일 발송 시각이다. 결제 시각은 본문에서 따로 뽑는다 (Task 4)
  sentAt: string | null;
  html: string | null;
  // AI 분석용 본문. HTML이 있으면 HTML을 텍스트로 바꾼 값을 쓴다
  bodyText: string;
}

export async function parseEmail(raw: Uint8Array): Promise<EmailMessage> {
  const mail = await PostalMime.parse(raw);
  const html = mail.html ?? null;
  const sentAt = mail.date ? new Date(mail.date) : null;

  return {
    from: mail.from?.address ?? "",
    fromName: mail.from?.name ?? "",
    subject: mail.subject ?? "",
    sentAt: sentAt && !Number.isNaN(sentAt.getTime()) ? sentAt.toISOString() : null,
    html,
    // 전달(FW) 메일은 text 파트가 짧게 잘려 있는 경우가 있어 HTML을 우선한다
    bodyText: html ? htmlToText(html) : (mail.text ?? "").trim(),
  };
}

export type OrderEmailRuleId = "coupang" | "naverpay";

// 쿠팡 메일은 PG사(나이스, KICC, KCP)가 보내고, 네이버페이 메일은 가족이 전달(FW)하기도 해서
// 발신 주소가 아니라 제목으로 판단한다. "결제"가 없는 메일(광고, 배송 안내)은 제외한다.
const ORDER_EMAIL_RULES: { id: OrderEmailRuleId; subject: RegExp }[] = [
  { id: "coupang", subject: /쿠팡|쿠페이/ },
  { id: "naverpay", subject: /네이버페이/ },
];

export function matchOrderEmail(email: Pick<EmailMessage, "subject">): OrderEmailRuleId | null {
  if (!email.subject.includes("결제")) return null;
  return ORDER_EMAIL_RULES.find((rule) => rule.subject.test(email.subject))?.id ?? null;
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

export function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<(head|style|script)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|table|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeEntities(withBreaks)
    .replace(/[ \t\r\f\v ]+/g, " ")
    .replace(/ *\n\s*/g, "\n")
    .trim();
}
