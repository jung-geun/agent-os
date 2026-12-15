import {useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {AttachmentTray,Pictures,useAttachments,useDropZone} from '../../apps/web/src/agent-chat-attachments.tsx';
import '../../apps/web/src/agent-chat.css';

// Page used by agent-chat-attachments-browser.test.ts: the real attachment parts of the composer inside the real chat frame and stylesheet.
function Harness(){
 const attach=useAttachments(),form=useRef<HTMLFormElement>(null),field=useRef<HTMLTextAreaElement>(null),drop=useDropZone(form,attach.add);
 return <div className="agent-chat-frame"><div className="agent-chat"><section className="chat-main" aria-label="에이전트 대화">
  <div className="chat-timeline-wrap"><div className="chat-timeline">
   <Pictures items={[{id:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',name:'notes.pdf',mimeType:'application/pdf',bytes:123456},{id:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a12',name:'shot.png',mimeType:'image/png',bytes:2048}]}/>
  </div></div>
  <form ref={form} className="chat-composer" onSubmit={event=>event.preventDefault()}>
   {drop}
   <AttachmentTray attach={attach} disabled={false} returnFocus={()=>field.current?.focus()}/>
   <div className="chat-composer-box"><span/><textarea ref={field} rows={1} aria-label="지시"/><span/></div>
   <output id="ids">{attach.ids.join(',')}</output><output id="busy">{String(attach.uploading)}</output>
  </form>
 </section></div></div>;
}
createRoot(document.getElementById('root')!).render(<Harness/>);
