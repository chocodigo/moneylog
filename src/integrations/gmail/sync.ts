import type { DatabaseSync } from "node:sqlite";
import { hasExternalId, recordGmailSync, saveEmail } from "../db/repository.ts";
import type { fetchOrderEmails } from "./client.ts";
import { GmailAuthError } from "./oauth.ts";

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

// 수집 상태(gmail_sync_status)에 남기는 오류 종류. 오류 메시지에는 Gmail 응답 내용이 들어 있을 수 있어 종류만 남긴다
export function gmailErrorKind(error: unknown): string {
  if (error instanceof GmailAuthError) return "auth";
  const name = (error as Error | undefined)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const status = /^Gmail API 오류 (\d{3})/.exec((error as Error | undefined)?.message ?? "");
  if (status) return `http_${status[1]}`;
  // fetch가 연결하지 못하면 TypeError("fetch failed")를 던진다
  if (name === "TypeError") return "network";
  return "unknown";
}

// 최근 days일 주문 메일을 원본 그대로 저장하고, 새로 저장한 것만 분석 대기열에 넣는다
// 이미 저장한 Gmail 메시지 ID는 본문을 다시 받지 않는다. 저장은 동기 트랜잭션이라 문자 저장과 섞이지 않는다
// 결과(성공·실패 종류)는 수집 상태에 남겨 재시작 뒤에도 조회(Task 16)에서 볼 수 있게 한다. 서버 자동 수집과 pnpm gmail:sync 둘 다 남긴다
export async function syncGmailOrders(
  db: DatabaseSync,
  { fetch, days, enqueue }: { fetch: FetchOrderEmails; days: number; enqueue: (id: string) => unknown },
): Promise<GmailSyncResult> {
  const attemptAt = new Date().toISOString();
  // 상태 기록은 덤이다. 기록이 실패해도 수집 결과와 오류는 그대로 돌려준다
  const record = (outcome: Parameters<typeof recordGmailSync>[1]["outcome"]) => {
    try {
      recordGmailSync(db, { attemptAt, outcome });
    } catch {
      // 무시
    }
  };
  let result: GmailSyncResult;
  try {
    const { scanned, skipped, orders } = await fetch({ days, maxResults: 100, skip: (id) => hasExternalId(db, "email", id) });
    result = { scanned, skipped, saved: 0, duplicates: 0, queued: [] };
    for (const order of orders) {
      const saved = saveEmail(db, { externalId: order.gmailId, receivedAt: order.receivedAt, raw: order.raw, email: order.email });
      if (!saved) continue;
      result.saved += 1;
      if (saved.duplicateOf) result.duplicates += 1;
      else result.queued.push(saved.id);
    }
  } catch (error) {
    record({ ok: false, errorKind: gmailErrorKind(error) });
    throw error;
  }
  record({ ok: true, saved: result.saved });
  for (const id of result.queued) void enqueue(id);
  return result;
}
