// 메신저 공통 인터페이스. 리포트·질문을 보내는 쪽은 이 타입만 알고, 디스코드·카카오톡은 모른다
// 채널 ID 같은 메신저별 설정은 각 구현체(src/integrations/<메신저>/)가 만들 때 받는다

export type MessengerError =
  | "config_missing" // 토큰·채널 설정이 없거나 형식이 틀림 (연결 시도 전)
  | "auth_failed" // 메신저가 토큰을 거절함
  | "channel_not_found" // 보낼 대화방이 없거나 봇이 볼 수 없음
  | "forbidden" // 대화방은 보이지만 보낼 권한이 없음
  | "message_too_long"
  // 메시지를 보내기 전 연결 단계(로그인·대화방 조회)에서 네트워크 오류나 시간 초과. 보내지 않은 게 확실하고 일시적이다
  | "unavailable"
  | "timeout"
  | "network"
  | "unknown";

export type SendOutcome = { ok: true } | { ok: false; error: MessengerError };

export interface Messenger {
  // 실패는 throw하지 않고 결과로 돌려준다. 보내기 실패가 수집·저장을 멈추면 안 된다
  send(text: string): Promise<SendOutcome>;
  // 연결을 닫는다. 닫지 않으면 프로세스가 끝나지 않을 수 있다
  close(): Promise<void>;
}
