import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join,sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {UpdateSettings,updateSettingsFile,zeroDowntimeDefaults} from '@agent-os/contracts/npm-package';
import {PrivateStore,type AppConfig} from '../apps/control/src/config.ts';
import {GenerationClient,generationToken} from '../apps/control/src/control-generation.ts';
import {ControlRouter,type RouterTarget} from './control-router.ts';
import {GenerationSwitcher,SwitchRequest,generationDefaults,generationsFileName,newGenerationId,readGenerationsFile,switchRequestFile,switchResultFile,type GenerationDeps,type GenerationProcess,type GenerationsFile,type SwitchReply} from './control-generations.ts';
import {entryNodeFlags} from './install-root.ts';
import {entryMatches,resolveEntry} from './entry-command.ts';

/*
 * Generation mode of the supervisor (docs/zero-downtime-update.md §1, §5, §8 Q1/Q7): on a release-bundle install the supervisor owns
 * 127.0.0.1:<controlPort> with the L4 router (control-router.ts) and runs Control as "generations" on internal ports
 * (controlPort+1…+16). `agentos update` asks it for a switch (private/generation-request.json); it starts the new release beside the
 * running one, checks its health, promotes it, lets the old one drain and retires it (control-generations.ts GenerationSwitcher).
 *
 * The record of the active generation stays private/control-process.json, so `up`, `status`, `down` and the readiness checks keep
 * working; private/generations.json holds the active and draining generations (pid, port, root) so a restarted supervisor adopts them
 * instead of starting Control again. A source install never gets here (scripts/services.ts keeps its single Control).
 */

export const controlEntry='apps/control/src/main.ts';
const exists=(path:string)=>lstat(path).then(()=>true,()=>false);

/** The release prefix (<home>/releases/<version>) of a package root <prefix>/lib/node_modules/<name>, or null for another layout. */
export function releasePrefixOf(root:string):string|null{
 const parts=root.replace(/\/+$/,'').split(sep),index=parts.lastIndexOf('releases');
 if(index<1||parts[index+2]!=='lib'||parts[index+3]!=='node_modules')return null;
 return parts.slice(0,index+2).join(sep);
}

export interface GenerationMode {on:boolean;reason:string;maxDrainMs:number}
/**
 * Whether the supervisor runs Control as generations. On by default for a release-bundle install (Q7); off for a source checkout
 * (upgrades rewrite its tree in place), the Docker image (its router would hide client addresses) and when switched off:
 * AGENTOS_ZERO_DOWNTIME=off (emergency, service environment) or `agentos update --zero-downtime off` (private/package-update-settings.json).
 * AGENTOS_ZERO_DOWNTIME=on also allows an npm package install (same release layout, no bundle.json).
 */
export async function generationMode(config:Pick<AppConfig,'privateDir'>,root:string,env:NodeJS.ProcessEnv=process.env):Promise<GenerationMode>{
 const settings=await readFile(join(config.privateDir,updateSettingsFile),'utf8').then(text=>UpdateSettings.parse(JSON.parse(text)),()=>UpdateSettings.parse({}));
 const minutes=Number(env.AGENTOS_GENERATION_MAX_DRAIN_MS)>0?Number(env.AGENTOS_GENERATION_MAX_DRAIN_MS)/60_000:settings.maxDrainMinutes??zeroDowntimeDefaults.maxDrainMinutes;
 const result=(on:boolean,reason:string):GenerationMode=>({on,reason,maxDrainMs:Math.round(minutes*60_000)});
 const forced=env.AGENTOS_ZERO_DOWNTIME?.trim().toLowerCase();
 if(env.AGENTOS_EDITION?.trim().toLowerCase()==='container')return result(false,'Docker 이미지 에디션');
 if(forced==='off')return result(false,'AGENTOS_ZERO_DOWNTIME=off');
 if((settings.zeroDowntime??zeroDowntimeDefaults.zeroDowntime)==='off')return result(false,'agentos update --zero-downtime off');
 const real=await realpath(root).catch(()=>root),prefix=releasePrefixOf(real);
 if(!prefix||!await exists(join(real,'manifest.json')))return result(false,'소스 설치는 기존 방식(정지 → 교체 → 시작)');
 if(!await exists(join(prefix,'bundle.json'))&&forced!=='on')return result(false,'npm 패키지 설치 (번들 설치만 기본으로 켜짐; AGENTOS_ZERO_DOWNTIME=on 으로 켤 수 있음)');
 return result(true,'릴리스 번들 설치');
}

