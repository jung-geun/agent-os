import {createHash,generateKeyPairSync,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import JSON5 from 'json5';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {GatewaySessionMessageSubscriptionCoordinator,type DeviceIdentity} from '@openclaw/gateway-client';
import type {EventFrame} from '@openclaw/gateway-protocol';
import type {AuthService} from './auth.ts';
import {PrivateStore} from './config.ts';
import {requestHeaders} from './settings.ts';
import {publicKeyRaw} from './main-gateway/private-state.ts';
import {EXTERNAL_TIMEOUT,EXTERNAL_MAX_BYTES,externalGateway,externalHttp,externalLoopback,probeLocalOpenClaw,validateExternalEndpoint} from './external-agents-transport.ts';
import {standaloneControlConnections} from './standalone-control.ts';

const Input=z.object({name:z.string().trim().min(1).max(100),type:z.enum(['openclaw','hermes']),endpoint:z.string().trim().min(1).max(2048),token:z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),allowInsecureLan:z.boolean().default(false)}).strict();
const Update=Input.extend({token:Input.shape.token.optional()});
const Session=z.string().min(1).max(512).refine(value=>!/[\x00-\x1f\x7f]/.test(value));
const Page=z.object({limit:z.coerce.number().int().min(1).max(100).default(50),offset:z.coerce.number().int().min(0).max(1000000).default(0)}).strict();
const History=z.object({session:Session,sessionId:Session.optional(),limit:z.coerce.number().int().min(1).max(200).default(100)}).strict();
const Message=z.object({session:Session,sessionId:Session.optional(),message:z.string().trim().min(1).max(32000),idempotencyKey:z.uuid()}).strict();
const LiveQuery=z.object({sessionId:Session.optional()}).strict();
const CreateSession=z.object({idempotencyKey:z.uuid(),title:z.string().trim().min(1).max(200).optional()}).strict();
type Capabilities={sessions:boolean;history:boolean;message:boolean;create:boolean};
/** SSE event names; `transcript` (not `message`) so it never collides with EventSource's default unnamed event. */
export type LiveSessionEvent='ready'|'transcript'|'delta'|'run'|'refresh'|'replaced'|'closed'|'unavailable';
export type ConnectionLevel='local'|'external';
export type ExternalConnection={id:string;name:string;type:'openclaw'|'hermes';endpoint:string;allowInsecureLan:boolean;credentialConfigured:boolean;enabled:boolean;level:ConnectionLevel;managedRuntime:'openclaw'|'hermes'|null;health:'unchecked'|'ready'|'degraded'|'unavailable'|'disconnected';checkedAt:string|null;error:string|null;capabilities:Capabilities;monitor:Record<string,unknown>|null};
type Stored=Omit<ExternalConnection,'credentialConfigured'|'monitor'|'checkedAt'|'error'|'health'|'capabilities'|'level'|'managedRuntime'>&{token:string;identity:DeviceIdentity;managedRuntime?:'openclaw'|'hermes'};
type Observation=Pick<ExternalConnection,'health'|'checkedAt'|'error'|'capabilities'|'monitor'>;
/** Server-derived remote-agent candidate. candidateId is sha256(kind, ref, type, endpoint); it carries no credential. ssh-host candidates are derived by the proposal service. */
export type ProposalCandidate={candidateId:string;kind:'local-openclaw'|'registered'|'ssh-host';ref:string;type:'openclaw'|'hermes';endpoint:string;name:string;level:ConnectionLevel;managedRuntime:'openclaw'|'hermes'|null};
/** Same-host loopback agents are LOCAL (AgentOS tools may be granted); every other address is EXTERNAL (operate-only). */
export function connectionLevel(endpoint:string):ConnectionLevel{const host=new URL(endpoint).hostname.replace(/^\[|\]$/g,'').toLowerCase();return host==='localhost'||externalLoopback(host)?'local':'external';}
export interface ExternalAgentHooks{/** Drain VM and revoke bearer before registration removal or moving off loopback; a native drain failure preserves authority for retry. */revokeControl?(id:string):Promise<void>;/** Runs only after the disabled/removed registry state is committed. Failure never rolls authority back. */invalidateEvidence?(id:string):Promise<void>}
const record=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const text=(value:unknown,max=512)=>typeof value==='string'?value.slice(0,max):'';
const emptyCapabilities=():Capabilities=>({sessions:false,history:false,message:false,create:false});
function safeText(value:unknown,secret:string,max=512):string{return text(value,max+secret.length).split(secret).join('[redacted]').slice(0,max);}
/** Display projection shared by bounded history pages and live session events: text, role and identity only. */
function projectedMessage(value:unknown,index:number,secret:string){
 const item=record(value),content=item.content;
 const body=typeof content==='string'?content:Array.isArray(content)?content.slice(0,100).map(part=>{const block=record(part);return block.type==='text'||block.type==='output_text'?text(block.text,32000):block.type==='image'||block.type==='image_url'?'[image]':'';}).join('\n'):text(item.text,32000);
 const messageId=item.id??item.messageId??item.message_id??index;
 return {id:safeText(String(messageId),secret),role:safeText(item.role,secret,40),text:safeText(body,secret,32000),timestamp:typeof item.timestamp==='string'?safeText(item.timestamp,secret,100):typeof item.timestamp==='number'?item.timestamp:null};
}
/**
 * Why a chat run failed, as the Gateway reports it: bounded, token-redacted text plus a few typed diagnostics.
 * Raw provider bodies, stacks and any other field of the error event are never forwarded.
 */
