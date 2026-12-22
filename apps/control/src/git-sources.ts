import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {defaultProtectedBranches,gitSourceAuthLabels,GitSourceCreate,gitSourceIdFrom,gitSourceKindInfo,GitSourceKind,GitSourceRotate,GitSourceTest,GitSourceUpdate,GitHostKeyScan,GitSourceId,normalizeGitOrigin,parseGitRemote,
 type GitHostKeys,type GitSourceAudit,type GitSourceList,type GitSourceStatus,type GitSourceView} from '@agent-os/contracts/git-sources';
import {SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN} from '../../host-bridge/src/ssh.ts';
import {GitRelay,relayEnvironment,type RelayAuditEntry,type RelayCredential,type RelayEvent,type RelayGrantMeta,type RelaySource} from './git-relay.ts';
import {isSecretRef,resolveSecret,secretRefKind} from './secret-ref.ts';

/*
 * Git 소스 (docs/git-sources.md): the Git hosts the owner registered — GitHub, GitHub Enterprise, GitLab (also self-hosted and
 * community instances), Gitea/Forgejo, Bitbucket, any other host — with a token or an SSH key, so that an agent's ordinary
 * `git clone/pull/push` to them authenticates. The credentials stay in AgentOS's private folder (agents cannot read it) and are
 * only ever used by the relay (git-relay.ts) inside Control. Registering, changing and removing: the owner's routes alone
 * (git-sources-routes.ts, the CLI routes); agents get git_sources (a list without secrets) and the relay through exec.
 *   private/git-sources.json          the list (no secret)       private/git-sources-secrets.json  tokens typed in (0600)
 *   private/git-sources-keys/<id>     SSH keys AgentOS made       private/git-sources-known/<id>    the pinned host key
 */

