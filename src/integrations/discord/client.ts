import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, DiscordAPIError, Events, GatewayIntentBits, type SendableChannels } from "discord.js";
import type { MessageButton, Messenger, MessengerError, SendOutcome } from "../../core/messenger.ts";
import { loadEnv } from "../env.ts";

export interface DiscordOptions {
  token: string;
  channelId: string;
  // 로그인(게이트웨이 준비)과 요청 한 번의 제한 시간
  timeoutMs: number;
}

export function discordOptionsFromEnv(): DiscordOptions {
  loadEnv();
  return {
    token: (process.env.DISCORD_BOT_TOKEN ?? "").trim(),
    channelId: (process.env.DISCORD_CHANNEL_ID ?? "").trim(),
    timeoutMs: Number(process.env.DISCORD_TIMEOUT_MS) || 15_000,
  };
}

// 디스코드 메시지 한 건의 최대 글자 수
export const DISCORD_MAX_LENGTH = 2000;

// 채널 ID는 17~20자리 숫자(snowflake)다
export function hasValidDiscordConfig(options: DiscordOptions): boolean {
  return options.token !== "" && /^\d{17,20}$/.test(options.channelId);
}

// 디스코드 오류를 공통 오류 종류로 바꾼다. 원래 오류는 출력하지 않는다
// DiscordAPIError는 보낸 메시지 본문(requestBody)을 담고 있어서 그대로 로그에 남기면 소비 내역이 새어 나간다
export function classifyDiscordError(error: unknown): MessengerError {
  const e = error as { name?: string; code?: unknown; status?: number; cause?: { code?: unknown } } | null;
  if (e?.code === "TokenInvalid" || e?.code === "TokenMissing") return "auth_failed";
  if (error instanceof DiscordAPIError || typeof e?.status === "number") {
    if (e?.status === 401) return "auth_failed";
    // 10003 Unknown Channel, 50001 Missing Access(봇이 서버에 없거나 채널을 못 봄), 50013 Missing Permissions
    if (e?.code === 10003 || e?.code === 50001 || e?.status === 404) return "channel_not_found";
    if (e?.code === 50013 || e?.status === 403) return "forbidden";
    if (e?.code === 50035) return "message_too_long";
    return "unknown";
  }
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timeout";
  const code = String(e?.code ?? e?.cause?.code ?? "");
  if (/^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|UND_ERR)/.test(code)) return "network";
  if (e?.name === "TypeError" && (error as Error).message === "fetch failed") return "network";
  return "unknown";
}

// 공통 버튼 모양을 디스코드 버튼 줄로 바꾼다. 한 줄에 5개, 최대 5줄 (디스코드 제한)
export function toDiscordRows(rows: MessageButton[][]): ActionRowBuilder<ButtonBuilder>[] {
  return rows.map((row) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(row.map((b) => new ButtonBuilder().setCustomId(b.id).setLabel(b.label).setStyle(ButtonStyle.Secondary))),
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("디스코드 응답 시간 초과"), { name: "TimeoutError" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createDiscordMessenger(options: DiscordOptions): Messenger {
  let client: Client | null = null;
  let channel: SendableChannels | null = null;

  // 첫 전송 때 한 번 로그인하고 채널을 찾아 둔다
  async function connect(): Promise<SendableChannels> {
    if (channel) return channel;
    // 보내기만 하므로 Guilds 인텐트 하나면 된다. Message Content 같은 특권 인텐트는 켜지 않는다
    // 요청 재시도는 끈다. 응답만 늦고 실제로는 보내진 경우 같은 메시지가 두 번 갈 수 있다
    client = new Client({
      intents: [GatewayIntentBits.Guilds],
      allowedMentions: { parse: [] },
      rest: { timeout: options.timeoutMs, retries: 0 },
    });
    // error 리스너가 없으면 연결 오류 하나로 프로세스가 죽는다. 종류만 남긴다
    client.on(Events.Error, (error) => console.error(`디스코드 연결 오류: ${classifyDiscordError(error)}`));

    const current = client;
    const ready = new Promise<void>((resolve) => current.once(Events.ClientReady, () => resolve()));
    await withTimeout(Promise.all([current.login(options.token), ready]), options.timeoutMs);

    const fetched = await current.channels.fetch(options.channelId);
    if (!fetched?.isSendable()) throw Object.assign(new Error("메시지를 보낼 수 없는 채널"), { status: 404 });
    channel = fetched;
    return channel;
  }

  async function close(): Promise<void> {
    channel = null;
    const current = client;
    client = null;
    await current?.destroy();
  }

  async function deliver(text: string, rows: MessageButton[][] = []): Promise<SendOutcome> {
    if (!hasValidDiscordConfig(options)) return { ok: false, error: "config_missing" };
    if (text.length > DISCORD_MAX_LENGTH) return { ok: false, error: "message_too_long" };
    let sending = false;
    try {
      const target = await connect();
      sending = true;
      // @everyone 같은 멘션이 본문에 있어도 알림이 가지 않게 한다
      // 버튼이 없으면 이전과 같은 요청을 보낸다 (리포트·충전 질문은 components를 붙이지 않음)
      const sent = await target.send({ content: text, allowedMentions: { parse: [] }, ...(rows.length > 0 ? { components: toDiscordRows(rows) } : {}) });
      return { ok: true, messageId: sent.id };
    } catch (error) {
      // 연결 단계에서 실패하면 다음 전송 때 처음부터 다시 연결한다
      if (!channel) await close();
      const kind = classifyDiscordError(error);
      // send를 부르기 전의 네트워크 오류·시간 초과는 메시지가 나가지 않은 게 확실하다. 보내는 중이면 전달됐을 수 있어 그대로 둔다
      if (!sending && (kind === "network" || kind === "timeout")) return { ok: false, error: "unavailable" };
      return { ok: false, error: kind };
    }
  }

  return {
    send: (text) => deliver(text),
    // 분류 버튼 (Task 10). 버튼 클릭은 이 연결이 아니라 discord/interactions.ts가 받는다
    sendWithButtons: (text, rows) => deliver(text, rows),
    close,
  };
}
