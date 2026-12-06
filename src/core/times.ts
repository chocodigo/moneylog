// 원문에서 주문 시각과 승인 시각을 규칙으로 뽑는다. 시각은 추측하지 않고 적힌 정밀도까지만 쓴다 (PRD 3장)

export type TimePrecision = "second" | "minute" | "day";

export interface ExtractedTimes {
  orderedAt: string | null;
  approvedAt: string | null;
  precision: TimePrecision | null;
  // 문자에는 연도가 없어 수신 시각의 연도를 쓴다
  yearSource: "text" | "received_at" | null;
}

const APPROVED_LABEL = /결제일시|승인일시|결제일자|거래일시/;
const ORDERED_LABEL = /주문일시|주문일자/;

const FULL_DATE = /(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})\s*일?(?:\s*\([^)]*\))?(?:\s*(\d{1,2})\s*[:시]\s*(\d{1,2})\s*분?(?::(\d{2}))?)?/;
// 문자 형식 "12/06 14:42" (연도 없음)
const SMS_DATE = /(?<![\d/])(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?![\d:])/;

const pad = (n: number) => String(n).padStart(2, "0");

function format(y: number, mo: number, d: number, h?: number, mi?: number, s?: number): { iso: string; precision: TimePrecision } | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = `${y}-${pad(mo)}-${pad(d)}`;
  if (h === undefined || mi === undefined) return { iso: date, precision: "day" };
  if (h > 23 || mi > 59) return null;
  return { iso: `${date}T${pad(h)}:${pad(mi)}:${pad(s ?? 0)}+09:00`, precision: s === undefined ? "minute" : "second" };
}

function parseFullDate(text: string) {
  const m = FULL_DATE.exec(text);
  if (!m) return null;
  const num = (i: number) => (m[i] === undefined ? undefined : Number(m[i]));
  return format(num(1)!, num(2)!, num(3)!, num(4), num(5), num(6));
}

// 메일: "결제일시", "주문일자" 라벨이 붙은 시각만 쓴다. 전달 메일의 "Sent:"나 본문 안내 문구의 시각은 결제 시각이 아니다
export function extractEmailTimes(text: string): ExtractedTimes {
  let orderedAt: ReturnType<typeof format> = null;
  let approvedAt: ReturnType<typeof format> = null;
  let previous = "";

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parsed = parseFullDate(line);
    if (parsed) {
      const label = `${previous} ${line.slice(0, FULL_DATE.exec(line)!.index)}`;
      if (!approvedAt && APPROVED_LABEL.test(label)) approvedAt = parsed;
      else if (!orderedAt && ORDERED_LABEL.test(label)) orderedAt = parsed;
    }
    previous = line;
  }

  return {
    orderedAt: orderedAt?.iso ?? null,
    approvedAt: approvedAt?.iso ?? null,
    precision: (approvedAt ?? orderedAt)?.precision ?? null,
    yearSource: approvedAt || orderedAt ? "text" : null,
  };
}

// 문자: 연도 없는 "MM/DD HH:mm"을 승인 시각으로 본다. 연말에 받은 문자가 새해에 처리되는 경우를 위해
// 수신 시각보다 하루 넘게 미래가 되면 전년도로 본다
export function extractSmsTimes(text: string, receivedAt: string | null): ExtractedTimes {
  const empty: ExtractedTimes = { orderedAt: null, approvedAt: null, precision: null, yearSource: null };
  const m = SMS_DATE.exec(text);
  if (!m || !receivedAt) return empty;

  const received = new Date(receivedAt);
  // 연도는 한국 시각 기준으로 가져온다
  let year = new Date(received.getTime() + 9 * 3600_000).getUTCFullYear();
  const [mo, d, h, mi] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
  let parsed = format(year, mo, d, h, mi);
  if (parsed && new Date(parsed.iso).getTime() - received.getTime() > 24 * 3600_000) {
    year -= 1;
    parsed = format(year, mo, d, h, mi);
  }
  if (!parsed) return empty;
  return { orderedAt: null, approvedAt: parsed.iso, precision: "minute", yearSource: "received_at" };
}
