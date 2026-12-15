import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {AttachmentTray,useAttachments} from '../../apps/web/src/agent-chat-attachments.tsx';
import {MicButton,OwnerText,RecordingBar,SpokenAnswer,useRecorder,VoicePanel,VoiceToggle} from '../../apps/web/src/agent-chat-voice.tsx';
import '../../apps/web/src/agent-chat.css';

// Page used by agent-chat-voice-browser.test.ts: the real voice parts of the composer and message view inside the real chat frame and stylesheet.
const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a01',run='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a02',clip='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a03';
function Harness(){
 const attach=useAttachments(),field=useRef<HTMLTextAreaElement>(null),recorder=useRecorder(file=>attach.add([file]));
 return <div className="agent-chat-frame"><div className="agent-chat"><section className="chat-main" aria-label="에이전트 대화">
  <div className="chat-timeline-wrap"><div className="chat-timeline">
   <article className="chat-message"><div className="chat-message-body">
    <OwnerText prompt={'🎤 음성 메시지 (7초): 내일 회의 일정을 알려줘'} attachments={[{id:clip,name:'voice.ogg',mimeType:'audio/ogg',bytes:4000}]}/>
    <SpokenAnswer runId={run} sessionId={session} newest finishedAt={new Date().toISOString()}/>
   </div></article>
  </div></div>
  <form className="chat-composer" onSubmit={event=>event.preventDefault()}>
   <RecordingBar recorder={recorder}/>
   <AttachmentTray attach={attach} disabled={false} returnFocus={()=>field.current?.focus()}/>
   <div className="chat-composer-box"><span/><textarea ref={field} rows={1} aria-label="지시"/><span/></div>
   <div className="chat-composer-status"><span className="chat-voice-tools"><MicButton recorder={recorder} disabled={false}/><VoiceToggle sessionId={session}/></span></div>
   <output id="ids">{attach.ids.join(',')}</output>
  </form>
  <div className="chat-settings"><VoicePanel/></div>
 </section></div></div>;
}
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient()}><Harness/></QueryClientProvider>);
