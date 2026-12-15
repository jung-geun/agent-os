import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {LiveVoiceButton} from '../../apps/web/src/voice-live.tsx';
import '../../apps/web/src/agent-chat.css';
import '../../apps/web/src/agent-chat-voice.css';

// Page used by voice-live-browser.test.ts: the real "라이브" button of the composer and its overlay inside the chat frame and stylesheets.
function Harness(){
 const [session,setSession]=useState<string|null>(null);
 return <div className="agent-chat-frame"><div className="agent-chat"><section className="chat-main" aria-label="에이전트 대화">
  <form className="chat-composer" onSubmit={event=>event.preventDefault()}>
   <div className="chat-composer-box"><span/><textarea rows={1} aria-label="지시"/><span/></div>
   <div className="chat-composer-status"><span className="chat-voice-tools"><LiveVoiceButton sessionId={session} onSession={setSession}/></span></div>
   <output id="session">{session??''}</output>
  </form>
 </section></div></div>;
}
createRoot(document.getElementById('root')!).render(<Harness/>);