function failureProjection(payload:Record<string,unknown>,secret:string){
 const detail=record(payload.errorDetail),status=detail.httpStatus;
 const pick=(value:unknown,max:number)=>safeText(value,secret,max).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'').trim()||undefined;
 const failure={
  reason:pick(payload.errorMessage,600)??pick(detail.providerErrorMessagePreview,600),
  kind:pick(payload.errorKind,60),
  provider:pick(detail.provider,80),
  model:pick(detail.model,120),
  failoverReason:pick(detail.failoverReason,80),
  httpStatus:typeof status==='number'&&Number.isInteger(status)&&status>=100&&status<=599?status:undefined,
 };
 return Object.fromEntries(Object.entries(failure).filter(([,value])=>value!==undefined));
}
function monitorProjection(value:unknown,secret:string,depth=0):Record<string,unknown>{
 const result:Record<string,unknown>={};if(depth>3)return result;
 for(const [key,item] of Object.entries(record(value)).slice(0,80)){
  if(key.includes(secret)||!/^[a-zA-Z][a-zA-Z0-9_.-]{0,80}$/.test(key)||/token|secret|password|credential|path|prompt|message|error|config|account|profile|destination|command/i.test(key))continue;
  if(typeof item==='number'&&Number.isFinite(item)||typeof item==='boolean')result[key]=item;
  else if(typeof item==='string'&&/^(ok|ready|healthy|degraded|unavailable|running|stopped|starting|draining|busy|idle|unknown|connected|disconnected|failed|pending|completed|cancelled|interrupted|not_configured|up|down)$/.test(item))result[key]=item;
  else if(item&&typeof item==='object'&&!Array.isArray(item)){const nested=monitorProjection(item,secret,depth+1);if(Object.keys(nested).length)result[key]=nested;}
 }
 return result;
}
function projectedSession(value:unknown,row:Stored,capabilities:Capabilities){
 const entry=record(value),id=text(row.type==='openclaw'?entry.sessionId??entry.key:entry.id,512),key=text(row.type==='openclaw'?entry.key:entry.id,512),source=typeof entry.source==='string'?safeText(entry.source,row.token,100):null;
 const updated=entry.updatedAt??entry.last_active??entry.updated_at??entry.started_at;
 const observedStatus=typeof entry.status==='string'?entry.status:row.type==='openclaw'&&Array.isArray(entry.activeRunIds)&&entry.activeRunIds.length?'running':row.type==='hermes'&&entry.ended_at!=null?'ended':row.type==='hermes'&&entry.ended_at===null?'open':null;
 return {id:safeText(id,row.token),key:safeText(key,row.token),title:safeText(entry.title??entry.derivedTitle??entry.label??entry.displayName??entry.preview??key,row.token,300),source,status:observedStatus?safeText(observedStatus,row.token,100):null,updatedAt:typeof updated==='number'?updated:typeof updated==='string'?safeText(updated,row.token,100):null,canMessage:capabilities.message&&(row.type==='openclaw'||source==='api_server')};
}

