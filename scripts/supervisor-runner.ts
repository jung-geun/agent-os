import {activeMaintenanceMarker} from '../apps/control/src/operator.ts';
import {pidAlive} from './agentos-cli/process-paths.ts';
import {spawn,type ChildProcess} from 'node:child_process';
import {lstat,unlink} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {loadConfig,PrivateStore,type AppConfig} from '../apps/control/src/config.ts';
import {readCurrent,readState,withUpdateLock} from './agentos-cli/package-release.ts';
import {readGenerationsFile} from './control-generations.ts';
import {ControlRouter} from './control-router.ts';
import {resolveEntry} from './entry-command.ts';
import {chooseSupervisor} from './rust-supervisor.ts';
import {acquireSupervisorLease,appendServiceLog,processIdentity} from './services.ts';
import {routerProcessFile,saveHandover,type RouterCommand} from './supervisor-handover.ts';

type Transfer={root:string;finish:()=>void};

/** Standalone Node only. The router/lease owner never runs service recovery itself and starts at most one supervisor at a time. */
export async function runSupervisorRouter(config:AppConfig,initialRoot:string){
 const store=new PrivateStore(config.privateDir);
 let stopping=false,compromised=false,child:ChildProcess|undefined,listening=false,failedRoot:string|undefined;
 const log=(line:string)=>appendServiceLog(config,'supervisor',line).catch(()=>{});
 const router=new ControlRouter({port:config.controlPort,onError:error=>void log('router error: '+String(error))});
 const stop=()=>{stopping=true;child?.kill('SIGTERM');};
 const release=await acquireSupervisorLease(config,()=>{compromised=true;if(child?.connected)child.disconnect();stop();});
 process.on('SIGTERM',stop);process.on('SIGINT',stop);
 const paused=()=>activeMaintenanceMarker(store);
 const leasePath=join(config.privateDir,'supervisor.lock');
 const initialLease=await lstat(leasePath).catch(()=>null);
 const ownsLease=async()=>{
  const now=await lstat(leasePath).catch(()=>null);
  return !compromised&&!!initialLease&&!!now&&now.isDirectory()&&now.ino===initialLease.ino&&now.dev===initialLease.dev&&Date.now()-now.mtimeMs<30_000;
 };
 const mark=(state:'replacing'|'complete'|'failed'|'deferred',from:string,to:string,reason:string)=>saveHandover(config,{state,from,to,reason}).catch(()=>{});
 let lastGood=initialRoot;
 function launch(root:string,adopt:boolean){
  const entry=resolveEntry(root,'scripts/agent-os.ts');
  const proc=spawn(process.execPath,[...entry.args,'up','--foreground','--home',config.home],{
   cwd:root,stdio:['ignore','inherit','inherit','ipc'],env:{...process.env,AGENT_OS_HOME:config.home,AGENTOS_ROUTED_SUPERVISOR:'1',AGENTOS_SUPERVISOR_ADOPT:adopt?'1':'0'}
  });
  child=proc;
  let transferred:Transfer|undefined,checking:Promise<void>|undefined,exited=false;
  let active=!adopt;
  const ready=Promise.withResolvers<(ok:boolean)=>void>();
  const ended=new Promise<{ok:boolean;transfer:Transfer|undefined}>(resolve=>{
   const finish=(ok:boolean)=>{exited=true;resolve({ok,transfer:transferred});};
   proc.once('error',()=>finish(false));proc.once('exit',code=>finish(code===0));
  });
  proc.on('message',(raw:unknown)=>{
   const message=raw as (RouterCommand&{id:number})|null;
   if(!message||!Number.isSafeInteger(message.id)||exited)return;
   const reply=(ok:boolean,error?:string)=>{if(proc.connected)proc.send({id:message.id,ok,error},()=>{});};
   if(!active&&message.op!=='lease'&&message.op!=='adopt'&&message.op!=='ready')return reply(false);
   if(message.op==='handover'){
    const target=message.root;
    if(stopping||target===root||target===failedRoot||typeof target!=='string'||checking)return reply(false);
    checking=withUpdateLock(config.home,async()=>{
     const [current,state,generations]=await Promise.all([readCurrent(config.home),readState(config.home),readGenerationsFile(config.privateDir)]);
     const active=generations?.active;
     // Later update checks/attempts may replace `last` before an old generation has finished draining.
     if(!current||current.root!==target||state.current!==current.version||state.successfulRuns[0]!==current.version||
       !active||active.root!==target||generations?.draining.length||active.id!==router.target?.id||active.port!==router.target.port||await paused())return reply(false);
     const supported=await lstat(join(target,'scripts/supervisor-handover.ts')).then(info=>info.isFile(),()=>false);
     if(!supported||(await chooseSupervisor(config,target)).implementation!=='node'){
      await mark('deferred',root,target,!supported?'대상 릴리스가 라우터 인계를 지원하지 않습니다.':'대상은 Rust supervisor이며 라우터 인계를 지원하지 않습니다.');
      return reply(false);
     }
     const healthy=await fetch('http://127.0.0.1:'+active.port+'/health/ready',{signal:AbortSignal.timeout(5_000),redirect:'error'}).then(async response=>{await response.body?.cancel();return response.ok;},()=>false);
     if(!healthy||exited||stopping||await paused())return reply(false);
     await mark('replacing',root,target,'Control 연결을 유지하면서 supervisor를 교체합니다.');
     if(exited||stopping||!await ownsLease())return reply(false);
     const done=Promise.withResolvers<void>();transferred={root:target,finish:done.resolve};reply(true);
     await done.promise;
    }).catch(()=>reply(false)).finally(()=>{checking=undefined;});
    return;
   }
   void (async()=>{
    if(compromised)return reply(false);
    switch(message.op){
     case 'lease':return reply(!stopping&&await ownsLease());
     case 'listen':if(!listening){await router.listen();listening=true;}return reply(true);
     case 'target':router.setTarget(message.target);return reply(true);
     case 'adopt':return reply(listening&&!!message.target&&message.target.id===router.target?.id&&message.target.port===router.target.port);
     case 'ready':if(active||stopping||!await ownsLease())return reply(false);
      ready.resolve(ok=>{active=ok;reply(ok);});return;
     case 'close':if(!transferred){void router.close(true);listening=false;}return reply(true);
    }
   })().catch(error=>reply(false,error instanceof Error?error.message:'Router command failed'));
  });
  return {proc,ready:ready.promise,ended};
 }
 async function maintenance(transfer:Transfer){
  if(!await paused())return 'clear';
  // A direct low-level down can race the gap even though the package launcher serializes down and handover.
  // It can refuse to stop busy Control; retain the route until Control exits or the operator resumes it.
  transfer.finish();
  while(!stopping&&await paused()){
   const active=(await readGenerationsFile(config.privateDir))?.active;
   if(!active?.pid||!pidAlive(active.pid))return 'stopped';
   await delay(500);
  }
  return stopping?'stopped':'resumed';
 }
 async function probation(root:string){
  if(stopping||!await ownsLease())return null;
  const attempt=launch(root,true),timer=new AbortController();
  try{
   const authorize=await Promise.race([attempt.ready,attempt.ended.then(()=>null),delay(25_000,null,{signal:timer.signal,ref:false})]);
   // Keep the candidate read-only through probation. Do not acknowledge ready (and allow recovery) until it has survived.
   if(authorize&&await Promise.race([attempt.ended.then(()=>false),delay(1_000,true)])&&attempt.proc.connected&&!stopping&&!await paused()&&await ownsLease()){
    authorize(true);return attempt;
   }
   attempt.proc.kill('SIGKILL');await attempt.ended;return null;
  }finally{timer.abort();}
 }
 try{
  const identity=await processIdentity(process.pid);
  if(!identity)throw new Error('Supervisor router identity is unavailable');
  await store.setAtomic(routerProcessFile,JSON.stringify({...identity,pid:process.pid,home:config.home,entry:join(initialRoot,'scripts/supervisor-runner.ts'),executable:process.execPath}));
  let session=launch(lastGood,false);
  for(;;){
   const {ok,transfer}=await session.ended;
   if(stopping){transfer?.finish();break;}
   if(!transfer){
    if(ok||!listening||await paused())break;
    await log('supervisor child exited; restarting the last working release');await delay(1_000);
    if(stopping||await paused())break;
    session=launch(lastGood,false);continue;
   }
   try{
    const before=await maintenance(transfer);
    if(before==='stopped')break;
    if(before==='resumed'){session=launch(lastGood,false);continue;}
    const candidate=await probation(transfer.root);
    if(candidate){
     await mark('complete',lastGood,transfer.root,'활성 Control을 재시작하지 않고 인수했습니다.');
     lastGood=transfer.root;failedRoot=undefined;session=candidate;continue;
    }
    failedRoot=transfer.root;
    await mark('failed',lastGood,failedRoot,'새 supervisor가 인수하지 못했습니다. 이전 supervisor로 복구합니다.');
    await log('supervisor handover failed; restoring '+lastGood);
    const after=await maintenance(transfer);
    if(stopping||after==='stopped')break;
    if(after==='resumed'){session=launch(lastGood,false);continue;}
    // The same router/lease stays up even when the candidate crashed before recording itself or before releasing any state.
    let fallback=await probation(lastGood);
    if(!fallback&&!stopping&&!await paused())fallback=await probation(lastGood);
    if(!fallback){
     // Keep the data path available, but release the update lock so rescue/operator actions can proceed.
     await mark('failed',lastGood,failedRoot,'이전 supervisor도 인수하지 못했습니다. Control 연결은 유지됩니다.');
     transfer.finish();
     while(!stopping&&!await paused()){
      await delay(5_000);if(stopping||await paused())break;
      fallback=await probation(lastGood);if(fallback)break;
     }
    }
    if(!fallback){
     if(await maintenance(transfer)==='resumed'){session=launch(lastGood,false);continue;}
     break;
    }
    await mark('failed',lastGood,failedRoot,'새 supervisor가 인수하지 못해 이전 supervisor가 계속 실행됩니다.');
    session=fallback;
   }finally{transfer.finish();}
  }
 }finally{
  process.off('SIGTERM',stop);process.off('SIGINT',stop);
  const active=child;
  if(active?.pid&&active.exitCode===null&&active.signalCode===null){
   const ended=new Promise<void>(resolve=>{active.once('exit',()=>resolve());active.once('error',()=>resolve());});
   active.kill('SIGKILL');await ended;
  }
  await router.close(true);
  if(!compromised){await unlink(join(config.privateDir,routerProcessFile)).catch(()=>{});await release();}
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const home=process.argv[2];
 if(!home||!isAbsolute(home)||process.env.AGENT_OS_SUPERVISOR_MODE!=='standalone')throw new Error('Standalone supervisor router requires an absolute home');
 const root=fileURLToPath(new URL('../',import.meta.url)).replace(/\/$/,'');
 await runSupervisorRouter(await loadConfig(home),root).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
}
