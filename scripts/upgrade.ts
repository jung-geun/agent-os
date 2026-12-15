import {createHash} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {Database,appendEvent} from '@agent-os/db';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import type {AppConfig} from '../apps/control/src/config.ts';
import {addStep,readCandidatePath,readProposal,upgradeDirectory,upgradeRoot,UpgradeService,writeProposal} from '../apps/control/src/upgrade.ts';
import {applyUpgrade,rebaseCandidate,restoreUpgrade,revertUpgrade,type UpgradeOutcome,type UpgradeRuntime} from '../apps/control/src/upgrade-core.ts';
import {applyLiveUpgrade,revertLiveUpgrade,type LiveUpgradeRuntime} from '../apps/control/src/upgrade-live.ts';
import {classifyUpgrade,liveUpgradeEnabled} from '../apps/control/src/upgrade-classify.ts';
import {currentEdition,currentInstallMethod,imageUpdateMessage,installUpdateMessage,updateMethodOf} from '../apps/control/src/edition.ts';
import {createBackup} from './backup.ts';
import {command,hostEnvironment} from './doctor.ts';
import {down,inspectService,repoRoot,up} from './services.ts';

const tail=(text:string)=>text.trim().split('\n').slice(-25).join('\n').slice(-1800);
const stamp=()=>new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z');

/**
 * The real steps, run with the tooling installed in the live tree. TypeScript and Vite are started directly with the pinned Node
 * (what `pnpm build` does) so the runner depends on nothing but that Node and the installed packages.
 */
export function liveRuntime(config:AppConfig,id:string):UpgradeRuntime{
 const node=(args:string[])=>command(process.execPath,args,{cwd:repoRoot,env:hostEnvironment({NO_COLOR:'1'}),timeout:15*60*1000,maxOutput:4*1024*1024});
 const gate=async(label:string,args:string[])=>{const result=await node(args);if(result.code!==0)throw new Error(label+' 실패(종료 코드 '+result.code+'):\n'+tail(result.stdout+result.stderr));};
 return {
  // The backup itself quiesces and restarts the stack; the destination sits next to the AgentOS home, never inside it.
  backup:async()=>{const destination=join(dirname(config.home),'AgentOS Backups','pre-upgrade-'+id.slice(0,8)+'-'+stamp());await mkdir(dirname(destination),{recursive:true,mode:0o700});await createBackup(config,destination,false);return destination;},
  stop:async()=>{
   // The operator check counts isolated runs only; an agent run in progress would be cut off by the restart, so it is waited for instead.
   const db=new Database(config.databasePath);
   try{const [row]=await db.sql`SELECT count(*) AS n FROM native_runs WHERE state IN ('queued','running')`;if(Number(row?.n??0)>0)throw new Error('AgentOS 에이전트가 작업 중입니다. 끝난 뒤 다시 승인하세요.');}
   finally{await db.close();}
   await down(config,false);
  },
  verify:()=>gate('타입 검사',[join(repoRoot,'node_modules/typescript/bin/tsc'),'--noEmit','-p','tsconfig.json']),
  build:()=>gate('웹 번들 빌드',[join(repoRoot,'node_modules/vite/bin/vite.js'),'build','--config','apps/web/vite.config.ts']),
  start:async()=>{await up(config);},
  health:async()=>{
   const until=Date.now()+120_000;
   for(;;){
    if(!await inspectService(config,'control'))throw new Error('Control이 종료되었습니다. private/control.log를 확인하세요.');
    try{if((await fetch('http://127.0.0.1:'+config.controlPort+'/health/ready',{redirect:'error',signal:AbortSignal.timeout(5000)})).ok)return;}catch{/* not up yet */}
    if(Date.now()>=until)throw new Error('2분 안에 /health/ready가 응답하지 않았습니다.');
    await delay(1000);
   }
  },
 };
}

/**
 * The steps of a live upgrade (upgrade-live.ts): checks run on a shadow tree with the live tree's tooling, the running Control is
 * only asked, never stopped. Open pages hear about it through an owner event (`/api/events` reads the events table).
 */
