import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access,lstat,open,realpath,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {delimiter,isAbsolute,join,normalize,sep} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {defaultHome} from './config.ts';
import {requestHeaders} from './settings.ts';

/*
 * SecretRef (OpenClaw style): a secret field may hold a reference instead of the secret itself.
 *   env:NAME                    an environment variable of the Control process
 *   file:/abs/path              a file owned by this user, mode 0600 (no group/other bits), under 1 MB, trailing newline removed
 *   keychain:service/account    macOS Keychain (`security find-generic-password -s service -a account -w`); on Linux the Secret
 *                               Service keyring through libsecret (`secret-tool lookup service <service> account <account>`)
 *   op://vault/item/field       1Password CLI (`op read`), only when `op` is installed
 * Only a value that starts with one of these prefixes is a reference; every other value is the secret itself (stored values
 * keep working). A resolved value is cached in memory for 60 s and is never logged, never put in an error and never returned
 * by an API: errors say only "참조 해석 실패: <short reason>".
 */

export const secretRefKinds=['env','file','keychain','op'] as const;
export type SecretRefKind=typeof secretRefKinds[number];
export const secretRefLabels:Record<SecretRefKind,string>={env:'환경 변수',file:'파일',keychain:'macOS 키체인',op:'1Password'};
export type ParsedSecretRef=
 |{kind:'env';name:string}
 |{kind:'file';path:string}
 |{kind:'keychain';service:string;account:string}
 |{kind:'op';uri:string};

const prefix=/^(?:env:|file:|keychain:|op:\/\/)/;
/** The kind of reference `value` is, or undefined when it is a plain (literal) secret. */
export function secretRefKind(value:unknown):SecretRefKind|undefined{
 if(typeof value!=='string')return undefined;
 const text=value.trim();
 if(!prefix.test(text))return undefined;
 return text.startsWith('op://')?'op':text.slice(0,text.indexOf(':')) as SecretRefKind;
}
export const isSecretRef=(value:unknown):value is string=>secretRefKind(value)!==undefined;
/** What a settings screen may show about a stored secret: whether it is set and, for a reference, only its kind. */
export function describeSecret(value:unknown):{set:boolean;ref:SecretRefKind|null}{
 return {set:typeof value==='string'&&value.trim().length>0,ref:secretRefKind(value)??null};
}

export class SecretRefError extends AppError{
 constructor(reason:string,status=422){super('secret_ref_unresolved','참조 해석 실패: '+reason,status);this.name='SecretRefError';}
}
const fail=(reason:string):never=>{throw new SecretRefError(reason);};
// No control characters (and no NUL) in any part of a reference.
const printable=(text:string)=>!/[\u0000-\u001f\u007f]/.test(text);

/** Parses a reference; throws SecretRefError (never echoing the input) when it is malformed. */
export function parseSecretRef(value:string):ParsedSecretRef{
 const text=value.trim(),kind=secretRefKind(text);
 if(!kind)fail('참조 형식이 아님');
 if(text.length>4096||!printable(text))fail('참조 형식 오류');
 if(kind==='env'){
  const name=text.slice(4);
  if(!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))fail('env 변수 이름 형식 오류 (env:NAME)');
  return {kind,name};
 }
 if(kind==='file'){
  const path=text.slice(5);
  if(!isAbsolute(path)||normalize(path)!==path||path.endsWith(sep)&&path!==sep)fail('file 경로는 정규화된 절대 경로여야 함 (file:/abs/path)');
  return {kind,path};
 }
 if(kind==='keychain'){
  // service may contain '/', account may not: the last '/' separates them.
  const rest=text.slice(9),at=rest.lastIndexOf('/');
  const service=at>0?rest.slice(0,at):'',account=at>0?rest.slice(at+1):'';
  if(!service||!account||service.length>255||account.length>255)fail('keychain 형식 오류 (keychain:service/account)');
  return {kind,service,account};
 }
 // op://vault/item/field or op://vault/item/section/field (op's own query, e.g. ?attribute=otp, is allowed at the end).
 const segments=text.slice(5).split('?')[0]!.split('/');
 if(segments.length<3||segments.length>4||segments.some(part=>!part.trim()))fail('1Password 형식 오류 (op://vault/item/field)');
 return {kind:'op',uri:text};
}

