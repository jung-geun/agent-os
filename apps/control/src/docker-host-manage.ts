import {randomUUID} from 'node:crypto';
import {isIP} from 'node:net';
import {homedir} from 'node:os';
import type {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {
 DockerHostId,DockerHostNetworkId,DockerContainerCreateInput,DockerContainerRemoveInput,DockerContainerRenameInput,DockerContainerRecreateInput,
 DockerImagePullInput,DockerImageRemoveInput,DockerImageTagInput,DockerVolumeCreateInput,DockerVolumeRemoveInput,DockerNetworkCreateInput,
 DockerNetworkRemoveInput,DockerNetworkConnectInput,dockerCreateWarnings,
 type DockerJob,type DockerJobList,type DockerManageResult,type DockerRawInspect,type DockerImageDetail,type DockerVolumeDetail,type DockerNetworkDetail,
} from '@agent-os/contracts/docker-host';
import type {DockerHostService,Session} from './docker-host.ts';
import {BUILTIN_NETWORKS,VOLUME_NAME,containerName,imageProtection,labelProtection,networkProtection,protectedReason,TENANT_IMAGE,OPENSHELL_IMAGE} from './docker-host.ts';

/*
 * Owner console management of ONE selected engine (local or a registered remote endpoint): create, remove and update containers,
 * images, volumes and networks. Every operation
 *  - validates its input into a Docker API argument object (never a shell string) before any engine call,
 *  - re-reads the target by its full ID/name and refuses AgentOS, OpenShell, tenant and Docker default objects (403),
 *  - binds to the endpoint and the name the owner confirmed (409 when either changed),
 *  - records `docker.host.manage_requested` before any effect (no record, no change) and `docker.host.manage_result` after,
 *  - never retries a mutation; a lost response is reported as uncertain after a fresh read.
 * Long operations (pull, create, update = recreate) run as in-memory jobs the console polls for progress.
 */
type O=Record<string,any>;
const MAX_JSON=4*1024*1024,MAX_JOBS=40,JOB_RETENTION_MS=30*60_000,DF_TIMEOUT=45_000;
const object=(value:unknown):O=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as O:{};
const text=(value:unknown)=>typeof value==='string'?value:'';
const strings=(value:unknown)=>Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[];
const bytesOrNull=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
const clean=(value:string,limit=400)=>value.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,limit);
const enc=encodeURIComponent;
const invalid=(message:string)=>new AppError('invalid_input',message,422);
const forbidden=(reason:string,action='제거·갱신할')=>new AppError('docker_protected',`보호 대상(${reason})이라 이 화면에서 ${action} 수 없습니다.`,403);
const changed=(what='대상')=>new AppError('docker_target_changed',what+'이(가) 확인한 뒤 바뀌었습니다. 새로 고친 뒤 다시 확인하세요.',409);
function parse<S extends z.ZodType>(schema:S,value:unknown):z.output<S>{
 const result=schema.safeParse(value);if(result.success)return result.data;
 const issue=result.error.issues[0];throw invalid('입력을 확인하세요'+(issue?` (${issue.path.map(String).join('.')||'본문'}: ${issue.message})`:'')+'.');
}
const containerId=(value:unknown)=>{const parsed=DockerHostId.safeParse(value);if(!parsed.success)throw invalid('전체 64자리 소문자 컨테이너 ID가 필요합니다.');return parsed.data;};
const imageId=(value:unknown)=>{const raw=text(value),hex=raw.startsWith('sha256:')?raw.slice(7):raw;if(!/^[a-f0-9]{64}$/.test(hex))throw invalid('전체 sha256 이미지 ID가 필요합니다.');return 'sha256:'+hex;};
const networkId=(value:unknown)=>{const parsed=DockerHostNetworkId.safeParse(value);if(!parsed.success)throw invalid('전체 네트워크 ID가 필요합니다.');return parsed.data;};
const volumeName=(value:unknown)=>{const name=text(value);if(!VOLUME_NAME.test(name))throw invalid('볼륨 이름 형식이 올바르지 않습니다.');return name;};

// ---- Image references (distribution/reference grammar, lowercase repository, explicit tag so a pull never fetches every tag) ----
const COMPONENT='[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const HOST_PART='(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)';
const REFERENCE=new RegExp(`^(?:(${HOST_PART}(?:\\.${HOST_PART})*(?::[0-9]{1,5})?)/)?(${COMPONENT}(?:/${COMPONENT})*)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$`);
export interface ImageReference {repository:string;tag:string|null;digest:string|null;canonical:string}
export function dockerImageReference(input:string,{defaultTag=true}:{defaultTag?:boolean}={}):ImageReference{
 const value=input.trim(),match=REFERENCE.exec(value);
 if(!match||value.length>255+72)throw invalid('이미지 이름은 [레지스트리/]저장소[:태그][@sha256:…] 형식이어야 합니다 (저장소는 소문자).');
 let domain:string|undefined=match[1],path=match[2]!;const tag=match[3]??null,digest=match[4]??null;
 // Docker's rule: a first component without '.' or ':' that is not localhost belongs to the repository path, not a registry host.
 if(domain&&!/[.:]/.test(domain)&&domain!=='localhost'){if(!new RegExp(`^${COMPONENT}$`).test(domain))throw invalid('저장소 이름은 소문자여야 합니다.');path=domain+'/'+path;domain=undefined;}
 const repository=(domain?domain+'/':'')+path,finalTag=tag??(digest||!defaultTag?null:'latest');
 return {repository,tag:finalTag,digest,canonical:repository+(finalTag?':'+finalTag:'')+(digest?'@'+digest:'')};
}
/** docker.io/library/x:tag and x:tag are the same reference. */
const normalizeReference=(value:string)=>value.replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//,'').replace(/^library\//,'');
/** A pull or tag may never (re)point an AgentOS, tenant or OpenShell reference, nor one AgentOS recorded. */
function referenceProtection(reference:ImageReference,recorded:readonly string[]):string|null{
 const last=reference.repository.split('/').pop()!;
 if(/^agent-os(?:$|[-_.])/.test(last))return 'AgentOS 이미지 이름';
 if(TENANT_IMAGE.test(last)||TENANT_IMAGE.test(reference.repository))return 'AgentOS 격리 tenant 이미지 이름';
 if(OPENSHELL_IMAGE.test(reference.canonical))return 'OpenShell 이미지 이름';
 const wanted=normalizeReference(reference.canonical),repoTag=normalizeReference(reference.repository+(reference.tag?':'+reference.tag:''));
 if(recorded.some(entry=>{const normal=normalizeReference(entry);return normal===wanted||normal===repoTag;}))return 'AgentOS가 기록한 런타임·tenant 이미지';
 return null;
}

