import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,openSync} from 'node:fs';
import {lstat,mkdir,readdir,readFile,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import {join,relative,sep} from 'node:path';
import {resolveEntry} from '../../../scripts/entry-command.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {ReleaseWatchSettings,UpgradeApprove,UpgradeDetail,UpgradeProposal,UpgradeRevert,UpgradeStatus,upgradeBusyStates,upgradeLimits,type ReleaseWatchStatus,type UpgradeAction,type UpgradeStep} from '@agent-os/contracts/upgrade';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {diffOf,freezeStage,planUpgrade,prepareCandidate,readJournal,readMarker,syncCandidate,verifyStage,type UpgradePlan} from './upgrade-core.ts';
import {classifyUpgrade,defaultRestartSeconds,liveUpgradeEnabled} from './upgrade-classify.ts';
import type {UpgradeEdition,UpgradeFile,UpgradeReload} from '@agent-os/contracts/upgrade';
import {editionProfiles,type BootcStatus,type Edition,type InstallMethod} from '@agent-os/contracts/edition';
import {assertSourceInstall,assertSourceUpgrade,bootcStatus,currentEdition,currentEditionInfo,currentInstallMethod,describeEdition} from './edition.ts';

const candidateName='agentos-next';
/** A runner that has not written for this long is taken to be gone; its proposal is reported as uncertain, never as still running. */
const staleRunnerMs=45*60*1000;
const Meta=z.object({candidate:z.string()}).strict();
const Id=z.object({id:z.uuid()});

export const upgradeRoot=(privateDir:string)=>join(privateDir,'upgrades');
export const upgradeDirectory=(privateDir:string,id:string)=>join(upgradeRoot(privateDir),id);
export async function readProposal(dir:string):Promise<UpgradeProposal>{return UpgradeProposal.parse(JSON.parse(await readFile(join(dir,'proposal.json'),'utf8')));}
export async function readCandidatePath(dir:string):Promise<string>{return Meta.parse(JSON.parse(await readFile(join(dir,'meta.json'),'utf8'))).candidate;}
/** Atomic: the runner and Control both write this file, and a reader must never see half of it. */
export async function writeProposal(dir:string,proposal:UpgradeProposal){
 const temporary=join(dir,'proposal.json.tmp');
 await writeFile(temporary,JSON.stringify(UpgradeProposal.parse(proposal)),{mode:0o600});
 await rename(temporary,join(dir,'proposal.json'));
}
export const addStep=(proposal:UpgradeProposal,name:UpgradeStep['name'],state:UpgradeStep['state'],detail:string):UpgradeProposal=>({
 ...proposal,steps:[...proposal.steps.filter(step=>!(step.name===name&&step.state==='running')),{name,state,detail:detail.slice(0,2000),at:new Date().toISOString()}],
});

export interface UpgradeServiceOptions {
 /** The tree AgentOS runs from. */
 liveRoot:string;privateDir:string;
 /** The agent's workspace; its development copy lives directly inside it. */
 workspaceRoot:string;
 /** Starts the detached runner (`agent-os upgrade run|revert <id>`). It must outlive Control, which it stops and starts. */
 spawnRunner:(args:string[],dir:string)=>void;
 now?:()=>number;
 /**
  * The AgentOS edition (default: detected, apps/control/src/edition.ts). On an image edition (AgentOS OS: read-only /usr, updated
  * with bootc) nothing is ever applied to the install: proposing, approving, reverting and applying releases are refused with how to
  * update instead; the agent may still prepare a copy and plan.
  */
 edition?:Edition;
 /**
  * source checkout or npm package (default: detected). An npm install is updated by `agentos update` (docs/install.md): proposing,
  * approving, reverting and applying releases are refused with that hint, like the image edition. Preparing and planning still work.
  */
 installMethod?:InstallMethod;
 /** The read-only `bootc status` (default: edition.ts bootcStatus); asked only on the image edition. */
 bootcStatus?:()=>Promise<BootcStatus>;
}

/** The runner is a separate process: it stops and starts Control, so it must not be Control's child in any sense that dies with it. */
export function detachedRunner(liveRoot:string,home:string):UpgradeServiceOptions['spawnRunner']{
 return (args,dir)=>{
  const log=openSync(join(dir,'runner.log'),'a',0o600);
  try{
   const child=spawn(process.execPath,[...resolveEntry(liveRoot,'scripts/agent-os.ts').args,'upgrade',...args,'--home',home],{cwd:liveRoot,detached:true,stdio:['ignore',log,log],env:process.env});
   child.unref();
  }finally{closeSync(log);}
 };
}

/** What the release watcher hands over for one tag. */
export interface ReleaseRecordInput {version:string;summary:string;candidate:string;plan:UpgradePlan;problems:{path:string;reason:string}[]}

/** What Control does around a restart the runner will make: tidy up the agent's work before, and undo that when no restart happened. */
export interface UpgradeRestartHooks {
 drain?:(info:{upgradeId:string;kind:'upgrade'|'revert'|'release'},progress:(text:string)=>void)=>Promise<string>;
 cancel?:(id:string)=>Promise<void>;
}

export class UpgradeService {
 /** Set by Control once the native agent exists (see main.ts). */
 restartHooks:UpgradeRestartHooks={};
 /**
  * Starts the runner after the agent's work was tidied up (the 'drain' step: running work stops at a safe point and is recorded so
  * the restarted Control continues it). In the background, so approving answers at once; the drain shows as a step. When the runner
  * cannot start, the drained work continues right away and the proposal goes back to `fallback` (or is marked failed).
  */
 private startRunner(id:string,dir:string,args:string[],kind:'upgrade'|'revert'|'release',fallback:UpgradeProposal|null,reload?:UpgradeReload){
  // A live upgrade (web bundle, worker code, documentation) never restarts Control, so the agent's work is left running.
  const hooks:UpgradeRestartHooks=reload&&reload.mode!=='restart'?{}:this.restartHooks;
  let writes=Promise.resolve();
  const step=(state:UpgradeStep['state'],detail:string)=>{writes=writes.then(async()=>{await writeProposal(dir,addStep(await readProposal(dir),'drain',state,detail));}).catch(()=>undefined);return writes;};
  return (async()=>{
   if(hooks.drain){
    await step('running','실행 중인 작업 확인 중…');
    try{await step('ok',await hooks.drain({upgradeId:id,kind},text=>{void step('running',text);}));}
    catch(error){await step('failed','작업을 정리하지 못했습니다: '+(error instanceof Error?error.message:'알 수 없는 오류'));}
   }
   await writes;
   try{this.options.spawnRunner(args,dir);}
   catch(error){
    await hooks.cancel?.(id).catch(()=>undefined);
    const current=await readProposal(dir);
    await writeProposal(dir,fallback?{...fallback,steps:fallback.steps}:{...current,state:'failed',result:{message:'업그레이드 실행기를 시작하지 못했습니다: '+(error instanceof Error?error.message:'알 수 없는 오류'),backup:null}});
   }
  })();
 }
 private releaseStatus?:()=>Promise<ReleaseWatchStatus>;
 constructor(readonly options:UpgradeServiceOptions){}
 /** The release watcher reports through the same status the owner's window polls. */
 attachReleases(status:()=>Promise<ReleaseWatchStatus>){this.releaseStatus=status;}
 private now(){return (this.options.now??Date.now)();}
 get edition():Edition{return this.options.edition??currentEdition();}
 get installMethod():InstallMethod{return this.options.installMethod??currentInstallMethod();}
 /** The refusals: the image edition (bootc), an npm-package install (agentos update) and the Docker image (a new image tag). */
 private assertApplicable(what:string){assertSourceUpgrade(this.edition,what);assertSourceInstall(this.installMethod,what);}
 /** The edition, how it is updated and, on AgentOS OS, the image bootc reports. */
 async editionStatus():Promise<UpgradeEdition>{
  const edition=this.edition,profile=editionProfiles[edition];
  // An injected edition (tests, tools) keeps this machine's facts but names that edition.
  const detected=currentEditionInfo(),info=detected.edition===edition?detected:{...detected,edition,name:profile.name,imageVersion:null};
  const bootc=profile.capabilities.selfUpgrade==='image'?await (this.options.bootcStatus??(()=>bootcStatus()))().catch(()=>null):null;
  const installMethod=this.installMethod;
  return {edition,name:profile.name,label:describeEdition(info),updateMethod:profile.capabilities.selfUpgrade,hint:installMethod==='npm'&&profile.capabilities.selfUpgrade==='source'?'npm 패키지 설치: agentos update (확인만: agentos update --check, 되돌리기: agentos update --rollback)':installMethod==='container'?'Docker 이미지: 새 태그로 이미지 교체 (docker pull 후 같은 /data 볼륨으로 컨테이너 다시 만들기)':profile.updateHint,bootc,installMethod};
 }
 private get candidatePath(){return join(this.options.workspaceRoot,candidateName);}
 private dir(id:string){return upgradeDirectory(this.options.privateDir,id);}
 /**
  * How long a full restart has kept AgentOS from answering: the median, over recent successful full upgrades, of the time from the
  * source check to the restarted Control being ready (the backup already stops the stack). Without history, a default.
  */
 private async restartSeconds(items?:UpgradeProposal[]){
  const samples=(items??await this.list()).filter(item=>item.state==='succeeded'&&(item.reload?.mode??'restart')==='restart').flatMap(item=>{
   const from=Date.parse(item.steps.find(step=>step.name==='recheck'&&step.state==='ok')?.at??''),to=Date.parse(item.steps.findLast(step=>step.name==='health'&&step.state==='ok')?.at??'');
   const seconds=(to-from)/1000;
   return Number.isFinite(seconds)&&seconds>0&&seconds<1800?[seconds]:[];
  }).slice(0,20).sort((a,b)=>a-b);
  if(!samples.length)return defaultRestartSeconds;
  const middle=Math.floor(samples.length/2);
  return Math.round(samples.length%2?samples[middle]!:(samples[middle-1]!+samples[middle]!)/2);
 }
 /** The reload mode of a change whose new files are under `stage` (see upgrade-classify.ts); every unknown is a full restart. */
 private async reloadOf(stage:string,files:readonly UpgradeFile[]):Promise<UpgradeReload>{
  try{const {mode,reasons,downtimeSeconds}=await classifyUpgrade({live:this.options.liveRoot,stage,files,enabled:liveUpgradeEnabled(),restartSeconds:await this.restartSeconds()});return {mode,reasons,downtimeSeconds};}
  catch(error){return {mode:'restart',reasons:['반영 방식을 판단하지 못해 전체 재시작으로 적용합니다: '+(error instanceof Error?error.message:'알 수 없는 오류').slice(0,300)],downtimeSeconds:defaultRestartSeconds};}
 }

 /** Newest first. Reading is also where an abandoned proposal expires and a vanished runner is noticed. */
 async list():Promise<UpgradeProposal[]>{
  const items:UpgradeProposal[]=[];
  for(const id of await readdir(upgradeRoot(this.options.privateDir)).catch(()=>[])){
   const dir=this.dir(id);
   let proposal:UpgradeProposal;
   try{proposal=await readProposal(dir);}catch{continue;}
   if(proposal.state==='pending'&&Date.parse(proposal.expiresAt)<=this.now())proposal={...proposal,state:'expired',decidedAt:new Date(this.now()).toISOString()};
   else if(upgradeBusyStates.includes(proposal.state)&&this.now()-(await stat(join(dir,'proposal.json'))).mtimeMs>staleRunnerMs)proposal={...proposal,state:'uncertain',result:{message:'업그레이드 실행기가 응답하지 않습니다. 소스와 서비스 상태를 확인하고 필요하면 pnpm agent-os upgrade recover '+id+'를 실행하세요.',backup:proposal.result?.backup??null}};
   else{items.push(proposal);continue;}
   await writeProposal(dir,proposal);items.push(proposal);
  }
  return items.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,30);
 }
 async status():Promise<z.infer<typeof UpgradeStatus>>{
  const items=await this.list();
  const prepared=await readMarker(this.candidatePath).then(()=>true,()=>false);
  const releases=this.releaseStatus?await this.releaseStatus():undefined;
  const edition=await this.editionStatus();
  return {busy:items.some(item=>upgradeBusyStates.includes(item.state)),candidate:prepared?relative(this.options.workspaceRoot,this.candidatePath):null,items,...releases?{releases}:{},edition};
 }
 private async get(id:string){
  const proposal=(await this.list()).find(item=>item.id===id);
  if(!proposal)throw new AppError('not_found','업그레이드를 찾을 수 없습니다.',404);
  return proposal;
 }
 async detail(id:string):Promise<UpgradeDetail>{
  const proposal=await this.get(id),dir=this.dir(id);
  // A release left for a manual install has nothing staged, so there is nothing to compare against.
  const diffs=proposal.state==='manual'?[]:proposal.state==='pending'||proposal.state==='expired'||proposal.files.length<=60
   ?await Promise.all(proposal.files.map(file=>diffOf(this.options.liveRoot,join(dir,'stage'),file).catch(()=>({path:file.path,diff:null,truncated:false}))))
   :[];
  return {...proposal,diffs};
 }

 // ---- What the agent may do: copy, develop, look, propose ----
 async agentAction(action:UpgradeAction){
  switch(action.action){
   case 'status':return {...await this.status(),candidatePath:this.candidatePath};
   case 'prepare':{const {files}=await prepareCandidate(this.options.liveRoot,this.candidatePath,action.reset===true);return {path:this.candidatePath,files,next:'Edit files under this folder, then run the type check there: cd to it and `node node_modules/typescript/bin/tsc --noEmit`. When it is ready, call agentos_upgrade with action "plan" and then "propose".'};}
   case 'sync':return syncCandidate(this.options.liveRoot,this.candidatePath);
   case 'plan':{const {files,problems,conflicts,migrations,totalBytes}=await planUpgrade(this.options.liveRoot,this.candidatePath);return {files:files.map(({path,op,lines_added,lines_removed})=>({path,op,lines_added,lines_removed})),problems,conflicts,migrations,totalBytes,...files.length?{reload:await this.reloadOf(this.candidatePath,files)}:{}};}
   case 'propose':return this.propose(action.summary,'agent');
  }
 }

 async propose(summary:string,proposer:UpgradeProposal['proposer']):Promise<UpgradeProposal>{
  // AgentOS OS: a proposal could never be applied (read-only /usr); say so now rather than after the owner reviewed it.
  this.assertApplicable('업그레이드 제안');
  const plan=await planUpgrade(this.options.liveRoot,this.candidatePath);
  if(!plan.files.length)throw new AppError('invalid_input','실행 중인 소스와 다른 점이 없습니다.',422);
  if(plan.problems.length)throw new AppError('invalid_input','업그레이드로 바꿀 수 없는 변경이 있습니다: '+plan.problems.slice(0,8).map(item=>item.path+' — '+item.reason).join('; '),422);
  if(plan.conflicts.length)throw new AppError('conflict','복사본을 만든 뒤 실행 중인 소스가 바뀐 파일이 있습니다. sync로 가져온 뒤 충돌을 정리하세요: '+plan.conflicts.slice(0,8).join(', '),409);
  const id=randomUUID(),dir=this.dir(id),created=this.now();
  await mkdir(join(dir,'stage'),{recursive:true,mode:0o700});
  try{
   await freezeStage(this.candidatePath,join(dir,'stage'),plan.files);
   const reload=await this.reloadOf(join(dir,'stage'),plan.files);
   const proposal=UpgradeProposal.parse({
    id,proposer,summary,createdAt:new Date(created).toISOString(),expiresAt:new Date(created+upgradeLimits.pendingMs).toISOString(),decidedAt:null,
    files:plan.files,totalBytes:plan.totalBytes,migrations:plan.migrations,reload,manifestHash:plan.manifestHash,confirm:plan.confirm,state:'pending',steps:[],result:null,
   });
   await writeFile(join(dir,'meta.json'),JSON.stringify({candidate:this.candidatePath}),{mode:0o600});
   // A newer proposal replaces one nobody has decided on, so the owner never approves a stale one by mistake.
   for(const old of await this.list())if(old.state==='pending')await writeProposal(this.dir(old.id),{...old,state:'rejected',decidedAt:new Date(created).toISOString(),result:{message:'새 제안으로 대체되었습니다.',backup:null}});
   await writeProposal(dir,proposal);
   return proposal;
  }catch(error){await rm(dir,{recursive:true,force:true});throw error;}
 }

 // ---- Tagged releases: applied without approval through the same runner, or recorded as needing a manual install ----
 /**
  * `apply`: the release is frozen exactly like an approved proposal and the runner is started at once (the owner decided in advance
  * that stable tags apply automatically). Otherwise it is recorded as 'manual' with the reasons, and nothing is staged or changed.
  */
 async recordRelease(input:ReleaseRecordInput,apply:boolean):Promise<UpgradeProposal>{
  if(apply)this.assertApplicable('릴리스 자동 적용');
  if(apply&&(input.problems.length||input.plan.problems.length||input.plan.conflicts.length||input.plan.migrations.length||!input.plan.files.length))throw new AppError('invalid_input','이 릴리스는 자동으로 적용할 수 없습니다.',422);
  if(apply)await this.assertIdle();
  const id=randomUUID(),dir=this.dir(id),created=this.now(),at=new Date(created).toISOString();
  await mkdir(join(dir,'stage'),{recursive:true,mode:0o700});
  try{
   if(apply)await freezeStage(input.candidate,join(dir,'stage'),input.plan.files);
   const reload=apply?await this.reloadOf(join(dir,'stage'),input.plan.files):undefined;
   const proposal=UpgradeProposal.parse({
    id,proposer:'release',version:input.version,summary:input.summary.slice(0,4000),createdAt:at,expiresAt:new Date(created+upgradeLimits.pendingMs).toISOString(),decidedAt:at,
    files:input.plan.files.slice(0,upgradeLimits.files),totalBytes:input.plan.totalBytes,migrations:input.plan.migrations,...reload?{reload}:{},manifestHash:input.plan.manifestHash,confirm:input.plan.confirm,
    state:apply?'approved':'manual',steps:[],
    ...apply?{}:{problems:input.problems.slice(0,50).map(item=>({path:item.path.slice(0,400),reason:item.reason.slice(0,400)}))},
    result:apply?null:{message:'자동 업그레이드 파이프라인이 안전하게 할 수 없는 변경이 있어 적용하지 않았습니다. 직접 설치하세요: '+input.problems.slice(0,4).map(item=>item.path+' — '+item.reason).join('; ').slice(0,1500),backup:null},
   });
   // The candidate folder is temporary; after a run the runner's rebase of it simply finds nothing.
   await writeFile(join(dir,'meta.json'),JSON.stringify({candidate:input.candidate}),{mode:0o600});
   await writeProposal(dir,proposal);
   if(!apply)return proposal;
   void this.startRunner(id,dir,['run',id],'release',null,proposal.reload);
   return proposal;
  }catch(error){if(!await stat(join(dir,'proposal.json')).then(()=>true,()=>false))await rm(dir,{recursive:true,force:true});throw error;}
 }
 async busy(){return (await this.list()).some(item=>upgradeBusyStates.includes(item.state));}

 // ---- What only the owner may do ----
 private async assertIdle(){if((await this.list()).some(item=>upgradeBusyStates.includes(item.state)))throw new AppError('revision_conflict','다른 업그레이드가 진행 중입니다.',409);}
 async approve(id:string,body:unknown):Promise<UpgradeProposal>{
  this.assertApplicable('업그레이드 적용');
  const input=UpgradeApprove.safeParse(body);
  if(!input.success)throw new AppError('invalid_input','확인 코드를 입력하세요.',422);
  const proposal=await this.get(id);
  if(proposal.state!=='pending')throw new AppError('revision_conflict','대기 중인 제안만 승인할 수 있습니다('+proposal.state+').',409);
  if(input.data.confirm!==proposal.confirm)throw new AppError('invalid_input','확인 코드가 검토한 변경 내용과 다릅니다.',422);
  if(proposal.migrations.length&&!input.data.acceptMigrations)throw new AppError('invalid_input','새 데이터베이스 마이그레이션이 있습니다. 코드를 되돌려도 마이그레이션은 되돌아가지 않음을 확인해야 합니다.',422);
  await this.assertIdle();
  const dir=this.dir(id);
  await verifyStage(join(dir,'stage'),proposal.files);
  const approved:UpgradeProposal={...proposal,state:'approved',decidedAt:new Date(this.now()).toISOString()};
  await writeProposal(dir,approved);
  // When nothing could be started, the proposal goes back to waiting rather than looking busy forever.
  void this.startRunner(id,dir,['run',id],'upgrade',proposal,proposal.reload);
  return approved;
 }
 async reject(id:string):Promise<UpgradeProposal>{
  const proposal=await this.get(id);
  if(proposal.state!=='pending')throw new AppError('revision_conflict','대기 중인 제안만 거절할 수 있습니다('+proposal.state+').',409);
  const rejected:UpgradeProposal={...proposal,state:'rejected',decidedAt:new Date(this.now()).toISOString(),result:{message:'소유자가 거절했습니다.',backup:null}};
  await writeProposal(this.dir(id),rejected);
  return rejected;
 }
 /** Only the newest successful upgrade can be reverted, and only while live is still exactly that version. */
 async revert(id:string,body:unknown):Promise<UpgradeProposal>{
  this.assertApplicable('업그레이드 되돌리기');
  const input=UpgradeRevert.safeParse(body);
  if(!input.success)throw new AppError('invalid_input','확인 코드를 입력하세요.',422);
  const items=await this.list(),proposal=items.find(item=>item.id===id);
  if(!proposal)throw new AppError('not_found','업그레이드를 찾을 수 없습니다.',404);
  if(proposal.state!=='succeeded'||items.find(item=>item.state==='succeeded')?.id!==id)throw new AppError('revision_conflict','가장 최근에 성공한 업그레이드만 되돌릴 수 있습니다.',409);
  if(input.data.confirm!==proposal.confirm)throw new AppError('invalid_input','확인 코드가 업그레이드와 다릅니다.',422);
  await this.assertIdle();
  const dir=this.dir(id);
  if((await readJournal(dir).catch(()=>undefined))?.phase!=='applied')throw new AppError('revision_conflict','되돌릴 기록이 없습니다.',409);
  const pending:UpgradeProposal={...proposal,state:'approved',steps:[],decidedAt:new Date(this.now()).toISOString()};
  await writeProposal(dir,pending);
  void this.startRunner(id,dir,['revert',id],'revert',proposal,proposal.reload);
  return pending;
 }
}