export const GIT_SOURCES_FILE='git-sources.json',GIT_SECRETS_FILE='git-sources-secrets.json';
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
type Run=(file:string,args:readonly string[],options:{env?:Record<string,string>;timeoutMs:number;input?:string})=>Promise<{code:number|null;stdout:string;stderr:string}>;
export const runCommand:Run=(file,args,options)=>new Promise(resolve=>{
 const child=spawn(file,[...args],{env:options.env??{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',HOME:process.env.HOME??'/'},stdio:['pipe','pipe','pipe']});
 let stdout='',stderr='';const timer=setTimeout(()=>child.kill('SIGKILL'),options.timeoutMs);
 child.stdout.on('data',(chunk:Buffer)=>{if(stdout.length<200_000)stdout+=chunk.toString();});child.stderr.on('data',(chunk:Buffer)=>{if(stderr.length<20_000)stderr+=chunk.toString();});
 child.stdin.on('error',()=>{});child.stdin.end(options.input??'');
 child.once('error',()=>{clearTimeout(timer);resolve({code:null,stdout,stderr:stderr||'실행할 수 없음: '+file});});
 child.once('close',code=>{clearTimeout(timer);resolve({code,stdout,stderr});});
});

const SshInfo=z.object({keySource:z.enum(['generated','path']),keyPath:z.string().nullable(),publicKey:z.string().nullable(),keyFingerprint:z.string().nullable(),user:z.string(),port:z.number().int(),hostname:z.string(),hostKeyFingerprint:z.string().nullable(),hostKeyType:z.string().nullable()}).loose();
const Entry=z.object({
 id:GitSourceId,name:z.string(),kind:GitSourceKind,host:z.string(),insecureHttp:z.boolean().default(false),apiUrl:z.string().nullable().default(null),
 method:z.enum(['token','ssh']),username:z.string().nullable().default(null),tokenRef:z.string().nullable().default(null),
 ssh:SshInfo.nullable().default(null),scopes:z.array(z.string()).default([]),protectedBranches:z.array(z.string()).default([...defaultProtectedBranches]),
 allowDevHosts:z.boolean().default(false),caBundle:z.string().nullable().default(null),memo:z.string().default(''),
 status:z.unknown().nullable().default(null),lastUsedAt:z.string().nullable().default(null),addedAt:z.string(),updatedAt:z.string(),
}).loose();
export type GitSourceEntry=z.infer<typeof Entry>;
const Registry=z.object({version:z.literal(1),sources:z.record(z.string(),Entry)}).loose();
const Secrets=z.object({tokens:z.record(z.string(),z.string())}).loose();

/** SHA256:… fingerprint of an OpenSSH public key blob (base64), as ssh-keygen -l prints it. */
export function sshFingerprint(blobBase64:string):string{return 'SHA256:'+createHash('sha256').update(Buffer.from(blobBase64,'base64')).digest('base64').replace(/=+$/,'');}
/** Host keys from ssh-keyscan output (`host type base64` lines). */
export function parseKeyscan(output:string):{type:string;blob:string;fingerprint:string}[]{
 const keys=new Map<string,{type:string;blob:string;fingerprint:string}>();
 for(const line of output.split('\n')){
  const parts=line.trim().split(/\s+/);if(parts.length<3||line.startsWith('#'))continue;
  const [,type,blob]=parts as [string,string,string];
  if(!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com)$/.test(type)||!/^[A-Za-z0-9+/=]+$/.test(blob))continue;
  keys.set(type+' '+blob,{type,blob,fingerprint:sshFingerprint(blob)});
 }
 return [...keys.values()];
}
/** Replaces every given secret in `text` (only values long enough to be one). */
export function maskSecrets(text:string,secrets:Iterable<string>):string{
 let out=text;for(const secret of secrets)if(secret.length>=6)out=out.split(secret).join('[secret]');return out;
}

export interface GitSourceServiceOptions {store:Store;privateDir:string;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;run?:Run;now?:()=>Date;sshBinary?:string;onError?:(error:unknown)=>void}
/** One command's use of the relay (native-agent-tools.ts exec): what to put in its environment and how to clean its output. */
export interface GitRelaySession {sources:readonly RelaySource[];cap:string;httpPort:number;sshPort:number;events:readonly RelayEvent[];secrets:ReadonlySet<string>;storedTokens:readonly string[];revoke():void}

export class GitSourceService{
 private registry:z.infer<typeof Registry>={version:1,sources:{}};private loaded=false;private broken=false;private writing:Promise<unknown>=Promise.resolve();
 private recent:GitSourceAudit[]=[];private rawTokens=new Map<string,string>();private persistTimer:NodeJS.Timeout|undefined;
 readonly relay:GitRelay;
 constructor(readonly options:GitSourceServiceOptions){
  this.relay=new GitRelay({sources:()=>this.relaySources(),record:entry=>this.record(entry),...options.sshBinary?{sshBinary:options.sshBinary}:{}});
 }
 private now(){return this.options.now?.()??new Date();}
 private get run(){return this.options.run??runCommand;}
 private keyFile(id:string){return join(this.options.privateDir,'git-sources-keys',id);}
 private knownFile(id:string){return join(this.options.privateDir,'git-sources-known',id);}
 private hostKeyAlias(id:string){return 'agentos-git-'+id;}

 async load():Promise<this>{
  // An unreadable file means no sources, and nothing is written over it: the owner can still repair it.
  const read=async<T>(name:string,schema:z.ZodType<T>):Promise<T|undefined>=>{
   const raw=await this.options.store.get(name);if(!raw)return undefined;
   try{return schema.parse(JSON.parse(raw));}catch{this.broken=true;this.options.onError?.(new Error(name+' could not be read'));return undefined;}
  };
  const registry=await read(GIT_SOURCES_FILE,Registry);if(registry)this.registry=registry;
  const secrets=await read(GIT_SECRETS_FILE,Secrets);if(secrets)this.rawTokens=new Map(Object.entries(secrets.tokens));
  this.loaded=true;return this;
 }
 private async ready(){if(!this.loaded)await this.load();}
 private async persist(){
  if(this.broken)throw new AppError('service_unavailable','Git 소스 저장 파일을 읽을 수 없어 변경을 저장하지 않았습니다.',503);
  const registry=JSON.stringify(this.registry,null,1),secrets=JSON.stringify({tokens:Object.fromEntries(this.rawTokens)});
  const next=this.writing.then(async()=>{await this.options.store.set(GIT_SOURCES_FILE,registry);await this.options.store.set(GIT_SECRETS_FILE,secrets);});
  this.writing=next.catch(()=>undefined);return next;
 }
 async close(){clearTimeout(this.persistTimer);await this.relay.close();}

 private entry(id:string):GitSourceEntry{
  const entry=this.registry.sources[GitSourceId.parse(id)];
  if(!entry)throw new AppError('not_found','등록된 Git 소스가 없습니다: '+id,404);
  return entry;
 }
 private hasToken(entry:GitSourceEntry){return entry.tokenRef!==null||this.rawTokens.has(entry.id);}
 private problem(entry:GitSourceEntry):string|null{
  if(!entry.host.startsWith('https://')&&!entry.insecureHttp)return '암호화 없는 http 호스트입니다';
  if(entry.method==='token')return this.hasToken(entry)?null:'토큰이 없습니다';
  if(!entry.ssh)return 'SSH 설정이 없습니다';
  if(entry.ssh.keySource==='generated'&&!entry.ssh.keyFingerprint)return 'SSH 키를 아직 만들지 않았습니다';
  if(entry.ssh.keySource==='path'&&!entry.ssh.keyPath)return 'SSH 키 파일 경로가 없습니다';
  if(!entry.ssh.hostKeyFingerprint)return '호스트 키를 확인·고정하지 않았습니다';
  return null;
 }
 view(entry:GitSourceEntry):GitSourceView{
  const info=gitSourceKindInfo[entry.kind],problem=this.problem(entry);
  return {id:entry.id,name:entry.name,kind:entry.kind,kindLabel:info.label,host:entry.host,insecureHttp:entry.insecureHttp,apiUrl:entry.apiUrl??info.apiBase(entry.host),
   method:entry.method,username:entry.username,hasToken:entry.method==='token'&&this.hasToken(entry),tokenRef:entry.tokenRef?secretRefKind(entry.tokenRef)??null:null,
   ssh:entry.ssh?{keySource:entry.ssh.keySource,keyPath:entry.ssh.keyPath,publicKey:entry.ssh.publicKey,keyFingerprint:entry.ssh.keyFingerprint,user:entry.ssh.user,port:entry.ssh.port,hostname:entry.ssh.hostname,hostKeyFingerprint:entry.ssh.hostKeyFingerprint,hostKeyType:entry.ssh.hostKeyType}:null,
   scopes:entry.scopes,protectedBranches:entry.protectedBranches,allowDevHosts:entry.allowDevHosts,caBundle:entry.caBundle,memo:entry.memo,
   usable:problem===null,problem,status:(entry.status as GitSourceStatus|null)??null,lastUsedAt:entry.lastUsedAt,addedAt:entry.addedAt,updatedAt:entry.updatedAt};
 }
 async list():Promise<GitSourceList>{
  await this.ready();
  return {items:Object.values(this.registry.sources).sort((a,b)=>a.name.localeCompare(b.name)).map(entry=>this.view(entry)),recent:this.recent.slice(0,50),helper:{active:true,note:null}};
 }
 /** For git_sources and the prompt: usable sources only. */
 async usable():Promise<GitSourceView[]>{return (await this.list()).items.filter(item=>item.usable);}

 /** Uses of the relay (newest first, kept in memory) and Control's audit log; never a secret. */
 record(entry:RelayAuditEntry){
  const full:GitSourceAudit={at:this.now().toISOString(),...entry};
  this.recent.unshift(full);if(this.recent.length>100)this.recent.length=100;
  void this.options.audit?.('git_sources.use',{...full}).catch(()=>undefined);
  const source=entry.source?this.registry.sources[entry.source]:undefined;
  if(source&&entry.outcome==='granted'){source.lastUsedAt=full.at;if(!this.persistTimer){this.persistTimer=setTimeout(()=>{this.persistTimer=undefined;void this.persist().catch(error=>this.options.onError?.(error));},30_000);this.persistTimer.unref();}}
 }

 private origin(kind:GitSourceKind,host:string|undefined,allowInsecure:boolean|undefined):{origin:string;insecure:boolean}{
  const info=gitSourceKindInfo[kind];
  const origin=host?normalizeGitOrigin(host):info.host;
  if(!origin)throw new AppError('invalid_input',info.label+'은(는) 호스트 주소(https://git.example.com)가 필요합니다.',422);
  const insecure=origin.startsWith('http:');
  if(insecure&&!allowInsecure)throw new AppError('invalid_input','http:// 호스트는 토큰이 암호화 없이 오갑니다. 꼭 필요하면 "암호화 없는 http 허용"을 켜세요.',422);
  return {origin,insecure};
 }
 /** The token also goes to the API address: it must be the registered host (or its `api.` name), encrypted unless the owner allowed http. */
 private checkApi(entry:GitSourceEntry){
  const base=entry.apiUrl??gitSourceKindInfo[entry.kind].apiBase(entry.host);if(!base)return;
  const url=new URL(base),host=new URL(entry.host);
  if(url.hostname!==host.hostname&&url.hostname!=='api.'+host.hostname)throw new AppError('invalid_input','API 주소는 등록한 호스트('+host.hostname+')나 api.'+host.hostname+' 이어야 합니다.',422);
  if(url.protocol!=='https:'&&!entry.insecureHttp)throw new AppError('invalid_input','http:// API 주소로는 토큰을 보내지 않습니다.',422);
 }
 private async setToken(entry:GitSourceEntry,token:string){
  const value=token.trim();
  if(isSecretRef(value)){entry.tokenRef=value;this.rawTokens.delete(entry.id);}
  else{entry.tokenRef=null;this.rawTokens.set(entry.id,value);}
 }
 private async makeKey(entry:GitSourceEntry){
  const file=this.keyFile(entry.id);
  await mkdir(join(this.options.privateDir,'git-sources-keys'),{recursive:true,mode:0o700});
  await rm(file,{force:true});await rm(file+'.pub',{force:true});
  const made=await this.run(SSH_KEYGEN,['-q','-t','ed25519','-N','','-C','agentos-git-'+entry.id,'-f',file],{timeoutMs:20_000});
  if(made.code!==0)throw new AppError('service_unavailable','SSH 키를 만들지 못했습니다: '+made.stderr.trim().slice(0,200),503);
  await chmod(file,0o600);
  const publicKey=(await readFile(file+'.pub','utf8')).trim();
  entry.ssh!.publicKey=publicKey;entry.ssh!.keyFingerprint=sshFingerprint(publicKey.split(/\s+/)[1]??'');
 }
 private async readPathKey(entry:GitSourceEntry,path:string){
  const info=await lstat(path).catch(()=>undefined);
  if(!info?.isFile())throw new AppError('invalid_input','SSH 키 파일이 없습니다: '+path,422);
  const pub=await readFile(path+'.pub','utf8').catch(()=>null);
  entry.ssh!.keyPath=path;entry.ssh!.publicKey=pub?.trim()??null;entry.ssh!.keyFingerprint=pub?sshFingerprint(pub.trim().split(/\s+/)[1]??''):null;
 }
 /** Host keys a host offers now (the owner compares a fingerprint with the provider's published one, then confirms it). */
 async scanHostKeys(value:unknown):Promise<GitHostKeys>{
  const input=GitHostKeyScan.parse(value),hostname=input.host.replace(/^\[|\]$/g,'').toLowerCase(),port=input.port??22;
  const scanned=await this.run(SSH_KEYSCAN,['-T','8','-p',String(port),hostname],{timeoutMs:15_000});
  const keys=parseKeyscan(scanned.stdout);
  if(!keys.length)throw new AppError('service_unavailable','호스트 키를 읽지 못했습니다 ('+hostname+':'+port+'): '+(scanned.stderr.trim().split('\n').at(-1)??'응답 없음').slice(0,200),503);
  return {hostname,port,keys:keys.map(key=>({type:key.type,fingerprint:key.fingerprint}))};
 }
 private async pinHostKey(entry:GitSourceEntry,fingerprint:string){
  const ssh=entry.ssh!;
  const keys=parseKeyscan((await this.run(SSH_KEYSCAN,['-T','8','-p',String(ssh.port),ssh.hostname],{timeoutMs:15_000})).stdout);
  const key=keys.find(item=>item.fingerprint===fingerprint);
  if(!key)throw new AppError('ssh_host_key_mismatch','확인한 지문('+fingerprint+')과 같은 호스트 키를 '+ssh.hostname+'이(가) 내놓지 않았습니다. 다시 스캔해 확인하세요.',409);
  await mkdir(join(this.options.privateDir,'git-sources-known'),{recursive:true,mode:0o700});
  await writeFile(this.knownFile(entry.id),this.hostKeyAlias(entry.id)+' '+key.type+' '+key.blob+'\n',{mode:0o600});
  ssh.hostKeyFingerprint=key.fingerprint;ssh.hostKeyType=key.type;
 }
 private applyCommon(entry:GitSourceEntry,input:z.infer<typeof GitSourceUpdate>){
  if(input.name!==undefined)entry.name=input.name;
  if(input.apiUrl!==undefined)entry.apiUrl=input.apiUrl;
  if(input.username!==undefined)entry.username=input.username;
  if(input.scopes)entry.scopes=[...new Set(input.scopes.map(scope=>scope.replace(/\.git$/i,'')))];
  if(input.protectedBranches)entry.protectedBranches=[...new Set(input.protectedBranches)];
  if(input.allowDevHosts!==undefined)entry.allowDevHosts=input.allowDevHosts;
  if(input.caBundle!==undefined)entry.caBundle=input.caBundle;
  if(input.memo!==undefined)entry.memo=input.memo;
 }
 async create(value:unknown):Promise<GitSourceView>{
  await this.ready();
  if(this.broken)throw new AppError('service_unavailable','Git 소스 저장 파일을 읽을 수 없어 등록할 수 없습니다.',503);
  const input=GitSourceCreate.parse(value),{origin,insecure}=this.origin(input.kind,input.host,input.allowInsecureHttp);
  const taken=Object.keys(this.registry.sources),id=input.id??gitSourceIdFrom(input.name,input.kind,taken);
  if(this.registry.sources[id])throw new AppError('conflict','같은 id의 Git 소스가 있습니다: '+id,409);
  if(Object.values(this.registry.sources).some(item=>item.host===origin&&item.method===input.method&&(item.scopes.join()===(input.scopes??[]).join())))throw new AppError('conflict','같은 호스트·인증 방식·허용 범위의 Git 소스가 이미 있습니다.',409);
  const at=this.now().toISOString();
  const entry:GitSourceEntry=Entry.parse({id,name:input.name,kind:input.kind,host:origin,insecureHttp:insecure,method:input.method,addedAt:at,updatedAt:at});
  this.applyCommon(entry,input);this.checkApi(entry);
  if(input.method==='token'){
   if(input.keySource||input.keyPath||input.confirmHostKey)throw new AppError('invalid_input','토큰 방식에는 SSH 키 항목을 쓰지 않습니다.',422);
   if(input.token)await this.setToken(entry,input.token);
  }else{
   if(input.token)throw new AppError('invalid_input','SSH 키 방식에는 토큰을 넣지 않습니다.',422);
   entry.ssh={keySource:input.keySource??'generated',keyPath:null,publicKey:null,keyFingerprint:null,user:input.sshUser??'git',port:input.sshPort??22,hostname:new URL(origin).hostname,hostKeyFingerprint:null,hostKeyType:null};
   if(entry.ssh.keySource==='path'){if(!input.keyPath)throw new AppError('invalid_input','기존 키를 쓰려면 키 파일 경로가 필요합니다.',422);await this.readPathKey(entry,input.keyPath);}
   else await this.makeKey(entry);
   if(input.confirmHostKey)await this.pinHostKey(entry,input.confirmHostKey);
  }
  this.registry.sources[id]=entry;await this.persist();
  await this.options.audit?.('git_sources.saved',{id,kind:entry.kind,host:entry.host,method:entry.method,created:true});
  return this.view(entry);
 }
 async update(id:string,value:unknown):Promise<GitSourceView>{
  await this.ready();
  // Changed on a copy: a refused change leaves the source as it was.
  const entry=structuredClone(this.entry(id)),input=GitSourceUpdate.parse(value);
  if(input.host!==undefined||input.allowInsecureHttp!==undefined){
   const {origin,insecure}=this.origin(entry.kind,input.host??entry.host,input.allowInsecureHttp??entry.insecureHttp);
   // A stored token was given for the old host only: another host needs it typed again.
   if(origin!==entry.host&&entry.method==='token'&&this.hasToken(entry)&&!input.token)throw new AppError('invalid_input','호스트를 바꾸려면 새 호스트의 토큰을 함께 넣으세요.',422);
   if(origin!==entry.host&&entry.ssh){entry.ssh.hostname=new URL(origin).hostname;entry.ssh.hostKeyFingerprint=null;entry.ssh.hostKeyType=null;await rm(this.knownFile(entry.id),{force:true});}
   entry.host=origin;entry.insecureHttp=insecure;
  }
  this.applyCommon(entry,input);this.checkApi(entry);
  if(input.token){if(entry.method!=='token')throw new AppError('invalid_input','SSH 키 방식에는 토큰을 넣지 않습니다.',422);await this.setToken(entry,input.token);}
  if(entry.ssh){
   if(input.sshUser)entry.ssh.user=input.sshUser;
   if(input.sshPort&&input.sshPort!==entry.ssh.port){entry.ssh.port=input.sshPort;entry.ssh.hostKeyFingerprint=null;entry.ssh.hostKeyType=null;await rm(this.knownFile(entry.id),{force:true});}
   if(input.keySource==='path'||input.keyPath){if(!input.keyPath)throw new AppError('invalid_input','키 파일 경로가 필요합니다.',422);entry.ssh.keySource='path';await rm(this.keyFile(entry.id),{force:true});await rm(this.keyFile(entry.id)+'.pub',{force:true});await this.readPathKey(entry,input.keyPath);}
   else if(input.keySource==='generated'&&entry.ssh.keySource!=='generated'){entry.ssh.keySource='generated';entry.ssh.keyPath=null;await this.makeKey(entry);}
   if(input.confirmHostKey)await this.pinHostKey(entry,input.confirmHostKey);
  }
  this.entry(id);this.registry.sources[entry.id]=entry;
  entry.updatedAt=this.now().toISOString();await this.persist();
  await this.options.audit?.('git_sources.saved',{id:entry.id,kind:entry.kind,host:entry.host,method:entry.method,created:false});
  return this.view(entry);
 }
 async rotate(id:string,value:unknown):Promise<GitSourceView>{
  await this.ready();const entry=this.entry(id),input=GitSourceRotate.parse(value);
  if(entry.method!=='token')throw new AppError('invalid_input','토큰 방식 소스만 토큰을 바꿀 수 있습니다.',422);
  await this.setToken(entry,input.token);entry.status=null;entry.updatedAt=this.now().toISOString();await this.persist();
  await this.options.audit?.('git_sources.rotated',{id:entry.id});
  return this.view(entry);
 }
 /** A new SSH key pair made by AgentOS (the owner registers the new public key with the host). */
 async regenerateKey(id:string):Promise<{publicKey:string;fingerprint:string;created:boolean}>{
  await this.ready();const entry=this.entry(id);
  if(!entry.ssh)throw new AppError('invalid_input','SSH 키 방식 소스가 아닙니다.',422);
  entry.ssh.keySource='generated';entry.ssh.keyPath=null;await this.makeKey(entry);entry.updatedAt=this.now().toISOString();await this.persist();
  await this.options.audit?.('git_sources.key',{id:entry.id,fingerprint:entry.ssh.keyFingerprint});
  return {publicKey:entry.ssh.publicKey!,fingerprint:entry.ssh.keyFingerprint!,created:true};
 }
 async remove(id:string):Promise<{removed:true;id:string}>{
  await this.ready();const entry=this.entry(id);
  delete this.registry.sources[entry.id];this.rawTokens.delete(entry.id);
  await rm(this.keyFile(entry.id),{force:true});await rm(this.keyFile(entry.id)+'.pub',{force:true});await rm(this.knownFile(entry.id),{force:true});
  await this.persist();await this.options.audit?.('git_sources.removed',{id:entry.id,host:entry.host});
  return {removed:true,id:entry.id};
 }

 private async credential(entry:GitSourceEntry):Promise<RelayCredential>{
  if(entry.method==='token'){
   const token=entry.tokenRef?await resolveSecret(entry.tokenRef):this.rawTokens.get(entry.id);
   if(!token)throw new AppError('not_found','토큰이 없습니다',404);
   return {kind:'token',username:entry.username??gitSourceKindInfo[entry.kind].tokenUser,token};
  }
  const ssh=entry.ssh!;
  return {kind:'ssh',keyFile:ssh.keySource==='generated'?this.keyFile(entry.id):ssh.keyPath!,knownHosts:this.knownFile(entry.id),hostKeyAlias:this.hostKeyAlias(entry.id)};
 }
 relaySources():RelaySource[]{
  return Object.values(this.registry.sources).filter(entry=>this.problem(entry)===null).map(entry=>({
   id:entry.id,name:entry.name,method:entry.method,origin:entry.host,scopes:entry.scopes,protectedBranches:entry.protectedBranches,allowDevHosts:entry.allowDevHosts,caBundle:entry.caBundle,
   ssh:entry.ssh?{hostname:entry.ssh.hostname,port:entry.ssh.port,user:entry.ssh.user}:null,credential:()=>this.credential(entry)}));
 }
 /** A relay capability for one command (null when no source applies there: none usable, or none allowed on development computers). */
 async session(meta:RelayGrantMeta):Promise<GitRelaySession|null>{
  await this.ready();
  const sources=this.relaySources().filter(source=>!meta.remote||source.allowDevHosts);
  if(!sources.length)return null;
  await this.relay.start();
  const grant=this.relay.grant(meta);
  return {sources,cap:grant.cap,httpPort:this.relay.httpPort,sshPort:this.relay.sshPort,events:grant.events,secrets:grant.secrets,storedTokens:[...this.rawTokens.values()],revoke:grant.revoke};
 }

 private async api(url:string,headers:Record<string,string>,caBundle:string|null):Promise<{status:number;headers:Record<string,string>;body:unknown}>{
  const ca=caBundle?await readFile(caBundle).catch(()=>{throw new Error('CA 파일을 읽지 못했습니다');}):undefined;
  const target=new URL(url),send=target.protocol==='https:'?httpsRequest:httpRequest;
  return new Promise((resolve,reject)=>{
   const request=send(target,{method:'GET',headers:{accept:'application/json','user-agent':'AgentOS-git-sources',...headers},timeout:15_000,...ca?{ca}:{}},reply=>{
    const chunks:Buffer[]=[];let size=0;
    reply.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size<512_000)chunks.push(chunk);});
    reply.on('end',()=>{let body:unknown=null;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{}resolve({status:reply.statusCode??0,headers:Object.fromEntries(Object.entries(reply.headers).map(([k,v])=>[k,String(v)])),body});});
   });
   request.on('timeout',()=>request.destroy(new Error('시간 초과')));request.on('error',reject);request.end();
  });
 }
 /**
  * Connection test: the host's API with the token (who it is, scopes, expiry) and, with `repo`, `git ls-remote` through the relay
  * itself — the same path an agent's git takes. Nothing of the credential is returned or kept in the result.
  */
 async test(id:string,value:unknown):Promise<GitSourceView>{
  await this.ready();
  const entry=this.entry(id),input=GitSourceTest.parse(value??{}),info=gitSourceKindInfo[entry.kind];
  const problem=this.problem(entry);
  const done=async(status:GitSourceStatus)=>{entry.status=status;await this.persist();this.record({source:entry.id,host:entry.host,path:null,action:'test',operation:'test',outcome:status.ok?'ok':'failed',reason:status.error??null});return this.view(entry);};
  const checkedAt=this.now().toISOString();
  if(problem)return done({ok:false,checkedAt,error:problem,code:'not_ready'});
  let secrets:string[]=[];
  try{
   const credential=await this.credential(entry);
   let login:string|null=null,scopes:string[]|null=null,expiresAt:string|null=null,via:GitSourceStatus['via']='ls-remote';
   if(credential.kind==='token'){
    secrets=[credential.token];
    const base=entry.apiUrl??info.apiBase(entry.host);
    if(base&&info.api&&info.api!=='bitbucket'){
     via='api';
     const headers:Record<string,string>=info.api==='gitlab'?{'private-token':credential.token}:info.api==='gitea'?{authorization:'token '+credential.token}:{authorization:'Bearer '+credential.token};
     const user=await this.api(base+'/user',headers,entry.caBundle);
     if(user.status===401||user.status===403)return done({ok:false,checkedAt,via,error:'토큰이 거부되었습니다 (HTTP '+user.status+'). 만료·권한을 확인하세요.',code:'unauthorized'});
     if(user.status>=300||!user.body)return done({ok:false,checkedAt,via,error:'API가 응답하지 않습니다 (HTTP '+user.status+')',code:'api_error'});
     const body=user.body as Record<string,unknown>;login=typeof body.login==='string'?body.login:typeof body.username==='string'?body.username:null;
     if(user.headers['x-oauth-scopes'])scopes=user.headers['x-oauth-scopes'].split(',').map(item=>item.trim()).filter(Boolean);
     const expiry=user.headers['github-authentication-token-expiration'];if(expiry)expiresAt=expiry.slice(0,40);
     if(info.api==='gitlab'){const self=await this.api(base+'/personal_access_tokens/self',headers,entry.caBundle).catch(()=>null);const token=self?.status===200?self.body as Record<string,unknown>:null;if(token){if(Array.isArray(token.scopes))scopes=token.scopes.map(String);if(typeof token.expires_at==='string')expiresAt=token.expires_at;}}
    }
   }else if(!input.repo){
    via='ssh';
    const ssh=entry.ssh!;
    const out=await this.run(this.options.sshBinary??SSH_BINARY,['-F','/dev/null','-T','-a','-x',...['BatchMode=yes','IdentitiesOnly=yes','IdentityAgent=none','StrictHostKeyChecking=yes','UserKnownHostsFile='+credential.knownHosts,'GlobalKnownHostsFile=/dev/null','HostKeyAlias='+credential.hostKeyAlias,'ConnectTimeout=10','LogLevel=ERROR'].flatMap(o=>['-o',o]),'-i',credential.keyFile,'-p',String(ssh.port),'-l',ssh.user,'--',ssh.hostname],{timeoutMs:20_000});
    const said=(out.stdout+'\n'+out.stderr).trim();
    const ok=out.code===0||/successfully authenticated|welcome to gitlab|logged in as/i.test(said);
    login=/(?:Hi|Welcome to GitLab,) @?([A-Za-z0-9._-]+)/i.exec(said)?.[1]??null;
    if(!ok)return done({ok:false,checkedAt,via,error:said.split('\n').at(-1)?.slice(0,300)||'SSH 인증 실패',code:'ssh_failed'});
   }
   if(input.repo){
    const remote=parseGitRemote(input.repo);
    if(!remote)return done({ok:false,checkedAt,via,login,error:'저장소 주소를 읽을 수 없습니다',code:'invalid_repo'});
    const listed=await this.lsRemote(input.repo);
    if(!listed.ok)return done({ok:false,checkedAt,via:'ls-remote',login,error:maskSecrets(listed.error,secrets).slice(0,300),code:'ls_remote_failed'});
    via=via==='api'?'api':'ls-remote';
   }
   return done({ok:true,checkedAt,via,login,tokenScopes:scopes,expiresAt,error:null,code:null});
  }catch(error){
   return done({ok:false,checkedAt,error:maskSecrets(error instanceof Error?error.message:'알 수 없는 오류',secrets).slice(0,300),code:'failed'});
  }
 }
 /** `git ls-remote --heads <repo>` through the relay, as an agent's git would run it (empty home, no user config). */
 async lsRemote(repo:string):Promise<{ok:true;heads:number}|{ok:false;error:string}>{
  const session=await this.session({label:'connection test',remote:false,role:'owner'});
  if(!session)return {ok:false,error:'쓸 수 있는 Git 소스가 없습니다'};
  const home=await mkdtemp(join(tmpdir(),'agentos-git-test-'));
  try{
   const env={PATH:process.env.PATH??'/usr/bin:/bin',HOME:home,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LANG:'C',
    ...relayEnvironment({httpBase:'http://127.0.0.1:'+session.httpPort,sshPort:session.sshPort,cap:session.cap,sources:session.sources})};
   const out=await this.run('git',['ls-remote','--heads','--',repo],{env,timeoutMs:60_000});
   if(out.code===0)return {ok:true,heads:out.stdout.split('\n').filter(Boolean).length};
   const reason=session.events.find(event=>event.outcome!=='ok')?.reason;
   return {ok:false,error:maskRelay(reason??(out.stderr.trim().split('\n').at(-1)??'git ls-remote 실패'),session,'http://127.0.0.1:'+session.httpPort)};
  }finally{session.revoke();await rm(home,{recursive:true,force:true});}
 }
}

/** The relay address and capability back to the real host in a command's output, and any credential that got there masked. */
export function maskRelay(text:string,session:Pick<GitRelaySession,'sources'|'cap'|'secrets'|'storedTokens'>,httpBase:string):string{
 let out=text;
 for(const source of session.sources){const base=httpBase+'/'+session.cap+'/'+source.id;out=out.split(base+'/').join(source.origin+'/').split(base).join(source.origin);}
 out=out.split(session.cap).join('[relay]');
 return maskSecrets(out,[...session.secrets,...session.storedTokens]);
}
/** One line per refused or failed relay request of a command, appended to its output so the agent knows why git failed. */
export function relayNotes(events:readonly RelayEvent[]):string[]{
 const seen=new Set<string>();const notes:string[]=[];
 for(const event of events){
  if(event.outcome==='ok'||!event.reason)continue;
  const line='[AgentOS git] '+event.operation+(event.path?' '+event.path:'')+': '+event.reason;
  if(!seen.has(line)){seen.add(line);notes.push(line);}
 }
 return notes.slice(0,5);
}
export const gitAuthLabel=(method:'token'|'ssh')=>gitSourceAuthLabels[method];
