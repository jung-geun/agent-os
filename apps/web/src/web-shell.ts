import {useEffect,useRef,useState} from 'react';
import {ShellCommand} from '@agent-os/contracts/shell';
import {api} from './api.ts';
import {applyShellCommand,shellWindows,type ShellAck,type ShellCommandHost,type ShellInputFence} from './web-shell-commands.ts';
import {ShellLink} from './web-shell-link.ts';
import type {WebDesktopState} from './web-desktop-state.ts';
import type {WebAppId} from './web-desktop-context.tsx';
export interface ShellSession {principal:{id:string};csrfToken:string|null;agent?:{actor:{kind:'main'|'subagent';id:string};purpose:'screen'|'tools'}}
function clientIdentity(){try{const stored=sessionStorage.getItem('agent-os.shell-client');if(navigator.locks&&stored&&/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(stored))return stored;const id=crypto.randomUUID();sessionStorage.setItem('agent-os.shell-client',id);return id;}catch{return crypto.randomUUID();}}
const commandLabels:Record<ShellCommand['kind'],string>={'open-app':'앱 열기',focus:'창 활성화',close:'창 닫기',minimize:'창 최소화',maximize:'창 최대화',restore:'창 복원','move-resize':'창 위치·크기 변경',navigate:'앱 화면 이동','show-desktop':'바탕화면 보기',pin:'Dock에 고정',unpin:'Dock 고정 해제'};
export function useWebShell(state:WebDesktopState,pins:WebAppId[],host:ShellCommandHost){
 const [clientId,setClientId]=useState(clientIdentity),[claimedClient,setClaimedClient]=useState<string|null>(null),[action,setAction]=useState(''),[error,setError]=useState(''),[problem,setProblem]=useState('');
 const latest=useRef({state,pins,host});latest.current={state,pins,host};
 const schedule=useRef<(()=>void)|null>(null);
 useEffect(()=>{
  if(!navigator.locks){setClaimedClient(clientId);return;}
  const release=Promise.withResolvers<void>();let disposed=false;
  void navigator.locks.request('agent-os.shell-client:'+clientId,{ifAvailable:true},async lock=>{
   if(disposed)return;
   if(!lock){const id=crypto.randomUUID();try{sessionStorage.setItem('agent-os.shell-client',id);}catch{}setClientId(id);return;}
   setClaimedClient(clientId);await release.promise;
  }).catch(reason=>{if(!disposed)setError(reason instanceof Error?reason.message:'이 탭의 셸 연결을 확보하지 못했습니다.');});
  return()=>{disposed=true;release.resolve();};
 },[clientId]);
 useEffect(()=>{schedule.current?.();},[state,pins]);
 useEffect(()=>{
  if(claimedClient!==clientId)return;
  let stopped=false,targetId='',indicator:number|undefined,notice:number|undefined;
  const completed=new Map<string,ShellAck>(),pending=new Set<string>(),cancelled=new Set<string>(),pointers=new Set<number>();
  const input:ShellInputFence={revision:0,lastInputAt:0,busy:false};let commands=Promise.resolve();
  const focused=()=>document.visibilityState==='visible'&&document.hasFocus();
  // Tab-local faults (a malformed command) are shown briefly; connection problems come from the link and stay until it recovers.
  const fault=(message:string)=>{setError(message);clearTimeout(notice);notice=window.setTimeout(()=>setError(''),8000);};
  // Generation changes, restarts and short drops re-register quietly (web-shell-link.ts); only lasting problems reach the owner.
  const link=new ShellLink({clientId,
   open:url=>new EventSource(url,{withCredentials:true}),
   post:body=>api('/api/shell/state',body),
   snapshot:()=>{const snapshot=latest.current;return {focused:focused(),windows:shellWindows(snapshot.state),pins:snapshot.pins};},
   onConnected:id=>{targetId=id;},
   onProblem:setProblem,
   onCancel:data=>{try{const value=JSON.parse(data) as {id?:unknown};if(typeof value.id==='string'&&pending.has(value.id))cancelled.add(value.id);}catch{fault('셸 취소 통지를 확인하지 못했습니다.');}},
   onCommand:data=>{
    const parsed=ShellCommand.safeParse((()=>{try{return JSON.parse(data);}catch{return null;}})());
    if(!parsed.success){fault('셸 명령 형식을 확인하지 못했습니다.');return;}
    const command=parsed.data,prior=completed.get(command.id);
    if(prior){link.acknowledge(prior);return;}
    if(pending.has(command.id))return;pending.add(command.id);const receivedRevision=input.revision;
    commands=commands.then(async()=>{
     if(stopped)return;
     const ack=await applyShellCommand(command,latest.current.host,{targetId,now:Date.now,input:()=>input,receivedRevision,cancelled:()=>cancelled.has(command.id)});
     if(stopped)return;
     // Standalone activity has one owner-root lifecycle toast, not a second ACK popup.
     if(!command.actor.id.startsWith('external:')){
      setAction(ack.status==='applied'?'에이전트 · '+commandLabels[command.kind]:'에이전트 요청 거절 · '+ack.reason);
      clearTimeout(indicator);indicator=window.setTimeout(()=>setAction(''),3500);
     }
     // Commit reducer updates before taking the acknowledgement's presentation snapshot.
     const committed=Promise.withResolvers<void>();window.setTimeout(committed.resolve,0);await committed.promise;
     if(stopped)return;
     pending.delete(command.id);cancelled.delete(command.id);completed.set(command.id,ack);if(completed.size>256)completed.delete(completed.keys().next().value!);
     link.acknowledge(ack);
    }).catch(reason=>{pending.delete(command.id);fault(String(reason));});
   }});
  const scheduleReport=(immediate=false)=>link.schedule(immediate);
  const ownerInput=(event:Event)=>{if(!event.isTrusted)return;input.revision++;input.lastInputAt=Date.now();if('pointerId' in event&&typeof event.pointerId==='number'){if(event.type==='pointerdown')pointers.add(event.pointerId);else pointers.delete(event.pointerId);}input.busy=pointers.size>0;scheduleReport(event.type==='pointerdown');};
  const inputEvents=['pointerdown','pointerup','pointercancel','keydown','input','wheel'];
  const viewerDocuments=new Map<HTMLIFrameElement,{document:Document;cleanup:()=>void}>();
  const scanViewers=()=>{
   for(const [frame,binding] of viewerDocuments)if(!frame.isConnected){binding.cleanup();viewerDocuments.delete(frame);}
   for(const frame of document.querySelectorAll('iframe')){
    try{const doc=frame.contentDocument,old=viewerDocuments.get(frame);if(!doc||old?.document===doc)continue;old?.cleanup();for(const name of inputEvents)doc.addEventListener(name,ownerInput,{capture:true,passive:true});viewerDocuments.set(frame,{document:doc,cleanup:()=>{for(const name of inputEvents)doc.removeEventListener(name,ownerInput,true);}});}catch{/* Cross-origin viewers retain their own input boundary. */}
   }
  };
  schedule.current=()=>{scanViewers();scheduleReport();};
  window.addEventListener('load',scanViewers,true);scanViewers();
  const blur=()=>{pointers.clear();input.busy=false;if(document.activeElement instanceof HTMLIFrameElement){input.revision++;input.lastInputAt=Date.now();}scheduleReport(true);};
  const focus=()=>scheduleReport(true);
  for(const name of inputEvents)window.addEventListener(name,ownerInput,{capture:true,passive:true});
  window.addEventListener('focus',focus);window.addEventListener('blur',blur);document.addEventListener('visibilitychange',focus);
  // The first report goes out once the stream has registered this tab (`connected`), never before.
  link.start();
  return()=>{stopped=true;schedule.current=null;link.stop();setProblem('');clearTimeout(indicator);clearTimeout(notice);for(const name of inputEvents)window.removeEventListener(name,ownerInput,true);window.removeEventListener('focus',focus);window.removeEventListener('blur',blur);document.removeEventListener('visibilitychange',focus);window.removeEventListener('load',scanViewers,true);for(const binding of viewerDocuments.values())binding.cleanup();viewerDocuments.clear();};
 },[clientId,claimedClient]);
 return {action,error:problem||error};
}