/** The part of the release watcher the routes use. */
export interface ReleaseControls {setAuto(auto:boolean):Promise<ReleaseWatchStatus>;checkNow():Promise<ReleaseWatchStatus>}

/** Paths the web bundle never answers (the same list as main.ts's not-found handler, plus the event streams). */
const notWebFiles=/^\/(?:api|main|computer|mcp|terminals|v1)(?:\/|$)|\/\.well-known\//;
const plainWebPath=/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
/**
 * Serves files of the current web bundle that Control has no route for. Control registers one route per file it finds in
 * apps/web/dist when it starts (`@fastify/static` with `wildcard:false`, main.ts); a live web upgrade swaps in a bundle whose
 * content-hashed assets did not exist then, so without this they would be answered with index.html. Only active once dist is the
 * link a live upgrade made (before that the start-up routes cover every file), only for GET/HEAD with no matching route, only plain
 * relative names (no dot segments or hidden files, no encoding) that resolve to a regular file inside the served bundle.
 */
export function serveSwappedWebFiles(app:FastifyInstance,webRoot:string){
 app.addHook('onRequest',async(request,reply)=>{
  if((request.method!=='GET'&&request.method!=='HEAD')||request.routeOptions.url!==undefined)return;
  const sender=reply as typeof reply&{sendFile?:(path:string,root:string)=>unknown};
  if(typeof sender.sendFile!=='function')return;
  const path=request.url.split('?')[0]!;
  if(!plainWebPath.test(path)||notWebFiles.test(path))return;
  if(!(await lstat(webRoot.replace(/\/+$/,'')).catch(()=>undefined))?.isSymbolicLink())return;
  const [root,file]=await Promise.all([realpath(webRoot).catch(()=>null),realpath(join(webRoot,path.slice(1))).catch(()=>null)]);
  if(!root||!file||!file.startsWith(root+sep)||!(await stat(file).catch(()=>undefined))?.isFile())return;
  sender.sendFile(path.slice(1),webRoot);
  return reply;
 });
}

