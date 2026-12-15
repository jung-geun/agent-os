import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createHash,randomInt,randomUUID} from 'node:crypto';
import {readFile,realpath} from 'node:fs/promises';
import {request as httpRequest,type ClientRequest} from 'node:http';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import {DesktopFrame} from '../../../packages/contracts/src/desktop.ts';
import {ScreenAction,ScreenBatchResult,ScreenControl,ScreenMonitor,ScreenReceipt,ScreenViewerInput,ScreenViewerRemove,type ScreenViewport} from '../../../packages/contracts/src/shell-screen.ts';
import {desktopDockerCommand} from '../../../packages/runtime/src/screen-docker.ts';
import type {TrustedMainInvocation} from './host-invocation.ts';
import {assertComputeBudget,releaseComputeReservation,MiB} from './compute-budget.ts';
import type {AgentPrincipalService} from './agent-principal.ts';
import {assertMainInvocationAdmission} from './host-invocation.ts';
import {cursorPath,imageHash,runActionBatch,settledCapture,speedProfile,type BatchOutcome,type SpeedProfile} from './computer-batch.ts';
import type {ScreenStep} from '../../../packages/contracts/src/shell-screen.ts';

/** A batch step after double_click became a two-click click; a single ComputerAction fits it too. */
type ScreenInputStep=Exclude<ScreenStep,{action:'double_click'}>;