// ---- Secret masking for the inspector JSON ----
const SECRET_KEY=/pass(?:word|wd)?|secret|token|api[_-]?key|private|credential|auth|cookie|session|access[_-]?key|dsn/i;
const maskEnv=(value:unknown)=>strings(value).map(entry=>{const index=entry.indexOf('=');return index>0&&SECRET_KEY.test(entry.slice(0,index))?entry.slice(0,index)+'=••••••':entry;});
function masked(raw:O):O{
 const copy=structuredClone(raw);
 for(const config of [copy.Config,copy.ContainerConfig])if(config&&typeof config==='object'&&Array.isArray(config.Env))config.Env=maskEnv(config.Env);
 return copy;
}
/** Container list entries in the shape protectedReason/imageProtection read (inspect form). */
const listed=(entry:O):O=>({Id:entry.Id,Name:strings(entry.Names)[0]??'',Image:entry.ImageID,ImageID:entry.ImageID,Config:{Labels:object(entry.Labels),Image:text(entry.Image)},Mounts:Array.isArray(entry.Mounts)?entry.Mounts:[],NetworkSettings:object(entry.NetworkSettings),State:{Status:text(entry.State)}});
const ACTIVE=['running','paused','restarting'];

function engineFailure(status:number,body:Buffer,what:string){
 let detail='';try{const message=JSON.parse(body.toString()).message;if(typeof message==='string')detail=clean(message);}catch{}
 return new AppError('docker_engine_error',`${what}: Docker 엔진이 거절했습니다${detail?' — '+detail:''}.`,status===404?404:status===400?422:status===409||status===403||status===304?409:502);
}
const failure=(error:unknown)=>error instanceof AppError?error.message:'Docker 엔진 응답을 확인하지 못했습니다.';

type JobStep=[id:string,label:string];
interface JobContext {job:DockerJob;step<T>(id:string,run:()=>Promise<T>):Promise<T>;skip(id:string):void;progress(percent:number|null,detail:string):void;warn(message:string):void}

export class DockerHostManager {
 private readonly jobsById=new Map<string,DockerJob>();
 constructor(private readonly host:DockerHostService){}

 // ---- shared plumbing ----
 private async begin(endpointId:string):Promise<Session>{
  const s=await this.host.session();
  if(s.ref.id!==endpointId)throw new AppError('docker_endpoint_changed','선택한 Docker 엔진이 바뀌었습니다. 다시 확인한 뒤 시도하세요.',409);
  return s;
 }
 private async call(s:Session,method:string,path:string,what:string,{body,timeoutMs,limit=MAX_JSON}:{body?:unknown;timeoutMs?:number;limit?:number}={}):Promise<Buffer>{
  const result=await this.host.exchange(s,method,path,{body,timeoutMs,limit});
  if(result.status<200||result.status>=300)throw engineFailure(result.status,result.body,what);
  return result.body;
 }
 private async get(s:Session,path:string,timeoutMs?:number):Promise<O>{
  const body=await this.call(s,'GET',path,'조회',{timeoutMs});
  try{return JSON.parse(body.toString());}catch{throw new AppError('docker_invalid_response','Docker가 올바르지 않은 JSON을 반환했습니다.',502);}
 }
 private async present(s:Session,path:string):Promise<O|null>{
  try{return object(await this.get(s,path));}catch(error){if(error instanceof AppError&&error.code==='docker_engine_error'&&error.status===404)return null;throw error;}
 }
 private async containers(s:Session):Promise<O[]>{
  const list=await this.get(s,'/containers/json?all=1');
  if(!Array.isArray(list)||list.length>1024)throw new AppError('docker_inventory_limit','컨테이너 목록이 지원 범위를 넘었습니다.',503);
  return list.map(entry=>listed(object(entry)));
 }
 private async recordedImages():Promise<string[]>{return this.host.protectedImages();}
 /** A mutation that is never retried: an engine rejection is an error; a lost response is decided by a fresh read. */
 private async mutate(s:Session,method:string,path:string,what:string,verify:()=>Promise<boolean>,options:{body?:unknown;timeoutMs?:number}={}):Promise<{outcome:'applied'|'uncertain';body:Buffer|null}>{
  let body:Buffer|null=null;
  try{body=await this.call(s,method,path,what,options);}
  catch(error){if(error instanceof AppError&&error.code==='docker_engine_error')throw error;}
  let confirmed=false;try{confirmed=await verify();}catch{}
  return {outcome:confirmed?'applied':'uncertain',body};
 }
 private context(s:Session,operation:string,target:{id:string;name:string},extra:Record<string,unknown>={}){return {operation,endpointId:s.ref.id,endpointName:s.ref.name,endpointKind:s.ref.kind,id:target.id,name:target.name,...extra};}
 private async requested(payload:Record<string,unknown>){
  const audit=this.host.options.audit;
  if(!audit)throw new AppError('docker_manage_unavailable','Docker 관리 감사 기록이 설정되지 않아 아무것도 바꾸지 않았습니다.',503);
  try{await audit('docker.host.manage_requested',payload);}catch{throw new AppError('docker_manage_audit_failed','감사 기록을 남기지 못해 아무것도 바꾸지 않았습니다.',503);}
 }
 private async recorded(payload:Record<string,unknown>,outcome:string,extra:Record<string,unknown>={}){
  try{await this.host.options.audit!('docker.host.manage_result',{...payload,outcome,...extra});return true;}catch{return false;}
 }
 /** Lock → fresh checks → audit → one mutation → audit. */
 private async operate(s:Session,lock:string,kind:DockerManageResult['kind'],operation:string,check:()=>Promise<{id:string;name:string;extra?:Record<string,unknown>}>,run:(target:{id:string;name:string})=>Promise<{outcome:'applied'|'uncertain';id?:string;name?:string;message:string}>):Promise<DockerManageResult>{
  const release=this.host.claim(s.ref.id+':'+lock);
  try{
   const target=await check(),payload=this.context(s,kind+'.'+operation,target,target.extra);
   await this.requested(payload);this.host.invalidateAll();
   let result;
   try{result=await run(target);}catch(error){await this.recorded(payload,'failed',{reason:failure(error)});throw error;}
   const auditRecorded=await this.recorded(payload,result.outcome);
   return {kind,operation,id:result.id??target.id,name:result.name??target.name,outcome:result.outcome,message:result.outcome==='applied'?result.message:'엔진 응답을 확인하지 못했습니다. 적용 여부가 불확실하며 자동으로 다시 보내지 않았습니다. 새로 고쳐 확인하세요.',auditRecorded};
  }finally{release();this.host.invalidateAll();}
 }

