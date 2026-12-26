import {hostProfile} from './machine-profile.ts';
import {spawn} from 'node:child_process';
import {createHash,randomInt} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {BrowserAction,BrowserControl,BrowserImage,BrowserOwnerRequest,BrowserTab,browserMutations,type BrowserMonitor,type BrowserOwnerInput} from '@agent-os/contracts/browser';
import {BrowserStreamHub,type BrowserViewer,type StreamProcess} from './browser-stream.ts';

const MiB=1024*1024,gib=1024*MiB;
/** One headless Chromium, 1 GiB. Admission needs this plus a 1 GiB reserve measured inside the selected Docker engine. */
export const browserSandboxMemoryBytes=gib;
const unavailable=(message:string)=>new AppError('runtime_unavailable',message,503);
/**
 * stderr given back when the docker CLI itself is not installed (spawn ENOENT; a Linux host may run AgentOS without Docker).
 * No browser container can exist then: inspection reports none and removal has nothing to remove, so operator maintenance and
 * shutdown are not blocked. A CLI whose daemon is down still fails as before.
 */
export const dockerCliMissing='docker CLI is not installed (Cannot connect to the Docker daemon)';
const cancelled=()=>new AppError('operation_cancelled','브라우저 작업이 취소되었습니다.',409);
const Page=z.looseObject({tab:z.string(),url:z.string(),title:z.string()});
const Shot=Page.extend({mimeType:z.literal('image/png'),width:z.number().int().positive(),height:z.number().int().positive(),data:z.string().min(1)});
const Inspect=z.object({Id:z.string().regex(/^[a-f0-9]{64}$/),Image:z.string(),Config:z.object({Labels:z.record(z.string(),z.string())}),State:z.object({Running:z.boolean(),StartedAt:z.string()}),HostConfig:z.object({Privileged:z.boolean(),NetworkMode:z.string(),Memory:z.number(),Binds:z.array(z.unknown()).nullable().optional(),PortBindings:z.record(z.string(),z.unknown()).nullable().optional(),CapDrop:z.array(z.string()).nullable()})});
export type BrowserContainer=z.infer<typeof Inspect>;
const ImageInfo=z.object({Id:z.string().regex(/^sha256:[a-f0-9]{64}$/),Os:z.string(),Architecture:z.string(),Config:z.object({Labels:z.record(z.string(),z.string()).nullable().optional()})});
const Engine=z.object({OSType:z.string(),Architecture:z.string()});
const Network=z.object({Id:z.string(),Driver:z.string(),Scope:z.string(),Labels:z.record(z.string(),z.string()).nullable(),Options:z.record(z.string(),z.string()).nullable()});
export type DockerRun=(args:string[],options?:{input?:string;timeoutMs?:number;maxBytes?:number;signal?:AbortSignal})=>Promise<{stdout:string;stderr:string;code:number|null}>;
export type StreamSpawn=(args:string[])=>StreamProcess;
export interface BrowserSandboxOptions {home:string;dockerContext?:string;image?:string;idleMs?:number;dockerBinary?:string;run?:DockerRun;spawnStream?:StreamSpawn;scriptPath?:string}
export interface BrowserAuthority {actor:{kind:'main';id:string};assertCurrent:()=>Promise<void>}

