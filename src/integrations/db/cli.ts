// pnpm db:process  대기·실패한 원본을 다시 AI로 분석한다 (자동 재시도 횟수를 넘긴 것도 포함). 충전이 나오면 사용처 질문도 보낸다
//                  서버를 끈 상태에서만 실행한다. 동시 처리 방지가 없어 서버와 같은 원본을 두 번 분석할 수 있다 (ROADMAP P2)
// pnpm db:summary  저장된 소비 요약을 본다. 본문·가맹점 없이 건수와 금액만 출력한다
// pnpm topup:ask   못 보낸 충전 사용처 질문을 디스코드로 보낸다. --resend-uncertain: 전달 여부를 모르는 질문도 다시 보낸다(중복 가능)
// pnpm classify:ask 못 보낸 카테고리 선택 버튼 요청을 보낸다. --all: 기능 이전에 저장된 미분류 결제에도 요청을 만든다
//                   버튼 클릭은 서버(pnpm start, DISCORD_BUTTONS_ENABLED=true)가 켜져 있을 때만 처리된다
// pnpm db:duplicates 메일·문자 중복 후보를 지금 규칙으로 다시 계산했을 때 바뀌는 후보와 리포트 합계 변화를 보여 준다(읽기만 함)
//                    --apply: 그대로 후보 표에 적용한다. 원본·이벤트는 건드리지 않는다. 실제 DB는 백업하고 서버를 끈 뒤에 실행한다
import type { Messenger } from "../../core/messenger.ts";
import { createDiscordMessenger, discordOptionsFromEnv } from "../discord/client.ts";
import { databasePathFromEnv, duplicateConfigFromEnv, loadEnv } from "../env.ts";
import { extractWithOllama, ollamaOptionsFromEnv } from "../ollama/client.ts";
import { createProcessor } from "../processing.ts";
import { askPendingCategoryRequests } from "../categoryButtons.ts";
import { askPendingTopUpQuestions } from "../topupQuestions.ts";
import { buildDailyReport, kstDate, type ReportCandidate } from "../../core/report.ts";
import type { DuplicateCandidate } from "../../core/duplicates.ts";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./database.ts";
import {
  applyDuplicateRecompute,
  listReplyCandidates,
  listReportCandidates,
  listReportEvents,
  planDuplicateRecompute,
  reportCandidatesAfter,
  summarize,
} from "./repository.ts";

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;

async function main(): Promise<void> {
  loadEnv();
  const command = process.argv[2];
  if (command !== "process" && command !== "summary" && command !== "ask" && command !== "classify" && command !== "duplicates") {
    throw new Error("사용법: cli.ts process | summary | ask | classify | duplicates [--apply]");
  }
  const db = openDatabase(databasePathFromEnv());
  if (command === "duplicates") {
    try {
      recomputeDuplicates(db, process.argv.includes("--apply"));
    } finally {
      db.close();
    }
    return;
  }
  // 디스코드는 연결이 열려 있으면 프로세스가 끝나지 않아 finally에서 닫는다
  const messenger: Messenger | null = command === "summary" ? null : createDiscordMessenger(discordOptionsFromEnv());
  try {
    if (command === "process") {
      const ollama = ollamaOptionsFromEnv();
      const processor = createProcessor(db, {
        extract: (source) => extractWithOllama(source, ollama),
        model: ollama.model,
        config: duplicateConfigFromEnv(),
        messenger: messenger!,
      });
      await processor.enqueueBacklog({ includeExhausted: true });
    }
    if (command === "ask") {
      const r = await askPendingTopUpQuestions(db, messenger!, { includeUncertain: process.argv.includes("--resend-uncertain") });
      console.log(`충전 질문 보냄 ${r.sent}, 실패 ${r.failed}, 전달 여부 모름 ${r.uncertain}`);
    }
    if (command === "classify") {
      const r = await askPendingCategoryRequests(db, messenger!, {
        createMissing: process.argv.includes("--all"),
        includeUncertain: process.argv.includes("--resend-uncertain"),
      });
      console.log(`분류 요청 보냄 ${r.sent}, 실패 ${r.failed}, 전달 여부 모름 ${r.uncertain}`);
    }
    const s = summarize(db);
    console.log(`원본: 처리 ${s.raw.processed}, 대기 ${s.raw.pending + s.raw.processing}, 실패 ${s.raw.failed}, 입력 중복 ${s.raw.duplicate}`);
    console.log(`확정 소비 ${s.confirmed.count}건 ${won(s.confirmed.amount)} (그중 미분류 ${s.uncategorized.count}건 ${won(s.uncategorized.amount)})`);
    for (const [category, b] of Object.entries(s.byCategory)) console.log(`  ${category} ${b.count}건 ${won(b.amount)}`);
    console.log(`미확인 ${s.unconfirmed.count}건 (AI 금액 참고 ${won(s.unconfirmed.llmAmount)}), 충전 ${s.topUps.count}건 ${won(s.topUps.amount)} (소비 합계 제외)`);
    const q = s.topUpQuestions;
    console.log(`충전 질문: 보냄 ${q.sent}, 대기 ${q.pending}, 실패 ${q.failed} (다시 보내기: pnpm topup:ask)`);
    if (q.uncertain + q.sending > 0) {
      console.log(`  전달 여부 모름 ${q.uncertain + q.sending}건: 디스코드에서 먼저 확인하고, 안 왔으면 pnpm topup:ask --resend-uncertain (중복 발송 가능)`);
    }
    console.log(`메일·문자 중복 후보: 높음 ${s.duplicateCandidates.high}, 낮음 ${s.duplicateCandidates.low} (금액 ${won(s.duplicateCandidates.amount)}, 확정 소비와 별개로 센다)`);
    console.log(`결제 시각 미확인 결제 ${s.paymentTimeUnknown}건 (승인·주문 시각 없음, 중복 후보 비교 제외)`);
    const rp = s.replyPayments;
    console.log(
      `답장 결제(충전 사용처) 결제일 확인 ${rp.dated.count}건 ${won(rp.dated.amount)}, 결제일 미확인 ${rp.undated.count}건 ${won(rp.undated.amount)} (위 확정 소비와 별개), 메일·문자 중복 의심 ${rp.duplicateCandidates}건`,
    );
    const replyCounts = Object.entries(s.replies).map(([status, count]) => `${status} ${count}`).join(", ");
    if (replyCounts) console.log(`답장 처리 상태: ${replyCounts}`);
    const cr = s.categoryRequests;
    console.log(
      `분류 버튼: 요청 보냄 ${cr.sent}, 대기 ${cr.pending}, 실패 ${cr.failed}, 전달 여부 모름 ${cr.uncertain + cr.sending} / 사용자 선택 카테고리 ${s.userChoices.category}건, 지출 구분 ${s.userChoices.scope}건`,
    );
  } finally {
    await messenger?.close();
    db.close();
  }
}

