import type { DatabaseSync } from "node:sqlite";
import { hasExternalId, saveEmail } from "../db/repository.ts";
import type { fetchOrderEmails } from "./client.ts";

// 테스트에서 가짜 Gmail을 넣을 수 있게 조회 함수를 받는다
export type FetchOrderEmails = (options: Parameters<typeof fetchOrderEmails>[1]) => ReturnType<typeof fetchOrderEmails>;

export interface GmailSyncResult {
  scanned: number;
  skipped: number;
  saved: number;
  duplicates: number;
  // AI 분석에 넘긴 원본 ID (같은 내용 중복 입력은 빠짐)
  queued: string[];
}

// 최근 days일 주문 메일을 원본 그대로 저장하고, 새로 저장한 것만 분석 대기열에 넣는다
// 이미 저장한 Gmail 메시지 ID는 본문을 다시 받지 않는다. 저장은 동기 트랜잭션이라 문자 저장과 섞이지 않는다
export async function syncGmailOrders(
  db: DatabaseSync,
  { fetch, days, enqueue }: { fetch: FetchOrderEmails; days: number; enqueue: (id: string) => unknown },
): Promise<GmailSyncResult> {
  const { scanned, skipped, orders } = await fetch({ days, maxResults: 100, skip: (id) => hasExternalId(db, "email", id) });
  const result: GmailSyncResult = { scanned, skipped, saved: 0, duplicates: 0, queued: [] };
  for (const order of orders) {
    const saved = saveEmail(db, { externalId: order.gmailId, receivedAt: order.receivedAt, raw: order.raw, email: order.email });
    if (!saved) continue;
    result.saved += 1;
    if (saved.duplicateOf) result.duplicates += 1;
    else result.queued.push(saved.id);
  }
  for (const id of result.queued) void enqueue(id);
  return result;
}
