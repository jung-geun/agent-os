import {useEffect,useState} from 'react';
import type {AgentVaultUploadJob} from '@agent-os/contracts/agent-vault';
import {bytes} from './agent-vault-upload.tsx';

const phaseLabels:Record<AgentVaultUploadJob['phase'],string>={plan:'확인',backup:'백업',write:'쓰기',index:'색인',done:'완료'};
const phases=['plan','backup','write','index'] as const;
export const elapsed=(ms:number)=>{const seconds=Math.max(0,Math.round(ms/1000));return seconds<60?seconds+'초':Math.floor(seconds/60)+'분 '+String(seconds%60).padStart(2,'0')+'초';};

/** Applying: the phase (확인 → 백업 → 쓰기 → 색인), items done, backup bytes and the time since it started. */
export function JobProgress({job}:{job:AgentVaultUploadJob}){
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[]);
 const step=Math.max(0,phases.indexOf(job.phase as typeof phases[number]));
 const byBytes=job.phase==='backup'&&job.bytes.total>0;
 const max=Math.max(byBytes?job.bytes.total:job.total,1),value=byBytes?job.bytes.done:Math.min(job.done,max);
 const detail=job.phase==='backup'?'파일 '+job.done.toLocaleString()+'/'+job.total.toLocaleString()+(job.bytes.total?' · '+bytes(job.bytes.done)+'/'+bytes(job.bytes.total):'')
  :job.phase==='write'?job.done.toLocaleString()+'/'+job.total.toLocaleString()+'개 · 추가 '+job.counts.written.toLocaleString()+' · 둘 다 보관 '+job.counts.keptBoth.toLocaleString()+(job.counts.failed?' · 실패 '+job.counts.failed:'')
  :job.phase==='plan'?'미리보기 다시 확인 '+job.done.toLocaleString()+'/'+job.total.toLocaleString():job.phase==='index'?'연결 점검 중':'';
 return <div className="vault-upload-progress vault-job" aria-labelledby="vault-job-label">
  <ol className="vault-job-steps">{phases.map((phase,index)=><li key={phase} className={index<step?'vault-job-done':index===step?'vault-job-current':''} aria-current={index===step?'step':undefined}>{phaseLabels[phase]}</li>)}</ol>
  <label id="vault-job-label" htmlFor="vault-job-bar" role="status">{phaseLabels[job.phase]} 중 ({step+1}/4) · {detail} · 경과 {elapsed(now-Date.parse(job.startedAt))}</label>
  <progress id="vault-job-bar" max={max} value={value}/>
  {job.backup&&<small>백업: <code>{job.backup}</code></small>}
  <small className="muted">이 창을 닫거나 새로 고쳐도 서버에서 계속 진행합니다.</small>
 </div>;
}
