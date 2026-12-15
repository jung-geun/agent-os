import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,mkdir,open,unlink} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {SshAlias,SshHostKeyType,type SshHostConfiguration} from '@agent-os/contracts/remote-hosts';

/** Fixed system binaries; never resolved through a caller PATH. */
export const SSH_BINARY='/usr/bin/ssh',SSH_KEYGEN='/usr/bin/ssh-keygen',SSH_KEYSCAN='/usr/bin/ssh-keyscan',SSH_ADD='/usr/bin/ssh-add';
export const SSH_CONFIG_LIMITS={depth:8,files:64,bytes:256*1024,aliases:512} as const;
export const SSH_AGENT_REQUIRED='키가 ssh-agent에 등록되어 있어야 합니다. AgentOS는 비밀번호·키 암호문을 묻거나 저장하지 않습니다.';

/** Minimal environment: no SSH_ASKPASS/DISPLAY, so ssh can never prompt. SSH_AUTH_SOCK only when the caller is the SSH adapter. */
export function sshEnvironment(withAgent:boolean,source:NodeJS.ProcessEnv=process.env):Record<string,string>{
 return {PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:source.HOME??'/var/empty',TMPDIR:'/tmp',LANG:'en_US.UTF-8',SSH_ASKPASS_REQUIRE:'never',...withAgent&&source.SSH_AUTH_SOCK&&isAbsolute(source.SSH_AUTH_SOCK)?{SSH_AUTH_SOCK:source.SSH_AUTH_SOCK}:{}};
}

export interface SshConfigSource {read(path:string):Promise<string|undefined>;list(directory:string):Promise<string[]>}
export interface SshConfigAlias {alias:string;file:string;line:number}
export interface SshConfigListing {aliases:SshConfigAlias[];skipped:{pattern:string;reason:'wildcard'|'negation'|'invalid'}[];warnings:string[];truncated:boolean}
function tokens(value:string):string[]{
 const result:string[]=[];let current='',quoted=false,started=false;
 for(const char of value){
  if(char==='"'){quoted=!quoted;started=true;continue;}
  if(!quoted&&/\s/.test(char)){if(started)result.push(current);current='';started=false;continue;}
  current+=char;started=true;
 }
 if(started)result.push(current);return result;
}
const globPattern=(pattern:string)=>new RegExp('^'+pattern.replace(/[.+^${}()|[\]\\]/g,'\\$&').replaceAll('*','[^/]*').replaceAll('?','[^/]')+'$');
/** Never parse something that looks like key material, even if an Include points at it. */
const keyFile=(path:string)=>/^id_|\.(pem|key|ppk)$/i.test(basename(path));
/**
 * Lists concrete Host aliases from the host user's ssh_config without connecting or evaluating Match.
 * Wildcards and negations are skipped. Include is followed (relative to ~/.ssh, glob in the last component only) under depth/file/size caps.
 */
