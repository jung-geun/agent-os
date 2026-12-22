import {userInfo} from 'node:os';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {SshAlias,SshFingerprint,SshHostName,SshPort,SshUser} from '@agent-os/contracts/remote-hosts';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {LOCAL_HOST,type DevHostEntry,type DevHostService,type DevHostView,type ManualConnection} from './dev-hosts.ts';
import {requestHeaders} from './settings.ts';
import {SshCommandGuard,type OffHost} from './ssh-command-guard.ts';
import {parsePrivateKey,type SshKeyInfo} from './ssh-private-key.ts';
import type {SshHostService} from './ssh-hosts.ts';

/*
 * 설정 › SSH 연결 (docs/dev-hosts.md): one list over the two registries that already exist — development computers (dev-hosts.ts: exec
 * host, dev_sync, sandboxes) and registered SSH servers (ssh-hosts.ts: remote agents, Docker, approved ssh_exec). A name found in both is
 * one row with one switch. The registries and their files stay where they are, so an older AgentOS still reads them.
 */

export type ConnectionState='connected'|'reconnecting'|'off'|'auth'|'hostkey'|'offline'|'unchecked'|'unreadable';
type Server=Awaited<ReturnType<SshHostService['connections']>>['items'][number];
export interface SshConnectionRow {
 alias:string;name:string;kind:'config'|'manual'|'server';enabled:boolean;state:ConnectionState;detail:string|null;checkedAt:string|null;
 target:{user:string;host:string;port:number}|null;auth:'default'|'key'|'agentos';key:SshKeyInfo|null;fingerprint:string|null;
 /** A name in both registries whose switches differ (kept from before there was one switch): agents reach only the part named here. */
 partial:'server'|'dev'|null;dev:DevHostView|null;server:Server|null;
}

// Never trimmed or repaired: whitespace, control characters and a leading "-" are refused by the schemas below.
const Name=z.string().min(1).max(100).refine(value=>value===value.trim()&&!/\p{Cc}/u.test(value),'이름에는 앞뒤 공백과 제어 문자를 쓸 수 없습니다');
const HostText=z.string().min(1).max(300).refine(value=>!/[\s\p{Cc}]/u.test(value)&&!value.startsWith('-'),'호스트에는 공백·제어 문자를 쓸 수 없고 -로 시작할 수 없습니다');
const Target={host:HostText,user:SshUser.optional(),port:SshPort.optional()};
const Auth=z.enum(['default','key']);
const KeyText=z.string().min(1).max(32_000);
const ScanInput=z.object(Target).strict();
const AddInput=z.object({name:Name,...Target,auth:Auth,privateKey:KeyText.optional(),confirmFingerprint:SshFingerprint}).strict();
const EditInput=z.object({name:Name.optional(),host:HostText.optional(),user:SshUser.optional(),port:SshPort.optional(),auth:Auth.optional(),privateKey:KeyText.optional(),confirmFingerprint:SshFingerprint.optional(),workRoot:z.string().max(512).optional(),sandboxFull:z.boolean().optional()}).strict();
const SwitchInput=z.object({enabled:z.boolean(),confirmFingerprint:SshFingerprint.optional()}).strict();

function targetOf(input:{host:string;user?:string|undefined;port?:number|undefined}):{user:string;host:string;port:number}{
 const at=input.host.lastIndexOf('@'),typed=at>=0?input.host.slice(0,at):undefined;
 if(typed!==undefined&&input.user!==undefined&&typed!==input.user)throw new AppError('invalid_input','사용자를 한 곳에만 적으세요',422);
 const host=SshHostName.safeParse(input.host.slice(at+1).replace(/^\[(.*)\]$/,'$1')),user=SshUser.safeParse(typed??input.user??userInfo().username);
 if(!host.success)throw new AppError('invalid_input','호스트 이름 또는 IP 주소 형식이 올바르지 않습니다 (예: server.example.com, user@192.0.2.10)',422);
 if(!user.success)throw new AppError('invalid_input','SSH 사용자 이름 형식이 올바르지 않습니다 (user@host로 적으세요)',422);
 return {user:user.data,host:host.data,port:input.port??22};
}

