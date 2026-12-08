import type { ButtonClick, MessageButton } from "./messenger.ts";
import { CATEGORIES, type Category, type SpendingScope } from "./spending.ts";

// 미분류 결제의 카테고리·지출 구분 선택 버튼 (Task 10, PRD 5.2)
// 버튼 하나가 "어느 결제에 어떤 값"인지 customId에 다 담는다. 서버가 다시 켜져도 메모리 없이 DB만 보고 처리할 수 있다

// event: 메일·문자 결제(spending_events.id), reply: 답장 결제(reply_payments.id). 두 테이블 번호가 겹쳐서 종류를 같이 쓴다
export type TargetKind = "event" | "reply";

export const SPENDING_SCOPES = ["공동생활비", "개인용돈"] as const satisfies readonly SpendingScope[];

// customId에는 한글 대신 고정된 영문 코드를 넣는다. 목록 순서가 바뀌거나 카테고리가 추가돼도 이미 보낸 버튼의 뜻이 바뀌지 않는다
// Record<Category, ...>라서 PRD 5.1에 카테고리를 추가하면 여기에 코드를 넣기 전까지 타입 검사가 실패한다
const CATEGORY_CODES: Record<Category, string> = {
  식비: "food",
  생필품: "daily",
  의류: "clothes",
  미용: "beauty",
  반려동물: "pet",
  교통비: "transport",
  주거비: "housing",
  "의료 및 건강": "health",
  여가: "leisure",
  기타: "etc",
};
const SCOPE_CODES: Record<SpendingScope, string> = { 공동생활비: "shared", 개인용돈: "personal" };
const KIND_CODES: Record<TargetKind, string> = { event: "e", reply: "r" };

const invert = <K extends string>(map: Record<K, string>): Map<string, K> => new Map(Object.entries(map).map(([k, v]) => [v as string, k as K]));
const CATEGORY_BY_CODE = invert(CATEGORY_CODES);
const SCOPE_BY_CODE = invert(SCOPE_CODES);
const KIND_BY_CODE = invert(KIND_CODES);

export type ParsedButton =
  | { field: "category"; kind: TargetKind; targetId: number; category: Category }
  | { field: "scope"; kind: TargetKind; targetId: number; scope: SpendingScope };

export function categoryButtonId(kind: TargetKind, targetId: number, category: Category): string {
  return `ml:c:${KIND_CODES[kind]}:${targetId}:${CATEGORY_CODES[category]}`;
}

export function scopeButtonId(kind: TargetKind, targetId: number, scope: SpendingScope): string {
  return `ml:s:${KIND_CODES[kind]}:${targetId}:${SCOPE_CODES[scope]}`;
}

// MoneyLog 버튼인지만 본다. 다른 기능의 버튼(나중에 추가될 중복 확인 등)은 건드리지 않는다
export function isMoneyLogButton(customId: string): boolean {
  return customId.startsWith("ml:c:") || customId.startsWith("ml:s:");
}

// 모양이 하나라도 다르면 null. 모르는 코드, 0·음수·너무 긴 번호는 거절한다
export function parseButtonId(customId: string): ParsedButton | null {
  const match = /^ml:([cs]):([er]):([1-9]\d{0,11}):([a-z]+)$/.exec(customId);
  if (!match) return null;
  const kind = KIND_BY_CODE.get(match[2]!);
  const targetId = Number(match[3]);
  if (!kind) return null;
  if (match[1] === "c") {
    const category = CATEGORY_BY_CODE.get(match[4]!);
    return category ? { field: "category", kind, targetId, category } : null;
  }
  const scope = SCOPE_BY_CODE.get(match[4]!);
  return scope ? { field: "scope", kind, targetId, scope } : null;
}

export interface ButtonAccess {
  channelId: string;
  allowedUserIds: ReadonlySet<string>;
}

// 다른 채널, 허용하지 않은 사용자의 클릭은 DB를 보지 않고 거절한다
export function isAllowedClick(click: Pick<ButtonClick, "channelId" | "userId">, access: ButtonAccess): boolean {
  return click.channelId === access.channelId && access.allowedUserIds.has(click.userId);
}

export interface CategoryTarget {
  kind: TargetKind;
  id: number;
  merchant: string | null;
  items: string[];
  // 검증된 금액. 금액 미확인이면 null이고 aiAmount만 있다
  amount: number | null;
  aiAmount: number | null;
  // 확정 소비 합계에 들어가는지. 분류해도 바뀌지 않는다
  counted: boolean;
  // 결제일(KST). 모르면 null
  paidDate: string | null;
  // 사용자가 버튼으로 고른 값. 원래 AI 분류(spending_events.category 등)와 따로 둔다
  userCategory: Category | null;
  userScope: SpendingScope | null;
}

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;

export function targetLabel(target: Pick<CategoryTarget, "kind" | "id">): string {
  return target.kind === "reply" ? `#R${target.id}` : `#${target.id}`;
}

// 요청 메시지와 클릭 뒤 고친 메시지가 같은 함수로 만들어져서, 몇 번 눌러도 DB 상태와 화면이 같다
export function buildCategoryMessage(target: CategoryTarget): { text: string; rows: MessageButton[][] } {
  const amount = target.amount !== null ? won(target.amount) : `금액 확인 필요${target.aiAmount !== null ? ` (AI 참고 ${won(target.aiAmount)})` : ""}`;
  const when = target.paidDate ? ` ${Number(target.paidDate.slice(5, 7))}/${Number(target.paidDate.slice(8))}` : "";
  const items = target.items.length > 0 ? ` (${target.items.slice(0, 2).join(", ")}${target.items.length > 2 ? " 외" : ""})` : "";
  const lines = [`[MoneyLog] 결제 ${targetLabel(target)} 분류를 골라 주세요`, `${target.merchant ?? "가맹점 모름"}${items} ${amount}${when}`];
  if (!target.counted) lines.push("금액이 확인되지 않아 소비 합계에는 넣지 않았어요. 분류해도 합계에는 들어가지 않아요.");
  lines.push(`카테고리: ${target.userCategory ?? "미분류"} / 지출 구분: ${target.userScope ?? "미정"}`);
  if (target.userCategory && target.userScope) lines.push("분류 완료");

  const rows: MessageButton[][] = [];
  if (!target.userCategory) {
    const buttons = CATEGORIES.map((c) => ({ id: categoryButtonId(target.kind, target.id, c), label: c }));
    // 디스코드는 한 줄에 버튼 5개까지
    for (let i = 0; i < buttons.length; i += 5) rows.push(buttons.slice(i, i + 5));
  }
  if (!target.userScope) rows.push(SPENDING_SCOPES.map((s) => ({ id: scopeButtonId(target.kind, target.id, s), label: s })));
  return { text: lines.join("\n"), rows };
}

export const NOT_ALLOWED_TEXT = "이 버튼은 MoneyLog에 등록된 사용자만 누를 수 있어요.";
export const INVALID_BUTTON_TEXT = "알 수 없는 버튼이에요. 아무것도 바꾸지 않았어요.";
export const NOT_FOUND_TEXT = "분류할 결제를 찾지 못했어요. 아무것도 바꾸지 않았어요.";
export const SAVE_FAILED_TEXT = "저장하지 못했어요. 분류는 바뀌지 않았어요. 잠시 뒤 다시 눌러 주세요.";

export function alreadyChosenText(field: "category" | "scope", value: string): string {
  return `이미 ${field === "category" ? "카테고리" : "지출 구분"}가 '${value}'(으)로 저장돼 있어요. 바꾸지 않았어요.`;
}