function checkedUrl(value:string):string{
 let url:URL;try{url=new URL(value);}catch{throw new AppError('invalid_input','절대 URL이 필요합니다.',422);}
 if(value!=='about:blank'&&url.protocol!=='http:'&&url.protocol!=='https:')throw new AppError('invalid_input','http, https와 about:blank만 열 수 있습니다.',422);
 return value==='about:blank'?value:url.href;
}
/** Maps every owner UI gesture to one fixed controller command. Text is always passed after `--` so it can never be read as a flag. */
export function ownerArguments(input:BrowserOwnerInput):string[]{
 switch(input.kind){
  case 'new':return ['open',input.url===undefined?'about:blank':checkedUrl(input.url)];
  case 'navigate':return ['goto',checkedUrl(input.url)];
  case 'back':case 'forward':case 'reload':return [input.kind];
  case 'click':return ['clickxy',String(input.x),String(input.y)];
  case 'type':return ['typetext','--',input.text];
  case 'key':return ['key',input.key];
  case 'scroll':return ['wheel',String(input.x),String(input.y),String(input.deltaY)];
  case 'activate':case 'close':return [input.kind,input.tab];
 }
}
export function agentArguments(input:BrowserAction):string[]{
 const tab=(value?:string)=>value?['--tab',value]:[];
 switch(input.action){
  case 'status':case 'tabs':return ['tabs'];
  case 'open':return ['open',checkedUrl(input.url)];
  case 'goto':return [...tab(input.tab),'goto',checkedUrl(input.url)];
  case 'back':case 'forward':case 'reload':return [...tab(input.tab),input.action];
  case 'snapshot':return [...tab(input.tab),'snapshot',...input.maxChars===undefined?[]:['--max-chars',String(input.maxChars)]];
  case 'screenshot':return [...tab(input.tab),'screenshot'];
  case 'click':return [...tab(input.tab),'click',String(input.ref)];
  case 'type':return [...tab(input.tab),'type',String(input.ref),...input.submit?['--submit']:[],'--',input.text];
  case 'key':return [...tab(input.tab),'key',input.key];
  case 'scroll':return [...tab(input.tab),'scroll',input.direction,...input.pixels===undefined?[]:[String(input.pixels)]];
  case 'activate':case 'close':return [input.action,input.tab];
 }
}
const agentFixable=/^(usage|invalid_|url_|tab_|element_|ref_|no_history|navigation_failed)/;