export class SshConnectionService{
 /** Results of the owner's tests of servers that are not development computers; not kept across a restart. */
 private readonly tested=new Map<string,{ok:boolean;code:string|null;message:string|null;at:string}>();
 /** Refuses agents' own ssh commands to connections that are off, as far as the command text shows them. */
 readonly guard:SshCommandGuard;
 /** Counts switch-offs per name, so a switch-on still connecting never turns the second part on after one. */
 private readonly offs=new Map<string,number>();
 constructor(readonly dev:DevHostService,readonly ssh:SshHostService){
  this.guard=new SshCommandGuard({off:async()=>(await this.split())?.off??null,on:async()=>(await this.split())?.on??[],effective:alias=>dev.effective(alias)});
  ssh.keyFile=async alias=>{const key=dev.entry(alias)?.manual?.key;return key?dev.keys.file(key.id):null;};
  ssh.blockedElsewhere=alias=>!!dev.entry(alias)?.blocked;
  ssh.unreadableElsewhere=()=>dev.stateError!==null;
  ssh.offElsewhere=async(host,port)=>{const split=await this.split();return !split||split.off.some(item=>item.host===host&&(item.port??22)===port);};
 }
 /** Every connection as on or off for agents; null when a state cannot be read. */
 private async split():Promise<{on:OffHost[];off:OffHost[]}|null>{
  await this.dev.reconcile();if(this.dev.stateError!==null)return null;
  const offIds=await this.ssh.offHosts();if(offIds===null)return null;
  const usable=new Set(this.dev.usable().map(([alias])=>alias)),all=new Map<string,OffHost&{on:boolean}>();
  for(const [alias] of this.dev.entries()){const target=await this.dev.effective(alias).catch(()=>null);all.set(alias,{alias,host:target?.hostname??null,port:target?.port??null,on:usable.has(alias)});}
  for(const server of await this.ssh.targets()){const known=all.get(server.alias),on=!offIds.has(server.id)&&!this.dev.entry(server.alias)?.blocked;all.set(server.alias,{alias:server.alias,host:server.host,port:server.port,on:on||known?.on===true});}
  const items=[...all.values()];return {on:items.filter(item=>item.on),off:items.filter(item=>!item.on)};
 }

 private async row(alias:string,entry:DevHostEntry|undefined,server:Server|undefined,readable:boolean):Promise<SshConnectionRow>{
  const dev=entry?this.dev.view(alias,entry):null,manual=entry?.manual,on=dev?.usable===true,serverOn=server?.enabled===true&&!dev?.blocked;
  const config=dev&&!manual?await this.dev.effective(alias).catch(()=>null):null;
  const target=manual?{user:manual.user,host:manual.host,port:manual.port}:config?{user:config.user,host:config.hostname,port:config.port}:server?{user:server.user,host:server.host,port:server.port}:null;
  const last=dev?.status?{ok:dev.status.online,code:dev.status.code??null,message:dev.status.error,at:dev.status.checkedAt}:server?this.tested.get(server.id)??null:null;
  const partial=dev&&server&&on!==serverOn?on?'dev' as const:'server' as const:null,live=dev?.connection?.state;
  const state:ConnectionState=!readable?'unreadable':dev?.blocked||last?.code==='ssh_host_key_mismatch'?'hostkey':last?.code==='ssh_auth_failed'?'auth':!on&&!serverOn?'off':on&&live==='connected'?'connected':on&&live==='reconnecting'?'reconnecting':!last?'unchecked':last.ok?'connected':'offline';
  return {alias,name:dev?.label??server!.label,kind:manual?'manual':dev?'config':'server',enabled:readable&&(on||serverOn),state,detail:dev?.blocked??(state==='off'?null:last?.message??null),checkedAt:last?.at??null,
   target,auth:manual?.key?'key':!dev&&server?.auth==='agentos-key'?'agentos':'default',key:dev?.manual?.key??null,fingerprint:dev?.fingerprint??server?.hostKey.fingerprint??null,partial,dev,server:server??null};
 }
 async list(owner:Principal):Promise<{items:SshConnectionRow[];problem:string|null}>{
  requireOwner(owner);await this.dev.reconcile();
  const servers=await this.ssh.connections(owner),problem=this.dev.stateError??(servers.readable?null:'SSH 연결의 켜짐/꺼짐 상태 파일을 읽을 수 없습니다'),byAlias=new Map(servers.items.map(item=>[item.alias,item]));
  const entries=this.dev.entries(),items=await Promise.all([
   ...entries.map(([alias,entry])=>this.row(alias,entry,byAlias.get(alias),problem===null)),
   ...servers.items.filter(item=>!this.dev.entry(item.alias)).map(item=>this.row(item.alias,undefined,item,problem===null)),
  ]);
  return {items,problem};
 }
 private async find(owner:Principal,alias:string){
  const row=(await this.list(owner)).items.find(item=>item.alias===alias);
  if(!row)throw new AppError('not_found','SSH 연결이 없습니다: '+alias,404);return row;
 }