/** A registration owns only outbound connections; it never starts, adopts, updates or stops a daemon. */
export class ExternalAgentService{
 private loaded?:Stored[];private writes=Promise.resolve();private readonly observations=new Map<string,Observation>();private readonly active=new Map<string,AbortController>();private readonly joined=new Map<string,Promise<void>>();private closed=false;
 private localHostReserved=false;
 private readonly streams=new Map<string,Set<AbortController>>();private readonly revokers=new Set<(id:string)=>Promise<void>>();
 constructor(readonly store:PrivateStore,private readonly hooks:ExternalAgentHooks={},private readonly localHome=homedir()){}
 private async rows(){if(!this.loaded){const data=await this.store.get('external-agents.json');const parsed:unknown=data?JSON.parse(data):[];if(!Array.isArray(parsed)||parsed.length>32)throw new AppError('external_unavailable','외부 시스템 비공개 구성을 읽을 수 없습니다',503);this.loaded=parsed.map(value=>{const row=record(value),fields=Input.parse({name:row.name,type:row.type,endpoint:row.endpoint,token:row.token,allowInsecureLan:row.allowInsecureLan});const managed=z.enum(['openclaw','hermes']).optional().parse(row.managedRuntime);return {...fields,id:z.uuid().parse(row.id),enabled:z.boolean().parse(row.enabled),identity:z.object({deviceId:z.string(),publicKeyPem:z.string(),privateKeyPem:z.string()}).parse(row.identity),...managed?{managedRuntime:managed}:{}};});}return this.loaded;}
 private async serialized<T>(work:()=>Promise<T>):Promise<T>{const result=this.writes.then(work);this.writes=result.then(()=>{},()=>{});return result;}
 private async find(id:string){const row=(await this.rows()).find(row=>row.id===z.uuid().parse(id));if(!row)throw new AppError('not_found','외부 시스템 연결을 찾을 수 없습니다',404);return row;}
 private async cleanupEvidence(id:string){
  try{await this.hooks.invalidateEvidence?.(id);}
  catch{throw new AppError('source_cleanup_pending','연결 권한 변경은 저장되었습니다. 연결 증거 정리가 아직 완료되지 않았습니다.',503,false,{authorityCommitted:true,cleanupPending:true});}
 }
 /** Live consumers (session streams, host TUI processes) register here and end before a connection's authority changes. */
 onRevoke(listener:(id:string)=>Promise<void>){this.revokers.add(listener);return ()=>{this.revokers.delete(listener);};}
 private async endLive(id:string){for(const controller of this.streams.get(id)??[])controller.abort();await Promise.all([...this.revokers].map(listener=>listener(id)));}
 private incarnation(row:Stored){return createHash('sha256').update(row.type+'\0'+row.endpoint+'\0'+row.identity.deviceId).digest('hex');}
 private dto(row:Stored):ExternalConnection{return {id:row.id,name:row.name,type:row.type,endpoint:row.endpoint,allowInsecureLan:row.allowInsecureLan,enabled:row.enabled,level:connectionLevel(row.endpoint),managedRuntime:row.managedRuntime??null,credentialConfigured:!!row.token,...this.observations.get(row.id)??{health:row.enabled?'unchecked':'disconnected',checkedAt:null,error:null,capabilities:emptyCapabilities(),monitor:null}};}
 async list(owner:Principal){requireOwner(owner);await this.writes;return {items:(await this.rows()).map(row=>this.dto(row))};}
 private async requireNoLocalHost(exceptId?:string){
  if(this.localHostReserved||(await this.rows()).some(row=>row.id!==exceptId&&connectionLevel(row.endpoint)==='local')||(await standaloneControlConnections(this.store)).some(row=>row.id!==exceptId))throw new AppError('revision_conflict','이미 등록된 로컬 호스트 연결이 있습니다. 기존 연결을 관리하거나 소유자가 정확히 제거한 뒤 다시 시도하세요',409);
 }
 /** Serialize admission with registration writes, retaining the reservation until the installer finishes. */
 async reserveLocalHost(owner:Principal){
  requireOwner(owner);return this.serialized(async()=>{await this.requireNoLocalHost();this.localHostReserved=true;return ()=>{this.localHostReserved=false;};});
 }
 /** Keep registration existence stable through an owner grant mutation. */
 async withConnectionMutation<T>(owner:Principal,id:string,work:(connection:ExternalConnection)=>Promise<T>){
  requireOwner(owner);return this.serialized(async()=>work(this.dto(await this.find(id))));
 }
 /** Fixed host-owned source only: callers cannot choose a file, token or destination. */
 private async localOpenClaw(){
  const home=resolve(this.localHome),directory=join(home,'.openclaw'),path=join(directory,'openclaw.json');
  try{
   const parent=await lstat(directory);
   if(!parent.isDirectory()||parent.isSymbolicLink()||parent.uid!==process.getuid?.()||(parent.mode&0o022)!==0||await realpath(directory)!==directory)throw new AppError('forbidden','기존 OpenClaw 설정 디렉터리는 소유자 소유의 심볼릭 링크가 아닌 경로여야 합니다',403);
   const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   try{
    const before=await file.stat();
    if(!before.isFile()||before.nlink!==1||before.uid!==process.getuid?.()||(before.mode&0o077)!==0||before.size>1024*1024)throw new AppError('forbidden','기존 OpenClaw 설정은 소유자 전용 일반 파일이어야 합니다',403);
    const bytes=Buffer.alloc(before.size+1),{bytesRead}=await file.read(bytes,0,bytes.length,0),after=await file.stat(),current=await lstat(path);
    if(bytesRead!==before.size||before.size!==after.size||before.mtimeMs!==after.mtimeMs||current.ino!==before.ino||current.dev!==before.dev||await realpath(path)!==path)throw new AppError('revision_conflict','OpenClaw 설정이 변경되었습니다. 다시 검색하세요',409);
    let parsed:unknown;try{parsed=JSON5.parse(bytes.subarray(0,bytesRead).toString('utf8'));}catch{throw new AppError('invalid_input','기존 OpenClaw 설정을 안전하게 읽을 수 없습니다',422);}
    // Native includes deep-merge fields before applying defaults. Raw JSON5 cannot establish the effective destination.
    const pending:unknown[]=[parsed];
    while(pending.length){
     const value=pending.pop();if(!value||typeof value!=='object')continue;
     if(Object.hasOwn(value,'$include'))throw new AppError('invalid_input','포함 파일($include)이 있는 OpenClaw 설정은 자동 연결하지 않습니다. 유효 Gateway 주소와 전용 토큰으로 직접 등록하세요',422);
     for(const child of Object.values(value))pending.push(child);
    }
    const gateway=record(record(parsed).gateway),auth=record(gateway.auth),tls=record(gateway.tls);
    if(gateway.mode==='remote'||gateway.bind!==undefined&&gateway.bind!=='loopback'||tls.enabled===true||auth.mode!=='token')throw new AppError('invalid_input','자동 연결은 기본 설정의 로컬·루프백·토큰 인증 WS Gateway만 지원합니다. 다른 구성은 주소와 전용 토큰으로 직접 등록하세요',422);
    const port=z.number().int().min(1).max(65535).safeParse(gateway.port??18789),token=Input.shape.token.safeParse(auth.token);
    if(!port.success||!token.success||token.data.includes('${'))throw new AppError('invalid_input','설정에 직접 저장된 Gateway 포트와 토큰이 필요합니다. 환경변수·SecretRef·별도 프로필은 직접 등록하세요',422);
    return {endpoint:'ws://127.0.0.1:'+port.data+'/',token:token.data};
   }finally{await file.close();}
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new AppError('not_found','이 호스트의 기본 ~/.openclaw/openclaw.json을 찾지 못했습니다. 별도 프로필·홈·SSH 터널은 직접 등록하세요',404);if(error instanceof AppError)throw error;throw new AppError('external_unavailable','기존 OpenClaw 설정의 소유권·권한을 안전하게 확인하지 못했습니다',503);}
 }
 async discover(owner:Principal){requireOwner(owner);return this.serialized(async()=>{await this.requireNoLocalHost();const source=await this.localOpenClaw(),detected=await probeLocalOpenClaw(source.endpoint,AbortSignal.timeout(3500));return {endpoint:source.endpoint,detected,credentialConfigured:true,source:'기본 ~/.openclaw/openclaw.json',message:detected?'실행 중인 Gateway의 공개 연결 challenge를 확인했습니다. 인증·세션 접근은 연결 승인 후 확인합니다.':'설정은 있지만 해당 주소에서 Gateway challenge를 확인하지 못했습니다. 시작하거나 설정을 바꾸지 않았습니다.'};});}
 async connectLocalOpenClaw(owner:Principal,input:unknown){
  requireOwner(owner);await this.serialized(()=>this.requireNoLocalHost());
  const approved=z.object({endpoint:z.string(),name:z.string().trim().min(1).max(100).default('기존 로컬 OpenClaw')}).strict().parse(input),source=await this.localOpenClaw();
  if(approved.endpoint!==source.endpoint)throw new AppError('revision_conflict','검색 이후 Gateway 주소가 변경되었습니다. 다시 검색하고 승인하세요',409);
  if(!await probeLocalOpenClaw(source.endpoint,AbortSignal.timeout(3500)))throw new AppError('external_unavailable','실행 중인 로컬 OpenClaw Gateway를 확인하지 못했습니다. 프로세스를 시작하거나 설정을 변경하지 않았습니다',503);
  const saved=await this.save(owner,{name:approved.name,type:'openclaw',endpoint:source.endpoint,token:source.token,allowInsecureLan:false});
  return this.check(owner,saved.id,true);
 }
 /**
  * Connection candidates derived only from fixed host sources: the default ~/.openclaw config (when no local host is registered) and existing
  * disconnected registrations (user or AgentOS-managed). Never returns credentials; an agent can reference a candidate but never supply a destination.
  */
 async proposalCandidates():Promise<{items:ProposalCandidate[];unavailable:{kind:'local-openclaw';reason:string}[]}>{
  await this.writes;
  const candidate=(kind:ProposalCandidate['kind'],ref:string,type:'openclaw'|'hermes',endpoint:string,name:string,managedRuntime:'openclaw'|'hermes'|null):ProposalCandidate=>({candidateId:createHash('sha256').update(kind+'\0'+ref+'\0'+type+'\0'+endpoint).digest('hex'),kind,ref,type,endpoint,name,level:connectionLevel(endpoint),managedRuntime});
  const items=(await this.rows()).filter(row=>!row.enabled).map(row=>candidate('registered',row.id,row.type,row.endpoint,row.name,row.managedRuntime??null)),unavailable:{kind:'local-openclaw';reason:string}[]=[];
  try{await this.serialized(()=>this.requireNoLocalHost());const source=await this.localOpenClaw();items.push(candidate('local-openclaw','local-openclaw','openclaw',source.endpoint,'기존 로컬 OpenClaw',null));}
  catch(error){unavailable.push({kind:'local-openclaw',reason:error instanceof AppError?error.message:'기존 로컬 OpenClaw 설정을 확인하지 못했습니다'});}
  return {items,unavailable};
 }
 /** Owner approval of a proposal: re-derives the candidate and requires the same fingerprint, so any endpoint/type change invalidates it. */
 async connectCandidate(owner:Principal,expected:{kind:ProposalCandidate['kind'];ref:string;fingerprint:string;name:string}){
  requireOwner(owner);
  const current=(await this.proposalCandidates()).items.find(item=>item.candidateId===expected.fingerprint&&item.kind===expected.kind&&item.ref===expected.ref);
  if(!current)throw new AppError('revision_conflict','제안 이후 연결 대상이 바뀌었거나 이미 연결되었습니다. 제안을 무효화했습니다',409);
  if(current.kind==='local-openclaw')return this.connectLocalOpenClaw(owner,{endpoint:current.endpoint,name:expected.name});
  await this.serialized(async()=>{
   const row=await this.find(current.ref);
   if(row.enabled||row.type!==current.type||row.endpoint!==current.endpoint)throw new AppError('revision_conflict','제안 이후 연결 대상이 바뀌었습니다. 제안을 무효화했습니다',409);
   const rows=(await this.rows()).map(item=>item.id===row.id?{...item,enabled:true}:item);await this.store.set('external-agents.json',JSON.stringify(rows));this.loaded=rows;
  });
  return this.check(owner,current.ref);
 }
 async save(owner:Principal,input:unknown,id?:string){requireOwner(owner);return this.write(input,id);}
 /** Used only by the host runtime manager: creates or refreshes the single connection that fronts an AgentOS-managed runtime. */
 async register(owner:Principal,input:unknown,runtime:'openclaw'|'hermes'){requireOwner(owner);return this.write(input,undefined,runtime);}
 async findManaged(owner:Principal,runtime:'openclaw'|'hermes'){requireOwner(owner);await this.writes;const row=(await this.rows()).find(row=>row.managedRuntime===runtime);return row?this.dto(row):undefined;}
 async get(owner:Principal,id:string){requireOwner(owner);await this.writes;return this.dto(await this.find(id));}
 /** Removes an AgentOS-managed registration after its runtime was uninstalled. Never touches a user-registered agent. */
 async unregister(owner:Principal,id:string){requireOwner(owner);this.active.get(id)?.abort();await this.joined.get(id);return this.serialized(async()=>{const row=await this.find(id);if(!row.managedRuntime)throw new AppError('forbidden','AgentOS가 관리하지 않는 연결은 이 경로로 제거할 수 없습니다',403);
  // Authority is fenced first: a failed revoke leaves the visible registration (and its grant) in place instead of an invisible live grant.
  await this.endLive(id);await this.hooks.revokeControl?.(id);const rows=(await this.rows()).filter(item=>item.id!==row.id);await this.store.set('external-agents.json',JSON.stringify(rows));this.loaded=rows;this.observations.delete(id);await this.cleanupEvidence(id);return {deleted:true};});}
 private async write(input:unknown,id?:string,runtime?:'openclaw'|'hermes'){return this.serialized(async()=>{
  const rows=await this.rows(),existing=runtime?rows.find(row=>row.managedRuntime===runtime):undefined,old=id?await this.find(id):existing;
  if(old?.managedRuntime&&!runtime)throw new AppError('forbidden','AgentOS가 설치·관리하는 에이전트의 주소와 토큰은 호스트 런타임 관리에서만 변경할 수 있습니다',403);
  if(!old&&rows.length>=32)throw new AppError('revision_conflict','외부 시스템은 최대 32개까지 등록할 수 있습니다',409);
  const parsed=old&&!runtime?Update.parse(input):Input.parse(input);if(old&&old.type!==parsed.type)throw new AppError('invalid_input','연결 유형을 변경하려면 새 연결을 등록하세요',422);
  const endpoint=validateExternalEndpoint(parsed.endpoint,parsed.type).toString(),targetChanged=!!old&&endpoint!==old.endpoint;
  if(connectionLevel(endpoint)==='local'&&!runtime&&(!old||connectionLevel(old.endpoint)!=='local'))await this.requireNoLocalHost(old?.id);
  if(rows.some(row=>row.id!==old?.id&&row.type===parsed.type&&row.endpoint===endpoint))throw new AppError('revision_conflict','같은 주소의 에이전트가 이미 등록되어 있습니다. 기존 연결을 관리하세요',409);
  if(targetChanged&&parsed.token===undefined)throw new AppError('invalid_input','외부 주소를 변경할 때는 해당 시스템의 인증 토큰을 다시 입력하세요',422);
  const token=parsed.token??old!.token;
  if(parsed.name.includes(token)||endpoint.includes(token))throw new AppError('invalid_input','이름과 주소에 인증 정보를 포함하지 마세요',422);
  if(runtime&&connectionLevel(endpoint)!=='local')throw new AppError('invalid_input','AgentOS가 관리하는 런타임은 루프백 주소만 사용합니다',422);
  let identity=targetChanged?undefined:old?.identity;if(!identity){const pair=generateKeyPairSync('ed25519'),publicKeyPem=pair.publicKey.export({type:'spki',format:'pem'}).toString();identity={deviceId:createHash('sha256').update(Buffer.from(publicKeyRaw(publicKeyPem),'base64url')).digest('hex'),publicKeyPem,privateKeyPem:pair.privateKey.export({type:'pkcs8',format:'pem'}).toString()};}
  const next:Stored={id:old?.id??randomUUID(),name:parsed.name,type:parsed.type,endpoint,token,allowInsecureLan:parsed.allowInsecureLan,enabled:false,identity,...(runtime??old?.managedRuntime)?{managedRuntime:(runtime??old?.managedRuntime)!}:{}};this.active.get(next.id)?.abort();await this.joined.get(next.id);
  // Every saved change disables the registration: live streams and host TUIs holding the old credential end first.
  if(old)await this.endLive(old.id);
  // Moving a registration off loopback ends its right to hold AgentOS tool grants; revoke before the move is persisted.
  if(old&&connectionLevel(old.endpoint)==='local'&&connectionLevel(next.endpoint)==='external')await this.hooks.revokeControl?.(next.id);
  const updated=old?rows.map(row=>row.id===old.id?next:row):[...rows,next];await this.store.set('external-agents.json',JSON.stringify(updated));this.loaded=updated;this.observations.delete(next.id);
  if(old)await this.cleanupEvidence(old.id);
  return this.dto(next);
 });}
 async disconnect(owner:Principal,id:string,remove=false,confirm?:string){requireOwner(owner);this.active.get(id)?.abort();await this.joined.get(id);return this.serialized(async()=>{const row=await this.find(id);if(remove&&row.managedRuntime)throw new AppError('forbidden','AgentOS가 설치한 에이전트의 등록은 호스트 런타임 제거에서만 삭제할 수 있습니다',403);if(remove&&confirm!==undefined&&confirm!==row.name)throw new AppError('invalid_input','제거할 등록 이름을 정확히 입력하세요',422);await this.endLive(id);if(remove)await this.hooks.revokeControl?.(id);const rows=(await this.rows()).filter(item=>!remove||item.id!==row.id).map(item=>item.id===row.id?{...item,enabled:false}:item);await this.store.set('external-agents.json',JSON.stringify(rows));this.loaded=rows;this.observations.delete(id);await this.cleanupEvidence(id);return remove?{deleted:true}:this.dto({...row,enabled:false});});}
 private async operation<T>(id:string,work:(row:Stored,signal:AbortSignal)=>Promise<T>,requireEnabled=true):Promise<T>{
  await this.writes;if(this.closed)throw new AppError('external_unavailable','외부 연결 서비스가 종료되었습니다',503);const row=await this.find(id);
  if(requireEnabled&&!row.enabled)throw new AppError('external_unavailable','먼저 외부 시스템을 연결하세요',409);if(this.active.has(id)||this.active.size>=4)throw new AppError('revision_conflict','외부 연결 요청이 진행 중입니다. 잠시 후 다시 시도하세요',409);
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),EXTERNAL_TIMEOUT),done=Promise.withResolvers<void>();this.active.set(id,controller);this.joined.set(id,done.promise);
  try{return await work(row,controller.signal);}catch(error){const safe=error instanceof AppError?error:new AppError('external_unavailable','외부 시스템 연결에 실패했습니다. 주소·인증·TLS·지원 기능을 확인하세요',503);if(this.loaded?.includes(row)&&safe.code==='external_unavailable'&&safe.status>=500)this.observations.set(id,{...this.observations.get(id)??{capabilities:emptyCapabilities(),monitor:null},health:'unavailable',checkedAt:new Date().toISOString(),error:safe.message});throw safe;}finally{clearTimeout(timer);if(this.active.get(id)===controller){this.active.delete(id);this.joined.delete(id);}done.resolve();}
 }
 async check(owner:Principal,id:string,connect=false){requireOwner(owner);
  if(connect)await this.serialized(async()=>{const row=await this.find(id),rows=(await this.rows()).map(item=>item.id===row.id?{...item,enabled:true}:item);await this.store.set('external-agents.json',JSON.stringify(rows));this.loaded=rows;});
  try{return await this.operation(id,async(row,signal)=>{
   let capabilities:Capabilities,monitor:Record<string,unknown>,health:Observation['health']='ready';
   if(row.type==='hermes'){
    const advertised=await externalHttp(row,'/v1/capabilities',signal),features=record(advertised.features);if(advertised.platform!=='hermes-agent')throw new AppError('external_unavailable','Hermes API 서버가 아닙니다',503);
    capabilities={sessions:features.session_resources===true,history:features.session_resources===true,message:features.session_resources===true&&features.run_submission===true,create:false};
    const sample=await externalHttp(row,'/health/detailed',signal);monitor=monitorProjection(sample,row.token);if(sample.status!=='ok'&&sample.status!=='ready'&&sample.status!=='healthy')health='degraded';
   }else{
    const sample=await externalGateway(row,signal,async(client,methods)=>({capabilities:{sessions:methods.has('sessions.list'),history:methods.has('chat.history'),message:methods.has('chat.send'),create:methods.has('sessions.create')&&methods.has('chat.send')},status:await client.request('status',{includeChannelSummary:false},{signal,timeoutMs:10000})}));capabilities=sample.capabilities;monitor=monitorProjection(sample.status,row.token);
   }
   if(!signal.aborted&&this.loaded?.includes(row))this.observations.set(id,{health,checkedAt:new Date().toISOString(),error:null,capabilities,monitor});return this.dto(await this.find(id));
  });}catch(error){if(error instanceof AppError&&(error.code==='external_unavailable'||error.code==='external_request_refused')){const row=await this.find(id);if(!row.enabled)return this.dto(row);this.observations.set(id,{...this.observations.get(id)??{capabilities:emptyCapabilities(),monitor:null},health:'unavailable',checkedAt:new Date().toISOString(),error:error.message});return this.dto(row);}throw error;}
 }
 async sessions(owner:Principal,id:string,input:unknown){requireOwner(owner);const page=Page.parse(input);return this.operation(id,async(row,signal)=>{
  const capabilities=this.observations.get(id)?.capabilities??emptyCapabilities();if(!capabilities.sessions)throw new AppError('external_unavailable','세션 목록 기능을 확인하려면 연결 상태를 다시 확인하세요',503);
  const response=row.type==='hermes'?await externalHttp(row,'/api/sessions?'+new URLSearchParams({limit:String(page.limit),offset:String(page.offset),include_children:'true'}),signal):await externalGateway(row,signal,client=>client.request('sessions.list',{limit:page.limit,offset:page.offset,includeDerivedTitles:true},{signal,timeoutMs:10000}));
  const raw=row.type==='hermes'?response.data:response.sessions;if(!Array.isArray(raw))throw new AppError('external_unavailable','외부 세션 목록 형식이 올바르지 않습니다',503);
  return {items:raw.slice(0,page.limit).map(value=>projectedSession(value,row,capabilities)),hasMore:response.has_more===true||response.hasMore===true||raw.length>=page.limit};
 });}
 async history(owner:Principal,id:string,input:unknown){requireOwner(owner);const query=History.parse(input);return this.operation(id,async(row,signal)=>{
  if(!this.observations.get(id)?.capabilities.history)throw new AppError('external_unavailable','세션 기록 기능을 확인하려면 연결 상태를 다시 확인하세요',503);
  return this.historyPage(row,query,signal);
 });}
 /** In-process read seam; the collector independently checks its grant instead of synthesizing an owner. */
 ontologyReader(){
  return {
   // A mutation loads the committed registry before acquiring source locks. Reading that snapshot must not wait on the mutation's own revocation hook.
   describe:async(id:string)=>{if(!this.loaded)await this.writes;const row=await this.find(id);return {incarnation:this.incarnation(row),enabled:row.enabled,kind:row.type};},
   history:async(id:string,input:{session:string;sessionId?:string;limit:number},signal?:AbortSignal)=>{const query=History.parse(input);signal?.throwIfAborted();return this.operation(id,(row,operationSignal)=>this.historyPage(row,query,signal?AbortSignal.any([signal,operationSignal]):operationSignal));}
  };
 }
 private async historyPage(row:Stored,query:z.infer<typeof History>,signal:AbortSignal){
  signal.throwIfAborted();
  const response=row.type==='hermes'?await externalHttp(row,'/api/sessions/'+encodeURIComponent(query.session)+'/messages?'+new URLSearchParams({limit:String(query.limit),order:'latest',inline_images:'false'}),signal):await externalGateway(row,signal,client=>client.request('chat.history',{sessionKey:query.session,limit:query.limit,maxBytes:EXTERNAL_MAX_BYTES-1024},{signal,timeoutMs:10000}));
  if(row.type==='openclaw'&&(response.sessionKey!==query.session||(query.sessionId!==undefined&&response.sessionId!==query.sessionId)))throw new AppError('revision_conflict','외부 OpenClaw 세션이 변경되었습니다. 세션을 다시 선택하세요',409);
  if(Buffer.byteLength(JSON.stringify(response))>EXTERNAL_MAX_BYTES)throw new AppError('external_unavailable','외부 기록이 안전한 크기 한도를 초과했습니다',503);
  const raw=row.type==='hermes'?response.data:response.messages;if(!Array.isArray(raw))throw new AppError('external_unavailable','외부 세션 기록 형식이 올바르지 않습니다',503);
  signal.throwIfAborted();
  return {session:safeText(query.session,row.token),items:raw.slice(-query.limit).map((value,index)=>projectedMessage(value,index,row.token)),truncated:raw.length>=query.limit||response.hasMore===true||response.has_more===true};
 }
 async message(owner:Principal,id:string,input:unknown){requireOwner(owner);const query=Message.parse(input);return this.operation(id,async(row,signal)=>{
  if(!this.observations.get(id)?.capabilities.message)throw new AppError('external_unavailable','이 시스템은 세션 메시지 전송을 지원하지 않습니다',503);let receipt:Record<string,unknown>;
  if(row.type==='hermes'){
   const metadata=await externalHttp(row,'/api/sessions/'+encodeURIComponent(query.session),signal);if(record(metadata.session).source!=='api_server')throw new AppError('forbidden','Hermes CLI·TUI·메신저 세션은 이 REST 연결에서 읽기 전용입니다',403);
   receipt=await externalHttp(row,'/v1/runs',signal,{session_id:query.session,input:query.message},query.idempotencyKey);
  }else{if(!query.sessionId)throw new AppError('invalid_input','OpenClaw 세션을 다시 선택한 뒤 전송하세요',422);receipt=await externalGateway(row,signal,client=>client.request('chat.send',{sessionKey:query.session,sessionId:query.sessionId,message:query.message,idempotencyKey:query.idempotencyKey},{signal,timeoutMs:10000}));}
  const runId=text(receipt.run_id??receipt.runId);if(!runId)throw new AppError('external_unavailable','전송 결과가 불확실합니다. 같은 요청 키로만 재시도하고 세션을 확인하세요',503);
  return {accepted:true,runId:safeText(runId,row.token),status:safeText(receipt.status??'accepted',row.token,100)};
 });}
 async run(owner:Principal,id:string,runId:string){requireOwner(owner);Session.parse(runId);return this.operation(id,async(row,signal)=>{if(row.type!=='hermes')throw new AppError('external_unavailable','OpenClaw 실행 상태는 세션 목록과 기록에서 확인하세요',503);const value=await externalHttp(row,'/v1/runs/'+encodeURIComponent(runId),signal);return {runId:safeText(value.run_id,row.token),status:safeText(value.status,row.token,100),session:typeof value.session_id==='string'?safeText(value.session_id,row.token):null,output:typeof value.output==='string'?safeText(value.output,row.token,32000):null};});}
 /** Native OpenClaw sessions.create (operator.write without admin-only fields). Caller UUID identity; an uncertain result is never retried automatically. */
 async createSession(owner:Principal,id:string,input:unknown){requireOwner(owner);const query=CreateSession.parse(input);return this.operation(id,async(row,signal)=>{
  if(row.type!=='openclaw'||!this.observations.get(id)?.capabilities.create)throw new AppError('external_unavailable','이 시스템은 새 세션 생성을 지원하지 않습니다',503);
  const result=await externalGateway(row,signal,client=>client.request('sessions.create',{idempotencyKey:query.idempotencyKey,...query.title?{displayName:query.title}:{}},{signal,timeoutMs:10000}));
  const key=text(result.key),sessionId=text(result.sessionId);if(result.ok!==true||!key)throw new AppError('external_unavailable','세션 생성 결과가 불확실합니다. 세션 목록을 새로 조회해 생성 여부를 확인하세요',503);
  return {created:true,key:safeText(key,row.token),id:safeText(sessionId||key,row.token)};
 });}
 /** Reserves one persistent read-only Gateway observer before the HTTP response is committed; at most 2 per connection and 8 overall. */
 async liveSession(owner:Principal,id:string,session:unknown,input:unknown){
  requireOwner(owner);const key=Session.parse(session),query=LiveQuery.parse(input);await this.writes;
  if(this.closed)throw new AppError('external_unavailable','외부 연결 서비스가 종료되었습니다',503);
  const row=await this.find(id);
  if(!row.enabled)throw new AppError('external_unavailable','먼저 외부 시스템을 연결하세요',409);
  if(row.type!=='openclaw')throw new AppError('external_unavailable','Hermes API는 세션 실시간 이벤트를 제공하지 않습니다. 실행 상태와 기록을 주기적으로 조회합니다',409);
  if(!this.observations.get(id)?.capabilities.history)throw new AppError('external_unavailable','세션 기록 기능을 확인하려면 연결 상태를 다시 확인하세요',503);
  const set=this.streams.get(id)??new Set<AbortController>();
  if(set.size>=2||[...this.streams.values()].reduce((sum,value)=>sum+value.size,0)>=8)throw new AppError('revision_conflict','실시간 세션 보기가 너무 많습니다. 다른 창의 실시간 보기를 닫으세요',409);
  const controller=new AbortController();set.add(controller);this.streams.set(id,set);
  const release=()=>{set.delete(controller);if(!set.size&&this.streams.get(id)===set)this.streams.delete(id);};
  return {abort:()=>{controller.abort();release();},run:async(emit:(event:LiveSessionEvent,data:Record<string,unknown>)=>void)=>{try{await this.observe(row,key,query.sessionId,controller.signal,emit);}finally{release();}}};
 }
 /** Forwards only text/role/identity projections of session.message, chat delta/terminal states and history resets for the selected session. */
 private async observe(row:Stored,key:string,sessionId:string|undefined,signal:AbortSignal,emit:(event:LiveSessionEvent,data:Record<string,unknown>)=>void){
  const keys=new Set([key]),ended=Promise.withResolvers<void>(),end=()=>ended.resolve();
  signal.addEventListener('abort',end,{once:true});if(signal.aborted)end();
  const onEvent=(frame:EventFrame)=>{
   const payload=record(frame.payload);if(typeof payload.sessionKey!=='string'||!keys.has(payload.sessionKey))return;
   if(frame.event==='session.message'){
    if(sessionId!==undefined&&typeof payload.sessionId==='string'&&payload.sessionId!==sessionId){emit('replaced',{});end();return;}
    const item=projectedMessage(payload.message,0,row.token);
    emit('transcript',{...item,id:typeof payload.messageId==='string'?safeText(payload.messageId,row.token):item.id,seq:typeof payload.messageSeq==='number'?payload.messageSeq:null});
   }else if(frame.event==='chat'){
    const runId=safeText(payload.runId,row.token);
    if(payload.state==='delta')emit('delta',{runId,text:projectedMessage(payload.message,0,row.token).text});
    else if(payload.state==='final'||payload.state==='error'||payload.state==='aborted')emit('run',{runId,state:payload.state,...payload.state==='error'?{failure:failureProjection(payload,row.token)}:{}});
   }else if(frame.event==='sessions.changed'&&payload.phase==='message')emit('refresh',{reason:'reset'});
  };
  try{
   await externalGateway(row,signal,async(client,methods)=>{
    if(!methods.has('sessions.messages.subscribe'))throw new AppError('external_unavailable','이 OpenClaw Gateway는 세션 메시지 구독을 제공하지 않습니다. 기록을 직접 새로 조회하세요',503);
    const subscription=await new GatewaySessionMessageSubscriptionCoordinator(client).acquire(key);keys.add(subscription.key);
    emit('ready',{session:safeText(subscription.key,row.token)});
    // Closing this connection drops the Gateway observer; no unsubscribe RPC (it is refused while the Gateway is suspended).
    await ended.promise;
   },{scopes:['operator.read'],onEvent,onGap:()=>emit('refresh',{reason:'gap'}),onClosed:()=>{emit('closed',{reason:'gateway'});end();}});
  }finally{signal.removeEventListener('abort',end);}
 }
 /** Server-internal TUI launch material for one enabled LOCAL connection. The credential leaves this process only as a child environment value. */
 async terminalCredential(owner:Principal,id:string){
  requireOwner(owner);await this.writes;const row=await this.find(id);
  if(connectionLevel(row.endpoint)!=='local')throw new AppError('forbidden','TUI는 이 호스트(루프백)의 로컬 연결에서만 사용할 수 있습니다',403);
  if(!row.enabled)throw new AppError('external_unavailable','먼저 연결을 승인하고 점검하세요',409);
  return {connection:this.dto(row),token:row.token,incarnation:this.incarnation(row)};
 }
 async close(){this.closed=true;for(const controller of this.active.values())controller.abort();for(const set of this.streams.values())for(const controller of set)controller.abort();await Promise.all([...this.joined.values()]);await this.writes;}
}
export function registerExternalAgentRoutes(app:FastifyInstance,{externalAgents,auth}:{externalAgents:ExternalAgentService;auth:AuthService}){
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/external-agents'))reply.header('cache-control','no-store');});
 const read=(request:FastifyRequest)=>auth.ownerPrincipal(requestHeaders(request)),write=(request:FastifyRequest)=>auth.requireOwnerMutation(requestHeaders(request));
 app.get('/api/external-agents',async request=>externalAgents.list(await read(request)));
 app.post('/api/external-agents',async request=>externalAgents.save(await write(request),request.body));
 app.post('/api/external-agents/discover',async request=>{const owner=await write(request);z.object({}).strict().parse(request.body);return externalAgents.discover(owner);});
 app.post('/api/external-agents/connect-local-openclaw',async request=>externalAgents.connectLocalOpenClaw(await write(request),request.body));
 app.put<{Params:{id:string}}>('/api/external-agents/:id',async request=>externalAgents.save(await write(request),request.body,request.params.id));
 app.delete<{Params:{id:string}}>('/api/external-agents/:id',async request=>{const owner=await write(request),{confirm}=z.object({confirm:z.string().min(1).max(100)}).strict().parse(request.body);return externalAgents.disconnect(owner,request.params.id,true,confirm);});
 for(const action of ['connect','check','disconnect'] as const)app.post<{Params:{id:string}}>('/api/external-agents/:id/'+action,async request=>{const owner=await write(request);return action==='disconnect'?externalAgents.disconnect(owner,request.params.id):externalAgents.check(owner,request.params.id,action==='connect');});
 app.get<{Params:{id:string}}>('/api/external-agents/:id/sessions',async request=>externalAgents.sessions(await read(request),request.params.id,request.query));
 app.post<{Params:{id:string}}>('/api/external-agents/:id/sessions',async request=>{const owner=await write(request);if(owner.delegated)throw new AppError('forbidden','위임된 자격 증명은 외부 세션을 만들 수 없습니다',403);return externalAgents.createSession(owner,request.params.id,request.body);});
 app.get<{Params:{id:string}}>('/api/external-agents/:id/sessions/history',async request=>externalAgents.history(await read(request),request.params.id,request.query));
 app.post<{Params:{id:string}}>('/api/external-agents/:id/sessions/message',async request=>externalAgents.message(await write(request),request.params.id,request.body));
 app.get<{Params:{id:string;runId:string}}>('/api/external-agents/:id/runs/:runId',async request=>externalAgents.run(await read(request),request.params.id,request.params.runId));
 // Server-sent events: one read-only Gateway observer per open stream, owner re-authorized every 15 s, closed on revoke or slow consumer.
 app.get<{Params:{id:string;session:string}}>('/api/external-agents/:id/sessions/:session/events',async(request,reply)=>{
  const owner=await read(request);if(owner.delegated)throw new AppError('forbidden','위임된 자격 증명은 실시간 세션을 볼 수 없습니다',403);
  const live=await externalAgents.liveSession(owner,request.params.id,request.params.session,request.query),stream=reply.raw;
  reply.hijack();stream.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no'});
  let open=true;
  const close=()=>{if(!open)return;open=false;clearInterval(heartbeat);clearInterval(reauth);live.abort();stream.end();};
  const send=(event:LiveSessionEvent,data:Record<string,unknown>)=>{if(!open)return;if(stream.writableLength>1048576){close();return;}stream.write('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n');};
  stream.once('close',close);stream.write('retry: 10000\n\n');
  const heartbeat=setInterval(()=>{if(open)stream.write(': keepalive\n\n');},15000);
  const reauth=setInterval(()=>{void read(request).then(principal=>{if(principal.delegated)close();},()=>{send('closed',{reason:'owner'});close();});},15000);
  void live.run(send).then(()=>send('closed',{reason:'ended'}),(error:unknown)=>send('unavailable',{code:error instanceof AppError?error.code:'external_unavailable',message:error instanceof AppError?error.message:'실시간 세션 연결에 실패했습니다'})).finally(close);
 });
}
