import { test } from "node:test";
import assert from "node:assert/strict";
import { DiscordAPIError } from "discord.js";
import {
  DISCORD_MAX_LENGTH,
  classifyDiscordError,
  createDiscordMessenger,
  hasValidDiscordConfig,
  type DiscordOptions,
} from "../src/integrations/discord/client.ts";

// 네트워크 없이 확인한다. 실제 전송은 pnpm discord:send
const FAKE_TOKEN = "fake.token.value-not-real";
const options: DiscordOptions = { token: FAKE_TOKEN, channelId: "123456789012345678", timeoutMs: 1000 };

function apiError(code: number, status: number): DiscordAPIError {
  return new DiscordAPIError({ code, message: "x" }, code, status, "POST", "https://discord.com/api/v10/channels/1/messages", {
    body: { content: "쿠팡 12,000원" },
  });
}

test("설정 검사: 토큰이 없거나 채널 ID가 숫자 17~20자리가 아니면 거절", () => {
  assert.equal(hasValidDiscordConfig(options), true);
  assert.equal(hasValidDiscordConfig({ ...options, token: "" }), false);
  assert.equal(hasValidDiscordConfig({ ...options, channelId: "" }), false);
  assert.equal(hasValidDiscordConfig({ ...options, channelId: "general" }), false);
  assert.equal(hasValidDiscordConfig({ ...options, channelId: "1234" }), false);
});

test("설정이 없으면 연결 시도 없이 config_missing", async () => {
  const messenger = createDiscordMessenger({ ...options, token: "" });
  assert.deepEqual(await messenger.send("안녕"), { ok: false, error: "config_missing" });
  await messenger.close();
});

test("2000자를 넘으면 연결 시도 없이 message_too_long", async () => {
  const messenger = createDiscordMessenger(options);
  assert.deepEqual(await messenger.send("가".repeat(DISCORD_MAX_LENGTH + 1)), { ok: false, error: "message_too_long" });
  await messenger.close();
});

test("디스코드 오류를 공통 오류 종류로 바꾼다", () => {
  assert.equal(classifyDiscordError(Object.assign(new Error("An invalid token was provided."), { code: "TokenInvalid" })), "auth_failed");
  assert.equal(classifyDiscordError(apiError(0, 401)), "auth_failed");
  assert.equal(classifyDiscordError(apiError(10003, 404)), "channel_not_found");
  assert.equal(classifyDiscordError(apiError(50001, 403)), "channel_not_found");
  assert.equal(classifyDiscordError(apiError(50013, 403)), "forbidden");
  assert.equal(classifyDiscordError(apiError(50035, 400)), "message_too_long");
  assert.equal(classifyDiscordError(Object.assign(new Error("t"), { name: "TimeoutError" })), "timeout");
  assert.equal(classifyDiscordError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })), "network");
  assert.equal(classifyDiscordError(new Error("other")), "unknown");
});

test("오류 결과에는 토큰과 메시지 본문이 들어가지 않는다", () => {
  const error = Object.assign(new Error(`bad ${FAKE_TOKEN}`), { code: "TokenInvalid" });
  for (const result of [classifyDiscordError(error), classifyDiscordError(apiError(50013, 403))]) {
    assert.ok(!result.includes(FAKE_TOKEN));
    assert.ok(!result.includes("쿠팡"));
  }
});
