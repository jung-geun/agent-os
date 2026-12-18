import {useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';

/*
 * 설정 → AgentOS 설정 → "AgentOS 다시 시작" (owner only; apps/control/src/agentos-restart.ts): the same forced restart as
 * `agentos restart`. The dialog says how much work runs now and that it continues after the restart. Control answers at once (202)
 * and starts the restart in a process of its own; this page loses its connection for a minute or two and the console comes back.
 */
export interface RestartWork {running:number;children:number;queued:number}
export interface RestartView {work:RestartWork;busy:boolean;last:{state:string;source:string;reason:string;requestedAt:string;finishedAt?:string|null;durationMs?:number|null;suspended?:number;children?:number;resumed?:number;error?:string|null}|null}
export const restartQuery=queryOptions({queryKey:['agentos-restart'],queryFn:()=>api<RestartView>('/api/agentos/restart'),refetchInterval:15_000});

const total=(work:RestartWork)=>work.running+work.children+work.queued;
/** The confirmation text: what runs now and what happens to it. */
export function restartQuestion(work:RestartWork,resume:boolean){
 const count=total(work);
 return 'AgentOS 전체(supervisor·Control·host-bridge·채널)를 다시 시작합니다. 1~2분 동안 연결이 끊깁니다.\n\n'
  +(count?'진행 중 작업 '+count+'개(메인 '+work.running+' · 하위 에이전트 '+work.children+' · 대기 메시지 '+work.queued+')'+(resume?'가 재시작 뒤 이어서 실행됩니다.':'는 이어서 실행하지 않습니다.'):'진행 중인 작업은 없습니다.')
  +'\n\n다시 시작할까요?';
}
const states:Record<string,string>={requested:'요청됨',prepared:'작업 저장됨',restarting:'재시작 중',done:'완료',failed:'실패',cancelled:'취소됨'};

export function RestartCard(){
 const query=useQuery(restartQuery),cache=useQueryClient();
 const [resume,setResume]=useState(true),[graceful,setGraceful]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
 const view=query.data,work=view?.work??{running:0,children:0,queued:0};
 const start=async()=>{
  setError('');setMessage('');
  // Read the work again right before asking: the number in the dialog is what continues.
  const fresh=await cache.fetchQuery({...restartQuery,staleTime:0}).catch(()=>view);
  if(!window.confirm(restartQuestion(fresh?.work??work,resume)))return;
  setBusy(true);
  try{
   await api('/api/agentos/restart',{resume,graceful});
   setMessage('🔄 다시 시작하는 중입니다. 1~2분 뒤 이 화면이 다시 연결됩니다'+(resume?'; 진행 중이던 작업은 이어서 실행됩니다.':'.'));
  }catch(caught){setError(caught instanceof Error?caught.message:'다시 시작하지 못했습니다.');}
  finally{setBusy(false);void cache.invalidateQueries({queryKey:['agentos-restart']});}
 };
 const last=view?.last;
 return <section className="aos-section aos-restart" aria-label="AgentOS 다시 시작">
  <h3>AgentOS 다시 시작</h3>
  <p className="muted">진행 중인 작업이 있어도 전체를 다시 시작합니다(터미널의 <code>agentos restart</code>와 같음). 멈춘 작업은 하위 에이전트까지 재시작 뒤 자동으로 이어서 실행됩니다.</p>
  <p role="status">{query.isPending?'진행 중 작업을 읽는 중…':query.isError?'진행 중 작업을 읽지 못했습니다.':'지금 진행 중: 메인 '+work.running+'개 · 하위 에이전트 '+work.children+'개 · 대기 메시지 '+work.queued+'개'}</p>
  <label className="aos-check"><input type="checkbox" checked={resume} onChange={event=>setResume(event.target.checked)}/> 재시작 뒤 이어서 실행</label>
  <label className="aos-check"><input type="checkbox" checked={graceful} onChange={event=>setGraceful(event.target.checked)}/> 진행 중 작업이 끝나길 기다렸다가(최대 5분) 다시 시작</label>
  <p><button type="button" className="danger" disabled={busy||view?.busy===true} onClick={()=>void start()}>{view?.busy?'다시 시작하는 중…':'AgentOS 다시 시작'}</button></p>
  {message&&<p role="status">{message}</p>}
  {error&&<p className="error" role="alert">{error}</p>}
  {last&&<p className="muted">마지막 재시작: {(last.finishedAt??last.requestedAt).slice(0,16).replace('T',' ')} · {states[last.state]??last.state} · {last.reason}{last.durationMs!=null?' · '+Math.round(last.durationMs/1000)+'초':''}{last.suspended!=null?' · 이어서 실행 대상 '+last.suspended+'개(하위 '+(last.children??0)+'개)':''}{last.error?' · '+last.error:''}</p>}
 </section>;
}