export class BrowserSandboxService {
 private readonly hash:string;private readonly name:string;private readonly network:string;
 private readonly run:DockerRun;private readonly idleMs:number;private readonly spawnStream:StreamSpawn;private readonly hub:BrowserStreamHub;
 private control:{mode:'agent'|'owner';epoch:number}={mode:'agent',epoch:randomInt(1,2**31)};
 private owned:string|null=null;private startedAt:string|null=null;private lastError:string|null=null;
 private tail:Promise<unknown>=Promise.resolve();private idle?:NodeJS.Timeout;private scriptText?:string;private closed=false;private paused=false;
 constructor(private readonly options:BrowserSandboxOptions){
  this.hash=createHash('sha256').update(options.home).digest('hex').slice(0,12);
  this.name='aos-browser-'+this.hash;this.network='aos-browser-net-'+this.hash;
  this.idleMs=options.idleMs??hostProfile.browserIdleMs;
  this.run=options.run??this.dockerRunner();
  this.spawnStream=options.spawnStream??this.dockerStreamer();
  this.hub=new BrowserStreamHub({running:()=>this.isRunning(),spawn:()=>this.spawnRelay(),control:()=>({...this.control}),activity:()=>this.touch()});
 }
 private dockerEnvironment(){
  const context=this.options.dockerContext;
  return {PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C',LC_ALL:'C',DOCKER_HOST:context?undefined:process.env.DOCKER_HOST,DOCKER_CONTEXT:context?undefined:process.env.DOCKER_CONTEXT};
 }
 private dockerRunner():DockerRun{
  const context=this.options.dockerContext;
  const env=this.dockerEnvironment();
  return (args,run={})=>{
   const done=Promise.withResolvers<{stdout:string;stderr:string;code:number|null}>();
   const child=spawn(this.options.dockerBinary??'docker',[...context?['--context',context]:[],...args],{env,stdio:['pipe','pipe','pipe']});
   const out:Buffer[]=[];let bytes=0,over=false,stderr='',aborted=false;
   const kill=()=>{child.kill('SIGKILL');};
   const timer=setTimeout(kill,run.timeoutMs??30_000);
   const abort=()=>{aborted=true;kill();};
   run.signal?.addEventListener('abort',abort,{once:true});if(run.signal?.aborted)abort();
   child.stdout.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>(run.maxBytes??MiB)){over=true;kill();return;}out.push(chunk);});
   child.stderr.on('data',(chunk:Buffer)=>{if(stderr.length<8192)stderr+=chunk.toString('utf8');});
   child.stdin.on('error',()=>{});
   child.on('error',(error:NodeJS.ErrnoException)=>{clearTimeout(timer);run.signal?.removeEventListener('abort',abort);if(error.code==='ENOENT')done.resolve({stdout:'',stderr:dockerCliMissing,code:127});else done.reject(unavailable('Docker를 실행할 수 없습니다.'));});
   child.on('close',code=>{clearTimeout(timer);run.signal?.removeEventListener('abort',abort);if(aborted)done.reject(cancelled());else if(over)done.reject(new AppError('browser_output_limit','브라우저 응답이 제한을 넘었습니다.',502));else done.resolve({stdout:Buffer.concat(out).toString('utf8'),stderr,code});});
   child.stdin.end(run.input);
   return done.promise;
  };
 }
 /** A long-lived `docker exec` that runs the controller's live relay. The script goes in as an argument so stdin stays free for input. */
 private dockerStreamer():StreamSpawn{
  const context=this.options.dockerContext,env=this.dockerEnvironment();
  return args=>{
   const child=spawn(this.options.dockerBinary??'docker',[...context?['--context',context]:[],...args],{env,stdio:['pipe','pipe','ignore']});
   const exited=Promise.withResolvers<void>();
   child.once('close',()=>exited.resolve());child.once('error',()=>exited.resolve());
   child.stdin.on('error',()=>undefined);
   return {
    write:line=>{if(child.stdin.writable)child.stdin.write(line);},
    kill:()=>{child.stdin.end();setTimeout(()=>child.kill('SIGKILL'),1000).unref();},
    output:child.stdout,exited:exited.promise,
   };
  };
 }
 private async isRunning():Promise<boolean>{
  const info=await this.inspectOwn();
  return !!info?.State.Running&&this.owned===info.Id;
 }
 private async spawnRelay():Promise<StreamProcess>{
  const script=await this.script();
  return this.spawnStream(['exec','-i','--env','AOS_BROWSER_STREAM=1','--env','AOS_BROWSER_NO_LAUNCH=1','--env','HOME=/home/agent',this.name,'node','--input-type=module','-e',script]);
 }
 private serial<T>(work:()=>Promise<T>):Promise<T>{const next=this.tail.then(work,work);this.tail=next.catch(()=>{});return next;}
 private async docker(args:string[],message:string,options?:Parameters<DockerRun>[1]):Promise<string>{
  const result=await this.run(args,options);
  if(result.stderr===dockerCliMissing)throw unavailable('이 기기에는 Docker가 없어 격리 브라우저를 쓸 수 없습니다. 실제 Chrome/Chromium을 쓰는 브라우저 도구는 그대로 쓸 수 있습니다.');
  if(result.code!==0)throw unavailable(message);
  return result.stdout;
 }
 private async script():Promise<string>{return this.scriptText??=await readFile(this.options.scriptPath??fileURLToPath(new URL('../../../infra/desktop/aos-browser.mjs',import.meta.url)),'utf8');}
 private async imageInfo(){
  const reference=this.options.image??z.object({image:z.string().regex(/^.+@sha256:[a-f0-9]{64}$/)}).parse(JSON.parse(await readFile(new URL('../../../infra/image-identities.json',import.meta.url),'utf8'))['linux-computer']).image;
  const engine=Engine.parse(JSON.parse(await this.docker(['info','--format','{{json .}}'],'Docker 엔진에 연결할 수 없습니다.')));
  if(engine.OSType!=='linux'||!['aarch64','arm64','x86_64','amd64'].includes(engine.Architecture))throw unavailable('Linux Docker Engine이 필요합니다.');
  const architecture=['aarch64','arm64'].includes(engine.Architecture)?'arm64':'amd64';
  const [image]=z.array(ImageInfo).parse(JSON.parse(await this.docker(['image','inspect',reference],'브라우저 이미지가 현재 Docker 엔진에 없습니다. 호스트 운영자가 고정된 이미지를 준비해야 합니다.')));
  if(!image||image.Os!=='linux'||image.Architecture!==architecture||image.Config.Labels?.['ai.agent-os.image-role']!=='linux-computer')throw unavailable('현재 Docker 엔진 아키텍처용 고정 이미지가 필요합니다.');
  return image;
 }
 private labels(){return ['--label','ai.agent-os.browser.home='+this.hash,'--label','ai.agent-os.browser.kind=chromium'];}
 private async inspectOwn(){
  const result=await this.run(['container','inspect',this.name]);
  if(result.code!==0){if(/No such (?:container|object)/i.test(result.stderr)||result.stderr===dockerCliMissing)return null;throw unavailable('브라우저 컨테이너 상태를 확인할 수 없습니다.');}
  const [info]=z.array(Inspect).parse(JSON.parse(result.stdout));
  return info??null;
 }
 private async removeContainer(){
  const result=await this.run(['container','rm','-f',this.name]);
  if(result.code!==0&&!/No such (?:container|object)|failed to connect to the docker API|Cannot connect to the Docker daemon/i.test(result.stderr))throw unavailable('브라우저 컨테이너를 제거하지 못했습니다.');
  this.owned=null;this.startedAt=null;this.hub.stopped();
  // Best effort: the dedicated network is removed only when nothing is attached.
  await this.run(['network','rm',this.network]).catch(()=>undefined);
 }
 private async ensureNetwork(){
  const found=await this.run(['network','inspect',this.network]);
  if(found.code!==0){
   if(!/(?:No such network|network .* not found)/i.test(found.stderr))throw unavailable('브라우저 네트워크 상태를 확인할 수 없습니다.');
   await this.docker(['network','create','--driver=bridge','--opt','com.docker.network.bridge.enable_icc=false',...this.labels(),this.network],'브라우저 전용 네트워크를 만들 수 없습니다.');
   return;
  }
  const [network]=z.array(Network).parse(JSON.parse(found.stdout));
  if(!network||network.Driver!=='bridge'||network.Scope!=='local'||network.Options?.['com.docker.network.bridge.enable_icc']!=='false'||network.Labels?.['ai.agent-os.browser.home']!==this.hash)throw unavailable('브라우저 전용 네트워크의 소유권 또는 격리가 변경되었습니다.');
 }
 private async admit(imageId:string){
  const probe='const fs=require("node:fs");const m=/^MemAvailable:\\s+(\\d+) kB/m.exec(fs.readFileSync("/proc/meminfo","utf8"));if(!m)process.exit(1);console.log(JSON.stringify({freeMemoryBytes:Number(m[1])*1024}))';
  const out=await this.docker(['run','--rm','--user=1000:1000','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=32','--memory=134217728','--label','ai.agent-os.browser.kind=capacity-probe','--entrypoint=/usr/local/bin/node',imageId,'-e',probe],'Docker 엔진의 여유 메모리를 측정할 수 없습니다.',{timeoutMs:30_000});
  const {freeMemoryBytes}=z.object({freeMemoryBytes:z.number().int().nonnegative()}).parse(JSON.parse(out));
  if(freeMemoryBytes<browserSandboxMemoryBytes+gib)throw new AppError('capacity_exceeded','브라우저 샌드박스를 시작하기에 Docker 엔진의 여유 메모리가 부족합니다. 필요 '+(browserSandboxMemoryBytes+gib)+' bytes, 현재 '+freeMemoryBytes+' bytes. 기준은 낮추지 않습니다.',503);
 }
 private hardened(info:BrowserContainer){
  const host=info.HostConfig;
  return !host.Privileged&&host.NetworkMode===this.network&&host.Memory===browserSandboxMemoryBytes&&!host.Binds?.length&&!Object.keys(host.PortBindings??{}).length&&!!host.CapDrop?.some(value=>value.replace(/^CAP_/,'')==='ALL');
 }
 /** Operator maintenance: stop the browser and refuse new work until resume. */
 async pause():Promise<void>{this.paused=true;clearTimeout(this.idle);await this.serial(()=>this.removeContainer());}
 async resume():Promise<void>{this.paused=false;}
 /** Starts on demand and never adopts a container that this process did not create. */
 private async ensure(signal?:AbortSignal){
  if(this.closed)throw unavailable('브라우저 서비스가 종료되었습니다.');
  if(this.paused)throw unavailable('AgentOS가 유지보수 중이라 브라우저를 시작하지 않습니다.');
  const image=await this.imageInfo();
  const existing=await this.inspectOwn();
  if(existing){
   if(existing.Config.Labels['ai.agent-os.browser.home']!==this.hash)throw unavailable('같은 이름의 다른 리소스가 있어 브라우저를 시작하지 않았습니다.');
   if(existing.State.Running&&this.owned===existing.Id&&existing.Image===image.Id&&this.hardened(existing))return;
   await this.removeContainer();
  }
  signal?.throwIfAborted();
  await this.admit(image.Id);
  await this.ensureNetwork();
  const seccomp=fileURLToPath(new URL('../../../infra/desktop/chromium-seccomp.json',import.meta.url));
  const flags=['--headless=new','--user-data-dir=/tmp/profile','--remote-debugging-address=127.0.0.1','--remote-debugging-port=9222','--window-size=1280,800','--no-first-run','--no-default-browser-check','--password-store=basic','--disable-background-networking','--disable-component-update','--disable-sync','about:blank'];
  const id=(await this.docker(['create','--name',this.name,...this.labels(),'--network',this.network,'--ipc','private','--init','--restart=no','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--security-opt','seccomp='+seccomp,'--user','1000:1000','--memory',String(browserSandboxMemoryBytes),'--memory-swap',String(browserSandboxMemoryBytes),'--cpus','1','--pids-limit','256','--shm-size',String(256*MiB),'--tmpfs','/tmp:rw,nosuid,nodev,size=536870912,mode=1777','--tmpfs','/home/agent:rw,nosuid,nodev,size=134217728,uid=1000,gid=1000,mode=700','--env','HOME=/home/agent','--entrypoint','/usr/bin/chromium',image.Id,...flags],'브라우저 컨테이너를 만들 수 없습니다.')).trim();
  if(!/^[a-f0-9]{64}$/.test(id))throw unavailable('Docker가 유효한 컨테이너 ID를 반환하지 않았습니다.');
  this.owned=id;
  try{
   await this.docker(['container','start',this.name],'브라우저 컨테이너를 시작할 수 없습니다.');
   this.startedAt=new Date().toISOString();
   let ready=false;
   for(let attempt=0;attempt<40&&!ready;attempt++){
    signal?.throwIfAborted();
    ready=(await this.exec(['tabs'],signal,8000).then(()=>true,()=>false));
    if(!ready)await delay(500);
   }
   if(!ready)throw unavailable('Chromium이 제한 시간 안에 준비되지 않았습니다.');
   this.hub.started();
  }catch(error){await this.removeContainer().catch(()=>undefined);throw error;}
 }
 private async exec(args:string[],signal?:AbortSignal,timeoutMs=30_000):Promise<string>{
  const result=await this.run(['exec','-i','--env','AOS_BROWSER_NO_LAUNCH=1','--env','HOME=/home/agent',this.name,'node','--input-type=module','-',...args],{input:await this.script(),timeoutMs,maxBytes:26*MiB,signal});
  if(result.code!==0){
   const match=/aos-browser: ([a-z_0-9]+): (.*)/.exec(result.stderr);
   if(match){
    // Only failures the agent can act on carry the controller's own bounded text; anything else stays generic.
    const fixable=agentFixable.test(match[1]!);
    throw new AppError(fixable?'browser_'+match[1]:'browser_failed',fixable?match[2]!.slice(0,300):'브라우저 명령이 실패했습니다. 상태를 확인한 뒤 다시 시도할지 판단하세요.',fixable?422:502);
   }
   throw unavailable('브라우저 명령이 실행되지 않았습니다.');
  }
  return result.stdout;
 }
 private touch(){
  clearTimeout(this.idle);
  if(this.idleMs<=0)return;
  this.idle=setTimeout(()=>{void this.serial(()=>this.removeContainer()).catch(()=>undefined);},this.idleMs);this.idle.unref();
 }
 /** Remove a container left by a crashed Control process. Never adopts it. */
 async initialize():Promise<void>{
  await this.serial(async()=>{const existing=await this.inspectOwn();if(existing&&existing.Config.Labels['ai.agent-os.browser.home']===this.hash)await this.removeContainer();});
 }
 async monitor(signal?:AbortSignal,withImage=true):Promise<BrowserMonitor>{
  return this.serial(async()=>{
   const base={control:{...this.control},memoryBytes:browserSandboxMemoryBytes,sampledAt:new Date().toISOString()};
   let info:BrowserContainer|null;
   try{info=await this.inspectOwn();}catch(error){return {...base,state:'error' as const,tabs:[],page:null,image:null,startedAt:null,error:error instanceof AppError?error.message:'브라우저 상태를 확인할 수 없습니다.'};}
   if(!info?.State.Running||this.owned!==info.Id)return {...base,state:'stopped' as const,tabs:[],page:null,image:null,startedAt:null,error:this.lastError};
   try{
    const shot=withImage?Shot.parse(JSON.parse(await this.exec(['screenshot'],signal))):null;
    const tabs=z.array(BrowserTab).max(64).parse(JSON.parse(await this.exec(['tabs'],signal)));
    const foreground=tabs.find(tab=>tab.foreground)??tabs[0];
    const page=shot?{tab:shot.tab,url:shot.url,title:shot.title}:foreground?{tab:foreground.id,url:foreground.url,title:foreground.title}:null;
    return {...base,state:'running' as const,tabs,page,image:shot?BrowserImage.parse({mimeType:shot.mimeType,data:shot.data,width:shot.width,height:shot.height}):null,startedAt:this.startedAt,error:null};
   }catch(error){return {...base,state:'error' as const,tabs:[],page:null,image:null,startedAt:this.startedAt,error:error instanceof AppError?error.message:'브라우저 화면을 읽을 수 없습니다.'};}
  });
 }
 /** Owner start/stop/takeover/release. Takeover and release are compare-and-set on the controller epoch. */
 async ownerControl(body:unknown,signal?:AbortSignal){
  const request=BrowserControl.parse(body);
  return this.serial(async()=>{
   if(request.action==='start'){await this.ensure(signal);this.touch();this.lastError=null;return {control:{...this.control}};}
   if(request.action==='stop'){await this.removeContainer();clearTimeout(this.idle);this.control={mode:'agent',epoch:this.control.epoch+1};this.hub.controlChanged();return {control:{...this.control}};}
   if(request.expectedEpoch!==this.control.epoch)throw new AppError('revision_conflict','브라우저 제어권이 변경되었습니다. 화면을 새로 고친 뒤 다시 시도하세요.',409);
   if(request.action==='takeover'){this.control={mode:'owner',epoch:this.control.epoch+1};}
   else{if(this.control.mode!=='owner')throw new AppError('revision_conflict','소유자 제어 중이 아닙니다.',409);this.control={mode:'agent',epoch:this.control.epoch+1};}
   this.hub.controlChanged();
   return {control:{...this.control}};
  });
 }
 async ownerInput(body:unknown,signal?:AbortSignal){
  const request=BrowserOwnerRequest.parse(body);
  const argv=ownerArguments(request.input);
  return this.serial(async()=>{
   if(this.control.mode!=='owner'||this.control.epoch!==request.expectedEpoch)throw new AppError('revision_conflict','브라우저 제어권을 먼저 가져오세요. 이전 입력은 다시 보내지 않습니다.',409);
   await this.ensure(signal);
   await this.exec(argv,signal);this.touch();
   return {dispatched:true,control:{...this.control}};
  });
 }
 /** Agent tool. Observation stays available while the owner is in control; every state change is refused with no replay. */
 async agentAction(authority:BrowserAuthority,input:unknown,signal?:AbortSignal):Promise<unknown>{
  const request=BrowserAction.parse(input);
  const argv=agentArguments(request),mutation=(browserMutations as readonly string[]).includes(request.action);
  await authority.assertCurrent();
  return this.serial(async()=>{
   if(mutation&&this.control.mode==='owner')throw new AppError('browser_owner_control','소유자가 브라우저 제어권을 가져왔습니다. 소유자가 돌려줄 때까지 변경 동작을 보내지 마세요. 자동으로 재시도하지 않습니다.',409);
   await authority.assertCurrent();signal?.throwIfAborted();
   if(request.action==='status'){
    const info=await this.inspectOwn();
    const running=!!info?.State.Running&&this.owned===info.Id;
    return {action:'status',outcome:'observed',state:running?'running':'stopped',control:{...this.control},tabs:running?z.array(BrowserTab).parse(JSON.parse(await this.exec(['tabs'],signal))):[]};
   }
   await this.ensure(signal);
   signal?.throwIfAborted();
   const out=await this.exec(argv,signal);
   this.touch();
   const control={...this.control};
   switch(request.action){
    case 'screenshot':{const shot=Shot.parse(JSON.parse(out));return {action:'screenshot',outcome:'observed',control,page:{tab:shot.tab,url:shot.url,title:shot.title},image:{mimeType:shot.mimeType,data:shot.data,width:shot.width,height:shot.height}};}
    case 'snapshot':return {action:'snapshot',outcome:'observed',control,snapshot:out};
    case 'tabs':return {action:'tabs',outcome:'observed',control,tabs:z.array(BrowserTab).parse(JSON.parse(out))};
    default:return {action:request.action,outcome:'dispatched',control,result:JSON.parse(out)};
   }
  });
 }
 /** Owner live view over the viewer WebSocket. The relay runs only while the container is up and someone watches. */
 joinViewer(viewer:BrowserViewer):Promise<()=>void>{return this.hub.join(viewer);}
 viewerInput(viewer:BrowserViewer,raw:unknown):void{this.hub.input(viewer,raw);}
 async close():Promise<void>{
  this.closed=true;clearTimeout(this.idle);this.hub.dispose();
  await this.serial(()=>this.removeContainer()).catch(()=>undefined);
 }
}