export function hotRuntime(config:AppConfig):LiveUpgradeRuntime{
 const gate=async(label:string,args:string[],cwd:string)=>{
  const result=await command(process.execPath,args,{cwd,env:hostEnvironment({NO_COLOR:'1'}),timeout:15*60*1000,maxOutput:4*1024*1024});
  if(result.code!==0)throw new Error(label+' 실패(종료 코드 '+result.code+'):\n'+tail(result.stdout+result.stderr));
 };
 const base='http://127.0.0.1:'+config.controlPort;
 const get=(path:string,accept:string)=>fetch(base+path,{redirect:'error',cache:'no-store',headers:{accept},signal:AbortSignal.timeout(10_000)});
 return {
  verify:root=>gate('타입 검사',[join(repoRoot,'node_modules/typescript/bin/tsc'),'--noEmit','-p',join(root,'tsconfig.json')],root),
  buildWeb:(root,outDir)=>gate('웹 번들 빌드',[join(repoRoot,'node_modules/vite/bin/vite.js'),'build','--config',join(root,'apps/web/vite.config.ts'),'--outDir',outDir,'--emptyOutDir'],root),
  health:async()=>{
   // Control was never stopped, so it should answer at once; a short grace covers a busy moment.
   const until=Date.now()+30_000;
   for(;;){
    try{if((await fetch(base+'/health/ready',{redirect:'error',signal:AbortSignal.timeout(5000)})).ok)return;}catch{/* busy */}
    if(Date.now()>=until)throw new Error('30초 안에 Control의 /health/ready가 응답하지 않았습니다.');
    await delay(1000);
   }
  },
  probeWeb:async({indexSha256,entry})=>{
   const page=await get('/','text/html');
   const html=Buffer.from(await page.arrayBuffer());
   if(!page.ok||createHash('sha256').update(html).digest('hex')!==indexSha256)throw new Error('Control이 새 index.html을 제공하지 않습니다(HTTP '+page.status+').');
   if(!entry)return;
   const script=await get(entry,'*/*');await script.body?.cancel().catch(()=>undefined);
   const type=script.headers.get('content-type')??'';
   if(!script.ok||type.includes('text/html'))throw new Error('Control이 새 번들의 '+entry+'를 스크립트로 제공하지 않습니다(HTTP '+script.status+', '+(type||'형식 없음')+'). 실행 중인 Control이 라이브 웹 교체를 지원하는 버전인지 확인하세요.');
  },
  notify:async({upgradeId,mode,kind})=>{
   const db=new Database(config.databasePath);
   try{await appendEvent(db.sql,{type:'upgrade.live_applied',payload:{upgradeId,mode,kind}});}finally{await db.close();}
  },
 };
}

/**
 * Runs one approved upgrade (or the revert of a successful one) to its end and records every step in its proposal, which is what the
 * owner's window reads once AgentOS is back. Started detached by Control, because it stops and starts Control itself.
 * An upgrade classified as live when it was proposed (web bundle, worker code, documentation) goes through upgrade-live.ts instead
 * and never stops anything; it is classified again first, and runs only when the answer is still the same.
 */