export interface SecretRunResult {code:number|null;stdout:string;timedOut?:boolean;missing?:boolean}
/** Runs a program without a shell; tests replace it. */
export type SecretRunner=(file:string,args:string[],options:{timeoutMs:number;env:NodeJS.ProcessEnv})=>Promise<SecretRunResult>;
export const execRunner:SecretRunner=(file,args,options)=>new Promise(resolve=>{
 execFile(file,args,{timeout:options.timeoutMs,killSignal:'SIGKILL',maxBuffer:1024*1024,env:options.env,shell:false,windowsHide:true,encoding:'utf8'},(error,stdout)=>{
  if(!error){resolve({code:0,stdout});return;}
  const failure=error as NodeJS.ErrnoException&{code?:unknown;killed?:boolean;signal?:string|null};
  // The error object carries stdout/stderr: only the exit status leaves this callback.
  if(failure.code==='ENOENT'||failure.code==='EACCES')resolve({code:null,stdout:'',missing:true});
  else if(failure.killed||failure.signal==='SIGKILL'||failure.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')resolve({code:null,stdout:'',timedOut:failure.killed===true});
  else resolve({code:typeof failure.code==='number'?failure.code:1,stdout:''});
 });
});

export interface SecretRefOptions {
 /** Environment that env: reads (default: the Control process). */
 env?:NodeJS.ProcessEnv;
 /** Directories a file: reference may point into (default: the owner's home). */
 allowedRoots?:string[];
 /** Directories a file: reference may never point into (default: AgentOS's private folder). */
 protectedRoots?:string[];
 /** PATH searched for `op` (default: Control's PATH plus Homebrew's bin folders). */
 path?:string;
 /** Absolute path of `security` (default /usr/bin/security). */
 security?:string;
 /** Linux: absolute path of libsecret's `secret-tool` (default: found on PATH, /usr/bin or /usr/local/bin). */
 secretTool?:string;
 run?:SecretRunner;
 platform?:NodeJS.Platform;
 now?:()=>number;
 cacheMs?:number;
 keychainTimeoutMs?:number;
 opTimeoutMs?:number;
}

const maxFileBytes=1024*1024;
const trimNewline=(text:string)=>text.replace(/(?:\r?\n)+$/,'');
const inside=(path:string,root:string)=>path===root||path.startsWith(root.endsWith(sep)?root:root+sep);
async function canonical(path:string):Promise<string|undefined>{try{return await realpath(path);}catch{return undefined;}}
const pick=(env:NodeJS.ProcessEnv,names:string[],extra?:(name:string)=>boolean)=>{
 const out:NodeJS.ProcessEnv={};
 for(const [name,value] of Object.entries(env))if(value!==undefined&&(names.includes(name)||extra?.(name)))out[name]=value;
 return out;
};

export class SecretRefResolver {
 private readonly cache=new Map<string,{value:string;at:number}>();
 private readonly pending=new Map<string,Promise<string>>();
 constructor(private readonly options:SecretRefOptions={}){}
 private now(){return this.options.now?.()??Date.now();}
 private get env(){return this.options.env??process.env;}
 private get run(){return this.options.run??execRunner;}

 /** A plain value comes back unchanged; a reference comes back resolved (cached for 60 s). */
 async resolve(value:string):Promise<string>{
  if(!isSecretRef(value))return value;
  const key=value.trim(),ttl=this.options.cacheMs??60_000,hit=this.cache.get(key);
  if(hit&&this.now()-hit.at<ttl)return hit.value;
  if(hit)this.cache.delete(key);
  const running=this.pending.get(key);
  if(running)return running;
  const attempt=this.read(parseSecretRef(key)).then(resolved=>{
   if(ttl>0){this.cache.set(key,{value:resolved,at:this.now()});if(this.cache.size>256)this.cache.delete(this.cache.keys().next().value!);}
   return resolved;
  }).finally(()=>this.pending.delete(key));
  this.pending.set(key,attempt);
  return attempt;
 }
 /** Resolves every value of a record (environment variables, headers). The error names the entry, never its value. */
 async resolveRecord(record:Record<string,string>,label='값'):Promise<Record<string,string>>{
  const out:Record<string,string>={};
  for(const [name,value] of Object.entries(record)){
   try{out[name]=await this.resolve(value);}
   catch(error){if(error instanceof SecretRefError)throw new AppError(error.code,label+' '+name+': '+error.message,error.status);throw error;}
  }
  return out;
 }
 /** Resolves without the cache and throws the value away: for the settings screen's test button. */
 async test(ref:string):Promise<{ok:boolean;kind:SecretRefKind|null;error?:string}>{
  const kind=secretRefKind(ref)??null;
  if(!kind)return {ok:false,kind:null,error:'참조 형식이 아닙니다. env:NAME, file:/abs/path, keychain:service/account, op://vault/item/field 중 하나로 시작해야 합니다.'};
  try{const value=await this.read(parseSecretRef(ref));return value.length?{ok:true,kind}:{ok:false,kind,error:'참조 해석 실패: 값이 비어 있음'};}
  catch(error){return {ok:false,kind,error:error instanceof SecretRefError?error.message:'참조 해석 실패: 알 수 없는 오류'};}
 }
 clear(){this.cache.clear();}

 private async read(ref:ParsedSecretRef):Promise<string>{
  let value:string;
  switch(ref.kind){
   case 'env':{const found=this.env[ref.name];if(found===undefined||!found.length)fail('env 변수 없음');value=found!;break;}
   case 'file':value=await this.readFile(ref.path);break;
   case 'keychain':value=await this.readKeychain(ref.service,ref.account);break;
   case 'op':value=await this.readOnePassword(ref.uri);break;
  }
  if(!value.length)fail('값이 비어 있음');
  return value;
 }

 private async readFile(path:string):Promise<string>{
  const info=await lstat(path).catch(()=>undefined);
  if(!info)return fail('file 없음');
  if(info.isSymbolicLink())fail('file 심볼릭 링크는 쓸 수 없음');
  if(!info.isFile())fail('file 이 일반 파일이 아님');
  // Every folder on the way must be real too: the canonical path is the one given.
  const real=await canonical(path);
  if(real!==path)fail('file 경로에 심볼릭 링크가 있음 (실제 경로를 쓰세요)');
  const roots=await Promise.all((this.options.allowedRoots??[homedir()]).map(canonical));
  if(!roots.some(root=>root&&inside(path,root)))fail('file 은 홈 폴더 안에 있어야 함');
  const protectedRoots=await Promise.all((this.options.protectedRoots??[join(defaultHome(),'private')]).map(async root=>await canonical(root)??root));
  if(protectedRoots.some(root=>inside(path,root)))fail('AgentOS 비공개 폴더의 file 은 쓸 수 없음');
  let handle;
  try{handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch{return fail('file 을 열 수 없음');}
  try{
   const opened=await handle.stat();
   if(!opened.isFile()||opened.ino!==info.ino||opened.dev!==info.dev)fail('file 이 확인 중에 바뀜');
   if(typeof process.getuid==='function'&&opened.uid!==process.getuid())fail('file 소유자가 현재 사용자가 아님');
   if((opened.mode&0o077)!==0)fail('file 권한은 0600 이어야 함 (chmod 600)');
   if(opened.size>=maxFileBytes)fail('file 이 1MB 이상');
   const buffer=await handle.readFile();
   if(buffer.length>=maxFileBytes)fail('file 이 1MB 이상');
   return trimNewline(buffer.toString('utf8'));
  }finally{await handle.close();}
 }

 private async readKeychain(service:string,account:string):Promise<string>{
  const platform=this.options.platform??process.platform;
  if(platform==='linux')return this.readSecretService(service,account);
  if(platform!=='darwin')fail('keychain 은 macOS 에서만 쓸 수 있음');
  const env={...pick(this.env,['HOME','USER','LOGNAME','TMPDIR']),PATH:'/usr/bin:/bin:/usr/sbin:/sbin'};
  const result=await this.run(this.options.security??'/usr/bin/security',['find-generic-password','-s',service,'-a',account,'-w'],{timeoutMs:this.options.keychainTimeoutMs??20_000,env});
  if(result.missing)fail('security 명령을 찾을 수 없음');
  if(result.timedOut)fail('keychain 응답 시간 초과 (잠금 해제 또는 접근 허용 필요)');
  // security(1) exits 44 (errSecItemNotFound) when there is no such item.
  if(result.code===44)fail('keychain 항목 없음');
  if(result.code!==0)fail('keychain 을 읽지 못함 (접근 거부 또는 잠김)');
  return trimNewline(result.stdout);
 }

 /**
  * Linux: the same keychain:service/account reference read from the Secret Service (GNOME Keyring, KWallet) with libsecret's
  * `secret-tool lookup service <service> account <account>`; the item is stored with `secret-tool store --label=… service <service>
  * account <account>`. secret-tool exits 1 with no output when there is no such item.
  */
 private async readSecretService(service:string,account:string):Promise<string>{
  const tool=this.options.secretTool??await this.findExecutable('secret-tool',['/usr/bin','/usr/local/bin']);
  if(!tool)fail('keychain 은 Linux 에서 libsecret 의 secret-tool 로 읽음: secret-tool 이 설치되어 있지 않음 (Fedora: sudo dnf install libsecret)');
  // The Secret Service is reached over the session bus: only its address and the runtime folder go along.
  const env={...pick(this.env,['HOME','USER','LOGNAME','TMPDIR','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS']),PATH:'/usr/bin:/bin:/usr/sbin:/sbin'};
  const result=await this.run(tool!,['lookup','service',service,'account',account],{timeoutMs:this.options.keychainTimeoutMs??20_000,env});
  if(result.missing)fail('secret-tool 명령을 실행할 수 없음');
  if(result.timedOut)fail('keyring 응답 시간 초과 (키링 잠금 해제 필요)');
  if(result.code!==0)fail('keyring 항목 없음 또는 읽지 못함 (Secret Service 실행·잠금 해제 확인: secret-tool lookup service … account …)');
  const value=trimNewline(result.stdout);
  if(!value.length)fail('keyring 항목 없음');
  return value;
 }
 private async findExecutable(name:string,fallback:string[]):Promise<string|undefined>{
  const dirs=[...(this.options.path??this.env.PATH??'').split(delimiter),...this.options.path===undefined?fallback:[]].filter(dir=>isAbsolute(dir));
  for(const dir of new Set(dirs)){
   const candidate=join(dir,name);
   try{if((await stat(candidate)).isFile()){await access(candidate,constants.X_OK);return candidate;}}catch{/* not here */}
  }
  return undefined;
 }
 private async findOp():Promise<string|undefined>{
  const dirs=[...(this.options.path??this.env.PATH??'').split(delimiter),...this.options.path===undefined?['/opt/homebrew/bin','/usr/local/bin']:[]].filter(dir=>isAbsolute(dir));
  for(const dir of new Set(dirs)){
   const candidate=join(dir,'op');
   try{if((await stat(candidate)).isFile()){await access(candidate,constants.X_OK);return candidate;}}catch{/* not here */}
  }
  return undefined;
 }
 private async readOnePassword(uri:string):Promise<string>{
  const op=await this.findOp();
  if(!op)fail('1Password CLI(op)가 설치되어 있지 않음');
  const env={...pick(this.env,['HOME','USER','LOGNAME','TMPDIR','XDG_CONFIG_HOME','LANG'],name=>name.startsWith('OP_')),PATH:'/usr/bin:/bin:/usr/sbin:/sbin'};
  const result=await this.run(op!,['read','--no-newline',uri],{timeoutMs:this.options.opTimeoutMs??15_000,env});
  if(result.missing)fail('1Password CLI(op)를 실행할 수 없음');
  if(result.timedOut)fail('1Password 응답 시간 초과 (op 로그인·앱 잠금 해제 필요)');
  if(result.code!==0)fail('1Password 항목을 읽지 못함 (항목 없음 또는 op 로그인 필요)');
  return trimNewline(result.stdout);
 }
}

let shared=new SecretRefResolver();
/** main.ts (or a test) may set where file: references may point; the default is the owner's home minus AgentOS's private folder. */
export function configureSecretRefs(options:SecretRefOptions):SecretRefResolver{shared=new SecretRefResolver(options);return shared;}
export const secretRefs=()=>shared;
/** The single entry point of every secret consumer: plain values pass through unchanged. */
export const resolveSecret=(value:string)=>shared.resolve(value);
export const resolveSecretRecord=(record:Record<string,string>,label?:string)=>shared.resolveRecord(record,label);
/** Resolves an optional secret; undefined stays undefined. */
export async function resolveOptionalSecret(value:string|undefined):Promise<string|undefined>{return value===undefined?undefined:shared.resolve(value);}

/**
 * POST /api/secrets/resolve-test {ref} → {ok, kind, error?}: tries a reference once (no cache) and reports only whether it
 * worked. The value is never returned. Owner only, same-origin with the CSRF token; agents are refused.
 */
export function registerSecretRefRoutes(app:FastifyInstance,{auth}:{auth:Pick<AuthService,'requireOwnerMutation'>}){
 const Body=z.object({ref:z.string().min(1).max(4096)}).strict();
 app.post('/api/secrets/resolve-test',{logLevel:'silent',bodyLimit:16*1024},async(request:FastifyRequest,reply)=>{
  const denied=()=>new AppError('forbidden','소유자만 비밀 참조를 확인할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await auth.requireOwnerMutation(requestHeaders(request));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  reply.header('cache-control','no-store');
  const body=Body.safeParse(request.body);
  if(!body.success)throw new AppError('invalid_input','ref(참조 문자열)를 보내세요.',422);
  return shared.test(body.data.ref);
 });
}
