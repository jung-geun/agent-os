import {MeetAsk} from './meet-ask.tsx';
import {useEffect,useId,useRef,useState} from 'react';
import type {MeetEvent} from '@agent-os/contracts/meet-calendar';
import {meetConsentText,meetSourceLabel,type MeetLine} from '@agent-os/contracts/meet-listen';
import {MeetCapture,type MeetCaptureState} from './meet-capture.ts';

export function MeetListen({event,close,onSaved}:{event:MeetEvent;close:()=>void;onSaved?:()=>void}){
 const heading=useId(),titleRef=useRef<HTMLHeadingElement>(null);
 const saved=useRef(onSaved);saved.current=onSaved;
 const [consent,setConsent]=useState(false),[state,setState]=useState<MeetCaptureState>('ready'),[message,setMessage]=useState(''),[warning,setWarning]=useState(''),[copy,setCopy]=useState(''),[lines,setLines]=useState<MeetLine[]>([]);
 const capture=useRef<MeetCapture>(null),[session,setSession]=useState('');
 const active=state==='starting'||state==='listening';
 useEffect(()=>{
  titleRef.current?.focus();
  const next=new MeetCapture({state:(state,message)=>{setState(state);setMessage(message??'');if(state==='stopped')setConsent(false);},line:line=>setLines(previous=>[...previous.slice(-199),line]),session:setSession,warning:setWarning,saved:()=>saved.current?.()});
  capture.current=next;
  return ()=>next.dispose();
 },[]);
 return <section className="meet-card meet-listen" aria-labelledby={heading}>
  <h3 ref={titleRef} tabIndex={-1} id={heading} title={event.title}>함께 듣기 · {event.title}</h3>
  <div className="meet-listen-status">
   <p role="status">{state==='listening'?'듣는 중':state==='starting'?'공유 확인 중…':state==='stopped'?'듣기 종료':'듣기 전'}</p>
   {(active||state==='stopped')&&<div className="meet-actions">{active?<button className="danger" type="button" onClick={()=>capture.current?.stop()}>듣기 중지</button>:<button className="secondary" type="button" onClick={close}>닫기</button>}</div>}
  </div>
  {message&&<p role="alert">{message}</p>}
  {!active&&<>
   <p>Meet에는 직접 참여하세요. Chrome 또는 Edge에서 Meet 탭과 탭 오디오를 공유하세요.</p>
   <p>듣기 전에 참가자에게 음성을 글로 옮긴다고 알려 주세요.</p>
   <div className="meet-chat-notice"><p>{meetConsentText}</p><button type="button" className="secondary" onClick={()=>{if(!navigator.clipboard){setCopy('위 문장을 선택해서 복사하세요.');return;}void navigator.clipboard.writeText(meetConsentText).then(()=>setCopy('복사했습니다.'),()=>setCopy('위 문장을 선택해서 복사하세요.'));}}>채팅 문구 복사</button>{copy&&<p role="status">{copy}</p>}</div>
   <label className="meet-consent"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/>참가자에게 전사를 알렸습니다.</label>
   <div className="meet-actions"><button type="button" disabled={!consent} onClick={()=>{setLines([]);setWarning('');void capture.current?.start(event,consent);}}>함께 듣기 시작</button>{state==='ready'&&<button className="secondary" type="button" onClick={close}>닫기</button>}</div>
  </>}
  {state==='stopped'&&lines.length>0&&<p>지난 회의 전사에서 회의록을 만들 수 있습니다.</p>}
  <p className="meet-help">회의에는 말하지 않습니다. 탭 소리는 섞여 있어 사람별로 나누지 않습니다.</p>
  {state==='listening'&&session&&<MeetAsk key={session} session={session} capture={capture.current}/>}
  {warning&&<p role="status">{warning}</p>}
  {lines.length>0&&<ol className="meet-transcript" aria-label="최근 전사">{[...lines].sort((a,b)=>a.at-b.at).map(line=><li key={line.id}><strong>{meetSourceLabel[line.source]}</strong> {line.text}</li>)}</ol>}
 </section>;
}
