import {useEffect,useRef} from 'react';
import type {QueryClient} from '@tanstack/react-query';
import type {AgentVaultUploadJob,AgentVaultUploadPlan,AgentVaultUploadResult,AgentVaultUploadSession} from '@agent-os/contracts/agent-vault';
import {api,ApiError} from './api.ts';
import {base} from './agent-vault-upload.tsx';

const jobKey='agent-vault-import-job';
export const remember=(id:string|null)=>{try{if(id)sessionStorage.setItem(jobKey,id);else sessionStorage.removeItem(jobKey);}catch{/* storage off */}};
const remembered=()=>{try{return sessionStorage.getItem(jobKey);}catch{return null;}};

/** The panel's job polling: finds a job again after a page reload, and follows a running one until its result. */
export function useJobWatch({phase,job,session,cache,setJob,setPhase,setResult,setPlan,setError}:{
 phase:string;job:AgentVaultUploadJob|null;session:AgentVaultUploadSession|null;cache:QueryClient;
 setJob:(value:AgentVaultUploadJob)=>void;setPhase:(value:'select'|'uploaded'|'applying'|'done')=>void;setResult:(value:AgentVaultUploadResult)=>void;
 setPlan:(value:AgentVaultUploadPlan|null)=>void;setError:(value:unknown)=>void;
}){
 // A page reloaded while an import was applying finds its job again (or the result of the one it started).
 useEffect(()=>{
  let gone=false;
  void api<{jobs:AgentVaultUploadJob[]}>(base+'/jobs').then(async({jobs})=>{
   const mine=remembered(),found=jobs.find(item=>item.state==='running')??jobs.find(item=>item.id===mine);
   if(gone||!found)return;
   const full=found.state==='running'?found:await api<AgentVaultUploadJob>(base+'/'+found.id+'/job');
   if(gone)return;
   setJob(full);
   if(full.state==='running')setPhase('applying');
   else if(full.result){setResult(full.result);setPhase('done');}
  }).catch(()=>undefined);
  return ()=>{gone=true;};
 },[]);
 // While a job runs: its progress every second, then its result.
 const running=phase==='applying'&&job?.state==='running'?job.id:null;
 const hasSession=useRef(false);hasSession.current=session!==null;
 useEffect(()=>{
  if(!running)return;
  let stop=false;
  const timer=setInterval(()=>{
   void api<AgentVaultUploadJob>(base+'/'+running+'/job').then(next=>{
    if(stop)return;
    setJob(next);
    if(next.state==='done'&&next.result){setResult(next.result);setPlan(null);setPhase('done');void cache.invalidateQueries({queryKey:['agent-vault']});}
    else if(next.state==='failed'){setError(new ApiError(next.error?.code??'failed',next.error?.message??'가져오기를 끝내지 못했습니다.',409));setPlan(null);setPhase(hasSession.current?'uploaded':'select');remember(null);}
   }).catch(()=>undefined);
  },1000);
  return ()=>{stop=true;clearInterval(timer);};
 },[running,cache]);
}
