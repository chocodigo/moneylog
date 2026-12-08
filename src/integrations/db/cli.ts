// pnpm db:process  대기·실패한 원본을 다시 AI로 분석한다 (자동 재시도 횟수를 넘긴 것도 포함). 충전이 나오면 사용처 질문도 보낸다
//                  서버를 끈 상태에서만 실행한다. 동시 처리 방지가 없어 서버와 같은 원본을 두 번 분석할 수 있다 (ROADMAP P2)
// pnpm db:summary  저장된 소비 요약을 본다. 본문·가맹점 없이 건수와 금액만 출력한다
// pnpm topup:ask   못 보낸 충전 사용처 질문을 디스코드로 보낸다. --resend-uncertain: 전달 여부를 모르는 질문도 다시 보낸다(중복 가능)
// pnpm classify:ask 못 보낸 카테고리 선택 버튼 요청을 보낸다. --all: 기능 이전에 저장된 미분류 결제에도 요청을 만든다
//                   버튼 클릭은 서버(pnpm start, DISCORD_BUTTONS_ENABLED=true)가 켜져 있을 때만 처리된다
import type { Messenger } from "../../core/messenger.ts";
import { createDiscordMessenger, discordOptionsFromEnv } from "../discord/client.ts";
import { databasePathFromEnv, duplicateConfigFromEnv, loadEnv } from "../env.ts";
import { extractWithOllama, ollamaOptionsFromEnv } from "../ollama/client.ts";
import { createProcessor } from "../processing.ts";
import { askPendingCategoryRequests } from "../categoryButtons.ts";
import { askPendingTopUpQuestions } from "../topupQuestions.ts";
import { openDatabase } from "./database.ts";
import { summarize } from "./repository.ts";

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;

async function main(): Promise<void> {
  loadEnv();
  const command = process.argv[2];
  if (command !== "process" && command !== "summary" && command !== "ask" && command !== "classify") throw new Error("사용법: cli.ts process | summary | ask | classify");
  const db = openDatabase(databasePathFromEnv());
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

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
