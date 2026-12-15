import {DiscordPanel} from './agent-chat-settings.tsx';
import {TelegramPanel} from './agent-chat-channels.tsx';
import './agent-chat.css';
import './messenger-settings.css';

/**
 * 제어판 › 메신저 연결: Discord, Telegram and Slack (bot tokens, allowed users and managers, allowed server channels and forums,
 * pairing requests). They used to sit in the agent chat's side panel; they are AgentOS-wide connections, not settings of one chat,
 * so they live here now. Each card is the same component as before (agent-chat-settings.tsx, agent-chat-channels.tsx, slack-settings.tsx).
 */
export function MessengerSettings(){
 return <section className="chat-settings messenger-settings" aria-label="메신저 연결">
  <p className="muted">에이전트에게 말을 걸 수 있는 메신저 봇입니다. 봇 토큰은 저장된 뒤 다시 보이지 않고, 허용한 사용자와 채널의 메시지에만 답합니다. 대화 화면의 설정에는 대화별 설정만 남았습니다.</p>
  <DiscordPanel/>
  <TelegramPanel/>
 </section>;
}
