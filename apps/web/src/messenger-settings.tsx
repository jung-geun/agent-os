import {DiscordPanel} from './agent-chat-settings.tsx';
import {TelegramPanel} from './agent-chat-channels.tsx';
import './agent-chat.css';
import './messenger-settings.css';

/**
 * Discord, Telegram and Slack (bot tokens, allowed users and managers, allowed server channels and forums, pairing requests): the
 * same cards in 설정 › 메신저 연결 and in the agent chat's settings panel (`inChat`, opened by its "설정 · 메신저 연결" button).
 * They are AgentOS-wide connections, not settings of one chat; each card is one component (agent-chat-settings.tsx,
 * agent-chat-channels.tsx, slack-settings.tsx), so both places show and save the same thing.
 */
export function MessengerSettings({inChat=false}:{inChat?:boolean}={}){
 return <section className={inChat?'messenger-settings messenger-settings-chat':'chat-settings messenger-settings'} aria-label="메신저 연결">
  {inChat
   ?<p className="chat-muted chat-side-note">메신저 연결은 AgentOS 전체 설정입니다(설정 › 메신저 연결과 같은 화면).</p>
   :<p className="muted">에이전트에게 말을 걸 수 있는 메신저 봇입니다. 봇 토큰은 저장된 뒤 다시 보이지 않고, 허용한 사용자와 채널의 메시지에만 답합니다. 에이전트 채팅의 "설정 · 메신저 연결"에도 같은 화면이 있습니다.</p>}
  <DiscordPanel/>
  <TelegramPanel/>
 </section>;
}
