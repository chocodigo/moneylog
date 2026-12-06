import { chmod, readFile, writeFile } from "node:fs/promises";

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
