import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseEmail, type EmailMessage } from "../core/email.ts";

// Gmail 연동이 안 될 때 익명화 샘플(.eml)을 Gmail과 같은 모양으로 읽는다
export async function loadSampleEmails(dir: string): Promise<{ file: string; email: EmailMessage }[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith(".eml")).sort();
  return Promise.all(
    files.map(async (file) => ({ file, email: await parseEmail(await readFile(path.join(dir, file))) })),
  );
}
