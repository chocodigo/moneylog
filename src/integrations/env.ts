import { chmod, readFile, writeFile } from "node:fs/promises";
import { DEFAULT_DUPLICATE_CONFIG, type DuplicateConfig } from "../core/duplicates.ts";
import { DEFAULT_DATABASE_PATH } from "./db/database.ts";

const ENV_PATH = ".env";

export function loadEnv(): void {
  try {
    process.loadEnvFile(ENV_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// .env의 값을 바꾸거나 추가한다. 다른 줄은 그대로 두고, 비밀값이 있으므로 권한은 600으로 맞춘다
export async function setEnvValues(values: Record<string, string>): Promise<void> {
  let env: string;
  try {
    env = await readFile(ENV_PATH, "utf8");
  } catch {
    env = await readFile(".env.example", "utf8");
  }
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`^${key}=.*$`, "m");
    const line = `${key}=${value}`;
    env = pattern.test(env) ? env.replace(pattern, line) : `${env.trimEnd()}\n${line}\n`;
  }
  await writeFile(ENV_PATH, env, { mode: 0o600 });
  await chmod(ENV_PATH, 0o600);
}

// DB 위치. 실제 원본이 들어가므로 기본값은 Git 제외 폴더다
export function databasePathFromEnv(): string {
  return process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH;
}

// 중복 판정 시간 기준(분). 없으면 core의 기본값(5/60/10)을 쓴다
export function duplicateConfigFromEnv(defaults: DuplicateConfig = DEFAULT_DUPLICATE_CONFIG): DuplicateConfig {
  const read = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    highMinutes: read("DUPLICATE_HIGH_MINUTES", defaults.highMinutes),
    lowMinutes: read("DUPLICATE_LOW_MINUTES", defaults.lowMinutes),
    smsInputMinutes: read("SMS_INPUT_DUPLICATE_MINUTES", defaults.smsInputMinutes),
  };
}
