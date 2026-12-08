import { Client, Events, GatewayIntentBits, MessageFlags, type ButtonInteraction } from "discord.js";
import { isMoneyLogButton } from "../../core/classification.ts";
import type { ButtonClick, ButtonResponder } from "../../core/messenger.ts";
import { loadEnv } from "../env.ts";
import { classifyDiscordError, hasValidDiscordConfig, toDiscordRows, type DiscordOptions } from "./client.ts";
import type { Receiver } from "./receiver.ts";

// 분류 버튼 클릭 수신 설정 (Task 10). 기본 꺼짐. 켜면 미분류 결제에 버튼 메시지를 보내고 클릭을 받는다
export function buttonsEnabledFromEnv(): boolean {
  loadEnv();
  return process.env.DISCORD_BUTTONS_ENABLED === "true";
}

export function toButtonClick(interaction: ButtonInteraction): ButtonClick {
  return {
    interactionId: interaction.id,
    buttonId: interaction.customId,
    userId: interaction.user.id,
    channelId: interaction.channelId,
    messageId: interaction.message.id,
  };
}

export function toButtonResponder(interaction: ButtonInteraction): ButtonResponder {
  return {
    reject: async (text) => void (await interaction.reply({ content: text, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })),
    // 원래 메시지를 고칠 것이라 deferUpdate. 3초 안에 부르면 그 뒤 15분 동안 고칠 수 있다
    defer: async () => void (await interaction.deferUpdate()),
    update: async (text, rows) => void (await interaction.editReply({ content: text, components: toDiscordRows(rows), allowedMentions: { parse: [] } })),
    notice: async (text) => void (await interaction.followUp({ content: text, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })),
  };
}

// 버튼 클릭(Interaction)만 받는 연결. 보내는 연결(client.ts)·답장 수신(receiver.ts)과 따로 접속한다
// 버튼 클릭은 특권 인텐트 없이 Guilds만으로 온다. 답장 수신이 Message Content 문제로 꺼져 있어도 버튼은 동작한다
export function createDiscordButtonReceiver(
  options: DiscordOptions,
  onClick: (click: ButtonClick, respond: ButtonResponder) => Promise<void>,
): Receiver {
  let client: Client | null = null;
  return {
    async start() {
      if (!hasValidDiscordConfig(options)) throw new Error("config_missing");
      const current = new Client({ intents: [GatewayIntentBits.Guilds] });
      client = current;
      current.on(Events.Error, (error) => console.error(`디스코드 버튼 수신 오류: ${classifyDiscordError(error)}`));
      current.on(Events.InteractionCreate, (interaction) => {
        if (!interaction.isButton() || !isMoneyLogButton(interaction.customId)) return;
        // 응답 실패(3초 초과, 메시지 삭제 등)가 서버를 멈추지 않게 한다. 디스코드 원래 오류는 남기지 않는다
        onClick(toButtonClick(interaction), toButtonResponder(interaction)).catch((error: unknown) =>
          console.error(`분류 버튼 응답 오류: ${classifyDiscordError(error)}`),
        );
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
        throw new Error(classifyDiscordError(error));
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
