import {useEffect,useState,type ReactNode} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {Link} from 'react-router';
import type {AgentProfile,RunState} from '@agent-os/contracts';
import {MacSourceList} from './mac-app/index.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import './agents.css';
/** The 서브 에이전트 window's sidebar (mac-app source list): the sub-agent list and the routines, each its own route. */
export function SubagentSidebar({current}:{current:'agents'|'routines'}){
 return <MacSourceList label="서브 에이전트 보기" selected={current} groups={[{id:'subagents',items:[
  {id:'agents',label:'서브 에이전트',to:'/agents',icon:<DesktopIcon name="agents" size={16}/>},
  {id:'routines',label:'루틴',to:'/agents/routines',icon:<DesktopIcon name="automations" size={16}/>},
 ]}]}/>;
}

export interface AgentRecord {id:string;name:string;harness:'pi'|'claude'|'codex';profile_version:number;retention:'persistent'|'ephemeral';lifecycle:string;workspace_id:string;workspace_state:string;sandbox_id:string|null;active_run_id:string|null;active_state?:string|null;sandbox_state?:string|null;last_heartbeat_at?:string|null;owner_root_run_id?:string|null;created_by:string;spawned?:boolean;created_by_actor?:string|null;caller_agent_id?:string|null;caller_agent_name?:string|null;run_count?:number;last_completed_at?:string|null}
export interface SessionRecord {id:string;agent_id:string;profile_version:number;harness:string;native_session_id:string|null;state:'open'|'closed';created_at:string}
export interface SandboxRecord {id:string;name:string;observed_state:string;desired_state:string;generation:number;applied_policy_revision:string|null;policy_version:string|number;last_heartbeat_at:string|null;last_error:unknown}
export interface AgentDetail extends AgentRecord {profile:AgentProfile;sandbox:SandboxRecord|null;sessions:SessionRecord[]}
export interface RunRecord {id:string;agent_id:string;agent_name?:string;session_id:string;parent_run_id:string|null;root_run_id:string;retry_of:string|null;accepted_seq:string|number;state:RunState;input:unknown;result:unknown;error:unknown;created_at:string;started_at:string|null;completed_at:string|null}
export interface EventRecord {seq:string|number;run_id?:string|null;agent_id?:string|null;session_id?:string|null;type:string;payload:Record<string,unknown>;created_at?:string;timestamp?:string}
export interface MessageRecord {id:string;run_id:string;role:string;content:unknown;created_at:string;is_final:boolean}
export interface ToolRecord {id:string;name:string;location:string;state:string;native_helper:boolean;input:unknown;result:unknown;started_at:string;completed_at:string|null;native_call_id?:string;event_seq?:string|number}
export interface ArtifactRecord {id:string;sha256:string;media_type:string;size_bytes:string|number;state:string}
export interface TaskDetail extends RunRecord {events:EventRecord[];messages:MessageRecord[];children:RunRecord[];parent:RunRecord|null;artifacts:ArtifactRecord[];tool_calls?:ToolRecord[]}
export const isTerminal=(state:string)=>['succeeded','failed','cancelled','interrupted'].includes(state);
const labels:Record<string,string>={queued:'접수 대기',provisioning:'환경 준비',running:'실행 중',waiting_child:'하위 작업 대기',waiting_approval:'승인 대기',cancelling:'취소 중',succeeded:'성공',failed:'실패',cancelled:'취소됨',interrupted:'중단됨',active:'활성',draining:'접수 종료 / 정리 대기',deleting:'환경 삭제 중',archived:'보관됨',reconciling:'실행 확인 중',starting:'시작 중',restarting:'재연결 중',ready:'연결 준비됨',stopped:'환경 중지',pending:'준비 전',error:'오류',deleted:'환경 삭제됨'};
export function StatusBadge({state}:{state:string}) {return <span className={'agent-status '+(state==='succeeded'?'agent-status-success':['failed','interrupted','error'].includes(state)?'agent-status-error':'')}>{labels[state]??state}</span>;}
export function ErrorNotice({error}:{error:unknown}) {return error?<p className="error" role="alert">{error instanceof Error?error.message:String(error)}</p>:null;}
export function Empty({children}:{children:ReactNode}) {return <p className="agent-empty">{children}</p>;}
export function readable(value:unknown):string {if(typeof value==='string')return value;if(value===null||value===undefined)return '';if(Array.isArray(value))return value.map(readable).filter(Boolean).join('\n');if(typeof value==='object'){const record=value as Record<string,unknown>;for(const key of ['text','content','message','output','prompt'])if(record[key]!==undefined)return readable(record[key]);return '';}return String(value);}
export function Payload({value,label='기술 세부 정보'}:{value:unknown;label?:string}) {return value===null||value===undefined?null:<details className="agent-payload"><summary>{label}</summary><pre>{JSON.stringify(value,null,2)}</pre></details>;}
export function Output({value,empty='아직 결과가 없습니다.'}:{value:unknown;empty?:string}) {const text=readable(value);return text?<div className="agent-prose">{text}</div>:value?<Payload value={value} label="결과 세부 정보"/>:<Empty>{empty}</Empty>;}
export function IdLink({id,to}:{id:string;to:string}) {return <Link to={to}><code>{id}</code></Link>;}
export function RunTable({runs,empty='접수한 작업이 없습니다.'}:{runs:RunRecord[];empty?:string}) {return runs.length?<div className="table-scroll"><table className="table-stack"><thead><tr><th>작업 / 접수 순서</th><th>상태</th><th>에이전트 / 세션</th><th>입력</th></tr></thead><tbody>{runs.map(run=><tr key={run.id}><td className="cell-wide"><IdLink id={run.id} to={'/tasks/'+run.id}/><br/><small>FIFO #{run.accepted_seq} · {formatTime(run.created_at)}</small>{run.parent_run_id&&<small className="agent-block">하위 작업 · <Link to={'/tasks/'+run.parent_run_id}>부모 보기</Link></small>}</td><td className="nowrap" data-label="상태"><StatusBadge state={run.state}/></td><td data-label="에이전트 / 세션"><Link to={'/agents/'+run.agent_id}>{run.agent_name??run.agent_id}</Link><br/><Link to={'/agents/'+run.agent_id+'?session='+run.session_id}><small>원 세션 {run.session_id}</small></Link></td><td className="agent-preview" data-label="입력">{readable(run.input)||'입력 세부 정보는 작업에서 확인'}</td></tr>)}</tbody></table></div>:<Empty>{empty}</Empty>;}
export function formatTime(value?:string|null) {if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR');}
export function EventLog({events}:{events:EventRecord[]}) {return events.length?<ol className="agent-events">{[...events].sort((a,b)=>compareSeq(a.seq,b.seq)).map(event=><li key={event.seq}><div className="agent-inline"><code>#{event.seq}</code><strong>{event.type==='native.helper'?'부모 sandbox 내부 보조 작업':event.type}</strong><small>{formatTime(event.created_at??event.timestamp)}</small>{event.run_id&&<Link to={'/tasks/'+event.run_id}>작업</Link>}</div>{readable(event.payload)&&<div className="agent-prose">{readable(event.payload)}</div>}{event.type==='native.helper'&&<p className="muted">독립 Agent OS 에이전트가 아닙니다. 부모의 권한·환경·취소 범위를 공유합니다.</p>}<Payload value={event.payload}/></li>)}</ol>:<Empty>아직 기록된 이벤트가 없습니다.</Empty>;}
function compareSeq(a:string|number,b:string|number) {const left=BigInt(a),right=BigInt(b);return left<right?-1:left>right?1:0;}

const cursorKey='agent-os.events.cursor';
const sessionStreamListeners=new Set<(events:EventRecord[])=>void>();
export function useSessionStream(sessionId:string) {
 const [response,setResponse]=useState<{runId:string;text:string;truncated:boolean}|null>(null);
 useEffect(()=>{setResponse(null);const listener=(events:EventRecord[])=>{const own=events.filter(event=>event.session_id===sessionId&&['message.delta','message.final','message.interim','run.state'].includes(event.type));if(!own.length)return;setResponse(previous=>{let next=previous;for(const event of own){if(event.type==='message.delta'&&typeof event.payload.text==='string'&&event.run_id){const text=(next?.runId===event.run_id?next.text:'')+event.payload.text;next={runId:event.run_id,text:text.slice(-163840),truncated:(next?.truncated??false)||text.length>163840};}else if(event.type==='message.final'||event.type==='message.interim'||(event.type==='run.state'&&typeof event.payload.state==='string'&&isTerminal(event.payload.state))){if(next?.runId===event.run_id)next=null;}}return next;});};sessionStreamListeners.add(listener);return()=>{sessionStreamListeners.delete(listener);};},[sessionId]);
 return response;
}
export function useRunStream(runId:string) {
 const [tail,setTail]=useState<{events:EventRecord[];truncated:boolean}>({events:[],truncated:false});
 useEffect(()=>{setTail({events:[],truncated:false});const listener=(batch:EventRecord[])=>{const incoming=batch.filter(event=>event.run_id===runId);if(!incoming.length)return;setTail(previous=>{const events=Array.from(new Map([...previous.events,...incoming].map(event=>[String(event.seq),event])).values()).sort((a,b)=>compareSeq(a.seq,b.seq));return {events:events.slice(-1000),truncated:previous.truncated||events.length>1000};});};sessionStreamListeners.add(listener);return()=>{sessionStreamListeners.delete(listener);};},[runId]);
 return tail;
}
export function useAgentEvents() {
 const cache=useQueryClient();const [status,setStatus]=useState<'connecting'|'connected'|'reconnecting'>('connecting');
 const [cursor,setCursor]=useState('0');
 useEffect(()=>{let saved='0';try{const value=localStorage.getItem(cursorKey);if(value&&/^\d+$/.test(value))saved=value;}catch{/* Storage can be disabled; EventSource still resumes this connection. */}setCursor(saved);const source=new EventSource('/api/events?after='+saved,{withCredentials:true});let timer:number|undefined;let latest=saved;let batch:EventRecord[]=[];
  const snapshots=new Set<string>();let snapshotTimer:number|undefined;
  const flushSnapshots=()=>{snapshotTimer=undefined;for(const key of snapshots)void cache.invalidateQueries({queryKey:[key]});snapshots.clear();};
  const receive=(message:MessageEvent<string>)=>{
   if(message.lastEventId&&/^\d+$/.test(message.lastEventId)){if(BigInt(message.lastEventId)<=BigInt(latest))return;latest=message.lastEventId;}
   try{batch.push(JSON.parse(message.data) as EventRecord);}catch{return;}
   if(timer!==undefined)return;
   timer=window.setTimeout(()=>{
    timer=undefined;const events=batch;batch=[];
    for(const listener of sessionStreamListeners)listener(events);
    setCursor(latest);try{localStorage.setItem(cursorKey,latest);}catch{/* Non-secret cursor persistence is optional. */}
    const keys=new Set<string>();
    for(const event of events){
     if(event.type==='message.delta'||event.type==='usage')continue;
     keys.add('task');
     if(event.type==='message.final'||event.type==='message.interim')keys.add('session-messages');
     else if(event.type==='native.session'||event.type.startsWith('agent.')||event.type.startsWith('session.')||event.type.includes('run.state'))for(const key of ['agents','agent','agent-sessions','session','tasks'])keys.add(key);
     if(event.type.includes('approval')||event.type.startsWith('host.'))for(const key of ['host-approvals','host-operations'])keys.add(key);
    }
    for(const key of keys){if(key==='session-messages')void cache.invalidateQueries({queryKey:[key]});else snapshots.add(key);}
    if(snapshots.size&&snapshotTimer===undefined)snapshotTimer=window.setTimeout(flushSnapshots,5000);
   },100);
  };
  source.onopen=()=>{setStatus('connected');void cache.invalidateQueries({queryKey:['agent-events']});};source.onerror=()=>setStatus('reconnecting');source.onmessage=receive;
  return()=>{source.close();window.clearTimeout(timer);window.clearTimeout(snapshotTimer);try{localStorage.setItem(cursorKey,latest);}catch{/* Cursor loss only causes durable replay. */}};
 },[cache]);return {status,cursor};
}
export function EventConnection({status,cursor}:{status:string;cursor:string}) {return <p className="muted agent-stream" role="status">{status==='connected'?'실시간 이벤트 연결됨':status==='connecting'?'실시간 이벤트 연결 중…':'연결 끊김 · 저장된 순서부터 자동 재연결 중…'} <span>커서 <code>{cursor}</code></span></p>;}