 // ---- jobs ----
 jobs():DockerJobList{this.expire();return {jobs:[...this.jobsById.values()].sort((a,b)=>b.startedAt-a.startedAt).map(job=>structuredClone(job))};}
 job(input:unknown):DockerJob{
  this.expire();const job=typeof input==='string'?this.jobsById.get(input):undefined;
  if(!job)throw new AppError('not_found','작업을 찾을 수 없습니다(완료 후 30분이 지나면 사라집니다).',404);
  return structuredClone(job);
 }
 private expire(){const now=Date.now();for(const [key,job]of this.jobsById)if(job.finishedAt&&now-job.finishedAt>JOB_RETENTION_MS)this.jobsById.delete(key);}
 private startJob(s:Session,kind:DockerJob['kind'],target:string,steps:JobStep[],release:()=>void,payload:Record<string,unknown>,work:(context:JobContext)=>Promise<{resultId:string|null;message:string}>,warnings:string[]=[]):DockerJob{
  this.expire();
  if([...this.jobsById.values()].filter(job=>job.state==='running').length>=8){release();throw new AppError('docker_action_busy','진행 중인 Docker 작업이 많습니다. 끝난 뒤 다시 시도하세요.',409);}
  while(this.jobsById.size>=MAX_JOBS){const oldest=[...this.jobsById.values()].filter(job=>job.state!=='running').sort((a,b)=>a.startedAt-b.startedAt)[0];if(!oldest)break;this.jobsById.delete(oldest.id);}
  const job:DockerJob={id:randomUUID(),kind,endpoint:s.ref,target,state:'running',steps:steps.map(([id,label])=>({id,label,state:'pending'})),progress:null,message:null,resultId:null,warnings:[...warnings],startedAt:Date.now(),finishedAt:null};
  this.jobsById.set(job.id,job);
  const find=(id:string)=>job.steps.find(step=>step.id===id)!;
  const context:JobContext={job,
   async step(id,run){const step=find(id);step.state='running';try{const value=await run();step.state='done';return value;}catch(error){step.state='failed';throw error;}},
   skip(id){find(id).state='skipped';},
   progress(percent,detail){job.progress={percent:percent===null?null:Math.max(0,Math.min(100,Math.round(percent*10)/10)),detail:clean(detail,200)};},
   warn(message){job.warnings.push(message);},
  };
  void (async()=>{
   try{const result=await work(context);job.state='succeeded';job.resultId=result.resultId;job.message=result.message;}
   catch(error){job.state='failed';job.message=failure(error);for(const step of job.steps)if(step.state==='pending')step.state='skipped';}
   finally{job.finishedAt=Date.now();release();this.host.invalidateAll();await this.recorded(payload,job.state,{jobId:job.id,message:job.message,resultId:job.resultId});}
  })();
  return structuredClone(job);
 }