/** What the supervisor hands in (scripts/services.ts): environment, process identity and the control record. */
export interface GenerationRouter {
 listen():Promise<unknown>;
 setTarget(target:RouterTarget|null):void|Promise<void>;
 close(force?:boolean):Promise<void>;
}
export interface GenerationHost {
 config:AppConfig;
 /** The supervisor's own install root (where a first generation starts from). */
 root:string;
 env(extra:Record<string,string>):NodeJS.ProcessEnv;
 identity(pid:number):Promise<{started:string;command:string}|undefined>;
 /** Writes private/control-process.json for the active generation. */
 recordControl(pid:number,entry:string):Promise<void>;
 log(line:string):Promise<void>|void;
 mode:GenerationMode;
 router?:GenerationRouter;
}

const emptyState=():GenerationsFile=>({format:1,active:null,draining:[],updatedAt:new Date().toISOString()});

export class GenerationSupervisor {
 readonly router:GenerationRouter;
 readonly store:PrivateStore;
 readonly client:GenerationClient;
 switcher:GenerationSwitcher|undefined;
 #listening=false;#switching:Promise<void>|null=null;#drains=new Map<string,Promise<void>>();#handled=new Set<string>();
 constructor(readonly host:GenerationHost){
  this.store=new PrivateStore(host.config.privateDir);
  this.router=host.router??new ControlRouter({port:host.config.controlPort,onError:error=>void host.log('router error: '+(error instanceof Error?error.message:String(error)))});
  this.client=new GenerationClient(()=>generationToken(this.store));
 }
 get switching(){return this.#switching!==null;}

 // ---- processes ----
 async alive(process:Pick<GenerationProcess,'pid'|'root'>):Promise<boolean>{
  if(!process.pid)return false;
  try{process.pid&&globalThis.process.kill(process.pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return false;}
  const identity=await this.host.identity(process.pid).catch(()=>undefined);
  // A recycled pid runs something else: only a Control of this home counts.
  return identity?entryMatches(identity.command,controlEntry)&&identity.command.includes(this.host.config.home):true;
 }
 async health(port:number){
  try{const response=await fetch('http://127.0.0.1:'+port+'/health/ready',{redirect:'error',signal:AbortSignal.timeout(5_000)});await response.body?.cancel();return response.ok;}catch{return false;}
 }
 async freePort(){
  const used=new Set([...(this.switcher?.state.active?[this.switcher.state.active.port]:[]),...this.switcher?.state.draining.map(item=>item.port)??[]]);
  // Ports the configuration gives other services (a custom gateway or Mem0 port inside controlPort+1…+16 would collide).
  const config=this.host.config as {gatewayPort?:number;mem0Port?:number;mainGatewayPort?:number;postgresPort?:number};
  for(const port of [config.gatewayPort,config.mem0Port,config.mainGatewayPort,config.postgresPort])if(typeof port==='number')used.add(port);
  for(let port=this.host.config.controlPort+1;port<=this.host.config.controlPort+16;port++){
   if(used.has(port))continue;
   const free=await new Promise<boolean>(resolve=>{const server=createServer();server.once('error',()=>resolve(false));server.listen({host:'127.0.0.1',port,exclusive:true},()=>server.close(()=>resolve(true)));});
   if(free)return port;
  }
  throw new Error('세대용 내부 포트('+(this.host.config.controlPort+1)+'-'+(this.host.config.controlPort+16)+')가 모두 사용 중');
 }
 async spawn(input:{id:string;version:string;root:string;port:number;role:'standby'|'active'}):Promise<GenerationProcess>{
  const {config}=this.host,root=input.root,entry=join(root,controlEntry);
  if(!await exists(entry))throw new Error('Control 진입점이 없습니다: '+entry);
  const log=await open(join(config.privateDir,'control.log'),constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{
   const info=await log.stat();if(!info.isFile()||info.uid!==process.getuid?.())throw new Error('Unsafe service log');await log.chmod(0o600);
   await log.write(new Date().toISOString()+' supervisor: starting generation '+input.id+' ('+input.version+', '+input.role+') on 127.0.0.1:'+input.port+' from '+root+'\n');
   const child=spawn(process.execPath,[...entryNodeFlags(root),...resolveEntry(root,controlEntry).args,'--agent-os-home',config.home],
    {cwd:root,env:this.host.env({AGENTOS_GENERATION_ID:input.id,AGENTOS_GENERATION_PORT:String(input.port),AGENTOS_GENERATION_ROLE:input.role}),detached:true,stdio:['ignore',log.fd,log.fd]});
   const started=Promise.withResolvers<void>();child.once('spawn',()=>started.resolve());child.once('error',started.reject);await started.promise;
   if(!child.pid)throw new Error('Generation has no PID');
   child.unref();
   return {id:input.id,version:input.version,root,port:input.port,pid:child.pid};
  }finally{await log.close();}
 }
 async stop(process:GenerationProcess,options:{force?:boolean}={}){
  if(!process.pid||!await this.alive(process))return;
  try{globalThis.process.kill(process.pid,'SIGTERM');}catch{return;}
  // Control closes cleanly (streams settle, then open connections are cut after 15 s); a forced stop is only for a failed start.
  const until=Date.now()+(options.force?20_000:120_000);
  while(Date.now()<until){if(!await this.alive(process))return;await delay(250);}
  if(options.force){try{globalThis.process.kill(process.pid,'SIGKILL');}catch{/* gone */}return;}
  throw new Error('세대 '+process.id+'이(가) 끝나지 않았습니다 (강제 종료하지 않음)');
 }
 deps():GenerationDeps{
  return {spawn:input=>this.spawn(input),call:(port,path,body,timeoutMs)=>this.client.call(port,path,body,timeoutMs),health:port=>this.health(port),alive:process=>this.alive(process),
   stop:(process,options)=>this.stop(process,options),router:this.router,freePort:()=>this.freePort(),
   save:async state=>{await this.store.set(generationsFileName,JSON.stringify(state));},log:line=>void this.host.log(line)};
 }
 async #waitReady(process:GenerationProcess,timeoutMs:number){
  const until=Date.now()+timeoutMs;
  while(Date.now()<until){if(!await this.alive(process))return false;if(await this.health(process.port))return true;await delay(500);}
  return false;
 }
 async #record(process:GenerationProcess){if(process.pid)await this.host.recordControl(process.pid,join(process.root,controlEntry));}

 /**
  * Makes sure there is an active generation behind the router: the router listens, a recorded active generation that still runs is
  * adopted (a restarted supervisor), else a draining one that still runs becomes active again, else a new one starts from this
  * install. Draining generations that still run are watched again. Returns the active generation.
  */
 async ensure():Promise<GenerationProcess>{
  if(!this.#listening){await this.router.listen();this.#listening=true;await this.host.log('router listening on 127.0.0.1:'+this.host.config.controlPort+' (generation mode: '+this.host.mode.reason+')');}
  const saved=await readGenerationsFile(this.host.config.privateDir)??emptyState();
  this.switcher??=new GenerationSwitcher(this.deps(),saved);
  const state=this.switcher.state;
  const draining:GenerationProcess[]=[];for(const item of state.draining)if(await this.alive(item))draining.push(item);
  let active=state.active&&await this.alive(state.active)?state.active:null;
  if(active&&!await this.#waitReady(active,60_000)){await this.host.log('generation '+active.id+' does not answer /health/ready; it is stopped and replaced');await this.stop(active,{force:true}).catch(()=>undefined);active=null;}
  if(!active){
   const back=draining.at(-1);
   if(back&&await this.client.call(back.port,'reactivate',{}).then(()=>true,()=>false)){active=back;draining.splice(draining.indexOf(back),1);await this.host.log('generation '+back.id+' is active again (the active one was gone)');}
  }
  if(!active){
   const root=await realpath(this.host.root),version=await readFile(join(root,'package.json'),'utf8').then(text=>String((JSON.parse(text) as {version?:unknown}).version??'0.0.0'),()=>'0.0.0');
   const id=newGenerationId(version),port=await this.freePort();
   active=await this.spawn({id,version,root,port,role:'active'});
   await this.host.log('generation '+id+' ('+version+') started on port '+port);
   if(!await this.#waitReady(active,180_000)){const exited=!await this.alive(active);await this.stop(active,{force:true}).catch(()=>undefined);throw new Error('Control 세대 '+id+(exited?'이(가) 시작 중 종료되었습니다':'이(가) 180초 안에 준비되지 않았습니다')+'; private/control.log 확인');}
  }
  this.switcher.state={...state,active,draining:state.draining.filter(item=>draining.some(live=>live.id===item.id))};
  await this.store.set(generationsFileName,JSON.stringify({...this.switcher.state,updatedAt:new Date().toISOString()}));
  await this.router.setTarget({id:active.id,port:active.port});
  await this.#record(active);
  for(const item of this.switcher.state.draining)this.#watchDrain(item);
  return active;
 }
 /** Handover probation: read and verify only. No forced recovery, promotion, service start or stop. */
 async adopt(verify:(target:RouterTarget)=>Promise<boolean>){
  const state=await readGenerationsFile(this.host.config.privateDir),active=state?.active;
  if(!state||!active||state.draining.length||!await this.alive(active)||!await this.health(active.port)||!await verify({id:active.id,port:active.port}))throw new Error('Could not adopt the live Control generation');
  this.switcher=new GenerationSwitcher(this.deps(),state);this.#listening=true;
 }
 /** One supervisor round: the active generation still runs (else ensure()), and a switch request is taken up. */
 async tick(){
  if(this.#switching)return;
  const active=this.switcher?.state.active;
  if(!active||!await this.alive(active))await this.ensure();
  await this.#takeRequest();
 }
 #watchDrain(old:GenerationProcess,maxDrainMs=this.host.mode.maxDrainMs){
  if(this.#drains.has(old.id)||!this.switcher)return;
  const switcher=this.switcher;
  const work=switcher.watchDrain(old,{maxDrainMs}).then(async result=>{await this.host.log('generation '+old.id+' ended after draining: '+result.outcome+(result.resumed?' ('+result.resumed+' run(s) continued in the active generation)':''));},
   async error=>{await this.host.log('draining generation '+old.id+' watch failed: '+(error instanceof Error?error.message:String(error)));}).finally(()=>this.#drains.delete(old.id));
  this.#drains.set(old.id,work);
 }
 async #takeRequest(){
  const raw=await this.store.get(switchRequestFile).catch(()=>undefined);
  if(!raw)return;
  let request:SwitchRequest;
  try{request=SwitchRequest.parse(JSON.parse(raw));}catch{return;}
  if(this.#handled.has(request.id))return;
  const previous=await this.store.get(switchResultFile).catch(()=>undefined);
  if(previous){try{if((JSON.parse(previous) as {id?:unknown}).id===request.id){this.#handled.add(request.id);return;}}catch{/* rewritten below */}}
  // Requests older than ten minutes were left by an update that gave up waiting.
  if(Date.now()-Date.parse(request.at)>600_000){this.#handled.add(request.id);return;}
  this.#handled.add(request.id);
  this.#switching=this.#switch(request).catch(async error=>{await this.#reply({id:request.id,outcome:'refused',reason:'supervisor 오류: '+(error instanceof Error?error.message:String(error)),active:this.switcher?.state.active?.id??null,draining:null,ownedByDraining:0});}).finally(()=>{this.#switching=null;});
 }
 async #reply(reply:SwitchReply){await this.store.set(switchResultFile,JSON.stringify(reply));}
 async #switch(request:SwitchRequest){
  const refuse=(reason:string)=>this.#reply({id:request.id,outcome:'refused',reason,active:this.switcher?.state.active?.id??null,draining:null,ownedByDraining:0});
  const switcher=this.switcher;
  if(!switcher?.state.active)return refuse('활성 세대가 없음');
  const releases=await realpath(join(this.host.config.home,'releases')).catch(()=>null);
  const root=await realpath(request.root).catch(()=>null);
  if(!releases||!root||!root.startsWith(releases+sep)||!await exists(join(root,controlEntry)))return refuse('새 릴리스 경로가 이 홈의 releases 아래 Control이 아님: '+request.root);
  if(switcher.state.draining.length)return this.#reply({id:request.id,outcome:'refused',reason:'이전 업데이트의 세대가 아직 작업을 마무리하는 중 ('+switcher.state.draining.map(item=>item.version).join(', ')+')',active:switcher.state.active.id,draining:switcher.state.draining[0]!.id,ownedByDraining:0});
  const old=switcher.state.active;
  await this.host.log('switch requested: '+old.version+' → '+request.version+' ('+root+')');
  const started=Date.now();
  const result=await switcher.switchTo({version:request.version,root});
  if(result.outcome==='rolled_back'){
   await this.host.log('switch to '+request.version+' rolled back at '+result.stage+': '+result.reason);
   await this.#record(old).catch(()=>undefined);
   return this.#reply({id:request.id,outcome:'rolled_back',reason:result.reason,active:old.id,draining:null,ownedByDraining:0});
  }
  await this.#record(result.active);
  const status=await this.client.call<{ownedRuns?:number;queuedRuns?:number}>(result.draining.port,'status',undefined,5_000).catch(()=>({ownedRuns:0,queuedRuns:0}));
  await this.host.log('switch to '+request.version+' done in '+(Date.now()-started)+' ms; '+result.draining.id+' drains with '+((status.ownedRuns??0)+(status.queuedRuns??0))+' run(s)');
  await this.#reply({id:request.id,outcome:'promoted',reason:null,active:result.active.id,draining:result.draining.id,ownedByDraining:(status.ownedRuns??0)+(status.queuedRuns??0)});
  this.#watchDrain(result.draining,request.maxDrainMs??this.host.mode.maxDrainMs);
 }
 /** Generations other than the active one (down stops them after the active one is quiesced). */
 draining(){return [...this.switcher?.state.draining??[]];}
 /** Stops the router: open connections get two seconds, then they are cut (the supervisor is going away; generations keep running). */
 async close(){const closing=this.router.close();await Promise.race([closing,delay(2_000)]);await this.router.close(true);await closing;this.#listening=false;}
}

export {generationDefaults};
