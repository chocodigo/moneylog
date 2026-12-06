// pnpm db:process  대기·실패한 원본을 다시 AI로 분석한다 (자동 재시도 횟수를 넘긴 것도 포함)
//                  서버를 끈 상태에서만 실행한다. 동시 처리 방지가 없어 서버와 같은 원본을 두 번 분석할 수 있다 (ROADMAP P2)
// pnpm db:summary  저장된 소비 요약을 본다. 본문·가맹점 없이 건수와 금액만 출력한다
import { databasePathFromEnv, duplicateConfigFromEnv, loadEnv } from "../env.ts";
import { extractWithOllama, ollamaOptionsFromEnv } from "../ollama/client.ts";
import { createProcessor } from "../processing.ts";
import { openDatabase } from "./database.ts";
import { summarize } from "./repository.ts";

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;

async function main(): Promise<void> {
  loadEnv();
  const command = process.argv[2];
  if (command !== "process" && command !== "summary") throw new Error("사용법: cli.ts process | summary");
  const db = openDatabase(databasePathFromEnv());
  try {
    if (command === "process") {
      const ollama = ollamaOptionsFromEnv();
      const processor = createProcessor(db, { extract: (source) => extractWithOllama(source, ollama), model: ollama.model, config: duplicateConfigFromEnv() });
      await processor.enqueueBacklog({ includeExhausted: true });
    }
    const s = summarize(db);
    console.log(`원본: 처리 ${s.raw.processed}, 대기 ${s.raw.pending + s.raw.processing}, 실패 ${s.raw.failed}, 입력 중복 ${s.raw.duplicate}`);
    console.log(`확정 소비 ${s.confirmed.count}건 ${won(s.confirmed.amount)} (그중 미분류 ${s.uncategorized.count}건 ${won(s.uncategorized.amount)})`);
    for (const [category, b] of Object.entries(s.byCategory)) console.log(`  ${category} ${b.count}건 ${won(b.amount)}`);
    console.log(`미확인 ${s.unconfirmed.count}건 (AI 금액 참고 ${won(s.unconfirmed.llmAmount)}), 충전 ${s.topUps.count}건 ${won(s.topUps.amount)}`);
    console.log(`메일·문자 중복 후보: 높음 ${s.duplicateCandidates.high}, 낮음 ${s.duplicateCandidates.low} (금액 ${won(s.duplicateCandidates.amount)}, 확정 소비와 별개로 센다)`);
    console.log(`결제 시각 미확인 결제 ${s.paymentTimeUnknown}건 (승인·주문 시각 없음, 중복 후보 비교 제외)`);
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
