import {DiscordPanel} from './agent-chat-settings.tsx';
import {TelegramPanel} from './agent-chat-channels.tsx';
import {GoogleChatPanel} from './google-chat-settings.tsx';
import './agent-chat.css';
import './messenger-settings.css';

/**
 * Discord, Telegram, Slack and Google Chat (bot tokens, allowed users and managers, allowed server channels and forums, pairing requests):
 * 설정 › 메신저 연결 only. They are AgentOS-wide connections, not settings of one chat, so the agent chat no longer shows them
 * (owner, 2026-12-19: the chat only chats and shows history; its "설정 ↗" button opens 설정). Each card is one component
 * (agent-chat-settings.tsx, agent-chat-channels.tsx, slack-settings.tsx, google-chat-settings.tsx).
 */
export function MessengerSettings(){
 return <section className="chat-settings messenger-settings" aria-label="메신저 연결">
  <p className="muted">에이전트에게 말을 걸 수 있는 메신저 봇입니다. 봇 토큰은 저장된 뒤 다시 보이지 않고, 허용한 사용자와 채널의 메시지에만 답합니다.</p>
  <DiscordPanel/>
  <TelegramPanel/>
  <GoogleChatPanel/>
 </section>;
}
