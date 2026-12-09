import { Client, Events, GatewayIntentBits, type Message } from "discord.js";
import type { IncomingMessage } from "../../core/messenger.ts";
import { loadEnv } from "../env.ts";
import { classifyDiscordError, hasValidDiscordConfig, type DiscordOptions } from "./client.ts";

// 사용자 답장 수신 설정 (Task 9). 기본 꺼짐. 켜려면 Developer Portal에서 Message Content 인텐트를 켜야 한다
export interface ReplyReceiverConfig {
  enabled: boolean;
  // 답장을 처리할 디스코드 사용자 ID. 비어 있으면 아무 답장도 처리하지 않는다
  allowedUserIds: Set<string>;
  // 충전 답장이 아닌 메시지를 소비 조회로 처리 (Task 16). 기본 꺼짐. 답장 수신이 켜져 있어야 동작한다
  queryEnabled: boolean;
}

export function replyReceiverConfigFromEnv(): ReplyReceiverConfig {
  loadEnv();
  return {
    enabled: process.env.DISCORD_REPLY_ENABLED === "true",
    queryEnabled: process.env.DISCORD_QUERY_ENABLED === "true",
    allowedUserIds: new Set(
      (process.env.DISCORD_ALLOWED_USER_IDS ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter((id) => /^\d{17,20}$/.test(id)),
    ),
  };
}

export function toIncomingMessage(message: Message): IncomingMessage {
  return {
    id: message.id,
    channelId: message.channelId,
    authorId: message.author.id,
    fromBot: message.author.bot || message.webhookId !== null,
    text: message.content,
    replyToId: message.reference?.messageId ?? null,
    receivedAt: message.createdAt.toISOString(),
  };
}

export interface Receiver {
  start(): Promise<void>;
  close(): Promise<void>;
}

// 보내는 클라이언트(client.ts)와 따로 접속한다. 메시지 읽기에는 특권 인텐트(Message Content)가 필요한데,
// 포털에서 꺼져 있으면 로그인 자체가 거절된다. 같은 클라이언트에 넣으면 22시 리포트·충전 질문 발송까지 막힌다
export function createDiscordReceiver(options: DiscordOptions, onMessage: (message: IncomingMessage) => void): Receiver {
  let client: Client | null = null;
  return {
    async start() {
      if (!hasValidDiscordConfig(options)) throw new Error("config_missing");
      const current = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
      client = current;
      current.on(Events.Error, (error) => console.error(`디스코드 수신 오류: ${classifyDiscordError(error)}`));
      // 설정한 채널만 넘긴다. 사용자·봇 확인은 처리 쪽(isAcceptedMessage)에서 한 번 더 한다
      current.on(Events.MessageCreate, (message) => {
        if (message.channelId === options.channelId) onMessage(toIncomingMessage(message));
      });
      const ready = new Promise<void>((resolve) => current.once(Events.ClientReady, () => resolve()));
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), options.timeoutMs);
      });
      try {
        await Promise.race([Promise.all([current.login(options.token), ready]), timeout]);
      } catch (error) {
        await current.destroy();
        client = null;
        // 포털에서 Message Content가 꺼져 있으면 게이트웨이가 4014로 닫고 @discordjs/ws가 이 문구의 Error를 낸다 (코드 없음)
        const disallowed = (error as Error).message === "Used disallowed intents" || (error as { code?: unknown }).code === "DisallowedIntents";
        throw new Error(disallowed ? "disallowed_intents" : classifyDiscordError(error));
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      const current = client;
      client = null;
      await current?.destroy();
    },
  };
}
