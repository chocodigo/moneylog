// 서버 안에서 도는 자동 실행 (Task 11). 문자 수신 서버와 같은 프로세스·같은 DB·같은 분석 대기열을 쓴다
// node-cron은 프로세스가 살아 있는 동안만 돈다. 맥북이 꺼지거나 잠자는 동안 놓친 실행은 나중에 몰아서 하지 않는다
import cron, { type ScheduledTask } from "node-cron";

export const SCHEDULER_TIMEZONE = "Asia/Seoul";

export interface SchedulerConfig {
  enabled: boolean;
  // 비워 두면 그 작업만 끈다. 6칸(초 포함)도 되므로 테스트 때는 "*/20 * * * * *"처럼 짧게 줄 수 있다
  gmailSyncCron: string | null;
  dailyReportCron: string | null;
}

export const DEFAULT_GMAIL_SYNC_CRON = "*/5 * * * *"; // 5분마다 (0, 5, 10, ...분)
export const DEFAULT_DAILY_REPORT_CRON = "0 22 * * *"; // 매일 22:00 (Asia/Seoul)
// 리포트 재시도 확인. 재시도 간격(5분)은 DB의 next_retry_at이 정하고, 이 작업은 1분마다 때가 됐는지만 본다
export const REPORT_RETRY_CRON = "* * * * *";

export function schedulerConfigFromEnv(): SchedulerConfig {
  const read = (name: string, fallback: string): string | null => {
    const value = process.env[name];
    if (value === undefined) return fallback;
    if (!value.trim()) return null;
    if (!cron.validate(value.trim())) throw new Error(`${name}의 cron 표현식이 올바르지 않습니다: ${value}`);
    return value.trim();
  };
  return {
    // 켜야만 돈다. 테스트나 수동 명령 중에 실제 채널로 리포트가 나가지 않게 기본은 꺼짐
    enabled: process.env.SCHEDULER_ENABLED === "true",
    gmailSyncCron: read("GMAIL_SYNC_CRON", DEFAULT_GMAIL_SYNC_CRON),
    dailyReportCron: read("DAILY_REPORT_CRON", DEFAULT_DAILY_REPORT_CRON),
  };
}

export type JobRun = "done" | "skipped" | "failed";

// 비동기 작업 하나를 감싼다
// - 이전 실행이 아직 안 끝났으면 이번 실행은 건너뛴다 (Gmail 조회 + AI 분석이 5분을 넘길 수 있다)
// - 오류는 로그(오류 종류만)로 남기고 삼킨다. 작업 하나가 실패해도 서버와 다른 작업은 계속 돈다
export function guardJob(name: string, run: () => Promise<void>, log: (line: string) => void = console.log): () => Promise<JobRun> {
  let running = false;
  return async () => {
    if (running) {
      log(`[자동] ${name} 건너뜀: 이전 실행이 아직 진행 중`);
      return "skipped";
    }
    running = true;
    try {
      await run();
      return "done";
    } catch (error) {
      log(`[자동] ${name} 실패: ${(error as Error)?.name ?? "unknown"}`);
      return "failed";
    } finally {
      running = false;
    }
  };
}

export interface Job {
  name: string;
  cron: string;
  run: () => Promise<void>;
}

export interface Scheduler {
  // 앞으로의 실행만 멈춘다. 이미 돌고 있는 실행은 끝까지 간다
  stop(): Promise<void>;
}

export function startScheduler(jobs: Job[], log: (line: string) => void = console.log): Scheduler {
  const tasks: ScheduledTask[] = jobs.map((job) => {
    const guarded = guardJob(job.name, job.run, log);
    const task = cron.schedule(job.cron, () => guarded(), { name: job.name, timezone: SCHEDULER_TIMEZONE });
    const next = task.getNextRun()?.toLocaleString("sv-SE", { timeZone: SCHEDULER_TIMEZONE }) ?? "없음";
    log(`[자동] ${job.name}: "${job.cron}" (${SCHEDULER_TIMEZONE}), 다음 실행 ${next}`);
    return task;
  });
  return {
    async stop() {
      for (const task of tasks) await task.stop();
    },
  };
}