export function registerUpgradeRoutes(app:FastifyInstance,{upgrade,auth,releases,webRoot}:{upgrade:UpgradeService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;releases?:ReleaseControls;webRoot?:string}){
 // The served bundle is the install's apps/web/dist (main.ts); a stand-in service without a live tree has none.
 const liveRoot=(upgrade as Partial<UpgradeService>).options?.liveRoot,served=webRoot??(liveRoot?join(liveRoot,'apps/web/dist'):undefined);
 if(served)serveSwappedWebFiles(app,served);
 const owner=async(request:FastifyRequest,mutation=false)=>{
  // Deciding what runs on this machine is the real owner's alone: agent credentials and delegated principals never reach it.
  const denied=()=>new AppError('forbidden','소유자만 업그레이드를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/upgrade'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/upgrade',async request=>{await owner(request);return upgrade.status();});
 // Registered before '/api/upgrade/:id…' only for readability; static segments win over parameters regardless.
 app.put('/api/upgrade/releases',async request=>{
  await owner(request,true);
  if(!releases)throw new AppError('not_found','릴리스 자동 업그레이드를 쓸 수 없습니다.',404);
  const input=ReleaseWatchSettings.safeParse(request.body);
  if(!input.success)throw new AppError('invalid_input','auto(true/false)를 보내세요.',422);
  return releases.setAuto(input.data.auto);
 });
 app.post('/api/upgrade/releases/check',async request=>{
  await owner(request,true);
  if(!releases)throw new AppError('not_found','릴리스 자동 업그레이드를 쓸 수 없습니다.',404);
  return releases.checkNow();
 });
 app.get('/api/upgrade/:id',async request=>{await owner(request);return upgrade.detail(Id.parse(request.params).id);});
 app.post('/api/upgrade/:id/approve',async request=>{await owner(request,true);return upgrade.approve(Id.parse(request.params).id,request.body);});
 app.post('/api/upgrade/:id/reject',async request=>{await owner(request,true);return upgrade.reject(Id.parse(request.params).id);});
 app.post('/api/upgrade/:id/revert',async request=>{await owner(request,true);return upgrade.revert(Id.parse(request.params).id,request.body);});
}
