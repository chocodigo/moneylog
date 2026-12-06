import { z } from "zod";

// 아이폰 단축어가 보내는 요청 본문. 발신자는 단축어 설정에 따라 빈 값일 수 있다.
// 원본 보존을 위해 text는 다듬지 않고 그대로 저장한다 (빈 문자열만 거부)
export const smsInputSchema = z.object({
  text: z
    .string()
    .max(5000)
    .refine((text) => text.trim().length > 0, "빈 문자"),
  sender: z.string().max(100).optional(),
});

export type SmsInput = z.infer<typeof smsInputSchema>;

// receivedAt은 서버가 받은 시각(수신 시각)이다. 승인 시각은 본문에서 따로 뽑는다 (Task 4)
export interface SmsRecord {
  id: string;
  receivedAt: string;
  sender: string | null;
  text: string;
}

// 32바이트 이상의 랜덤 값인지 길이로 확인한다: hex면 64자, base64url이면 43자 이상
export function isStrongToken(token: string): boolean {
  if (/^[0-9a-f]+$/i.test(token)) return token.length >= 64;
  return /^[A-Za-z0-9_-]{43,}$/.test(token);
}