 /** Streams `POST /images/create` with the explicit tag or digest; progress is the byte share of sized layers. */
 private async pull(s:Session,reference:ImageReference,context:JobContext):Promise<void>{
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),this.host.options.streamTimeoutMs??15*60_000);
  let response:Awaited<ReturnType<Session['engine']['request']>>|undefined;
  try{
   response=await s.engine.request('POST',`/images/create?fromImage=${enc(reference.repository)}&tag=${enc(reference.digest??reference.tag??'latest')}`,undefined,{},controller.signal);
   if(response.statusCode<200||response.statusCode>=300){const chunks:Buffer[]=[];let size=0;for await(const chunk of response.body){const bytes=Buffer.from(chunk);size+=bytes.length;if(size>65536)break;chunks.push(bytes);}throw engineFailure(response.statusCode,Buffer.concat(chunks),'이미지 받기');}
   const layers=new Map<string,{current:number;total:number;done:boolean}>();let buffer='',error:string|null=null,last='';
   const report=()=>{const sized=[...layers.values()].filter(layer=>layer.total>0),total=sized.reduce((sum,layer)=>sum+layer.total,0),current=sized.reduce((sum,layer)=>sum+(layer.done?layer.total:Math.min(layer.current,layer.total)),0),done=[...layers.values()].filter(layer=>layer.done).length;
    context.progress(total>0?current/total*100:null,`${layers.size?`레이어 ${done}/${layers.size} · `:''}${last}`);};
   for await(const chunk of response.body){
    buffer+=Buffer.isBuffer(chunk)?chunk.toString():String(chunk);if(buffer.length>1024*1024)throw new AppError('docker_invalid_response','이미지 받기 진행 응답이 너무 깁니다.',502);
    let newline:number;
    while((newline=buffer.indexOf('\n'))>=0){
     const line=buffer.slice(0,newline).trim();buffer=buffer.slice(newline+1);if(!line)continue;
     let message:O;try{message=object(JSON.parse(line));}catch{continue;}
     if(message.error||message.errorDetail){error=clean(text(object(message.errorDetail).message)||text(message.error));continue;}
     const layer=text(message.id),status=text(message.status),detail=object(message.progressDetail);last=status||last;
     if(layer&&/^[a-f0-9]{6,64}$/.test(layer)){
      const entry=layers.get(layer)??{current:0,total:0,done:false};
      if(typeof detail.total==='number'&&detail.total>0&&/download/i.test(status)){entry.total=detail.total;entry.current=typeof detail.current==='number'?detail.current:entry.current;}
      if(/pull complete|already exists|download complete/i.test(status))entry.done=true;
      layers.set(layer,entry);
     }
     report();
    }
   }
   if(error)throw new AppError('docker_pull_failed','이미지를 받지 못했습니다 — '+error,502);
   context.progress(100,'완료 · '+(last||'이미지를 받았습니다'));
  }catch(error){if(error instanceof AppError)throw error;throw new AppError(controller.signal.aborted?'docker_timeout':'docker_unavailable',controller.signal.aborted?'이미지 받기가 제한 시간을 넘었습니다.':'이미지 받기 중 엔진 연결이 끊겼습니다.',controller.signal.aborted?504:503);}
  finally{clearTimeout(timer);response?.body.destroy();}
 }

 // ---- containers ----
 async containerRaw(input:unknown):Promise<DockerRawInspect>{
  const target=containerId(input),s=await this.host.session(),value=await this.host.target(s,target);
  return {kind:'container',id:target,raw:masked(value)};
 }
 private async lockedContainer(s:Session,target:string,confirmName:string):Promise<O>{
  const value=await this.host.target(s,target),reason=protectedReason(value);
  if(reason)throw forbidden(reason);
  if(containerName(value)!==confirmName)throw changed('컨테이너 이름');
  return value;
 }
 async removeContainer(input:unknown,body:unknown):Promise<DockerManageResult>{
  const target=containerId(input),options=parse(DockerContainerRemoveInput,body),s=await this.begin(options.endpointId);
  return this.operate(s,target,'container','remove',async()=>{
   const value=await this.lockedContainer(s,target,options.confirmName),state=text(value.State?.Status);
   if(ACTIVE.includes(state)&&!options.force)throw new AppError('docker_state_conflict','실행 중인 컨테이너입니다. 먼저 중지하거나 강제 삭제를 선택하세요.',409);
   return {id:target,name:containerName(value),extra:{force:options.force,volumes:options.volumes}};
  },async target=>{
   const result=await this.mutate(s,'DELETE',`/containers/${target.id}?force=${options.force?1:0}&v=${options.volumes?1:0}`,'컨테이너 삭제',async()=>!(await this.present(s,`/containers/${target.id}/json`)));
   return {...result,message:`${target.name} 컨테이너를 삭제했습니다.`};
  });
 }
 async renameContainer(input:unknown,body:unknown):Promise<DockerManageResult>{
  const target=containerId(input),options=parse(DockerContainerRenameInput,body),s=await this.begin(options.endpointId);
  const reserved=labelProtection({},options.name);if(reserved)throw forbidden(reserved,'쓸 이름이므로 바꿀');
  return this.operate(s,target,'container','rename',async()=>{
   const value=await this.lockedContainer(s,target,options.confirmName);
   if(options.name===containerName(value))throw invalid('새 이름이 지금 이름과 같습니다.');
   return {id:target,name:containerName(value),extra:{newName:options.name}};
  },async current=>{
   const result=await this.mutate(s,'POST',`/containers/${current.id}/rename?name=${enc(options.name)}`,'이름 변경',async()=>containerName(await this.host.target(s,current.id))===options.name);
   return {...result,name:options.name,message:`${current.name} → ${options.name} 이름을 바꿨습니다.`};
  });
 }
 /** Validates, checks names/networks/volumes, then runs pull-if-missing → create → start as a job. */
 async createContainer(body:unknown):Promise<DockerJob>{
  const input=parse(DockerContainerCreateInput,body),reference=dockerImageReference(input.image);
  for(const port of input.ports)if(port.hostIp!==null&&!isIP(port.hostIp))throw invalid(`호스트 IP ${port.hostIp} 형식이 올바르지 않습니다.`);
  const reserved=labelProtection(input.labels,input.name??'');if(reserved)throw forbidden(reserved,'쓰는 이름·라벨로 만들');
  const s=await this.begin(input.endpointId);
  const warnings=dockerCreateWarnings(input,s.ref.isDefault?[homedir()]:[]);
  if(warnings.length&&!input.acknowledgeRisks)throw new AppError('docker_create_risk','위험한 설정을 확인해야 합니다: '+warnings.join(' / '),422);
  if(input.name&&await this.present(s,`/containers/${input.name}/json`))throw new AppError('docker_name_conflict',`같은 이름(${input.name})의 컨테이너가 이미 있습니다.`,409);
  if(input.network&&!['bridge','host','none'].includes(input.network)){
   const network=await this.present(s,`/networks/${enc(input.network)}`);if(!network)throw invalid(`네트워크 ${input.network}을(를) 찾을 수 없습니다.`);
   const reason=networkProtection(network);if(reason&&input.network!=='bridge')throw forbidden(reason,'새 컨테이너를 붙일');
  }
  for(const mount of input.mounts)if(mount.type==='volume'&&mount.source){
   const byName=labelProtection({},mount.source);if(byName)throw forbidden(byName+' 볼륨','새 컨테이너에 마운트할');
   const existing=await this.present(s,`/volumes/${mount.source}`);const reason=existing&&labelProtection(object(existing.Labels),mount.source);if(reason)throw forbidden(reason+' 볼륨','새 컨테이너에 마운트할');
  }
  const exposed:O={},bindings:O={};
  for(const port of input.ports){const key=`${port.containerPort}/${port.protocol}`;exposed[key]={};if(port.hostPort!==null||port.hostIp!==null)(bindings[key]??=[]).push({HostIp:port.hostIp??'',HostPort:port.hostPort===null?'':String(port.hostPort)});}
  const createBody:O={Image:reference.canonical,Env:input.env,Labels:input.labels,Tty:input.tty,ExposedPorts:exposed,
   ...(input.command.length?{Cmd:input.command}:{}),...(input.workingDir?{WorkingDir:input.workingDir}:{}),
   HostConfig:{PortBindings:bindings,RestartPolicy:{Name:input.restart,...(input.restart==='on-failure'?{MaximumRetryCount:input.maxRetries}:{})},
    Mounts:input.mounts.map(mount=>mount.type==='tmpfs'?{Type:'tmpfs',Target:mount.target,...(mount.sizeBytes?{TmpfsOptions:{SizeBytes:mount.sizeBytes}}:{})}:{Type:mount.type,...(mount.source?{Source:mount.source}:{}),Target:mount.target,ReadOnly:mount.readOnly}),
    ...(input.cpus!==null?{NanoCpus:Math.round(input.cpus*1e9)}:{}),...(input.memoryBytes!==null?{Memory:input.memoryBytes}:{}),...(input.network?{NetworkMode:input.network}:{})}};
  const recorded=await this.recordedImages();
  const lock=this.host.claim(s.ref.id+':create:'+(input.name??randomUUID()));
  const payload=this.context(s,'container.create',{id:'',name:input.name??''},{image:reference.canonical,ports:input.ports.length,mounts:input.mounts.map(mount=>({type:mount.type,target:mount.target})),warnings});
  try{await this.requested(payload);}catch(error){lock();throw error;}
  return this.startJob(s,'create',input.name??reference.canonical,[['pull','이미지 확인·받기'],['create','컨테이너 만들기'],['start','시작']],lock,payload,async context=>{
   const image=await this.present(s,`/images/${enc(reference.canonical)}/json`);
   if(image)context.skip('pull');
   else if(!input.pullIfMissing)throw new AppError('docker_image_missing','이미지가 이 엔진에 없습니다. 먼저 받으세요.',409);
   else{const reason=referenceProtection(reference,recorded);if(reason)throw forbidden(reason,'받을');await context.step('pull',()=>this.pull(s,reference,context));}
   const created=await context.step('create',async()=>{
    const result=object(JSON.parse((await this.call(s,'POST','/containers/create'+(input.name?`?name=${enc(input.name)}`:''),'컨테이너 만들기',{body:createBody,timeoutMs:60_000})).toString()));
    for(const warning of strings(result.Warnings))context.warn(clean(warning));
    return containerId(result.Id);
   });
   context.job.resultId=created;
   if(!input.start){context.skip('start');return {resultId:created,message:'컨테이너를 만들었습니다(시작하지 않음).'};}
   await context.step('start',()=>this.call(s,'POST',`/containers/${created}/start`,'컨테이너 시작',{timeoutMs:60_000})).catch(error=>{throw new AppError('docker_start_failed','컨테이너는 만들었지만 시작하지 못했습니다 — '+failure(error),502);});
   return {resultId:created,message:'컨테이너를 만들고 시작했습니다.'};
  },warnings);
 }
 /** 갱신: pull the same reference and recreate with the same configuration; any failure before the swap completes restores the original. */
 async recreateContainer(input:unknown,body:unknown):Promise<DockerJob>{
  const target=containerId(input),options=parse(DockerContainerRecreateInput,body),s=await this.begin(options.endpointId);
  const lock=this.host.claim(s.ref.id+':'+target);
  let value:O,payload:Record<string,unknown>,recorded:string[];
  try{
   value=await this.lockedContainer(s,target,options.confirmName);
   if(value.HostConfig?.AutoRemove===true)throw new AppError('docker_state_conflict','자동 삭제(--rm) 컨테이너는 중지하면 사라지므로 갱신할 수 없습니다.',409);
   recorded=await this.recordedImages();
   const imageReason=imageProtection({Id:value.Image,RepoTags:[text(value.Config?.Image)]},{},[],recorded);
   if(imageReason)throw forbidden(imageReason);
   payload=this.context(s,'container.recreate',{id:target,name:containerName(value)},{image:text(value.Config?.Image),pull:options.pull});
   await this.requested(payload);
  }catch(error){lock();throw error;}
  const name=containerName(value),wasRunning=ACTIVE.includes(text(value.State?.Status)),configured=text(value.Config?.Image);
  return this.startJob(s,'recreate',name,[['pull','이미지 다시 받기'],['stop','기존 컨테이너 중지'],['create','같은 설정으로 새로 만들기'],['start','새 컨테이너 시작'],['cleanup','이전 컨테이너 정리']],lock,payload,async context=>{
   // A container created from a bare image ID has nothing to pull; it is recreated from the same image only when asked.
   let reference:ImageReference|null=null;if(!/^(?:sha256:)?[a-f0-9]{64}$/.test(configured))try{reference=dockerImageReference(configured);}catch{}
   if(!options.pull||!reference||reference.digest)context.skip('pull');
   else{const reason=referenceProtection(reference,recorded);if(reason)throw forbidden(reason,'받을');await context.step('pull',()=>this.pull(s,reference!,context));}
   const fresh=await this.present(s,`/images/${enc(configured)}/json`);
   if(fresh?.Id===value.Image&&!options.recreateIfUnchanged){for(const id of ['stop','create','start','cleanup'])context.skip(id);return {resultId:target,message:'이미 최신 이미지입니다. 컨테이너를 다시 만들지 않았습니다.'};}
   const oldImage=await this.present(s,`/images/${enc(String(value.Image))}/json`).catch(()=>null);
   const plan=recreatePlan(value,oldImage);
   // From here the original is changed; every failure below restores it (name and running state) before reporting.
   const backup=`${name.slice(0,96)}-aos-old-${Date.now().toString(36)}`;let createdId:string|null=null,stopped=false,renamed=false;
   const restore=async(cause:unknown)=>{
    const problems:string[]=[];
    if(createdId)await this.call(s,'DELETE',`/containers/${createdId}?force=1&v=0`,'새 컨테이너 삭제').catch(()=>problems.push('새로 만든 컨테이너 삭제 실패'));
    if(renamed)await this.call(s,'POST',`/containers/${target}/rename?name=${enc(name)}`,'이름 되돌리기').catch(()=>problems.push(`원래 컨테이너가 ${backup} 이름으로 남음`));
    if(stopped&&wasRunning)await this.call(s,'POST',`/containers/${target}/start`,'원래 컨테이너 시작',{timeoutMs:60_000}).catch(async()=>{const now=await this.host.target(s,target).catch(()=>null);if(now?.State?.Running!==true)problems.push('원래 컨테이너 다시 시작 실패');});
    throw new AppError('docker_recreate_failed',`갱신하지 못했습니다 — ${failure(cause)} `+(problems.length?`복구 중 문제: ${problems.join(', ')}. 직접 확인하세요.`:'원래 컨테이너를 그대로 되돌렸습니다.'),502);
   };
   try{
    if(wasRunning)await context.step('stop',async()=>{stopped=true;await this.call(s,'POST',`/containers/${target}/stop?t=10`,'기존 컨테이너 중지',{timeoutMs:60_000});});else context.skip('stop');
    await context.step('create',async()=>{
     await this.call(s,'POST',`/containers/${target}/rename?name=${enc(backup)}`,'기존 컨테이너 이름 보관');renamed=true;
     const result=object(JSON.parse((await this.call(s,'POST',`/containers/create?name=${enc(name)}`,'새 컨테이너 만들기',{body:plan.body,timeoutMs:60_000})).toString()));
     createdId=containerId(result.Id);
     for(const extra of plan.networks)await this.call(s,'POST',`/networks/${enc(extra.name)}/connect`,'네트워크 연결',{body:{Container:createdId,EndpointConfig:extra.config}});
    });
    if(wasRunning)await context.step('start',()=>this.call(s,'POST',`/containers/${createdId}/start`,'새 컨테이너 시작',{timeoutMs:60_000}));else context.skip('start');
   }catch(error){await restore(error);}
   await context.step('cleanup',()=>this.call(s,'DELETE',`/containers/${target}?force=1&v=0`,'이전 컨테이너 삭제')).catch(()=>context.warn(`이전 컨테이너 ${backup}을(를) 지우지 못했습니다. 확인한 뒤 직접 지우세요.`));
   return {resultId:createdId,message:`${name}을(를) 새 이미지로 다시 만들었습니다.`};
  });
 }

 // ---- images ----
 async imageDetail(input:unknown):Promise<DockerImageDetail>{
  const target=imageId(input),s=await this.host.session(),image=await this.get(s,`/images/${target}/json`);
  if(image.Id!==target)throw changed('이미지');
  const [history,containers,recorded]=await Promise.all([this.get(s,`/images/${target}/history`).catch(()=>null),this.containers(s),this.recordedImages().catch(()=>null)]);
  const config=object(image.Config),created=Date.parse(text(image.Created));
  return {id:target,tags:strings(image.RepoTags).filter(tag=>tag!=='<none>:<none>'),digests:strings(image.RepoDigests),createdAt:Number.isFinite(created)?created:null,sizeBytes:bytesOrNull(image.Size),
   containerNames:containers.filter(container=>container.ImageID===target).map(containerName).sort(),protectedReason:imageProtection(image,object(config.Labels),containers,recorded),
   os:text(image.Os),architecture:text(image.Architecture),cmd:strings(config.Cmd),entrypoint:strings(config.Entrypoint),exposedPorts:Object.keys(object(config.ExposedPorts)),workingDir:text(config.WorkingDir),
   layers:Array.isArray(history)?history.slice(0,256).map(entry=>{const layer=object(entry);return {id:text(layer.Id),createdAt:typeof layer.Created==='number'?layer.Created*1000:null,createdBy:clean(text(layer.CreatedBy),600),sizeBytes:bytesOrNull(layer.Size),comment:clean(text(layer.Comment),200)};}):null,
   raw:masked(image)};
 }
 async pullImage(body:unknown):Promise<DockerJob>{
  const input=parse(DockerImagePullInput,body),reference=dockerImageReference(input.reference),s=await this.begin(input.endpointId);
  const reason=referenceProtection(reference,await this.recordedImages());if(reason)throw forbidden(reason,'받아서 덮어쓸');
  const lock=this.host.claim(s.ref.id+':pull:'+reference.canonical),payload=this.context(s,'image.pull',{id:'',name:reference.canonical});
  try{await this.requested(payload);}catch(error){lock();throw error;}
  return this.startJob(s,'pull',reference.canonical,[['pull','이미지 받기'],['verify','받은 이미지 확인']],lock,payload,async context=>{
   await context.step('pull',()=>this.pull(s,reference,context));
   const image=await context.step('verify',()=>this.get(s,`/images/${enc(reference.canonical)}/json`));
   return {resultId:text(image.Id)||null,message:`${reference.canonical}을(를) 받았습니다.`};
  });
 }
 async removeImage(input:unknown,body:unknown):Promise<DockerManageResult>{
  const target=imageId(input),options=parse(DockerImageRemoveInput,body),s=await this.begin(options.endpointId);
  return this.operate(s,target,'image','remove',async()=>{
   const image=await this.get(s,`/images/${target}/json`);if(image.Id!==target)throw changed('이미지');
   const tags=strings(image.RepoTags).filter(tag=>tag!=='<none>:<none>'),containers=await this.containers(s);
   const reason=imageProtection(image,object(image.Config?.Labels),containers,await this.recordedImages());if(reason)throw forbidden(reason);
   if(options.reference!==null&&!tags.includes(options.reference))throw changed('이미지 태그');
   if(options.confirmName!==(options.reference??target))throw changed('이미지 이름');
   const untagOnly=options.reference!==null&&tags.length>1,users=containers.filter(container=>container.ImageID===target).map(containerName);
   if(!untagOnly&&users.length&&!options.force)throw new AppError('docker_in_use',`이 이미지를 쓰는 컨테이너가 있습니다: ${users.join(', ')}. 컨테이너를 먼저 지우거나 강제 삭제를 선택하세요(실행 중인 컨테이너가 쓰면 강제로도 지울 수 없습니다).`,409);
   if(options.reference===null&&tags.length>1&&!options.force)throw new AppError('docker_in_use',`태그가 ${tags.length}개(${tags.join(', ')}) 붙어 있습니다. 태그별로 지우거나 강제 삭제를 선택하세요.`,409);
   return {id:target,name:options.reference??tags[0]??target,extra:{reference:options.reference,force:options.force}};
  },async current=>{
   const path=options.reference??target;
   const result=await this.mutate(s,'DELETE',`/images/${enc(path)}?force=${options.force?1:0}&noprune=0`,'이미지 삭제',async()=>!(await this.present(s,`/images/${enc(path)}/json`)));
   return {...result,message:options.reference&&result.outcome==='applied'?`${options.reference} 태그를 지웠습니다.`:`${current.name} 이미지를 지웠습니다.`};
  });
 }
 async tagImage(input:unknown,body:unknown):Promise<DockerManageResult>{
  const target=imageId(input),options=parse(DockerImageTagInput,body),reference=dockerImageReference(options.target,{defaultTag:false});
  if(!reference.tag||reference.digest)throw invalid('새 태그는 저장소:태그 형식이어야 합니다(digest 불가).');
  const s=await this.begin(options.endpointId);
  return this.operate(s,target,'image','tag',async()=>{
   const recorded=await this.recordedImages(),reason=referenceProtection(reference,recorded);if(reason)throw forbidden(reason,'다른 이미지에 붙일');
   const image=await this.get(s,`/images/${target}/json`);if(image.Id!==target)throw changed('이미지');
   const existing=await this.present(s,`/images/${enc(reference.canonical)}/json`);
   if(existing&&existing.Id!==target){const moved=imageProtection(existing,object(existing.Config?.Labels),await this.containers(s),recorded);if(moved)throw forbidden(moved,'태그를 옮길');}
   return {id:target,name:strings(image.RepoTags)[0]??target,extra:{tag:reference.canonical,moves:!!existing&&existing.Id!==target}};
  },async()=>{
   const result=await this.mutate(s,'POST',`/images/${target}/tag?repo=${enc(reference.repository)}&tag=${enc(reference.tag!)}`,'태그 추가',async()=>(await this.present(s,`/images/${enc(reference.canonical)}/json`))?.Id===target);
   return {...result,message:`${reference.canonical} 태그를 붙였습니다.`};
  });
 }

 // ---- volumes ----
 async volumeDetail(input:unknown,query:unknown):Promise<DockerVolumeDetail>{
  const name=volumeName(input),withSize=object(query).size==='1',s=await this.host.session(),volume=await this.get(s,`/volumes/${name}`);
  if(volume.Name!==name)throw changed('볼륨');
  const containers=await this.containers(s);let sizeBytes=bytesOrNull(object(volume.UsageData).Size);
  if(withSize&&sizeBytes===null){const df=await this.get(s,'/system/df?type=volume',DF_TIMEOUT).catch(()=>null);const entry=(Array.isArray(df?.Volumes)?df.Volumes:[]).map(object).find((item:O)=>item.Name===name);sizeBytes=bytesOrNull(object(entry?.UsageData).Size);}
  const labels=Object.fromEntries(Object.entries(object(volume.Labels)).map(([key,value])=>[key,text(value)])),options=Object.fromEntries(Object.entries(object(volume.Options)).map(([key])=>[key,'••••••']));
  return {name,driver:text(volume.Driver),scope:text(volume.Scope),createdAt:text(volume.CreatedAt)||null,sizeBytes,containerNames:containers.filter(container=>container.Mounts.some((mount:O)=>mount.Type==='volume'&&mount.Name===name)).map(containerName).sort(),
   protectedReason:labelProtection(object(volume.Labels),name),mountpoint:text(volume.Mountpoint),labels,options,raw:{...volume,Options:options}};
 }
 async createVolume(body:unknown):Promise<DockerManageResult>{
  const input=parse(DockerVolumeCreateInput,body),reserved=labelProtection(input.labels,input.name??'');if(reserved)throw forbidden(reserved,'쓰는 이름·라벨로 만들');
  const s=await this.begin(input.endpointId);
  return this.operate(s,'volume:'+(input.name??randomUUID()),'volume','create',async()=>{
   if(input.name&&await this.present(s,`/volumes/${input.name}`))throw new AppError('docker_name_conflict',`같은 이름(${input.name})의 볼륨이 이미 있습니다.`,409);
   return {id:input.name??'',name:input.name??'(자동 이름)',extra:{driver:input.driver}};
  },async()=>{
   const created=object(JSON.parse((await this.call(s,'POST','/volumes/create','볼륨 만들기',{body:{...(input.name?{Name:input.name}:{}),Driver:input.driver,Labels:input.labels}})).toString()));
   const name=text(created.Name);return {outcome:'applied',id:name,name,message:`${name} 볼륨을 만들었습니다.`};
  });
 }
 async removeVolume(input:unknown,body:unknown):Promise<DockerManageResult>{
  const name=volumeName(input),options=parse(DockerVolumeRemoveInput,body),s=await this.begin(options.endpointId);
  return this.operate(s,'volume:'+name,'volume','remove',async()=>{
   const volume=await this.get(s,`/volumes/${name}`);if(volume.Name!==name)throw changed('볼륨');
   const reason=labelProtection(object(volume.Labels),name);if(reason)throw forbidden(reason);
   if(options.confirmName!==name)throw changed('볼륨 이름');
   const users=(await this.containers(s)).filter(container=>container.Mounts.some((mount:O)=>mount.Type==='volume'&&mount.Name===name)).map(containerName);
   if(users.length)throw new AppError('docker_in_use',`이 볼륨을 마운트한 컨테이너가 있습니다: ${users.join(', ')}. 컨테이너를 먼저 지우세요.`,409);
   return {id:name,name};
  },async()=>{
   const result=await this.mutate(s,'DELETE',`/volumes/${name}`,'볼륨 삭제',async()=>!(await this.present(s,`/volumes/${name}`)));
   return {...result,message:`${name} 볼륨과 그 데이터를 지웠습니다.`};
  });
 }

 // ---- networks ----
 async networkDetail(input:unknown):Promise<DockerNetworkDetail>{
  const target=networkId(input),s=await this.host.session(),network=await this.get(s,`/networks/${target}`);
  if(network.Id!==target)throw changed('네트워크');
  const ipam:O[]=(Array.isArray(network.IPAM?.Config)?network.IPAM.Config as unknown[]:[]).map(object);
  const attached=Object.entries(object(network.Containers)).map(([id,entry])=>({id,name:text(object(entry).Name),ipv4:text(object(entry).IPv4Address),ipv6:text(object(entry).IPv6Address)}));
  return {id:target,name:text(network.Name),driver:text(network.Driver),scope:text(network.Scope),internal:network.Internal===true,ipv6:network.EnableIPv6===true,subnets:ipam.map(entry=>text(entry.Subnet)).filter(Boolean),
   containerNames:attached.map(entry=>entry.name).filter(Boolean).sort(),protectedReason:networkProtection(network),gateways:ipam.map(entry=>text(entry.Gateway)).filter(Boolean),attachable:network.Attachable===true,
   labels:Object.fromEntries(Object.entries(object(network.Labels)).map(([key,value])=>[key,text(value)])),containers:attached,builtin:BUILTIN_NETWORKS.includes(text(network.Name)),raw:network};
 }
 async createNetwork(body:unknown):Promise<DockerManageResult>{
  const input=parse(DockerNetworkCreateInput,body);
  if(BUILTIN_NETWORKS.includes(input.name))throw invalid(`${input.name}은(는) Docker 기본 네트워크 이름입니다.`);
  const reserved=labelProtection(input.labels,input.name);if(reserved)throw forbidden(reserved,'쓰는 이름·라벨로 만들');
  if(input.subnet!==null){const match=/^([0-9a-fA-F.:]+)\/(\d{1,3})$/.exec(input.subnet),family=match?isIP(match[1]!):0;if(!match||!family||Number(match[2])>(family===4?32:128))throw invalid('서브넷은 172.30.0.0/16 같은 CIDR 형식이어야 합니다.');}
  if(input.gateway!==null&&(!isIP(input.gateway)||input.subnet===null))throw invalid('게이트웨이는 서브넷과 함께 올바른 IP 주소로 지정하세요.');
  const s=await this.begin(input.endpointId);
  return this.operate(s,'network:'+input.name,'network','create',async()=>{
   if(await this.present(s,`/networks/${enc(input.name)}`))throw new AppError('docker_name_conflict',`같은 이름(${input.name})의 네트워크가 이미 있습니다.`,409);
   return {id:'',name:input.name,extra:{driver:input.driver,subnet:input.subnet}};
  },async()=>{
   const created=object(JSON.parse((await this.call(s,'POST','/networks/create','네트워크 만들기',{body:{Name:input.name,Driver:input.driver,Internal:input.internal,Attachable:input.attachable,EnableIPv6:input.ipv6,Labels:input.labels,CheckDuplicate:true,
    ...(input.subnet?{IPAM:{Driver:'default',Config:[{Subnet:input.subnet,...(input.gateway?{Gateway:input.gateway}:{})}]}}:{})}})).toString()));
   return {outcome:'applied',id:text(created.Id),message:`${input.name} 네트워크를 만들었습니다.`};
  });
 }
 async removeNetwork(input:unknown,body:unknown):Promise<DockerManageResult>{
  const target=networkId(input),options=parse(DockerNetworkRemoveInput,body),s=await this.begin(options.endpointId);
  return this.operate(s,'network:'+target,'network','remove',async()=>{
   const network=await this.get(s,`/networks/${target}`);if(network.Id!==target)throw changed('네트워크');
   const reason=networkProtection(network);if(reason)throw forbidden(reason);
   if(options.confirmName!==text(network.Name))throw changed('네트워크 이름');
   const users=Object.values(object(network.Containers)).map(entry=>text(object(entry).Name)).filter(Boolean);
   if(users.length)throw new AppError('docker_in_use',`연결된 컨테이너가 있습니다: ${users.join(', ')}. 먼저 연결을 끊으세요.`,409);
   return {id:target,name:text(network.Name)};
  },async current=>{
   const result=await this.mutate(s,'DELETE',`/networks/${target}`,'네트워크 삭제',async()=>!(await this.present(s,`/networks/${target}`)));
   return {...result,message:`${current.name} 네트워크를 지웠습니다.`};
  });
 }
 async connectNetwork(input:unknown,body:unknown,connect:boolean):Promise<DockerManageResult>{
  const target=networkId(input),options=parse(DockerNetworkConnectInput,body),s=await this.begin(options.endpointId);
  const attached=async()=>Object.keys(object((await this.get(s,`/networks/${target}`)).Containers)).includes(options.containerId);
  return this.operate(s,'network:'+target,'network',connect?'connect':'disconnect',async()=>{
   const network=await this.get(s,`/networks/${target}`);if(network.Id!==target)throw changed('네트워크');
   const reason=networkProtection(network);if(reason&&text(network.Name)!=='bridge')throw forbidden(reason,'연결을 바꿀');
   const container=await this.host.target(s,options.containerId),containerReason=protectedReason(container);if(containerReason)throw forbidden(containerReason);
   const isAttached=Object.keys(object(network.Containers)).includes(options.containerId)||Object.keys(object(container.NetworkSettings?.Networks)).includes(text(network.Name));
   if(connect===isAttached)throw new AppError('docker_state_conflict',connect?'이미 연결되어 있습니다.':'연결되어 있지 않습니다.',409);
   return {id:target,name:text(network.Name),extra:{containerId:options.containerId,container:containerName(container)}};
  },async current=>{
   const result=await this.mutate(s,'POST',`/networks/${target}/${connect?'connect':'disconnect'}`,connect?'네트워크 연결':'네트워크 연결 해제',async()=>(await attached())===connect,{body:connect?{Container:options.containerId}:{Container:options.containerId,Force:options.force}});
   return {...result,message:connect?`${current.name}에 연결했습니다.`:`${current.name}에서 연결을 끊었습니다.`};
  });
 }
}

