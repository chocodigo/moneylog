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

// messageId: 메신저가 붙인 보낸 메시지 번호. 사용자가 이 메시지에 답장하면 어떤 질문에 대한 답인지 이 번호로 찾는다 (Task 9)
export type SendOutcome = { ok: true; messageId?: string } | { ok: false; error: MessengerError };

// 사용자가 보낸 메시지 (Task 9). 메신저 구현체가 이 모양으로 바꿔 넘기고, 처리 쪽은 디스코드를 모른다
export interface IncomingMessage {
  id: string;
  channelId: string;
  authorId: string;
  // 봇(자기 자신 포함)이나 웹훅이 보낸 메시지
  fromBot: boolean;
  text: string;
  // 답장(Reply)으로 보냈으면 원래 메시지 번호. 일반 메시지면 null
  replyToId: string | null;
  receivedAt: string;
}

// 메시지에 붙이는 버튼 (Task 10). id는 누르면 그대로 돌아오는 값이라 대상과 선택값을 담는다 (core/classification.ts)
export interface MessageButton {
  id: string;
  label: string;
}

// 사용자가 버튼을 누른 이벤트. 메신저 구현체가 이 모양으로 바꿔 넘긴다
export interface ButtonClick {
  // 클릭 이벤트 번호. 클릭마다 다르다
  interactionId: string;
  buttonId: string;
  userId: string;
  channelId: string;
  // 버튼이 붙어 있던 봇 메시지 번호
  messageId: string;
}

// 버튼 클릭에 대한 응답 방법. 디스코드는 3초 안에 응답해야 해서 저장 전에 defer로 "받았다"고 먼저 알린다
export interface ButtonResponder {
  // 누른 사람에게만 보이는 안내. 메시지는 그대로 둔다 (defer 전에만)
  reject(text: string): Promise<void>;
  defer(): Promise<void>;
  // 버튼이 붙은 원래 메시지를 고친다. rows가 비면 버튼을 모두 없앤다 (defer 뒤)
  update(text: string, rows: MessageButton[][]): Promise<void>;
  // 누른 사람에게만 보이는 안내 (defer 뒤)
  notice(text: string): Promise<void>;
}

export interface Messenger {
  // 실패는 throw하지 않고 결과로 돌려준다. 보내기 실패가 수집·저장을 멈추면 안 된다
  send(text: string): Promise<SendOutcome>;
  // 버튼을 붙여 보낸다. 줄(rows)마다 버튼 5개, 최대 5줄 (디스코드 제한). 버튼이 없는 메신저는 구현하지 않는다
  sendWithButtons?(text: string, rows: MessageButton[][]): Promise<SendOutcome>;
  // 연결을 닫는다. 닫지 않으면 프로세스가 끝나지 않을 수 있다
  close(): Promise<void>;
}
