import { startSmsServer } from "./integrations/sms/server.ts";

startSmsServer().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
