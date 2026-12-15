import {useEffect,useId,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {taskSignalNames,type TaskEvent,type TaskLaunch,type TaskProcess} from '@agent-os/contracts/task-manager';
import {api,ApiError} from './api.ts';
import {MacButton} from './mac-app/index.ts';
import {formatTime,parseArgumentLines} from './task-manager-model.ts';

/** A modal <dialog> that returns focus to where it was opened from. */
function Modal({title,description,busy,onClose,children,className}:{title:string;description?:ReactNode;busy?:boolean;onClose:()=>void;children:ReactNode;className?:string}){
 const dialog=useRef<HTMLDialogElement>(null),id=useId();
 useEffect(()=>{
  const previous=document.activeElement,element=dialog.current;
  if(element&&!element.open)element.showModal();
  return()=>{if(element?.open)element.close();if(previous instanceof HTMLElement&&previous.isConnected)previous.focus();};
 },[]);
 return <dialog ref={dialog} className={'tm-dialog'+(className?' '+className:'')} aria-labelledby={id+'-title'} aria-describedby={description?id+'-description':undefined} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
  <h2 id={id+'-title'}>{title}</h2>
  {description&&<div id={id+'-description'} className="tm-dialog-description">{description}</div>}
  {children}
 </dialog>;
}

const signalHelp:Record<string,string>={
 SIGTERM:'정상 종료를 요청합니다. 프로세스가 정리 후 끝낼 수 있습니다.',SIGINT:'Ctrl+C와 같은 중단 요청입니다.',SIGHUP:'연결 끊김·설정 다시 읽기 요청입니다(프로그램마다 다름).',
 SIGKILL:'즉시 강제 종료합니다. 저장하지 않은 데이터가 사라질 수 있습니다.',SIGSTOP:'프로세스를 일시정지합니다(SIGCONT로 재개).',SIGCONT:'일시정지된 프로세스를 다시 실행합니다.',
 SIGQUIT:'종료하고 코어 덤프를 남길 수 있습니다.',SIGUSR1:'프로그램이 정의한 사용자 신호 1입니다.',SIGUSR2:'프로그램이 정의한 사용자 신호 2입니다.',SIGTSTP:'터미널 일시정지(Ctrl+Z)와 같습니다.',
};
export function SignalDialog({process,onClose,onDone}:{process:TaskProcess;onClose:()=>void;onDone:(message:string)=>void}){
 const id=useId();
 const [mode,setMode]=useState<'name'|'number'>('name'),[name,setName]=useState<string>('SIGTERM'),[number,setNumber]=useState('15');
 const [acknowledged,setAcknowledged]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [needsAck,setNeedsAck]=useState(process.protection.level==='warn');
 const denied=process.protection.level==='deny';
 const signal=mode==='name'?name:Number(number),label=mode==='name'?name:'신호 '+number;
 const numberValid=mode==='name'||/^\d{1,2}$/.test(number)&&Number(number)>=1&&Number(number)<=64;
 async function submit(event:FormEvent){
  event.preventDefault();
  if(busy||denied||!numberValid||(needsAck&&!acknowledged))return;
  setBusy(true);setError('');
  try{
   const result=await api<{signal:string}>('/api/system/task-manager/processes/'+process.pid+'/signal',{signal,startIdentity:process.startIdentity,...(needsAck?{acknowledgeRisk:true}:{})});
   onDone(`${result.signal}을(를) ${process.name} (PID ${process.pid})에 보냈습니다.`);
  }catch(reason){
   if(reason instanceof ApiError&&reason.code==='risk_acknowledgement_required'){setNeedsAck(true);setError('이 프로세스는 주의가 필요합니다. 내용을 확인하고 체크한 뒤 다시 보내세요.');}
   else setError(reason instanceof Error?reason.message:'신호를 보내지 못했습니다.');
  }finally{setBusy(false);}
 }
 const danger=mode==='name'?name==='SIGKILL'||name==='SIGSTOP':true;
 return <Modal title="신호 보내기" busy={busy} onClose={onClose} description={<p><strong>{process.name}</strong> · PID {process.pid} · {process.user??'사용자 알 수 없음'}</p>}>
  <form onSubmit={submit} className="tm-form">
   {process.protection.reasons.length>0&&<div className={'tm-protection'} data-level={process.protection.level} role={denied?'alert':'note'}>
    <strong>{denied?'보호된 프로세스 — 보낼 수 없습니다':'주의가 필요한 프로세스'}</strong>
    <ul>{process.protection.reasons.map(reason=><li key={reason}>{reason}</li>)}</ul>
   </div>}
   <fieldset className="tm-signal-mode" disabled={busy||denied}>
    <legend>보낼 신호</legend>
    <label><input type="radio" name={id+'-mode'} checked={mode==='name'} onChange={()=>setMode('name')}/> 목록에서 선택</label>
    <label><input type="radio" name={id+'-mode'} checked={mode==='number'} onChange={()=>setMode('number')}/> 번호 직접 입력</label>
   </fieldset>
   {mode==='name'?<label className="tm-field" htmlFor={id+'-signal'}><span>신호</span>
    <select id={id+'-signal'} value={name} onChange={event=>setName(event.target.value)} disabled={busy||denied}>{taskSignalNames.map(item=><option key={item} value={item}>{item}</option>)}</select>
    <small>{signalHelp[name]}</small></label>
   :<label className="tm-field" htmlFor={id+'-number'}><span>신호 번호 (1–64)</span><input id={id+'-number'} inputMode="numeric" value={number} onChange={event=>setNumber(event.target.value.replace(/\D/g,'').slice(0,2))} disabled={busy||denied} aria-invalid={!numberValid}/><small>운영체제마다 번호가 다릅니다(macOS SIGCONT 19, Linux 18). 모르면 목록에서 고르세요.</small></label>}
   {needsAck&&!denied&&<label className="tm-check"><input type="checkbox" checked={acknowledged} onChange={event=>setAcknowledged(event.target.checked)} disabled={busy}/> 위 내용을 이해했고 이 프로세스에 신호를 보냅니다.</label>}
   {error&&<p className="tm-error" role="alert">{error}</p>}
   <small className="tm-help">보내기 직전에 서버가 같은 프로세스인지(시작 시각) 다시 확인하고, 결과는 작업 기록에 남습니다.</small>
   <div className="tm-dialog-actions">
    <MacButton role="secondary" onClick={onClose} disabled={busy}>취소</MacButton>
    <MacButton type="submit" role={danger?'destructive':'primary'} disabled={busy||denied||!numberValid||(needsAck&&!acknowledged)}>{busy?'보내는 중…':label+' 보내기'}</MacButton>
   </div>
  </form>
 </Modal>;
}

export function LaunchDialog({onClose,onSelectPid}:{onClose:()=>void;onSelectPid:(pid:number)=>void}){
 const id=useId();
 const [command,setCommand]=useState(''),[args,setArgs]=useState(''),[cwd,setCwd]=useState(''),[shell,setShell]=useState(false);
 const [step,setStep]=useState<'form'|'confirm'>('form'),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const launches=useQuery({queryKey:['task-manager','launches'],queryFn:()=>api<{items:TaskLaunch[]}>('/api/system/task-manager/launches'),refetchInterval:2000,refetchOnWindowFocus:false});
 const argv=parseArgumentLines(args);
 async function run(){
  setBusy(true);setError('');
  try{
   await api<TaskLaunch>('/api/system/task-manager/launch',{command,args:argv,...(cwd.trim()?{cwd:cwd.trim()}:{}),shell});
   setStep('form');await launches.refetch();
  }catch(reason){setError(reason instanceof Error?reason.message:'실행하지 못했습니다.');}
  finally{setBusy(false);}
 }
 return <Modal title="프로세스 실행" busy={busy} onClose={onClose} className="tm-launch" description={<p>이 컴퓨터에서 소유자 권한으로 프로그램을 실행합니다. 기본은 셸 없이 명령과 인자를 그대로 넘깁니다(argv). 환경 변수는 PATH·HOME 등 최소한만 전달합니다.</p>}>
  {step==='form'?<form className="tm-form" onSubmit={event=>{event.preventDefault();if(command.trim())setStep('confirm');}}>
   <label className="tm-field" htmlFor={id+'-command'}><span>{shell?'셸 명령':'명령(실행 파일)'}</span><input id={id+'-command'} value={command} onChange={event=>setCommand(event.target.value)} placeholder={shell?'예: ls -la | head':'예: /usr/bin/top 또는 python3'} autoComplete="off" spellCheck={false} required/></label>
   <label className="tm-field" htmlFor={id+'-args'}><span>인자 (한 줄에 하나)</span><textarea id={id+'-args'} rows={3} value={args} onChange={event=>setArgs(event.target.value)} placeholder={shell?'$1, $2 … 로 전달':'-l\n/tmp'} spellCheck={false}/></label>
   <label className="tm-field" htmlFor={id+'-cwd'}><span>작업 폴더 (절대 경로, 비우면 홈)</span><input id={id+'-cwd'} value={cwd} onChange={event=>setCwd(event.target.value)} placeholder="/Users/…" autoComplete="off" spellCheck={false}/></label>
   <label className="tm-check"><input type="checkbox" checked={shell} onChange={event=>setShell(event.target.checked)}/> 셸로 해석(/bin/sh -c) — 파이프·리디렉션을 쓰지만 따옴표 실수가 위험할 수 있습니다</label>
   <div className="tm-dialog-actions"><MacButton role="secondary" onClick={onClose}>닫기</MacButton><MacButton type="submit" disabled={!command.trim()}>확인…</MacButton></div>
  </form>:<div className="tm-form">
   <div className="tm-protection" data-level="warn" role="note"><strong>다음을 실행합니다</strong>
    <dl className="tm-facts"><div><dt>방식</dt><dd>{shell?'셸 (/bin/sh -c)':'셸 없음 (argv)'}</dd></div><div><dt>명령</dt><dd><code>{command}</code></dd></div><div><dt>인자</dt><dd>{argv.length?argv.map((item,index)=><code key={index}>{item}</code>):'없음'}</dd></div><div><dt>작업 폴더</dt><dd><code>{cwd.trim()||'홈 폴더'}</code></dd></div></dl>
   </div>
   {error&&<p className="tm-error" role="alert">{error}</p>}
   <div className="tm-dialog-actions"><MacButton role="secondary" onClick={()=>setStep('form')} disabled={busy}>뒤로</MacButton><MacButton onClick={()=>void run()} disabled={busy}>{busy?'실행 중…':'실행'}</MacButton></div>
  </div>}
  <section className="tm-launches" aria-label="최근 실행">
   <h3>최근 실행 <small>출력은 마지막 64KB만 보관하며 비밀값 모양은 가립니다</small></h3>
   {launches.error&&<p className="tm-error" role="alert">{launches.error.message}</p>}
   {!launches.data?.items.length?<p className="tm-muted">이 Control 실행 동안 실행한 프로세스가 없습니다.</p>:<ul>{launches.data.items.map(item=><li key={item.id}>
    <div className="tm-launch-head"><code>{item.label}</code><span className="tm-launch-state" data-running={item.running}>{item.running?'실행 중':item.error?item.error:item.signal?'신호 '+item.signal+'로 종료':'종료 코드 '+item.exitCode}</span></div>
    <div className="tm-launch-meta"><span>PID {item.pid??'—'}</span><span>{formatTime(item.startedAt)}</span><span>{item.shell?'셸':'argv'}</span>{item.running&&item.pid!==null&&<MacButton role="secondary" small onClick={()=>{onSelectPid(item.pid!);onClose();}}>목록에서 선택</MacButton>}</div>
    {item.output&&<pre className="tm-output" tabIndex={0} aria-label="출력 꼬리">{item.output.slice(-4000)}</pre>}
   </li>)}</ul>}
  </section>
 </Modal>;
}

export function EventsDialog({onClose}:{onClose:()=>void}){
 const events=useQuery({queryKey:['task-manager','events'],queryFn:()=>api<{items:TaskEvent[]}>('/api/system/task-manager/events'),refetchInterval:5000,refetchOnWindowFocus:false});
 const outcome={ok:'완료',denied:'거부',error:'오류'};
 return <Modal title="작업 기록" onClose={onClose} description={<p>이 Control 실행 동안 보낸 신호와 실행 요청입니다. 같은 내용이 감사 이벤트로도 남으며, 명령줄 원문은 기록하지 않습니다.</p>}>
  {events.error&&<p className="tm-error" role="alert">{events.error.message}</p>}
  {!events.data?.items.length?<p className="tm-muted">아직 기록이 없습니다.</p>:<ol className="tm-events">{events.data.items.map((item,index)=><li key={item.at+':'+index} data-outcome={item.outcome}><time>{formatTime(item.at)}</time><span className="tm-event-kind">{item.kind==='signal'?'신호':'실행'} · {outcome[item.outcome]}</span><span>{item.summary}</span></li>)}</ol>}
  <div className="tm-dialog-actions"><MacButton onClick={onClose}>닫기</MacButton></div>
 </Modal>;
}