/** Create body that reproduces a container: values that only repeat the old image's defaults are dropped so the new image's apply. */
export function recreatePlan(value:O,oldImage:O|null):{body:O;networks:{name:string;config:O}[]}{
 const config:O={...object(value.Config)},imageConfig=object(oldImage?.Config),shortId=text(value.Id).slice(0,12);
 if(config.Hostname===shortId)delete config.Hostname;
 if(oldImage){
  const imageEnv=new Set(strings(imageConfig.Env));config.Env=strings(config.Env).filter(entry=>!imageEnv.has(entry));
  const labels={...object(config.Labels)};for(const [key,label]of Object.entries(object(imageConfig.Labels)))if(labels[key]===label)delete labels[key];config.Labels=labels;
  for(const key of ['Cmd','Entrypoint','WorkingDir','User','Healthcheck','StopSignal','Shell','OnBuild','ExposedPorts','Volumes'])if(JSON.stringify(config[key]??null)===JSON.stringify(imageConfig[key]??null))delete config[key];
 }
 const hostConfig:O={...object(value.HostConfig)};
 // Anonymous volumes (image VOLUME or `-v /path`) carry over by name, as `docker compose up` does, so recreate keeps their data.
 const covered=new Set([...strings(hostConfig.Binds).map(bind=>bind.split(':')[1]??''),...(Array.isArray(hostConfig.Mounts)?hostConfig.Mounts:[]).map((mount:O)=>text(mount.Target))]);
 const carried=(Array.isArray(value.Mounts)?value.Mounts:[]).map(object).filter(mount=>mount.Type==='volume'&&text(mount.Name)&&!covered.has(text(mount.Destination)));
 if(carried.length)hostConfig.Mounts=[...(Array.isArray(hostConfig.Mounts)?hostConfig.Mounts:[]),...carried.map(mount=>({Type:'volume',Source:text(mount.Name),Target:text(mount.Destination),ReadOnly:mount.RW===false}))];
 const networks=object(value.NetworkSettings?.Networks),mode=text(hostConfig.NetworkMode),primary=mode==='default'?'bridge':mode;
 const endpoint=(entry:O):O=>{const result:O={};if(entry.IPAMConfig)result.IPAMConfig=entry.IPAMConfig;if(Array.isArray(entry.Links)&&entry.Links.length)result.Links=entry.Links;const aliases=strings(entry.Aliases).filter(alias=>alias!==shortId);if(aliases.length)result.Aliases=aliases;if(entry.DriverOpts)result.DriverOpts=entry.DriverOpts;return result;};
 const own=!mode.startsWith('container:')&&!['host','none'].includes(mode);
 const body:O={...config,Image:text(object(value.Config).Image),HostConfig:hostConfig,...(own&&networks[primary]?{NetworkingConfig:{EndpointsConfig:{[primary]:endpoint(object(networks[primary]))}}}:{})};
 return {body,networks:own?Object.entries(networks).filter(([name])=>name!==primary).map(([name,entry])=>({name,config:endpoint(object(entry))})):[]};
}