 /** Keys the server presents now, next to the owner's ~/.ssh/known_hosts. Nothing signs in. */
 private async present(target:{user:string;host:string;port:number}){
  const found=await this.dev.hostKeys('',{user:target.user,hostname:target.host,port:target.port,proxied:false,hostKeyAlias:null}),scanned=found.keys.filter(key=>key.scanned);
  if(!scanned.length)throw new AppError('ssh_host_unreachable','서버의 SSH 호스트 키를 받지 못했습니다. 주소·포트·네트워크를 확인하세요',503);
  return {...found,scanned};
 }
 async scan(owner:Principal,value:unknown){
  requireOwner(owner);const target=targetOf(ScanInput.parse(value)),found=await this.present(target);
  return {...target,knownHostsName:found.knownName,knownHosts:found.mismatch?'mismatch' as const:found.scanned.some(key=>key.known)?'match' as const:'absent' as const,keys:found.scanned.map(({type,fingerprint,known})=>({type,fingerprint,known}))};
 }
 /** Only a key the server presents at this moment and the owner confirmed is pinned. */
 private async confirmed(target:{user:string;host:string;port:number},fingerprint:string|undefined){
  if(!fingerprint)throw new AppError('ssh_fingerprint_required','서버의 호스트 키 지문을 먼저 확인하세요',422);
  const found=await this.present(target);
  if(found.mismatch)throw new AppError('ssh_host_key_mismatch','~/.ssh/known_hosts의 기존 키와 서버가 제시한 키가 다릅니다. 중간자 공격 가능성이 있어 등록하지 않았습니다. 서버가 재설치된 것이 확실하면 터미널에서 ssh-keygen -R '+found.knownName+' 로 오래된 기록을 지운 뒤 다시 확인하세요',409);
  const key=found.scanned.some(item=>item.fingerprint===fingerprint)?found.raw.get(fingerprint):undefined;
  if(!key)throw new AppError('ssh_host_key_mismatch','확인한 지문이 지금 서버가 제시한 호스트 키와 다릅니다. 고정하지 않았습니다. 지문을 다시 확인하세요',409);
  return key;
 }
 /** Type and fingerprint of a private key, or why it cannot be used. Nothing is stored. */
 checkKey(owner:Principal,value:unknown):SshKeyInfo{requireOwner(owner);return parsePrivateKey(z.object({privateKey:KeyText}).strict().parse(value).privateKey).info;}
 private async newAlias(owner:Principal,name:string,host:string){
  const plain=(value:string)=>value.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g,'-').replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g,'').slice(0,50),base=[plain(name),plain(host),'ssh'].find(value=>SshAlias.safeParse(value).success)!;
  const taken=new Set([LOCAL_HOST,...(await this.list(owner)).items.map(item=>item.alias)]);
  for(let count=1;;count++){const alias=count===1?base:base+'-'+count;if(!taken.has(alias)&&!await this.dev.configAlias(alias))return alias;}
 }
 /** Connects, then switches both parts on. A failure is returned and leaves each part as it was. */
 private async turnOn(owner:Principal,row:{alias:string;dev:boolean;serverId:string|null},confirmFingerprint?:string):Promise<{code:string;message:string}|null>{
  const offs=this.offs.get(row.alias);
  try{
   if(row.dev)await this.dev.save(owner,row.alias,{enabled:true,...confirmFingerprint?{confirmFingerprint}:{}});
   if(this.offs.get(row.alias)!==offs)throw new AppError('revision_conflict','켜는 동안 이 연결이 꺼졌습니다. 다시 확인하세요.',409);
   if(row.serverId)await this.ssh.setEnabled(owner,row.serverId,true);
   return null;
  }catch(error){
   if(!(error instanceof AppError))throw error;return {code:error.code,message:error.message};
  }
 }
 async add(owner:Principal,value:unknown){
  requireOwner(owner);const input=AddInput.parse(value),target=targetOf(input);
  if(input.auth==='key'&&!input.privateKey)throw new AppError('ssh_key_invalid','개인 키를 올리거나 붙여 넣으세요.',422);
  if(input.auth==='default'&&input.privateKey)throw new AppError('invalid_input','기본 인증에는 개인 키를 보내지 않습니다',422);
  const parsed=input.privateKey?parsePrivateKey(input.privateKey):null,hostKey=await this.confirmed(target,input.confirmFingerprint),alias=await this.newAlias(owner,input.name,target.host);
  const keyId=parsed?await this.dev.keys.write(parsed.text):null,manual:ManualConnection={...target,key:parsed?{id:keyId!,...parsed.info}:null};
  let serverId:string|null=null;
  try{
   serverId=(await this.ssh.putPinned(owner,{alias,label:input.name,...target,hostKey})).id;await this.ssh.setEnabled(owner,serverId,false);
   await this.dev.putManual(owner,alias,{label:input.name,manual,hostKey});
  }catch(error){
   if(serverId)await this.ssh.remove(owner,serverId,{confirm:alias}).catch(()=>{});
   if(keyId)await this.dev.keys.remove(keyId).catch(()=>{});throw error;
  }
  const error=await this.turnOn(owner,{alias,dev:true,serverId});
  return {item:await this.find(owner,alias),error};
 }
 async edit(owner:Principal,alias:string,value:unknown){
  requireOwner(owner);const input=EditInput.parse(value),row=await this.find(owner,alias),entry=this.dev.entry(alias);
  const moves=input.host!==undefined||input.user!==undefined||input.port!==undefined||input.auth!==undefined||input.privateKey!==undefined;
  if(moves&&!entry?.manual)throw new AppError('invalid_input',row.kind==='config'?'주소·사용자·키는 ~/.ssh/config에서 바꾸세요':'이 서버의 주소를 바꾸려면 삭제한 뒤 다시 추가하세요',422);
  let error:{code:string;message:string}|null=null;
  const label=input.name??row.name;
  if(moves){
   const old=entry!.manual!,target=targetOf({host:input.host??old.host,user:input.user??(input.host?.includes('@')?undefined:old.user),port:input.port??old.port}),auth=input.auth??(input.privateKey||old.key?'key':'default');
   if(auth==='default'&&input.privateKey)throw new AppError('invalid_input','기본 인증에는 개인 키를 보내지 않습니다',422);
   if(auth==='key'&&!input.privateKey&&!old.key)throw new AppError('ssh_key_invalid','개인 키를 올리거나 붙여 넣으세요.',422);
   const parsed=input.privateKey?parsePrivateKey(input.privateKey):null;
   const hostKey=target.host===old.host&&target.port===old.port&&entry!.hostKey?entry!.hostKey:await this.confirmed(target,input.confirmFingerprint);
   const keyId=parsed?await this.dev.keys.write(parsed.text):null;
   try{await this.dev.putManual(owner,alias,{label,manual:{...target,key:parsed?{id:keyId!,...parsed.info}:auth==='key'?old.key:null},hostKey});}
   catch(failure){if(keyId&&this.dev.entry(alias)?.manual?.key?.id!==keyId)await this.dev.keys.remove(keyId).catch(()=>{});throw failure;}
   if(row.server){await this.ssh.setEnabled(owner,row.server.id,false);await this.ssh.putPinned(owner,{alias,label,...target,hostKey},row.server.id);}
   if(row.enabled)error=await this.turnOn(owner,{alias,dev:true,serverId:row.server?.id??null});
  }else if(input.name&&row.server)await this.ssh.rename(owner,row.server.id,label);
  if(entry&&(input.name||input.workRoot!==undefined||input.sandboxFull!==undefined))await this.dev.save(owner,alias,{...input.name?{label}:{},...input.workRoot!==undefined?{workRoot:input.workRoot}:{},...input.sandboxFull!==undefined?{sandboxFull:input.sandboxFull}:{}});
  return {item:await this.find(owner,alias),error};
 }
 async setSwitch(owner:Principal,alias:string,value:unknown){
  requireOwner(owner);const input=SwitchInput.parse(value);
  if(!input.enabled){
   this.offs.set(alias,(this.offs.get(alias)??0)+1);
   // Both parts, whatever happens to one of them. No lookup first: it could wait on something that must not delay a switch-off.
   const server=(await this.ssh.targets()).find(item=>item.alias===alias),dev=!!this.dev.entry(alias);
   if(!server&&!dev)throw new AppError('not_found','SSH 연결이 없습니다: '+alias,404);
   const results=await Promise.allSettled([dev?this.dev.save(owner,alias,{enabled:false}):null,server?this.ssh.setEnabled(owner,server.id,false):null]),failed=results.find(result=>result.status==='rejected');
   if(failed?.status==='rejected')throw failed.reason;
   return {item:await this.find(owner,alias),error:null};
  }
  const row=await this.find(owner,alias);if(row.state==='unreadable')throw new AppError('ssh_connection_state_unreadable','SSH 연결의 켜짐/꺼짐 상태를 읽을 수 없어 켜지 않았습니다.',503);
  const error=await this.turnOn(owner,{alias,dev:!!row.dev,serverId:row.server?.id??null},input.confirmFingerprint);
  const pinned=this.dev.entry(alias)?.hostKey;
  // The owner confirmed a new host key of the same computer: the registered server of this name follows it.
  if(!error&&row.server&&pinned&&input.confirmFingerprint&&pinned.fingerprint!==row.server.hostKey.fingerprint&&row.target?.host===row.server.host&&row.target.port===row.server.port)await this.ssh.putPinned(owner,{alias,label:row.server.label,user:row.server.user,host:row.server.host,port:row.server.port,hostKey:pinned},row.server.id);
  if(!error&&!row.dev)await this.testServer(owner,row.server!.id);
  return {item:await this.find(owner,alias),error};
 }
 private async testServer(owner:Principal,id:string){
  const result=await this.ssh.test(owner,id,{}),outcome={ok:result.ok,code:result.ok?null:result.error!.code,message:result.ok?null:result.error!.message,at:new Date().toISOString()};
  this.tested.set(id,outcome);return outcome;
 }
 /** 연결 시험. Works while the connection is off: it is the owner's own check. */
 async test(owner:Principal,alias:string){
  const row=await this.find(owner,alias);
  if(row.dev)return {kind:'dev' as const,probe:await this.dev.probe(owner,alias),item:await this.find(owner,alias)};
  return {kind:'server' as const,result:await this.testServer(owner,row.server!.id),item:await this.find(owner,alias)};
 }
 /** A ~/.ssh/config connection also registered for remote agents, Docker and key installation, with the key already pinned and the same switch position. */
 async registerServer(owner:Principal,alias:string){
  const row=await this.find(owner,alias);if(row.server)return {item:row,error:null};
  if(!row.fingerprint)throw new AppError('invalid_input','먼저 연결 시험으로 호스트 키를 확인하세요',422);
  const server=await this.ssh.register(owner,{alias,label:row.name,confirmFingerprint:row.fingerprint},{byOwner:true});
  if(!row.enabled)await this.ssh.setEnabled(owner,server.id,false);
  return {item:await this.find(owner,alias),error:null};
 }
 async remove(owner:Principal,alias:string){
  requireOwner(owner);const row=await this.find(owner,alias);
  if(row.dev)await this.dev.remove(owner,alias);
  if(row.server)await this.ssh.remove(owner,row.server.id,{confirm:alias});
  return {removed:true as const};
 }
}