// 바뀌는 후보와, 관련 결제일의 일간·월간(1일~그날) 잠정 소비 합계 전후를 보여 준다. --apply면 적용한다
function recomputeDuplicates(db: DatabaseSync, apply: boolean): void {
  const plan = planDuplicateRecompute(db, duplicateConfigFromEnv());
  const events = new Map(listReportEvents(db, "2000-01-01", kstDate()).map((e) => [e.id, e]));
  const label = (id: number) => {
    const e = events.get(id);
    return e ? `#${id} ${e.source === "email" ? "메일" : "문자"} ${e.merchant ?? "가맹점 모름"} ${e.paidDate ?? "결제일 미확인"} ${e.paidTime ?? ""}`.trim() : `#${id}`;
  };
  const line = (c: DuplicateCandidate) =>
    `${label(c.emailEventId)} ↔ ${label(c.smsEventId)} · ${won(c.amount)} · ${c.likelihood}${c.timeGapSeconds >= 0 ? ` (${c.timeGapSeconds}초 차이)` : " (날짜만 같음)"} · 후보 가맹점 ${c.merchantNormalized}`;
  console.log(`현재 후보 ${listReportCandidates(db).length}개 → 다시 계산 ${plan.next.length}개`);
  console.log(`추가 ${plan.added.length}`);
  for (const c of plan.added) console.log(`  + ${line(c)}`);
  console.log(`삭제 ${plan.removed.length}`);
  for (const c of plan.removed) console.log(`  - ${line(c)}`);
  console.log(`변경 ${plan.changed.length}`);
  for (const { before, after } of plan.changed) console.log(`  ~ ${line(before)}\n    → ${line(after)}`);

  const touched = [...plan.added, ...plan.removed, ...plan.changed.map((x) => x.after)].flatMap((c) => [c.emailEventId, c.smsEventId]);
  const dates = [...new Set(touched.map((id) => events.get(id)?.paidDate).filter((d): d is string => !!d))].sort();
  const replyCandidates = listReplyCandidates(db);
  const reportWith = (date: string, candidates: ReportCandidate[]) =>
    buildDailyReport({ date, events: listReportEvents(db, `${date.slice(0, 7)}-01`, date), candidates, replyCandidates });
  const before = listReportCandidates(db);
  const after = reportCandidatesAfter(db, plan);
  for (const date of dates) {
    const [b, a] = [reportWith(date, before), reportWith(date, after)];
    const diff = (x: number, y: number) => `${won(x)} → ${won(y)} (${y - x >= 0 ? "+" : ""}${(y - x).toLocaleString("ko-KR")}원)`;
    console.log(`${date} 일간 잠정 소비 ${diff(b.today.provisional.amount, a.today.provisional.amount)}, 이번 달 1일~그날 ${diff(b.month.provisional.amount, a.month.provisional.amount)}`);
  }
  if (plan.added.length + plan.removed.length + plan.changed.length === 0) console.log("바뀔 후보가 없습니다.");
  else if (apply) {
    applyDuplicateRecompute(db, plan);
    console.log("적용했습니다 (후보 표만 바뀜, 원본·이벤트는 그대로).");
  } else console.log("미리보기만 했습니다. 적용하려면 DB를 백업하고 서버를 끈 뒤 --apply를 붙여 다시 실행하세요.");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