export const shellScreenMemoryBytes=768*MiB;
// Fixture desktop + Dock + keyboard/type: cgroup memory.peak 335,134,720 bytes.
// Reserve the enforced 768 MiB limit (>2.4× measured peak), not summed process
// VmRSS, which double-counts Chromium shared mappings across renderers.
const recordSchema=z.object({id:z.uuid(),generation:z.number().int().positive(),name:z.string(),image:z.string().regex(/^(?:[a-zA-Z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/),imageId:z.string(),homeHash:z.string(),containerId:z.string().optional()}).strict();
const screenHttp=z.object({id:z.number().int().positive(),method:z.enum(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']),path:z.string().max(8192),headers:z.record(z.string(),z.union([z.string(),z.array(z.string()),z.undefined()])),body:z.string().max(24*MiB)}).strict();
const driverMessage=z.object({ready:z.boolean().optional(),sandbox:z.boolean().optional(),http:screenHttp.optional(),httpCancel:z.number().int().positive().optional(),id:z.number().int().positive().optional(),error:z.string().optional(),result:z.unknown().optional()}).strict();
const browserValue=z.object({result:z.object({value:z.unknown().optional()})});
const imageInfo=z.object({Id:z.string().regex(/^sha256:[a-f0-9]{64}$/),Architecture:z.string(),Os:z.string(),RepoDigests:z.array(z.string()).optional(),Config:z.object({User:z.string(),Volumes:z.record(z.string(),z.unknown()).nullable().optional()})});
const containerInfo=z.object({Id:z.string().regex(/^[a-f0-9]{64}$/),Name:z.string(),Image:z.string(),Config:z.object({Image:z.string(),User:z.string(),Entrypoint:z.array(z.string()).nullable(),Cmd:z.array(z.string()).nullable(),Labels:z.record(z.string(),z.string())}),HostConfig:z.object({NetworkMode:z.string(),IpcMode:z.string(),PidMode:z.string(),Privileged:z.boolean(),ReadonlyRootfs:z.boolean(),CapAdd:z.array(z.string()).nullable().optional(),CapDrop:z.array(z.string()).nullable(),Memory:z.number(),NanoCpus:z.number(),PidsLimit:z.number(),ShmSize:z.number(),Init:z.boolean(),UsernsMode:z.string().optional(),CgroupnsMode:z.string().optional(),Devices:z.array(z.unknown()).nullable().optional(),DeviceRequests:z.array(z.unknown()).nullable().optional(),PortBindings:z.record(z.string(),z.unknown()).nullable().optional(),SecurityOpt:z.array(z.string()),Tmpfs:z.record(z.string(),z.string())}),Mounts:z.array(z.object({Type:z.string(),Destination:z.string()})),State:z.object({Running:z.boolean()})});
type Record=z.infer<typeof recordSchema>;
const key='shell-screen-runtime';
const keepalive='setInterval(()=>{},3600000)';
const controlKey='shell-screen-owner-control';
const frameTtlMs=120000;
type ScreenAuthority={key:string;frameScope:string;actorId:string;source:{kind:'main'|'external';id:string};assertCurrent:()=>Promise<void>;binding?:()=>Promise<void>};
type ScreenSource={authority:ScreenAuthority;leaseUntil:number};
type Viewer={ownerId:string;input:ScreenViewerInput;expiresAt:number;focusedAt:number;reportedAt:number};
export interface ExternalComputerAuthority {connectionId:string;assertCurrent:()=>Promise<void>}
function fail(code:string,message:string,status=409):never{throw new AppError(code,message,status);}
const modifierBits:{[name:string]:number}={Alt:1,Ctrl:2,Super:4,Shift:8};
const screenKeys:{[name:string]:{key:string;code:string;vk:number;location?:number;text?:string}}={
 Ctrl:{key:'Control',code:'ControlLeft',vk:17,location:1},Alt:{key:'Alt',code:'AltLeft',vk:18,location:1},Shift:{key:'Shift',code:'ShiftLeft',vk:16,location:1},Super:{key:'Meta',code:'MetaLeft',vk:91,location:1},
 Return:{key:'Enter',code:'Enter',vk:13,text:'\r'},Tab:{key:'Tab',code:'Tab',vk:9},Escape:{key:'Escape',code:'Escape',vk:27},BackSpace:{key:'Backspace',code:'Backspace',vk:8},Delete:{key:'Delete',code:'Delete',vk:46},
 Home:{key:'Home',code:'Home',vk:36},End:{key:'End',code:'End',vk:35},Page_Up:{key:'PageUp',code:'PageUp',vk:33},Page_Down:{key:'PageDown',code:'PageDown',vk:34},Left:{key:'ArrowLeft',code:'ArrowLeft',vk:37},Up:{key:'ArrowUp',code:'ArrowUp',vk:38},Right:{key:'ArrowRight',code:'ArrowRight',vk:39},Down:{key:'ArrowDown',code:'ArrowDown',vk:40},
};
for(let index=0;index<26;index++){const letter=String.fromCharCode(97+index);screenKeys[letter]={key:letter,code:'Key'+letter.toUpperCase(),vk:65+index,text:letter};}
for(let index=0;index<10;index++)screenKeys[String(index)]={key:String(index),code:'Digit'+index,vk:48+index,text:String(index)};
for(let index=1;index<=12;index++)screenKeys['F'+index]={key:'F'+index,code:'F'+index,vk:111+index};
export interface ScreenDriver {start(record:Record):Promise<void>;alive():boolean;command(method:string,params?:object):Promise<unknown>;setToken?(token:string):void;close():Promise<void>}
/** CDP is carried by joined docker exec stdio, never by a published debugging port. */
class DockerScreenDriver implements ScreenDriver {
 private child?:ChildProcessWithoutNullStreams;private next=0;private closed=false;
 private pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
 private upstream=new Map<number,ClientRequest>();
 constructor(private options:Pick<ShellScreenOptions,'dockerContext'|'controlPort'|'origin'>,private token:string){}
 setToken(token:string){this.token=token;}
 alive(){return !this.closed&&!!this.child&&this.child.exitCode===null&&this.child.signalCode===null&&!this.child.stdin.destroyed;}
 async start(record:Record){
  const code=await readFile(new URL('../../../packages/runtime/src/shell-screen-runner.mjs',import.meta.url),'utf8');
  if(this.closed)throw new AppError('screen_closed','AgentOS screen startup was cancelled',503);
  const context=this.options.dockerContext;
  const child=spawn('docker',[...(context?['--context',context]:[]),'exec','-i',record.containerId!,'node','--input-type=module','-e',code],{stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,HOME:process.env.HOME,DOCKER_HOST:context?undefined:process.env.DOCKER_HOST,DOCKER_CONTEXT:context?undefined:process.env.DOCKER_CONTEXT}});this.child=child;child.stderr.resume();
  const ready=Promise.withResolvers<void>();
  const timer=setTimeout(()=>ready.reject(new AppError('screen_start_failed','AgentOS Chromium sandbox did not become ready',503)),30000);
  child.stdin.on('error',error=>{clearTimeout(timer);ready.reject(error);for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(error);}this.pending.clear();child.kill('SIGKILL');});
  child.once('error',error=>{clearTimeout(timer);ready.reject(error);});
  child.once('close',()=>{clearTimeout(timer);ready.reject(new AppError('screen_closed','AgentOS screen process stopped',503));for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(new Error('Screen stopped'));}this.pending.clear();});
  createInterface({input:child.stdout,crlfDelay:Infinity}).on('line',line=>{
   try{const value=driverMessage.parse(JSON.parse(line));if(value.ready===true&&value.sandbox===true){clearTimeout(timer);ready.resolve();return;}
    if(value.http){this.forward(value.http);return;}if(value.httpCancel){this.upstream.get(value.httpCancel)?.destroy();this.upstream.delete(value.httpCancel);return;}
    if(value.id===undefined)return;const request=this.pending.get(value.id);if(!request)return;this.pending.delete(value.id);clearTimeout(request.timer);value.error?request.reject(new Error(value.error)):request.resolve(value.result);
   }catch{ready.reject(new Error('Invalid screen protocol'));child.kill('SIGKILL');}
  });
  await ready.promise;
 }
 private forward(value:z.infer<typeof screenHttp>){
  const send=(response:object)=>{if(this.child&&!this.child.stdin.destroyed){if(this.child.stdin.writableLength>32*MiB){this.child.kill('SIGKILL');return;}this.child.stdin.write(JSON.stringify({httpResponse:response})+'\n');}};
  if(!Number.isSafeInteger(value.id)||this.upstream.size>=64||typeof value.path!=='string'||!value.path.startsWith('/')||value.path.startsWith('//')||value.path.includes('\\')||value.path.length>8192||!['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(value.method)||typeof value.body!=='string'||value.body.length>24*MiB){send({id:value.id,status:403,headers:{},end:true});return;}
  // Never forward browser-supplied credentials, host overrides, or hop headers.
  const headers:{[key:string]:string}={host:new URL(this.options.origin).host,authorization:'Bearer '+this.token,connection:'close'};
  for(const name of ['content-type','accept','last-event-id','if-none-match','range']){const header=value.headers[name];if(typeof header==='string')headers[name]=header;}
  if(value.headers?.origin)headers.origin=this.options.origin;
  const body=Buffer.from(value.body,'base64');headers['content-length']=String(body.length);
  const request=httpRequest({hostname:'127.0.0.1',port:this.options.controlPort,path:value.path,method:value.method,headers},reply=>{
   const {['set-cookie']:ignored,...safeHeaders}=reply.headers;send({id:value.id,status:reply.statusCode??502,headers:safeHeaders});
   reply.on('data',(chunk:Buffer)=>send({id:value.id,chunk:chunk.toString('base64')}));reply.on('end',()=>{this.upstream.delete(value.id);send({id:value.id,end:true});});reply.on('error',()=>{this.upstream.delete(value.id);send({id:value.id,end:true});});
  });
  this.upstream.set(value.id,request);request.on('error',()=>{this.upstream.delete(value.id);send({id:value.id,status:502,headers:{},end:true});});request.end(body);
 }
 command(method:string,params:object={}){
  if(!this.child||this.child.exitCode!==null||this.child.signalCode!==null||this.child.stdin.destroyed)return Promise.reject(new Error('Screen unavailable'));
  const id=++this.next;
  const pending=Promise.withResolvers<unknown>();
  const timer=setTimeout(()=>{this.pending.delete(id);pending.reject(new Error('Screen command timeout'));},20000);
  this.pending.set(id,{resolve:pending.resolve,reject:pending.reject,timer});this.child.stdin.write(JSON.stringify({id,method,params})+'\n');
  return pending.promise;
 }
 async close(){
  this.closed=true;
  for(const request of this.upstream.values())request.destroy();this.upstream.clear();const child=this.child;if(!child)return;this.child=undefined;
  if(child.exitCode!==null||child.signalCode!==null)return;
  const closed=Promise.withResolvers<void>();child.once('close',()=>closed.resolve());child.stdin.end();
  await Promise.race([closed.promise,delay(3000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await closed.promise;}
 }
}
export interface ShellScreenOptions {home:string;controlPort:number;origin:string;image:string;dockerContext?:string;idleMs?:number;principals:Pick<AgentPrincipalService,'mint'|'revoke'>;driver?:()=>ScreenDriver;docker?:typeof desktopDockerCommand;
 /** When a person last used the shared desktop (pointer or change, SharedDesktopService.ownerActivityAt); a later one pauses a batch. */
 humanActivity?:()=>number;
 /** computer.actionSpeed; read from the bound settings store when omitted. */
 speed?:()=>Promise<SpeedProfile>}
export class ShellScreenService {
 private inputUncertain=false;
 private epoch=randomInt(1,2**48-1);private ownerBlocked=false;private controlLoaded=false;private interrupt?:Promise<void>;private stopping=false;
 private cursor:{x:number;y:number}|null=null;private receipt:ScreenReceipt|null=null;
 private chain:Promise<unknown>=Promise.resolve();private record?:Record;private driver?:ScreenDriver;private token?:string;private expiresAt=0;private source?:ScreenSource;private frame?:{value:z.infer<typeof DesktopFrame>;scope:string;at:number;hash?:string};private timer?:NodeJS.Timeout;private closed=false;private paused=false;
 private viewers=new Map<string,Viewer>();private viewerSequence=0;private viewerTimer?:NodeJS.Timeout;
 private viewport:ScreenViewport={width:1280,height:720,source:'default',clientId:null};
 private appliedViewport?:{width:number;height:number};
 private retiredTokens=new Set<string>();
 private renewalTimer?:NodeJS.Timeout;private renewAt=0;
 constructor(private db:Database,private options:ShellScreenOptions){}
 initialize(){return this.serial(async()=>{await this.loadControl();await this.recover();});}
 private async loadControl(){if(this.controlLoaded)return;const [row]=await this.db.sql`SELECT value FROM settings WHERE key=${controlKey}`;if(row&&z.object({blocked:z.boolean()}).strict().parse(row.value).blocked)this.ownerBlocked=true;this.controlLoaded=true;}
 private async saveControl(blocked:boolean){await this.db.sql`INSERT INTO settings(key,value) VALUES(${controlKey},${this.db.sql.json({blocked})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;}
 async allocation(){
  const [row]=await this.db.sql`SELECT value FROM settings WHERE key=${key}`;if(!row)return;
  const record=recordSchema.parse(row.value),homeHash=createHash('sha256').update(await realpath(this.options.home)).digest('hex').slice(0,8);
  if(record.homeHash!==homeHash||record.name!==`agent-os-screen-${record.id}-${homeHash}`)fail('runtime_identity_mismatch','Screen allocation belongs to another installation');
  const container=await this.inspect(record);if(!container?.State.Running)return;
  const [held]=await this.db.sql`SELECT memory_bytes FROM compute_reservations WHERE resource_kind='shell-screen' AND resource_id=${record.id} AND generation=${record.generation} AND state='held'`;
  if(Number(held?.memory_bytes)!==shellScreenMemoryBytes)fail('service_unavailable','Screen allocation requires its exact held reservation',503);
  return container.Id;
 }
 private serial<T>(action:()=>Promise<T>):Promise<T>{const next=this.chain.then(action);this.chain=next.catch(()=>{});return next;}
 private docker(args:string[]){return (this.options.docker??desktopDockerCommand)(args,undefined,{context:this.options.dockerContext});}
 private labels(record:Record){return {'ai.agent-os.role':'shell-screen','ai.agent-os.screen-id':record.id,'ai.agent-os.home-hash':record.homeHash,'ai.agent-os.generation':String(record.generation)};}
 private async inspect(record:Record){
  const values=JSON.parse((await this.docker(['container','ls','--all','--no-trunc','--filter','name=^/'+record.name+'$','--format','{{json .ID}}'])).toString().trim()||'null');
  if(values===null){
   if(record.containerId){
    const retained=(await this.docker(['container','ls','--all','--no-trunc','--filter','id='+record.containerId,'--format','{{.ID}}'])).toString().trim();
    if(retained)fail('runtime_identity_mismatch','Screen container still exists under a different name; reservation retained');
   }
   return;
  }
  if(typeof values!=='string'||record.containerId&&values!==record.containerId)fail('runtime_identity_mismatch','Screen container identity changed');
  const current=z.array(containerInfo).length(1).parse(JSON.parse((await this.docker(['container','inspect',values])).toString()))[0]!;const host=current.HostConfig,config=current.Config;
  const seccomp=JSON.parse(await readFile(new URL('../../../infra/desktop/chromium-seccomp.json',import.meta.url),'utf8'));
  const actualSeccomp=host.SecurityOpt?.find((value:string)=>value.startsWith('seccomp='));
  if(current.Id!==values||current.Name!=='/'+record.name||current.Image!==record.imageId||config.Image!==record.image||config.User!=='1000:1000'||JSON.stringify(config.Entrypoint)!==JSON.stringify(['node'])||JSON.stringify(config.Cmd)!==JSON.stringify(['-e',keepalive])||Object.entries(this.labels(record)).some(([name,value])=>config.Labels?.[name]!==value)||host.NetworkMode!=='none'||host.IpcMode!=='private'||host.PidMode||host.Privileged||!host.ReadonlyRootfs||host.CapAdd?.length||JSON.stringify(host.CapDrop)!==JSON.stringify(['ALL'])||host.Memory!==shellScreenMemoryBytes||host.NanoCpus!==1000000000||host.PidsLimit!==256||host.ShmSize!==128*MiB||host.Init!==true||host.UsernsMode==='host'||host.CgroupnsMode==='host'||host.Devices?.length||host.DeviceRequests?.length||Object.keys(host.PortBindings??{}).length||host.SecurityOpt?.length!==2||!host.SecurityOpt.some((value:string)=>/^no-new-privileges(?::true|=true)?$/.test(value))||!actualSeccomp||JSON.stringify(JSON.parse(actualSeccomp.slice(8)))!==JSON.stringify(seccomp))fail('runtime_identity_mismatch','Screen isolation or immutable identity changed');
  const mounts=current.Mounts.filter(mount=>mount.Type!=='tmpfs');
  if(mounts.length||current.Mounts.some(mount=>mount.Type==='tmpfs'&&mount.Destination!=='/tmp')||JSON.stringify(Object.keys(host.Tmpfs??{}).sort())!==JSON.stringify(['/tmp']))fail('runtime_identity_mismatch','Screen mounts expose unapproved authority');
  return current;
 }
 private async save(record:Record){await this.db.sql`INSERT INTO settings(key,value) VALUES(${key},${this.db.sql.json(record)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;this.record=record;}
 private async remove(record:Record){
  const current=await this.inspect(record);
  if(current){await this.docker(['container','stop','--time','5',current.Id]);await this.inspect(record);await this.docker(['container','rm',current.Id]);}
  if(await this.inspect(record))fail('operation_uncertain','Screen removal is unconfirmed',503);
  await this.db.tx(async sql=>{await releaseComputeReservation(sql,{resourceKind:'shell-screen',resourceId:record.id,generation:record.generation},'deleted');await sql`DELETE FROM settings WHERE key=${key}`;});this.record=undefined;
 }
 private async recover(){if(this.record)return;const [row]=await this.db.sql`SELECT value FROM settings WHERE key=${key}`;if(row){const record=recordSchema.parse(row.value);const hash=createHash('sha256').update(await realpath(this.options.home)).digest('hex').slice(0,8);if(record.homeHash!==hash||record.name!==`agent-os-screen-${record.id}-${hash}`)fail('runtime_identity_mismatch','Screen recovery belongs to another installation');await this.remove(record);}}
 private touch(){
  const source=this.source;if(!source)return;
  source.leaseUntil=Date.now()+(this.options.idleMs??120000);clearTimeout(this.timer);
  this.timer=setTimeout(()=>{
   if(this.source!==source||Date.now()<source.leaseUntil)return;
   this.epoch++;this.frame=undefined;this.cursor=null;
   void this.serial(async()=>{if(this.source===source)await this.stopOwned();}).catch(()=>{this.inputUncertain=true;});
  },Math.max(1,source.leaseUntil-Date.now()));this.timer.unref();
 }
 private async assertSource(source:ScreenSource){
  if(this.source!==source||Date.now()>=source.leaseUntil||this.closed||this.paused||this.ownerBlocked)fail('screen_authority_revoked','AgentOS screen source lease ended');
  await source.authority.binding?.();
  if(this.source!==source||Date.now()>=source.leaseUntil||this.closed||this.paused||this.ownerBlocked)fail('screen_authority_revoked','AgentOS screen source lease ended');
 }
 private armTokenRenewal(){
  clearTimeout(this.renewalTimer);
  const source=this.source;if(!source||!this.driver?.alive())return;
  const now=Date.now();this.renewAt=now+Math.max(1,Math.floor((this.expiresAt-now)*.8));
  this.renewalTimer=setTimeout(()=>{
   this.renewalTimer=undefined;
   void this.serial(async()=>{
    if(this.source!==source||!this.driver?.alive()||this.ownerBlocked||this.stopping||this.closed||this.paused)return;
    try{await this.renewToken(true);}
    catch{
     this.epoch++;this.frame=undefined;this.cursor=null;this.inputUncertain=true;
     await this.stopOwned();
    }
   }).catch(()=>{this.inputUncertain=true;});
  },this.renewAt-now);this.renewalTimer.unref();
 }
 private async renewToken(scheduled=false){
  const source=this.source!;await this.assertSource(source);
  if(!scheduled&&Date.now()<this.renewAt)return;
  if(!this.driver?.setToken)fail('screen_token_renewal_failed','Screen driver cannot renew its scoped principal',503);
  const grant=await this.options.principals.mint({actor:{kind:'main',id:source.authority.actorId},purpose:'screen',...source.authority.binding?{assertCurrent:()=>this.assertSource(source)}:{}});
  const previous=this.token;this.token=grant.token;this.expiresAt=Date.parse(grant.expiresAt);this.driver.setToken(grant.token);
  if(previous){this.retiredTokens.add(previous);await this.options.principals.revoke(previous);this.retiredTokens.delete(previous);}
  this.armTokenRenewal();
 }
 private async start(authority:ScreenAuthority,assertCurrent:()=>Promise<void>,signal?:AbortSignal){
  await assertCurrent();
  if(this.closed||this.paused||this.ownerBlocked)fail('service_unavailable','AgentOS screen admission is paused, owner-blocked or closing',503);
  if(this.source&&this.source.authority.key!==authority.key&&this.driver?.alive()&&!this.inputUncertain&&Date.now()<this.source.leaseUntil){
   let current=true;
   try{await this.assertSource(this.source);}
   catch(error){
    if(!(error instanceof AppError)||error.status!==401&&error.status!==403&&error.code!=='screen_authority_revoked')throw error;
    current=false;
   }
   if(current)fail('screen_source_conflict','Another source currently controls the AgentOS computer');
  }
  if(this.driver?.alive()&&!this.inputUncertain&&this.source?.authority.key===authority.key&&Date.now()<this.source.leaseUntil){await this.renewToken();this.touch();return;}
  if(this.driver||this.record){await this.stopOwned();this.frame=undefined;this.cursor=null;}await this.recover();
  const home=await realpath(this.options.home),homeHash=createHash('sha256').update(home).digest('hex').slice(0,8),id=randomUUID();
  // A hard cgroup limit bounds allocations; admission reserves the whole limit.
  const reservation={resourceKind:'shell-screen' as const,resourceId:id,generation:1,memoryBytes:shellScreenMemoryBytes};
  const image=z.array(imageInfo).length(1).parse(JSON.parse((await this.docker(['image','inspect',this.options.image])).toString()))[0]!;
  if(image.Architecture!=='arm64'||image.Os!=='linux'||Object.keys(image.Config.Volumes??{}).length||!['1000:1000','1000','agent','agent:agent'].includes(image.Config.User)||image.Id!==this.options.image&&!image.RepoDigests?.includes(this.options.image))fail('runtime_identity_mismatch','Screen requires the immutable nonroot ARM64 desktop image');
  const record:Record={id,generation:1,name:`agent-os-screen-${id}-${homeHash}`,image:this.options.image,imageId:image.Id,homeHash};
  await this.db.tx(async sql=>{await assertComputeBudget(sql,reservation);await sql`INSERT INTO settings(key,value) VALUES(${key},${sql.json(record)})`;});this.record=record;
  try{
   const source:ScreenSource={authority,leaseUntil:Date.now()+(this.options.idleMs??120000)};this.source=source;
   const grant=await this.options.principals.mint({actor:{kind:'main',id:authority.actorId},purpose:'screen',...authority.binding?{assertCurrent:()=>this.assertSource(source)}:{}});this.token=grant.token;this.expiresAt=Date.parse(grant.expiresAt);await assertCurrent();
   const seccomp=new URL('../../../infra/desktop/chromium-seccomp.json',import.meta.url).pathname;
   await this.docker(['container','create','--name',record.name,'--network','none','--ipc','private','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--security-opt','seccomp='+seccomp,'--user','1000:1000','--init','--memory',String(shellScreenMemoryBytes),'--cpus','1','--pids-limit','256','--shm-size',String(128*MiB),'--tmpfs','/tmp:rw,nosuid,nodev,mode=1777,size=268435456',...Object.entries(this.labels(record)).flatMap(([name,value])=>['--label',name+'='+value]),'--entrypoint','node',record.image,'-e',keepalive]);
   const current=await this.inspect(record);if(!current)fail('operation_uncertain','Screen container creation unconfirmed',503);record.containerId=current.Id;await this.save(record);
   await this.docker(['container','start',current.Id]);await assertCurrent();
   const driver=this.options.driver?.()??new DockerScreenDriver(this.options,this.token!);this.driver=driver;
   const abort=()=>{if(this.driver===driver){void this.interruptOwned().catch(()=>{});}};
   signal?.addEventListener('abort',abort,{once:true});
   try{
    await assertCurrent();await driver.start(record);this.appliedViewport={width:1280,height:720};await assertCurrent();this.armTokenRenewal();
    for(let i=0;i<100;i++){await assertCurrent();const result=browserValue.parse(await driver.command('Runtime.evaluate',{expression:'Boolean(document.querySelector(".web-desktop"))',returnByValue:true}));if(result.result.value){this.touch();return;}await delay(100,undefined,{signal});}
    fail('screen_start_failed','AgentOS desktop did not render',503);
   }finally{signal?.removeEventListener('abort',abort);}
  }catch(error){await this.stopOwned();throw error;}
 }
 private interruptOwned(){
  clearTimeout(this.renewalTimer);this.renewalTimer=undefined;
  if(this.interrupt)return this.interrupt;
  const driver=this.driver,tokens=[...this.retiredTokens,...(this.token?[this.token]:[])];
  const joined=Promise.allSettled([...tokens.map(token=>this.options.principals.revoke(token)),driver?.close()??Promise.resolve()]).then(results=>{
   const rejected=results.find(result=>result.status==='rejected');if(rejected?.status==='rejected')throw rejected.reason;
   if(this.driver===driver)this.driver=undefined;for(const token of tokens){this.retiredTokens.delete(token);if(this.token===token)this.token=undefined;}
  });
  this.interrupt=joined;void joined.finally(()=>{if(this.interrupt===joined)this.interrupt=undefined;}).catch(()=>{});return joined;
 }
 private async stopOwned(){
  clearTimeout(this.timer);this.frame=undefined;this.source=undefined;this.cursor=null;this.receipt=null;this.appliedViewport=undefined;
  await this.interruptOwned();
  if(this.record)await this.remove(this.record);
  this.inputUncertain=false;
 }
 stop(){this.epoch++;this.frame=undefined;this.cursor=null;return this.serial(async()=>{await this.recover();await this.stopOwned();});}
 pause(){this.paused=true;return this.stop();}
 async resume(){if(this.closed)fail('service_unavailable','AgentOS screen is closed',503);await this.chain;this.paused=false;}
 close(){this.closed=true;clearTimeout(this.viewerTimer);this.viewers.clear();return this.stop();}
 private nativeAuthority(invocation:TrustedMainInvocation):ScreenAuthority{
  return {key:JSON.stringify(['main',invocation.sessionKey,invocation.sessionId]),frameScope:JSON.stringify(['main',invocation.sessionKey,invocation.sessionId,invocation.nativeExecutionRunId]),actorId:invocation.sessionId,source:{kind:'main',id:invocation.sessionId},assertCurrent:()=>assertMainInvocationAdmission(this.db.sql,invocation)};
 }
 private async assertAuthority(authority:ScreenAuthority,signal?:AbortSignal,epoch=this.epoch){
  signal?.throwIfAborted();if(this.closed||this.paused||this.ownerBlocked)fail('service_unavailable','AgentOS screen admission is paused, owner-blocked or closing',503);
  if(epoch!==this.epoch)fail('screen_authority_revoked','AgentOS screen authority changed; observe again');
  await authority.assertCurrent();signal?.throwIfAborted();
  if(epoch!==this.epoch||this.ownerBlocked)fail('screen_authority_revoked','AgentOS screen authority changed; observe again');
 }
 async assertFrameCurrent(invocation:TrustedMainInvocation,frame:z.infer<typeof DesktopFrame>){
  this.selectViewport();const authority=this.nativeAuthority(invocation);await this.assertAuthority(authority);
  if(this.frame?.value.frameId!==frame.frameId||this.frame.scope!==authority.frameScope||Date.now()-this.frame.at>frameTtlMs||frame.controlEpoch!==this.epoch||frame.generation!==this.record?.generation||frame.desktopId!==this.record?.id||!this.source||Date.now()>=this.source.leaseUntil||!this.driver?.alive())fail('screen_stale_frame','AgentOS screen image was invalidated');
 }
 ownerControl(input:unknown){
  const action=ScreenControl.parse(input);
  if(action.action==='allow')return this.serial(async()=>{
   if(action.expectedEpoch!==this.epoch)fail('screen_epoch_conflict','Screen control changed; refresh before trying again');
   if(this.inputUncertain||this.stopping)fail('screen_cleanup_required','Confirm screen termination with Stop before allowing new control');
   await this.loadControl();await this.saveControl(false);
   if(action.expectedEpoch!==this.epoch){await this.saveControl(true);fail('screen_epoch_conflict','Screen control changed; refresh before trying again');}
   this.ownerBlocked=false;this.epoch++;return this.monitorValue();
  });
  // Fence synchronously, before joining a queued action or any native I/O.
  this.ownerBlocked=true;this.epoch++;this.frame=undefined;this.cursor=null;this.receipt=null;this.stopping=true;
  clearTimeout(this.timer);
  const interrupted=this.interruptOwned();void interrupted.catch(()=>{});
  return this.serial(async()=>{
   try{await this.loadControl();await this.saveControl(true);await interrupted;await this.recover();await this.stopOwned();return this.monitorValue();}
   catch(error){this.inputUncertain=true;throw error;}
   finally{this.stopping=false;}
  }).then(()=>this.monitorValue());
 }
 private selectViewport(){
  const now=Date.now();for(const [key,viewer]of this.viewers)if(viewer.expiresAt<=now)this.viewers.delete(key);
  const visible=[...this.viewers.values()].filter(viewer=>viewer.input.visible);
  const focused=visible.filter(viewer=>viewer.input.focused).sort((a,b)=>b.focusedAt-a.focusedAt);
  const selected=focused[0]??visible.sort((a,b)=>b.reportedAt-a.reportedAt)[0];
  const next:ScreenViewport=selected?{width:selected.input.width,height:selected.input.height,source:'owner',clientId:selected.input.clientId}:{width:1280,height:720,source:'default',clientId:null};
  if(next.width!==this.viewport.width||next.height!==this.viewport.height){
   // Fence coordinates synchronously, not after a queued CDP resize settles.
   this.epoch++;this.frame=undefined;this.cursor=null;this.receipt=null;
  }
  this.viewport=next;clearTimeout(this.viewerTimer);
  if(this.viewers.size&&!this.closed){
   const expiry=Math.min(...[...this.viewers.values()].map(viewer=>viewer.expiresAt));
   this.viewerTimer=setTimeout(()=>{this.selectViewport();void this.serial(()=>this.applyViewport()).catch(()=>{});},Math.max(1,expiry-Date.now()));this.viewerTimer.unref();
  }
 }
 viewer(ownerId:string,input:unknown){
  if(this.closed)fail('service_unavailable','AgentOS screen is closed',503);
  const value=ScreenViewerInput.parse(input),key=JSON.stringify([ownerId,value.clientId]),previous=this.viewers.get(key),sequence=++this.viewerSequence;
  this.viewers.set(key,{ownerId,input:value,expiresAt:Date.now()+30000,reportedAt:sequence,focusedAt:value.focused&&value.visible?(previous?.input.focused&&previous.input.visible?previous.focusedAt:sequence):0});
  this.selectViewport();
  return this.serial(async()=>{await this.loadControl();await this.applyViewport();return this.monitorValue();});
 }
 removeViewer(ownerId:string,input:unknown){
  const value=ScreenViewerRemove.parse(input);this.viewers.delete(JSON.stringify([ownerId,value.clientId]));this.selectViewport();
  return this.serial(async()=>{await this.loadControl();await this.applyViewport();return this.monitorValue();});
 }
 private async applyViewport(){
  const driver=this.driver;if(!driver?.alive()||this.ownerBlocked||this.stopping)return;
  try{
   while(driver===this.driver&&driver.alive()&&!this.ownerBlocked&&!this.stopping){
    const target={width:this.viewport.width,height:this.viewport.height};
    if(this.appliedViewport?.width===target.width&&this.appliedViewport.height===target.height)return;
    await driver.command('Emulation.setDeviceMetricsOverride',{...target,deviceScaleFactor:1,mobile:false});
    await this.capture(driver,target);
    if(driver!==this.driver)return;this.appliedViewport=target;
   }
  }catch(error){this.inputUncertain=true;this.frame=undefined;await this.stopOwned();throw error;}
 }
 private monitorValue(image:ScreenMonitor['image']=null,frame:ScreenMonitor['frame']=null):ScreenMonitor{
  return ScreenMonitor.parse({target:'isolated-agentos-browser',mode:this.inputUncertain?'uncertain':this.stopping?'stopping':this.ownerBlocked?'blocked':this.driver?.alive()?'agent':'idle',controlEpoch:this.epoch,desktopId:this.record?.id??null,generation:this.record?.generation??null,viewport:this.viewport,source:this.source?.authority.source??null,cursor:this.cursor,receipt:this.receipt,sampledAt:new Date().toISOString(),image,frame});
 }
 monitor(){
  this.selectViewport();
  return this.serial(async()=>{
   await this.loadControl();this.selectViewport();await this.applyViewport();const driver=this.driver,record=this.record,epoch=this.epoch;
   if(!driver?.alive()||!record||this.ownerBlocked||this.stopping)return this.monitorValue();
   await this.inspect(record);const image=await this.capture(driver);
   if(epoch!==this.epoch||driver!==this.driver||this.ownerBlocked)return this.monitorValue();
   return this.monitorValue(image,DesktopFrame.parse({frameId:randomUUID(),width:this.viewport.width,height:this.viewport.height,desktopId:record.id,generation:record.generation,controlEpoch:epoch}));
  });
 }
 private async capture(driver:ScreenDriver,viewport:{width:number;height:number}=this.viewport){
  const image=z.object({data:z.string().max(24*MiB)}).parse(await driver.command('Page.captureScreenshot',{format:'png',captureBeyondViewport:false}));
  const png=Buffer.from(image.data,'base64');if(png.length<33||!png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||png.toString('ascii',12,16)!=='IHDR'||png.readUInt32BE(16)!==viewport.width||png.readUInt32BE(20)!==viewport.height)fail('screen_invalid_image','Chromium returned an invalid screen PNG',502);
  return {data:image.data,mimeType:'image/png' as const};
 }
 computer(invocation:TrustedMainInvocation,input:unknown,signal?:AbortSignal){return this.operate(this.nativeAuthority(invocation),input,signal);}
 externalComputer(authority:ExternalComputerAuthority,input:unknown,signal?:AbortSignal){
  const id=z.string().min(1).max(900).parse(authority.connectionId),key=JSON.stringify(['external',id]);
  return this.operate({key,frameScope:key,actorId:'external:'+id,source:{kind:'external',id},assertCurrent:authority.assertCurrent,binding:authority.assertCurrent},input,signal);
 }
 private operate(authority:ScreenAuthority,input:unknown,signal?:AbortSignal){
  this.selectViewport();const epoch=this.epoch;
  return this.serial(async()=>{
   await this.loadControl();this.selectViewport();const assertCurrent=()=>this.assertAuthority(authority,signal,epoch);
   await assertCurrent();const action=ScreenAction.parse(input);
   // A batch is checked step by step exactly like single calls, before anything is dispatched: a risky step refuses the whole batch.
   const steps:ScreenInputStep[]|null=action.action==='batch'?action.actions.map(step=>step.action==='double_click'?{action:'click',x:step.x,y:step.y,button:'left',clicks:2,...step.risk?{risk:step.risk}:{}}:step):null;
   const risky=action.action==='batch'?action.actions.some(step=>'risk'in step&&step.risk):action.action!=='screenshot'&&action.risk;
   if(authority.source.kind==='external'&&risky)fail('screen_owner_approval_required','Consequential external computer actions require owner handling; this connection cannot grant approval',403);
   if(action.action!=='screenshot'&&(!this.frame||this.frame.value.frameId!==action.frameId||this.frame.scope!==authority.frameScope||this.frame.value.controlEpoch!==epoch||this.frame.value.generation!==this.record?.generation||Date.now()-this.frame.at>frameTtlMs||!this.driver?.alive()||!this.source||Date.now()>=this.source.leaseUntil))fail('screen_stale_frame','Observe a fresh AgentOS screen before acting');
   // The screen the agent acted on: an equal screen afterwards is reported as unchanged.
   const previousHash=action.action==='screenshot'?undefined:this.frame?.hash;
   try{await this.start(authority,assertCurrent,signal);await assertCurrent();}
   catch(error){
    if(signal?.aborted&&this.source?.authority.key===authority.key){this.epoch++;this.frame=undefined;this.inputUncertain=true;await this.stopOwned();}
    signal?.throwIfAborted();throw error;
   }
   const source=this.source!,driver=this.driver!;let dispatched=false,neutral=true,interrupted:Promise<void>|undefined;
   const profile=await (this.options.speed??speedProfile)();
   const abort=()=>{
    if(this.source!==source||this.driver!==driver)return;
    this.frame=undefined;this.cursor=null;this.epoch++;
    interrupted=this.interruptOwned();void interrupted.catch(()=>{});
   };
   signal?.addEventListener('abort',abort,{once:true});
   try{
    await assertCurrent();await this.applyViewport();await assertCurrent();await this.inspect(this.record!);await assertCurrent();
    let outcome:BatchOutcome|null=null;
    if(action.action!=='screenshot'){
     const single=action.action==='batch'?null:action,list:ScreenInputStep[]=steps??(single?[single]:[]);
     list.forEach((step,index)=>{
      const bounds=(point:{x:number;y:number})=>{if(point.x>=this.viewport.width||point.y>=this.viewport.height)fail('screen_out_of_bounds',(steps?'Step '+(index+1)+' ('+step.action+'): ':'')+'Screen coordinates exceed the observed image',400);};
      if('x'in step)bounds(step);if(step.action==='drag')bounds(step.start);
     });
     this.frame=undefined;dispatched=true;
     let lastMousePosition:{x:number;y:number}|undefined;
     const move=async(point:{x:number;y:number},buttons=0)=>{
      // computer.actionSpeed slow animates the pointer from where it is; a held button always moves in the drag's own steps.
      const path=buttons?[point]:cursorPath(this.cursor,point,profile);
      for(let index=0;index<path.length;index++){
       const at=path[index]!;
       await assertCurrent();await driver.command('Input.dispatchMouseEvent',{type:'mouseMoved',x:at.x,y:at.y,...buttons?{button:'left',buttons}:{}});
       lastMousePosition={x:at.x,y:at.y};await assertCurrent();this.cursor=lastMousePosition;
       if(index<path.length-1)await delay(Math.round(profile.moveMs/path.length),undefined,{signal});
      }
     };
     const dispatch=async(step:Exclude<ScreenInputStep,{action:'wait'}>)=>{
      if(step.action==='drag'){
       await move(step.start);
       try{
        await assertCurrent();neutral=false;await driver.command('Input.dispatchMouseEvent',{type:'mousePressed',...step.start,button:'left',buttons:1,clickCount:1});
        for(let index=1;index<=10;index++)await move({x:Math.round(step.start.x+(step.x-step.start.x)*index/10),y:Math.round(step.start.y+(step.y-step.start.y)*index/10)},1);
       }finally{await driver.command('Input.dispatchMouseEvent',{type:'mouseReleased',x:lastMousePosition?.x??step.start.x,y:lastMousePosition?.y??step.start.y,button:'left',buttons:0,clickCount:1});neutral=true;}
      }else if('x'in step)await move(step);
      if(step.action==='click'){
       for(let count=1;count<=step.clicks;count++){
        await assertCurrent();
        try{neutral=false;await driver.command('Input.dispatchMouseEvent',{type:'mousePressed',x:step.x,y:step.y,button:step.button,clickCount:count});}
        finally{await driver.command('Input.dispatchMouseEvent',{type:'mouseReleased',x:step.x,y:step.y,button:step.button,clickCount:count});neutral=true;}
       }
      }
      if(step.action==='type'){await assertCurrent();await driver.command('Input.insertText',{text:step.text});}
      if(step.action==='scroll'){await assertCurrent();await driver.command('Input.dispatchMouseEvent',{type:'mouseWheel',x:step.x,y:step.y,deltaX:(step.direction==='left'?-1:step.direction==='right'?1:0)*step.amount*100,deltaY:(step.direction==='up'?-1:step.direction==='down'?1:0)*step.amount*100});}
      if(step.action==='key'){
       let modifiers=0;const pressed:string[]=[];
       try{for(const name of step.keys){
        const info=screenKeys[name]!;await assertCurrent();modifiers|=modifierBits[name]??0;
        const text=!(modifiers&7)&&info.text?((modifiers&8)?info.text.toUpperCase():info.text):undefined;
        pressed.push(name);neutral=false;await driver.command('Input.dispatchKeyEvent',{type:text?'keyDown':'rawKeyDown',key:info.key.length===1&&(modifiers&8)?info.key.toUpperCase():info.key,code:info.code,windowsVirtualKeyCode:info.vk,modifiers,location:info.location??0,...text?{text,unmodifiedText:info.text}:{}});
       }}finally{
        // Releases are cleanup, never contingent on still-current authority.
        for(const name of pressed.reverse()){const info=screenKeys[name]!;modifiers&=~(modifierBits[name]??0);await driver.command('Input.dispatchKeyEvent',{type:'keyUp',key:info.key,code:info.code,windowsVirtualKeyCode:info.vk,modifiers,location:info.location??0});}
        neutral=true;
       }
      }
     };
     if(steps){
      // A person using the shared desktop after the batch began pauses it before its next step (사용자 우선).
      const began=Date.now();
      outcome=await runActionBatch(steps,{
       name:step=>step.action,waitMs:step=>step.action==='wait'?step.ms:undefined,gapMs:profile.gapMs,signal,
       userActive:()=>(this.options.humanActivity?.()??0)>began,
       perform:async(step,index)=>{
        if(step.action==='wait')return;
        try{await dispatch(step);}
        catch(error){if(error instanceof Error&&!signal?.aborted)error.message='Step '+(index+1)+'/'+steps.length+' ('+step.action+'): '+error.message;throw error;}
       },
       // A failed native dispatch leaves input uncertain: it ends the screen below exactly like a failed single action.
       fatal:()=>true,
      });
     }else if(single)await dispatch(single);
     await delay(150,undefined,{signal});
    }
    await assertCurrent();
    // An observation is one capture; after acting, the screen is captured once it stopped changing (bounded by the speed profile).
    const settled=action.action==='screenshot'?null:await settledCapture(()=>this.capture(driver),{intervalMs:profile.settleIntervalMs,maxMs:profile.settleMaxMs,signal});
    const image=settled?.image??await this.capture(driver);await assertCurrent();
    const hash=settled?.hash??imageHash(image.data);
    const frame=DesktopFrame.parse({frameId:randomUUID(),width:this.viewport.width,height:this.viewport.height,desktopId:this.record!.id,generation:this.record!.generation,controlEpoch:epoch});
    const receipt=ScreenReceipt.parse({id:randomUUID(),action:action.action,sourceFrameId:action.action==='screenshot'?null:action.frameId,frameId:frame.frameId,desktopId:frame.desktopId,generation:frame.generation,controlEpoch:epoch,completedAt:new Date().toISOString(),outcome:'dispatched'});
    this.frame={value:frame,scope:authority.frameScope,at:Date.now(),hash};this.receipt=receipt;this.touch();
    const unchanged=previousHash!==undefined&&previousHash===hash;
    return {frame,image,receipt,...unchanged?{unchanged:true as const}:{},...outcome?{batch:ScreenBatchResult.parse(outcome)}:{}};
   }catch(error){
    const resized=neutral&&error instanceof AppError&&error.code==='screen_authority_revoked'&&!this.ownerBlocked&&!signal?.aborted;
    if(!resized&&(dispatched||signal?.aborted)&&this.source===source){
     // A proved neutral resize keeps browser state; uncertain input does not.
     this.inputUncertain=true;this.frame=undefined;await interrupted;await this.stopOwned();
    }
    signal?.throwIfAborted();throw error;
   }finally{signal?.removeEventListener('abort',abort);}
  });
 }
}