export async function parseSshConfig(source:SshConfigSource,home:string,entry=join(home,'.ssh','config')):Promise<SshConfigListing>{
 const listing:SshConfigListing={aliases:[],skipped:[],warnings:[],truncated:false},visited=new Set<string>(),seen=new Set<string>();
 const sshDir=join(home,'.ssh');
 const expand=async(raw:string):Promise<string[]>=>{
  const path=raw.startsWith('~/')?join(home,raw.slice(2)):isAbsolute(raw)?raw:join(sshDir,raw);
  if(/[*?]/.test(dirname(path))){listing.warnings.push('디렉터리 와일드카드 Include는 건너뜁니다: '+raw);return [];}
  if(!/[*?]/.test(basename(path)))return [resolve(path)];
  const pattern=globPattern(basename(path));return (await source.list(dirname(path))).filter(name=>pattern.test(name)).sort().map(name=>resolve(dirname(path),name));
 };
 const visit=async(path:string,depth:number):Promise<void>=>{
  if(listing.truncated)return;
  if(depth>SSH_CONFIG_LIMITS.depth){listing.warnings.push('Include 깊이 한도를 넘어 건너뜁니다: '+path);listing.truncated=true;return;}
  if(visited.has(path))return;
  if(visited.size>=SSH_CONFIG_LIMITS.files){listing.warnings.push('설정 파일 수 한도에 도달했습니다');listing.truncated=true;return;}
  visited.add(path);
  if(keyFile(path)){listing.warnings.push('키 파일로 보이는 Include는 읽지 않습니다: '+basename(path));return;}
  const text=await source.read(path);if(text===undefined){if(depth>0)listing.warnings.push('Include 파일을 읽지 못했습니다: '+path);return;}
  if(Buffer.byteLength(text)>SSH_CONFIG_LIMITS.bytes){listing.warnings.push('설정 파일이 크기 한도를 넘어 건너뜁니다: '+path);listing.truncated=true;return;}
  if(text.includes('PRIVATE KEY-----')){listing.warnings.push('키 자료가 포함된 파일은 해석하지 않습니다: '+basename(path));return;}
  const lines=text.split(/\r?\n/);
  for(let index=0;index<lines.length;index++){
   const line=lines[index]!.trim();if(!line||line.startsWith('#'))continue;
   const match=/^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(line);if(!match)continue;
   const keyword=match[1]!.toLowerCase(),values=tokens(match[2]!.replace(/\s+#.*$/,''));
   if(keyword==='include'){for(const raw of values)for(const child of await expand(raw))await visit(child,depth+1);continue;}
   if(keyword!=='host')continue;
   for(const pattern of values){
    if(pattern.startsWith('!')){listing.skipped.push({pattern,reason:'negation'});continue;}
    if(/[*?]/.test(pattern)){listing.skipped.push({pattern,reason:'wildcard'});continue;}
    if(!SshAlias.safeParse(pattern).success){listing.skipped.push({pattern,reason:'invalid'});continue;}
    if(seen.has(pattern))continue;
    if(listing.aliases.length>=SSH_CONFIG_LIMITS.aliases){listing.truncated=true;return;}
    seen.add(pattern);listing.aliases.push({alias:pattern,file:path,line:index+1});
   }
  }
 };
 await visit(resolve(entry),0);return listing;
}

/** Effective non-secret settings from `ssh -G` output (never connects). Identity file paths are not returned. */
export function parseSshG(output:string){
 const values=new Map<string,string>();for(const line of output.split('\n')){const at=line.indexOf(' ');if(at>0&&!values.has(line.slice(0,at)))values.set(line.slice(0,at).toLowerCase(),line.slice(at+1).trim());}
 const proxy=(key:string)=>{const value=values.get(key);return value!==undefined&&value!==''&&value.toLowerCase()!=='none';};
 return {hostname:values.get('hostname')??'',user:values.get('user')??'',port:Number(values.get('port')??'22'),proxy:proxy('proxycommand')||proxy('proxyjump'),hostKeyAlias:values.get('hostkeyalias')??null};
}

export function sshFingerprint(base64:string):string{return 'SHA256:'+createHash('sha256').update(Buffer.from(base64,'base64')).digest('base64').replace(/=+$/,'');}
/** Parses known_hosts or ssh-keyscan lines into public keys; markers and hashed host names are tolerated, comments ignored. */
export function parseHostKeys(output:string){
 const keys:{type:string;key:string;fingerprint:string;revoked:boolean}[]=[];
 for(const raw of output.split('\n')){
  const line=raw.trim();if(!line||line.startsWith('#'))continue;
  const parts=line.split(/\s+/);let revoked=false;if(parts[0]?.startsWith('@')){revoked=parts[0]==='@revoked';if(parts[0]==='@cert-authority')continue;parts.shift();}
  const [,type,key]=parts;if(!type||!key||!SshHostKeyType.safeParse(type).success||!/^[A-Za-z0-9+/]+={0,2}$/.test(key))continue;
  keys.push({type,key,fingerprint:sshFingerprint(key),revoked});
 }
 return keys;
}
export const knownHostsName=(host:string,port:number)=>port===22?host:'['+host+']:'+port;
export const pinnedHostKeyAlias=(config:Pick<SshHostConfiguration,'alias'>)=>'agentos-'+config.alias;
export const knownHostsLine=(config:Pick<SshHostConfiguration,'alias'|'hostKey'>)=>pinnedHostKeyAlias(config)+' '+config.hostKey.type+' '+config.hostKey.key+'\n';
/** POSIX single-quote each element so the remote login shell reconstructs exactly this argv; no element is ever interpreted. */
export function remoteCommand(argv:readonly string[]):string{return argv.map(value=>"'"+value.replaceAll("'","'\\''")+"'").join(' ');}
/**
 * Hardened argv for /usr/bin/ssh (shell:false). Destination is pinned on the command line, which takes precedence over ssh_config:
 * BatchMode, strict pinned host key in a private known_hosts file, publickey only, no forwarding/proxy/control socket/tty/local command.
 */
/** `identityFile` restricts authentication to that one key (AgentOS's own identity); `stdin` keeps stdin open for stream commands such as `docker system dial-stdio`. */
export interface SshExecOptions {identityFile?:string;stdin?:boolean}
const safeSshPath=(path:string,what:string)=>{if(!isAbsolute(path)||/["%\0\n]/.test(path))throw new AppError('invalid_input',what+' path must be absolute and free of quote, % token or control characters');};
export function sshExecArgv(config:SshHostConfiguration,knownHostsFile:string,argv:readonly string[],connectTimeoutSeconds=10,extra:SshExecOptions={}):string[]{
 safeSshPath(knownHostsFile,'Pinned known_hosts');if(extra.identityFile)safeSshPath(extra.identityFile,'SSH identity');
 const options=['BatchMode=yes','StrictHostKeyChecking=yes','PasswordAuthentication=no','KbdInteractiveAuthentication=no','PreferredAuthentications=publickey','PubkeyAuthentication=yes','HostbasedAuthentication=no','GSSAPIAuthentication=no',
  'ClearAllForwardings=yes','ForwardAgent=no','ForwardX11=no','ForwardX11Trusted=no','PermitLocalCommand=no','ProxyCommand=none','ProxyJump=none','ControlMaster=no','ControlPath=none','Tunnel=no','RequestTTY=no','RemoteCommand=none',
  'UpdateHostKeys=no','CheckHostIP=no','VerifyHostKeyDNS=no','UserKnownHostsFile="'+knownHostsFile+'"','GlobalKnownHostsFile=/dev/null','HostKeyAlias='+pinnedHostKeyAlias(config),'HostKeyAlgorithms='+(config.hostKey.type==='ssh-rsa'?'rsa-sha2-512,rsa-sha2-256':config.hostKey.type),
  'KnownHostsCommand=none','CanonicalizeHostname=no','HostName='+config.host,'ConnectTimeout='+Math.max(1,Math.min(30,Math.floor(connectTimeoutSeconds))),'ServerAliveInterval=15','ServerAliveCountMax=3','LogLevel=ERROR',...extra.identityFile?['IdentitiesOnly=yes','IdentityFile="'+extra.identityFile+'"','IdentityAgent=none']:[]];
 return ['-T',...extra.stdin?[]:['-n'],'-a','-x','-k',...options.flatMap(option=>['-o',option]),'-l',config.user,'-p',String(config.port),'--',config.alias,remoteCommand(argv)];
}
const sshDiagnostics:{code:'ssh_host_key_mismatch'|'ssh_auth_failed'|'ssh_connection_failed';line:RegExp}[]=[
 {code:'ssh_host_key_mismatch',line:/^(@+|@+ .* @+|Host key verification failed\.|IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!|Someone could be eavesdropping on you right now \(man-in-the-middle attack\)!|It is also possible that a host key has just been changed\.|The fingerprint for the \S+ key sent by the remote host is|SHA256:[A-Za-z0-9+/]{43}\.?|Please contact your system administrator\.|Add correct host key in .* to get rid of this message\.|Offending \S+ key in .*|Host key for .* has changed and you have requested strict checking\.|No \S+ host key is known for .* and you have requested strict checking\.|\S+ host key for .* has changed and you have requested strict checking\.)$/},
 {code:'ssh_auth_failed',line:/^(\S+: Permission denied \([a-z,-]+\)\.|Received disconnect from .*: Too many authentication failures|sign_and_send_pubkey: signing failed for .*|agent refused operation)$/i},
 // Only pre-session failures: a mid-session close may follow remote effects and stays uncertain.
 {code:'ssh_connection_failed',line:/^(ssh: connect to host \S+ port \d+: (Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Host is down)|ssh: Could not resolve hostname \S+: .*|kex_exchange_identification: .*)$/},
];
/**
 * Exit 255 is ssh's own failure code, but remote stderr is merged into the same stream. Effects are "none" only when EVERY non-empty line is a
 * recognised ssh client diagnostic; any other line (possibly remote output) keeps the result uncertain.
 */
export function sshFailure(code:number|null,output:string):{code:string;message:string;effects:'none'|'unknown'}|undefined{
 if(code!==255)return undefined;
 const lines=output.split(/\r?\n/).map(line=>line.trim()).filter(Boolean),matched=lines.map(line=>sshDiagnostics.find(item=>item.line.test(line))?.code);
 const known=lines.length>0&&matched.every(Boolean)?matched.includes('ssh_host_key_mismatch')?'ssh_host_key_mismatch':matched.includes('ssh_auth_failed')?'ssh_auth_failed':'ssh_connection_failed':undefined;
 if(known==='ssh_host_key_mismatch')return {code:known,message:'서버의 호스트 키가 소유자가 고정한 지문과 다릅니다. 중간자 공격 가능성이 있어 연결을 거부했습니다. 서버 관리자에게 키 변경을 확인한 뒤 등록을 제거하고 다시 확인하세요.',effects:'none'};
 if(known==='ssh_auth_failed')return {code:known,message:'공개 키 인증이 거부되었습니다. '+SSH_AGENT_REQUIRED,effects:'none'};
 if(known==='ssh_connection_failed')return {code:known,message:'SSH 서버에 연결하지 못했습니다. 주소·포트·네트워크를 확인하세요.',effects:'none'};
 return {code:'ssh_exit_255',message:'ssh 또는 원격 명령이 255로 종료했습니다. 연결 실패와 원격 효과를 구분할 수 없어 결과가 불확실합니다.',effects:'unknown'};
}

export interface ProcessResult {code:number|null;output:string;truncated:boolean;timedOut:boolean;aborted:boolean}
function groupAlive(pgid:number){try{process.kill(-pgid,0);return true;}catch{return false;}}
/** shell:false, own process group (killed on timeout/abort), merged capped output. */
export async function runProcess(program:string,args:readonly string[],options:{env:Record<string,string>;timeoutMs:number;maxOutput:number;signal?:AbortSignal}):Promise<ProcessResult>{
 options.signal?.throwIfAborted();
 const child=spawn(program,args,{shell:false,detached:true,env:options.env,stdio:['ignore','pipe','pipe']});
 const completion=Promise.withResolvers<number|null>();child.once('error',error=>completion.reject(error));child.once('close',code=>completion.resolve(code));
 let bytes=0,truncated=false,timedOut=false,aborted=false;const chunks:Buffer[]=[];
 const collect=(chunk:Buffer)=>{const available=Math.max(0,options.maxOutput-bytes);if(chunk.length>available)truncated=true;if(available)chunks.push(chunk.subarray(0,available));bytes+=Math.min(available,chunk.length);};
 child.stdout.on('data',collect);child.stderr.on('data',collect);
 const kill=()=>{if(child.pid&&groupAlive(child.pid)){try{process.kill(-child.pid,'SIGTERM');}catch{}setTimeout(()=>{if(child.pid&&groupAlive(child.pid))try{process.kill(-child.pid,'SIGKILL');}catch{}},3000).unref();}};
 const timer=setTimeout(()=>{timedOut=true;kill();},options.timeoutMs);const abort=()=>{aborted=true;kill();};options.signal?.addEventListener('abort',abort,{once:true});
 try{const code=await completion.promise;return {code,output:Buffer.concat(chunks).toString('utf8'),truncated,timedOut,aborted};}
 finally{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);}
}
/** A private, single-use known_hosts file holding exactly the pinned public key; removed after use. */
export async function withPinnedKnownHosts<T>(directory:string,config:SshHostConfiguration,work:(path:string)=>Promise<T>):Promise<T>{
 await mkdir(directory,{recursive:true,mode:0o700});await chmod(directory,0o700);
 const path=join(directory,randomUUID()+'.known_hosts'),file=await open(path,'wx',0o600);
 try{await file.writeFile(knownHostsLine(config));}finally{await file.close();}
 try{return await work(path);}finally{await unlink(path).catch(()=>{});}
}
