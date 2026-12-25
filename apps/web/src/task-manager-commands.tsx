import type {TaskCommandView} from '@agent-os/contracts/task-manager';
import {api} from './api.ts';
import {formatBytes,formatPercent} from './task-manager-model.ts';
type Command=TaskCommandView['commands'][number];
/** No signals by PID. Cancel a job by durable identity, or explicitly cancel the enclosing foreground run. */
export async function stopTaskCommand(c:Command,confirmRun:()=>boolean,post=api){
 if(c.jobId){const result=await post<{stopped:boolean}>('/api/native-agent/sessions/'+encodeURIComponent(c.sessionId)+'/background/stop',{runId:c.runId,jobId:c.jobId});return result.stopped?'작업을 멈췄습니다.':'이미 끝난 작업입니다.';}
 if(!confirmRun())return null;
 await post('/api/native-agent/runs/'+encodeURIComponent(c.runId)+'/cancel',{});return '실행 중지를 요청했습니다.';
}
export function LocalCommandList({view,notice}:{view:TaskCommandView|undefined;notice:(text:string)=>void}){
 if(!view?.commands.length)return null;
 const stop=async(c:Command)=>{try{const text=await stopTaskCommand(c,()=>window.confirm('이 명령을 포함한 대화 실행 전체를 멈출까요?'));if(text)notice(text);}catch{notice('작업을 멈추지 못했습니다.');}};
 return <details><summary>로컬 에이전트 명령 · 부하 슬롯 {view.limit}개</summary><ul>{view.commands.map((c,i)=><li key={c.runId+':'+(c.jobId??i)}>
  대화 <span title={c.sessionId}>{c.sessionId.slice(0,8)}</span> · <code>{c.command}</code> · {c.state} · CPU {formatPercent(c.cpuPercent)} · RSS {formatBytes(c.rssBytes)}{' '}
  <button type="button" onClick={()=>void stop(c)}>{c.jobId?'작업 중지':'실행 전체 중지'}</button>
 </li>)}</ul></details>;
}
