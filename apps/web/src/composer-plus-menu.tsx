import {useEffect,useId,useLayoutEffect,useRef,useState,type KeyboardEvent,type ToggleEvent} from 'react';
import {createPortal} from 'react-dom';
import {nativeAttachmentLimits} from '@agent-os/contracts/native-agent';
import {LiveOverlay} from './voice-live.tsx';
import {useVoiceReply,type Recorder} from './agent-chat-voice.tsx';
import {opening,placeAbove} from './agent-chat-status.tsx';
import './composer-plus-menu.css';

/*
 * The "+" of the composer: one small menu for everything that adds something to a message. "사진·파일 첨부", and a 음성 section:
 * record a voice message (attached like a file), "음성으로 답하기" of this conversation (with its on/off state) and the call settings
 * (engine, microphone, speaker, voice, detection; the live voice panel). The voice call itself is the round button at the other end of the
 * input box. The menu is a popover attached to the button (left edge aligned, opening upward inside the window); while it is open the
 * button has no tooltip, so nothing is laid over the items. Enter/Space open it, ↑ ↓ Home End move, Esc closes and returns to the button.
 */

const icons={
 attach:<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M16.2 9.4l-6 6a3.8 3.8 0 0 1-5.4-5.4l6.3-6.3a2.5 2.5 0 0 1 3.6 3.6l-6.3 6.3a1.2 1.2 0 0 1-1.8-1.8l5.7-5.7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
 mic:<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><rect x="7" y="2.5" width="6" height="10" rx="3" fill="none" stroke="currentColor" strokeWidth="1.5"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>,
 speaker:<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3.5 8v4h3l4 3.5v-11L6.5 8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/><path d="M13.5 7a4 4 0 0 1 0 6M15.5 5a7 7 0 0 1 0 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>,
 sliders:<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M4 6h7M15 6h1M4 14h1M9 14h7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/><circle cx="13" cy="6" r="2" fill="none" stroke="currentColor" strokeWidth="1.5"/><circle cx="7" cy="14" r="2" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>,
};

export function ComposerPlusMenu({sessionId,liveDisabled,recorder,attachDisabled,recordDisabled,onAttach,onSession,className}:{sessionId:string|null;liveDisabled?:boolean;recorder:Recorder;/** No more attachments (a message in flight, or the limit). */attachDisabled:boolean;recordDisabled:boolean;onAttach:()=>void;onSession:(id:string)=>void;className?:string}){
 const base=useId(),menu=useRef<HTMLDivElement>(null),button=useRef<HTMLButtonElement>(null);
 const [open,setOpen]=useState(false),[settings,setSettings]=useState(false),returning=useRef(false);
 // Back to the button once the dialog is gone: focused earlier, the dialog's own pending focus could still take it and lose it.
 useLayoutEffect(()=>{if(!settings&&returning.current){returning.current=false;button.current?.focus();}},[settings]);
 const reply=useVoiceReply(sessionId),recording=recorder.state==='recording';
 const close=()=>{const panel=menu.current;if(panel?.matches(':popover-open'))panel.hidePopover();};
 const items=()=>[...menu.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')??[]];
 const onToggle=(event:ToggleEvent<HTMLElement>)=>{
  placeAbove(event,base+'plus','left');
  const now=opening(event);
  setOpen(now);
  if(now)items()[0]?.focus();
 };
 // Opening a popover does not move the focus into it by itself (the popover is not a dialog): arrows go on from the focused item.
 useEffect(()=>{if(open&&!menu.current?.contains(document.activeElement))items()[0]?.focus();},[open]);
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  const list=items(),at=list.indexOf(document.activeElement as HTMLButtonElement);
  const go=(index:number)=>{event.preventDefault();list[(index+list.length)%list.length]?.focus();};
  if(event.key==='ArrowDown')go(at+1);
  else if(event.key==='ArrowUp')go(at<0?-1:at-1);
  else if(event.key==='Home')go(0);
  else if(event.key==='End')go(-1);
 };
 return <span className={'chat-plus'+(className?' '+className:'')}>
  <button ref={button} type="button" id={base+'plus'} className="chat-composer-icon" popoverTarget={base+'menu'} aria-haspopup="menu" aria-expanded={open}
   aria-label="첨부·음성 메뉴" title={open?undefined:'첨부 · 음성 (사진·파일은 끌어다 놓거나 붙여넣어도 됩니다)'}>
   <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 4v12M4 10h12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
  </button>
  <div ref={menu} id={base+'menu'} popover="auto" className="chat-popover chat-plus-menu" role="menu" aria-label="첨부·음성" onToggle={onToggle} onKeyDown={keys}>
   <ul role="none">
    <li role="none"><button type="button" role="menuitem" aria-label="사진·파일 첨부" disabled={attachDisabled} onClick={()=>{close();onAttach();}}>
     {icons.attach}<span>사진·파일 첨부</span><small>최대 {nativeAttachmentLimits.perMessage}개</small>
    </button></li>
   </ul>
   <section aria-labelledby={base+'voice'}>
    <h3 id={base+'voice'}>음성</h3>
    <ul role="none">
     <li role="none"><button type="button" role="menuitem" aria-label="음성 메시지 녹음" data-recording={recording||undefined} disabled={recordDisabled&&!recording||recorder.state==='starting'}
      onClick={()=>{if(recording)recorder.stop();else void recorder.start();close();}}>
      {icons.mic}<span>{recording?'녹음 끝내고 첨부':'음성 메시지 녹음'}</span><small>받아쓰기해서 첨부</small>
     </button></li>
     <li role="none"><button type="button" role="menuitemcheckbox" aria-checked={reply.on} aria-label="음성으로 답하기" data-on={reply.on||undefined} disabled={!reply.available||reply.busy} onClick={()=>void reply.toggle()}>
      {icons.speaker}<span>음성으로 답하기</span><small>{reply.available?(reply.on?'켜짐':'꺼짐'):'대화 시작 후'}</small>
     </button>{reply.error&&<span className="chat-plus-error" role="status">{reply.error}</span>}</li>
     <li role="none"><button type="button" role="menuitem" aria-label="음성 대화 설정" disabled={liveDisabled} onClick={()=>{close();setSettings(true);}}>
      {icons.sliders}<span>음성 대화 설정</span><small>엔진 · 마이크 · 스피커</small>
     </button></li>
    </ul>
   </section>
  </div>
  {settings&&typeof document!=='undefined'&&createPortal(<LiveOverlay sessionId={sessionId} onSession={onSession} onClose={()=>{returning.current=true;setSettings(false);}}/>,document.body)}
 </span>;
}