export async function runUpgrade(config:AppConfig,id:string,mode:'run'|'revert',runtime:UpgradeRuntime=liveRuntime(config,id),live=repoRoot,hot:LiveUpgradeRuntime=hotRuntime(config)):Promise<UpgradeOutcome>{
 const dir=upgradeDirectory(config.privateDir,id);
 let proposal=await readProposal(dir);
 if(proposal.state!=='approved')throw new Error('승인된 업그레이드가 아닙니다('+proposal.state+').');
 // AgentOS OS: /usr is a read-only image updated with bootc. Control already refuses to approve there; this is the last guard.
 if(updateMethodOf(currentEdition())==='image'||currentInstallMethod()!=='source'){
  // An npm-package install (docs/install.md) or the Docker image is never rewritten in place either: `agentos update` / a new image tag.
  const outcome:UpgradeOutcome={state:'failed',message:'아무것도 바꾸지 않았습니다. '+(installUpdateMessage(currentInstallMethod())??imageUpdateMessage),backup:null};
  await writeProposal(dir,{...proposal,state:'failed',result:{message:outcome.message,backup:null}});
  return outcome;
 }
 await mkdir(upgradeRoot(config.privateDir),{recursive:true,mode:0o700});
 const release=await lockfile.lock(upgradeRoot(config.privateDir),{retries:0,stale:120_000,realpath:false}).catch(()=>{throw new Error('다른 업그레이드가 실행 중입니다.');});
 // Every write re-reads the file, so a status that Control wrote in between is never lost.
 const save=async(change:(current:UpgradeProposal)=>UpgradeProposal)=>{proposal=change(await readProposal(dir));await writeProposal(dir,proposal);};
 try{
  await save(current=>({...current,state:'running'}));
  const progress=(name:UpgradeProposal['steps'][number]['name'],state:UpgradeProposal['steps'][number]['state'],detail='')=>save(current=>addStep(current,name,state,detail));
  const liveMode=proposal.reload&&proposal.reload.mode!=='restart'?proposal.reload.mode:null;
  let outcome:UpgradeOutcome;
  if(!liveMode)outcome=mode==='run'
   ?await applyUpgrade({live,dir,files:proposal.files,runtime,progress})
   :await revertUpgrade({live,dir,runtime,progress});
  else if(mode==='revert')outcome=await revertLiveUpgrade({live,dir,upgradeId:id,mode:liveMode,runtime:hot,progress});
  else{
   // What the owner approved was "no restart"; if that no longer holds, nothing runs (never a silent switch to a full restart).
   const now=liveUpgradeEnabled()?(await classifyUpgrade({live,stage:join(dir,'stage'),files:proposal.files})).mode:'restart';
   if(now!==liveMode){
    await progress('recheck','failed','반영 방식이 제안 때('+liveMode+')와 달라졌습니다('+now+').');
    outcome={state:'failed',message:'제안한 뒤 반영 방식이 달라져('+liveMode+' → '+now+') 실행하지 않았습니다. 다시 제안하세요 — 아무것도 바꾸지 않았습니다.',backup:null};
   }else outcome=await applyLiveUpgrade({live,dir,upgradeId:id,files:proposal.files,reload:proposal.reload!,runtime:hot,progress});
  }
  // A revert that changed nothing leaves the upgrade as it was; every other outcome is the proposal's final state.
  const state=mode==='revert'&&outcome.state==='failed'?'succeeded':outcome.state;
  await save(current=>({...current,state,result:{message:outcome.message,backup:outcome.backup??current.result?.backup??null}}));
  if(outcome.state==='succeeded'||outcome.state==='reverted'||outcome.state==='rolled_back')await rebaseCandidate(live,await readCandidatePath(dir)).catch(()=>undefined);
  return outcome;
 }catch(error){
  const message=(error instanceof Error?error.message:'알 수 없는 오류').slice(0,1500);
  await save(current=>({...current,state:'uncertain',result:{message:'업그레이드 실행기가 중단되었습니다: '+message,backup:current.result?.backup??null}})).catch(()=>undefined);
  throw error;
 }finally{await release();}
}

/** After a runner died half way: puts the saved files back. Building and starting AgentOS again is left to the operator. */
export async function recoverUpgrade(config:AppConfig,id:string){
 const dir=upgradeDirectory(config.privateDir,id);
 if(updateMethodOf(currentEdition())==='image')throw new Error(imageUpdateMessage);
 const installRefusal=installUpdateMessage(currentInstallMethod());if(installRefusal)throw new Error(installRefusal);
 await restoreUpgrade(repoRoot,dir);
 await writeProposal(dir,{...await readProposal(dir),state:'rolled_back',result:{message:'저장해 둔 이전 파일을 되돌렸습니다. pnpm build 후 pnpm agent-os up을 실행하세요.',backup:null}});
 return {restored:true,next:'pnpm build && pnpm agent-os up'};
}

export async function upgradeCommand(config:AppConfig,subcommand:string|undefined,id:string|undefined){
 const requireId=()=>{if(!id)throw new Error('업그레이드 ID가 필요합니다.');return id;};
 switch(subcommand){
  case 'run':return runUpgrade(config,requireId(),'run');
  case 'revert':return runUpgrade(config,requireId(),'revert');
  case 'recover':return recoverUpgrade(config,requireId());
  case 'status':{
   const service=new UpgradeService({liveRoot:repoRoot,privateDir:config.privateDir,workspaceRoot:join(config.home,'native-workspace'),spawnRunner:()=>{throw new Error('status는 실행하지 않습니다.');}});
   return (await service.list()).map(({id:itemId,state,summary,files,createdAt,result})=>({id:itemId,state,summary,files:files.length,createdAt,message:result?.message??null}));
  }
  default:throw new Error('upgrade <run|revert|recover|status> [ID]');
 }
}