/** The real owner only; agents are refused here and by agent-route-policy.ts. Bodies that may carry a private key are capped at 40 KB. */
export function registerSshConnectionRoutes(app:FastifyInstance,{connections,auth}:{connections:SshConnectionService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','SSH 연결 관리는 실제 소유자만 사용할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 SSH 연결을 보거나 바꿀 수 없습니다',403);
  return principal;
 };
 const alias=(request:FastifyRequest)=>SshAlias.parse(z.object({alias:z.string()}).parse(request.params).alias);
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/ssh-connections'))reply.header('cache-control','no-store');});
 app.get('/api/ssh-connections',async request=>connections.list(await owner(request)));
 app.post('/api/ssh-connections/scan',{bodyLimit:4096},async request=>connections.scan(await owner(request,true),request.body));
 app.post('/api/ssh-connections/check-key',{bodyLimit:40_960},async request=>connections.checkKey(await owner(request,true),request.body));
 app.post('/api/ssh-connections',{bodyLimit:40_960},async request=>connections.add(await owner(request,true),request.body));
 app.patch('/api/ssh-connections/:alias',{bodyLimit:40_960},async request=>connections.edit(await owner(request,true),alias(request),request.body));
 app.post('/api/ssh-connections/:alias/switch',{bodyLimit:1024},async request=>connections.setSwitch(await owner(request,true),alias(request),request.body));
 app.post('/api/ssh-connections/:alias/test',{bodyLimit:1024},async request=>connections.test(await owner(request,true),alias(request)));
 app.post('/api/ssh-connections/:alias/server',{bodyLimit:1024},async request=>connections.registerServer(await owner(request,true),alias(request)));
 app.delete('/api/ssh-connections/:alias',async request=>connections.remove(await owner(request,true),alias(request)));
}
