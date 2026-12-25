import {hostProfile} from './machine-profile.ts';
import {Worker} from 'node:worker_threads';
import type {OutputPlan} from './output-plan.ts';

// At most one worker per generation. Keep the input with its caller until its turn rather
// than cloning a burst of large strings into a second queue. Idle hosts keep no worker.
let worker:Worker|undefined,idle:NodeJS.Timeout|undefined,tail=Promise.resolve();
export function planLargeOutput(raw:string,limit:number,save:boolean):Promise<OutputPlan>{
 const work=tail.then(async()=>{
  clearTimeout(idle);
  const w=worker??=new Worker(new URL('./output-plan-worker.ts',import.meta.url),{execArgv:[]});w.ref();
  try{return await new Promise<OutputPlan>((resolve,reject)=>{
   const cleanup=()=>{w.off('message',message);w.off('error',fail);w.off('exit',exit);};
   const message=(plan:OutputPlan)=>{cleanup();resolve(plan);};
   const fail=()=>{cleanup();reject(new Error('Tool output worker stopped'));};
   const exit=()=>fail();w.once('message',message);w.once('error',fail);w.once('exit',exit);
   try{w.postMessage([raw,limit,save]);}catch{fail();}
  });}catch(e){worker=undefined;await w.terminate();throw e;}
  finally{if(worker===w){idle=setTimeout(()=>{worker=undefined;void w.terminate();},hostProfile.outputWorkerIdleMs);idle.unref();w.unref();}}
 });
 tail=work.then(()=>{},()=>{});return work;
}
