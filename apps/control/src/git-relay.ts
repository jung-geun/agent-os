import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createServer as createHttpServer,request as httpRequest,type IncomingMessage,type Server as HttpServer,type ServerResponse,type OutgoingHttpHeaders} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {createServer as createNetServer,type Server as NetServer,type Socket} from 'node:net';
import {readFile} from 'node:fs/promises';
import {gitBranchProtected,gitPathAllowed,type GitSourceAudit} from '@agent-os/contracts/git-sources';
import {SSH_BINARY} from '../../host-bridge/src/ssh.ts';

/*
 * Git 소스 relay (docs/git-sources.md). The agent's git never holds a token or a private key: AgentOS answers on two loopback ports
 * and adds the owner's credential itself.
 *  - HTTP: smart-HTTP only (info/refs, git-upload-pack, git-receive-pack). The command's git config rewrites the registered origin
 *    (`url.<relay>.insteadOf`) to http://127.0.0.1:<port>/<cap>/<source>/…; the relay checks the capability, the repository scope and,
 *    for a push, every ref the push updates, then forwards to the registered origin only (no redirects) with the token.
 *  - SSH: GIT_SSH_COMMAND is a small bash wrapper that hands git's ssh arguments to the relay over TCP; the relay runs the real ssh with
 *    the source's key and pinned host key, for `git-upload-pack|git-receive-pack '<path>'` only, and pipes the bytes through.
 *  - A capability belongs to one exec call (granted before, revoked after): it is no secret of the owner's, it only opens what the
 *    relay's rules allow, and it is masked out of the command's output anyway (with the relay URL turned back into the real one).
 * Why not a credential helper: anything git can ask a helper for, the command can ask for too (`git credential fill`,
 * a helper of its own, http.proxy to a listener of its own); here the token never leaves Control.
 */

/** One registered source as the relay sees it; the credential is only read when a request is forwarded. */
export interface RelaySource {
 id:string;name:string;method:'token'|'ssh';
 /** https://host[:port] (http:// only when the owner allowed it). */
 origin:string;
 scopes:readonly string[];protectedBranches:readonly string[];allowDevHosts:boolean;caBundle:string|null;
 /** The SSH endpoint of an ssh source; also used to send ssh-form URLs of a token source through HTTP. */
 ssh:{hostname:string;port:number;user:string}|null;
 credential():Promise<RelayCredential>;
}
export type RelayCredential={kind:'token';username:string;token:string}|{kind:'ssh';keyFile:string;knownHosts:string;hostKeyAlias:string};
/** What happened to one request of a grant (for the command's output and the audit list). Never a secret. */
export interface RelayEvent {source:string;path:string|null;operation:string;outcome:'ok'|'failed'|'denied';reason:string|null}
export interface RelayGrantMeta {label:string;remote:boolean;/** Only this source: two of one host differ in key and scopes. */source?:string;sessionId?:string|null;runId?:string|null;role?:string|null}
interface Grant {meta:RelayGrantMeta;events:RelayEvent[];secrets:Set<string>;expires:number}
/** One audit entry without its time (GitSourceAudit is loose, so Omit<> would lose its keys). */
export interface RelayAuditEntry {source:string|null;host:string;path?:string|null;action:GitSourceAudit['action'];operation?:string|null;outcome:GitSourceAudit['outcome'];reason?:string|null;sessionId?:string|null;runId?:string|null;role?:string|null}
export interface GitRelayDeps {
 sources():readonly RelaySource[];
 record(entry:RelayAuditEntry):void;
 /** Tests: the ssh binary (a fake one); and the upstream request (defaults to node:http/https). */
 sshBinary?:string;
 maxGrantMs?:number;
}

const pktFlushLimit=1024*1024;
const zeroId=/^0{40}(0{24})?$/;
const sshCommand=/^(git-upload-pack|git-receive-pack|git-upload-archive) '([A-Za-z0-9._~\/-]+)'$/;
const text=(response:ServerResponse,status:number,body:string)=>{if(response.headersSent){response.destroy();return;}response.writeHead(status,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});response.end(body+'\n');};

/** Ref updates of a push: the pkt-lines before the first flush (`<old> <new> <ref>[\0caps]`); null while the flush has not arrived. */
export function parsePushCommands(buffer:Buffer):{updates:{old:string;new:string;ref:string}[];end:number}|null|'invalid'{
 const updates:{old:string;new:string;ref:string}[]=[];let at=0;
 while(at+4<=buffer.length){
  const size=Number.parseInt(buffer.subarray(at,at+4).toString('latin1'),16);
  if(!Number.isFinite(size)||!/^[0-9a-f]{4}$/i.test(buffer.subarray(at,at+4).toString('latin1')))return 'invalid';
  if(size===0)return {updates,end:at+4};
  if(size<4)return 'invalid';
  if(at+size>buffer.length)return null;
  const line=buffer.subarray(at+4,at+size).toString('utf8').split('\0')[0]!.replace(/\n$/,'');
  at+=size;
  if(line.startsWith('shallow '))continue;
  const match=/^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/.exec(line);
  if(!match)return 'invalid';
  updates.push({old:match[1]!,new:match[2]!,ref:match[3]!});
 }
 return null;
}
/** Why a push may not happen (Korean), or null: every branch it touches is outside the protected rules. */
export function pushRefusal(source:Pick<RelaySource,'name'|'protectedBranches'>,updates:readonly {old:string;new:string;ref:string}[]):string|null{
 for(const update of updates){
  if(!update.ref.startsWith('refs/'))return '잘못된 ref '+update.ref;
  if(update.ref.startsWith('refs/heads/')){
   const branch=update.ref.slice('refs/heads/'.length);
   if(gitBranchProtected(source.protectedBranches,branch))return (zeroId.test(update.new)?'보호 브랜치 삭제':'보호 브랜치 push')+' 거부: '+branch+' ('+source.name+'의 보호 브랜치 규칙). 다른 브랜치에 push하고 PR/MR로 병합하세요.';
  }
 }
 return null;
}

/** ssh ends with this line both when the host offers another key than the pinned one and when the pinned key's file is gone. */
export const refusedHostKey=(said:string)=>/host key verification failed/i.test(said);
/** The last line of ssh's errors that says something: GitLab frames its reason in `remote:` lines of `=` and blanks. */
const sshSaid=(stderr:string)=>stderr.split('\n').map(line=>line.replace(/^remote:/,'').trim()).filter(line=>/[\p{L}\p{N}]/u.test(line)).at(-1);
/** ssh reads this option as a list of files split at spaces: unquoted, a file under "Application Support" is never found and every pinned key is refused. */
export const sshKnownHostsOption=(file:string)=>'UserKnownHostsFile="'+file.replace(/[\\"]/g,'\\$&').replace(/%/g,'%%')+'"';
export const hostKeyReason='호스트가 내놓은 키가 고정한 호스트 키와 다르거나, 고정한 키가 이 컴퓨터에 없습니다';
/** Arguments git gives GIT_SSH_COMMAND: options, then [user@]host, then the remote command. */
export function parseSshArgs(args:readonly string[]):{host:string;port:number|null;user:string|null;command:string}|null{
 let port:number|null=null,at=0;
 while(at<args.length){
  const arg=args[at]!;
  if(arg==='-p'){port=Number(args[at+1]);at+=2;continue;}
  if(arg==='-o'||arg==='-l'||arg==='-i'||arg==='-F'||arg==='-J'){at+=2;continue;}
  if(arg.startsWith('-')){at+=1;continue;}
  break;
 }
 const target=args[at],command=args.slice(at+1).join(' ');
 if(!target||!command)return null;
 const [user,host]=target.includes('@')?[target.slice(0,target.lastIndexOf('@')),target.slice(target.lastIndexOf('@')+1)]:[null,target];
 if(!host||!/^[A-Za-z0-9.-]+$/.test(host))return null;
 return {host:host.toLowerCase(),port:port!==null&&Number.isInteger(port)&&port>0&&port<65536?port:null,user,command};
}

/** GIT_SSH_COMMAND: hosts of registered ssh sources go to the relay; any other host gets the ordinary ssh with the same arguments. */
export const sshWrapper=[
 'h=;n=$#;i=1;while [ $i -le $n ]; do a=${!i};case "$a" in -o|-p|-l|-i|-F|-J) i=$((i+2));continue;; -*) i=$((i+1));continue;; esac;h=${a##*@};break;done',
 'case " $AGENTOS_GIT_SSH_HOSTS " in *" $h "*) ;; *) exec ssh "$@";; esac',
 'exec 3<>"/dev/tcp/127.0.0.1/$AGENTOS_GIT_SSH_PORT" || { echo "AgentOS git relay unreachable" >&2; exit 128; }',
 '{ printf "AOSGIT1 %s\\n" "$AGENTOS_GIT_CAP"; for a in "$@"; do printf "%s\\n" "$a"; done; printf "\\n"; } >&3',
 // A background job of a non-interactive bash reads /dev/null unless told otherwise: git's input is handed over as fd 4.
 'exec 4<&0; cat <&4 >&3 & w=$!; cat <&3; kill $w 2>/dev/null; exit 0',
].join('\n');
const shellQuote=(value:string)=>"'"+value.replace(/'/g,"'\\''")+"'";

/** Environment of one command: git config through GIT_CONFIG_COUNT (it adds to the user's config, never replaces a file). */
export function relayEnvironment(input:{httpBase:string;sshPort:number;cap:string;sources:readonly RelaySource[]}):Record<string,string>{
 const pairs:[string,string][]=[];const sshHosts:string[]=[];
 for(const source of input.sources){
  if(source.method==='token'){
   const base=input.httpBase+'/'+input.cap+'/'+source.id+'/';
   pairs.push(['url.'+base+'.insteadOf',source.origin+'/']);
   const host=new URL(source.origin).hostname;
   // ssh-form addresses of the same host (git@host:org/repo) go through the token as well: the agent need not care which form it got.
   if(!source.ssh)pairs.push(['url.'+base+'.insteadOf','git@'+host+':'],['url.'+base+'.insteadOf','ssh://git@'+host+'/']);
  }else if(source.ssh)sshHosts.push(source.ssh.hostname);
 }
 const env:Record<string,string>={GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_COUNT:String(pairs.length)};
 pairs.forEach(([key,value],index)=>{env['GIT_CONFIG_KEY_'+index]=key;env['GIT_CONFIG_VALUE_'+index]=value;});
 if(sshHosts.length){
  env.GIT_SSH_COMMAND='bash -c '+shellQuote(sshWrapper)+' agentos-git-ssh';
  env.GIT_SSH_VARIANT='ssh';
  env.AGENTOS_GIT_SSH_HOSTS=[...new Set(sshHosts)].join(' ');
  env.AGENTOS_GIT_SSH_PORT=String(input.sshPort);
  env.AGENTOS_GIT_CAP=input.cap;
 }
 if(!pairs.length)delete env.GIT_CONFIG_COUNT;
 return env;
}
/** `export K='v'; …` for a shell on another computer (the remote exec wrapper and the sandbox shell take one command string). */
export function exportPrefix(env:Record<string,string>):string{
 return Object.entries(env).map(([key,value])=>'export '+key+'='+shellQuote(value)).join('; ')+(Object.keys(env).length?'; ':'');
}

export class GitRelay{
 private http:HttpServer|undefined;private ssh:NetServer|undefined;
 private grants=new Map<string,Grant>();
 httpPort=0;sshPort=0;
 constructor(private readonly deps:GitRelayDeps){}

 async start():Promise<this>{
  if(this.http)return this;
  const http=createHttpServer((request,response)=>{void this.onHttp(request,response).catch(()=>text(response,502,'AgentOS git relay failed'));});
  const ssh=createNetServer(socket=>{void this.onSsh(socket).catch(()=>socket.destroy());});
  const listen=(server:HttpServer|NetServer)=>new Promise<number>((done,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',()=>{const address=server.address();done(typeof address==='object'&&address?address.port:0);});});
  this.httpPort=await listen(http);this.sshPort=await listen(ssh);this.http=http;this.ssh=ssh;
  http.unref();ssh.unref();
  return this;
 }
 async close(){
  const close=(server:HttpServer|NetServer|undefined)=>new Promise<void>(done=>{if(!server)return done();server.close(()=>done());(server as HttpServer).closeAllConnections?.();});
  await Promise.all([close(this.http),close(this.ssh)]);this.http=undefined;this.ssh=undefined;this.grants.clear();
 }

 /** A capability for one command. `revoke` ends it; it also ends by itself after maxGrantMs (a command never runs longer). */
 grant(meta:RelayGrantMeta):{cap:string;events:readonly RelayEvent[];secrets:ReadonlySet<string>;revoke():void}{
  const cap=randomBytes(18).toString('base64url');
  const grant:Grant={meta,events:[],secrets:new Set(),expires:Date.now()+(this.deps.maxGrantMs??16*60_000)};
  this.grants.set(cap,grant);
  return {cap,events:grant.events,secrets:grant.secrets,revoke:()=>{this.grants.delete(cap);}};
 }
 private live(cap:string|undefined):Grant|undefined{
  if(!cap)return undefined;const grant=this.grants.get(cap);
  if(grant&&grant.expires<Date.now()){this.grants.delete(cap);return undefined;}
  return grant;
 }
 private note(grant:Grant,source:RelaySource|null,path:string|null,operation:string,outcome:RelayEvent['outcome'],reason:string|null){
  if(grant.events.length<50)grant.events.push({source:source?.id??'?',path,operation,outcome,reason});
  this.deps.record({source:source?.id??null,host:source?.origin??'?',path,action:operation==='push'?'push':'get',operation,outcome:outcome==='ok'?'granted':outcome==='denied'?'denied':'failed',reason,
   sessionId:grant.meta.sessionId??null,runId:grant.meta.runId??null,role:grant.meta.role??null});
 }
 private pick(grant:Grant,id:string|undefined):RelaySource|null{
  const source=this.deps.sources().find(item=>item.id===id)??null;
  if(!source)return null;
  if(grant.meta.remote&&!source.allowDevHosts||grant.meta.source&&grant.meta.source!==source.id)return null;
  return source;
 }

 private async onHttp(request:IncomingMessage,response:ServerResponse){
  const url=new URL(request.url??'/','http://relay');
  const parts=url.pathname.split('/').slice(1);
  const grant=this.live(parts[0]);
  if(!grant){request.resume();return text(response,403,'AgentOS: this git relay address is no longer valid (it lasts one command).');}
  const source=this.pick(grant,parts[1]);
  if(!source||source.method!=='token'){request.resume();return text(response,403,'AgentOS: this Git source is not available here.');}
  let rest:string;try{rest=parts.slice(2).map(decodeURIComponent).join('/');}catch{request.resume();return text(response,400,'AgentOS: bad path');}
  let service:string|null,repo:string,suffix:string;
  if(request.method==='GET'&&rest.endsWith('/info/refs')){service=url.searchParams.get('service');repo=rest.slice(0,-'/info/refs'.length);suffix='/info/refs?service='+encodeURIComponent(service??'');}
  else if(request.method==='POST'&&/\/git-(upload|receive)-pack$/.test(rest)){service=rest.slice(rest.lastIndexOf('/')+1);repo=rest.slice(0,rest.lastIndexOf('/'));suffix='/'+service;}
  else{request.resume();this.note(grant,source,null,'other','denied','smart HTTP 외 요청');return text(response,403,'AgentOS relays git smart HTTP only (clone, fetch, pull, push).');}
  if(service!=='git-upload-pack'&&service!=='git-receive-pack'){request.resume();return text(response,403,'AgentOS: only git-upload-pack and git-receive-pack are relayed.');}
  const push=service==='git-receive-pack',operation=push?'push':'fetch';
  if(!repo||repo.split('/').some(part=>!part||part==='.'||part==='..')){request.resume();return text(response,400,'AgentOS: bad repository path');}
  if(!gitPathAllowed(source.scopes,repo)){
   request.resume();const reason='허용 범위 밖 저장소: '+repo+' (허용: '+source.scopes.join(', ')+')';
   if(request.method==='POST'||!push)this.note(grant,source,repo,operation,'denied',reason);
   return text(response,403,'AgentOS: '+reason);
  }
  let first:Buffer|null=null,requestEnded=false;
  if(push&&request.method==='POST'){
   if(request.headers['content-encoding']&&request.headers['content-encoding']!=='identity'){request.resume();this.note(grant,source,repo,operation,'denied','압축된 push 요청');return text(response,415,'AgentOS: compressed push requests are not relayed.');}
   // Read by hand (a for-await loop left early would destroy the request) until the commands' flush, then judged, then forwarded.
   const read=await new Promise<{buffer:Buffer;parsed:ReturnType<typeof parsePushCommands>;ended:boolean}>(done=>{
    const chunks:Buffer[]=[];let size=0;
    const stop=(ended:boolean)=>{request.off('data',onData);request.off('end',onEnd);if(!ended)request.pause();const buffer=Buffer.concat(chunks);done({buffer,parsed:parsePushCommands(buffer),ended});};
    const onData=(chunk:Buffer)=>{chunks.push(chunk);size+=chunk.length;if(size>pktFlushLimit||parsePushCommands(Buffer.concat(chunks))!==null)stop(false);};
    const onEnd=()=>stop(true);
    request.on('data',onData);request.once('end',onEnd);
   });
   const parsed=read.parsed;
   if(parsed===null||parsed==='invalid'){request.resume();this.note(grant,source,repo,operation,'denied','push 명령을 읽을 수 없음');return text(response,400,'AgentOS: could not read the push commands.');}
   const refusal=pushRefusal(source,parsed.updates);
   if(refusal){request.resume();this.note(grant,source,repo,operation,'denied',refusal);return text(response,403,'AgentOS: '+refusal);}
   first=read.buffer;requestEnded=read.ended;
  }
  let credential:RelayCredential;
  try{credential=await source.credential();}catch(error){request.resume();const reason='인증 정보를 읽지 못함: '+(error instanceof Error?error.message:'?').slice(0,120);this.note(grant,source,repo,operation,'failed',reason);return text(response,502,'AgentOS: '+reason);}
  if(credential.kind!=='token'){request.resume();return text(response,500,'AgentOS: wrong credential kind');}
  grant.secrets.add(credential.token);
  const target=new URL(source.origin+'/'+repo.split('/').map(encodeURIComponent).join('/')+suffix);
  const basic=Buffer.from(credential.username+':'+credential.token).toString('base64');grant.secrets.add(basic);
  const headers:OutgoingHttpHeaders={authorization:'Basic '+basic,'user-agent':String(request.headers['user-agent']??'git/agentos').slice(0,200)};
  for(const name of ['content-type','accept','git-protocol','content-encoding','content-length','accept-encoding'] as const){const value=request.headers[name];if(value!==undefined)headers[name]=String(value);}
  // A private CA that cannot be read fails the request: never fall back to the system's CAs before sending a token.
  let ca:Buffer|undefined;
  if(source.caBundle)try{ca=await readFile(source.caBundle);}catch{request.resume();this.note(grant,source,repo,operation,'failed','CA 파일을 읽지 못함');return text(response,502,'AgentOS: the CA file of this Git source cannot be read.');}
  const send=target.protocol==='https:'?httpsRequest:httpRequest;
  const upstream=send(target,{method:request.method,headers,...ca?{ca}:{},timeout:60_000},reply=>{
   const status=reply.statusCode??502;
   if(status>=300&&status<400){reply.resume();this.note(grant,source,repo,operation,'denied','다른 주소로 리다이렉트(호스트 고정으로 거부)');return text(response,502,'AgentOS: '+source.origin+' redirected elsewhere; the relay only talks to the registered host.');}
   if(status===401||status===403){reply.resume();const reason=source.origin+'이(가) 등록된 인증을 거부함 (HTTP '+status+')';this.note(grant,source,repo,operation,'failed',reason);return text(response,403,'AgentOS: '+reason+'. 소유자에게 설정 › Git 소스의 토큰 권한·만료를 확인해 달라고 하세요.');}
   if(request.method==='POST')this.note(grant,source,repo,operation,status<400?'ok':'failed',status<400?null:'HTTP '+status);
   const out:OutgoingHttpHeaders={'cache-control':'no-store'};
   for(const name of ['content-type','content-encoding','content-length'] as const){const value=reply.headers[name];if(value!==undefined)out[name]=value;}
   response.writeHead(status,out);reply.pipe(response);
  });
  upstream.on('timeout',()=>upstream.destroy(new Error('timeout')));
  // git went away (a cancelled clone): the host's answer has no reader, so the transfer ends too.
  response.once('close',()=>{if(!response.writableFinished)upstream.destroy();});
  upstream.on('error',error=>{if(response.destroyed)return;this.note(grant,source,repo,operation,'failed','연결 실패: '+error.message.slice(0,120));text(response,502,'AgentOS: could not reach '+source.origin+': '+error.message.slice(0,200));});
  if(first)upstream.write(first);
  if(requestEnded)upstream.end();else request.pipe(upstream);
 }

 private async onSsh(socket:Socket){
  socket.setTimeout(120_000,()=>socket.destroy());
  let buffer=Buffer.alloc(0);
  const header=await new Promise<{lines:string[];rest:Buffer}|null>(done=>{
   const onData=(chunk:Buffer)=>{
    buffer=Buffer.concat([buffer,chunk]);
    const end=buffer.indexOf('\n\n');
    if(end>=0){socket.off('data',onData);socket.pause();done({lines:buffer.subarray(0,end).toString('utf8').split('\n'),rest:buffer.subarray(end+2)});}
    else if(buffer.length>8192){socket.off('data',onData);done(null);}
   };
   socket.on('data',onData);socket.once('close',()=>done(null));
  });
  if(!header)return socket.destroy();
  const [hello,...args]=header.lines;
  const grant=this.live(/^AOSGIT1 (\S+)$/.exec(hello??'')?.[1]);
  if(!grant)return socket.destroy();
  const parsed=parseSshArgs(args);
  const source=parsed?this.deps.sources().find(item=>item.method==='ssh'&&item.ssh?.hostname===parsed.host&&(parsed.port===null||parsed.port===item.ssh.port)&&(!grant.meta.remote||item.allowDevHosts)&&(!grant.meta.source||item.id===grant.meta.source))??null:null;
  if(!parsed||!source||!source.ssh){this.note(grant,source,null,'ssh','denied','등록되지 않은 SSH 호스트');return socket.destroy();}
  const match=sshCommand.exec(parsed.command);
  if(!match){this.note(grant,source,null,'ssh','denied','git 명령이 아닌 SSH 요청');return socket.destroy();}
  const service=match[1]!,path=match[2]!.replace(/^~?\/+/,''),push=service==='git-receive-pack',operation=push?'push':service==='git-upload-archive'?'archive':'fetch';
  if(path.startsWith('-')||path.split('/').some(part=>!part||part==='.'||part==='..')||!gitPathAllowed(source.scopes,path)){this.note(grant,source,path,operation,'denied','허용 범위 밖 저장소: '+path);return socket.destroy();}
  let credential:RelayCredential;
  try{credential=await source.credential();}catch(error){this.note(grant,source,path,operation,'failed','키를 읽지 못함: '+(error instanceof Error?error.message:'?').slice(0,120));return socket.destroy();}
  if(credential.kind!=='ssh')return socket.destroy();
  const child=spawn(this.deps.sshBinary??SSH_BINARY,['-F','/dev/null','-T','-a','-x',
   ...['BatchMode=yes','IdentitiesOnly=yes','IdentityAgent=none','StrictHostKeyChecking=yes',sshKnownHostsOption(credential.knownHosts),'GlobalKnownHostsFile=/dev/null','HostKeyAlias='+credential.hostKeyAlias,
    'UpdateHostKeys=no','CheckHostIP=no','PasswordAuthentication=no','KbdInteractiveAuthentication=no','ClearAllForwardings=yes','PermitLocalCommand=no','ConnectTimeout=15','LogLevel=ERROR'].flatMap(option=>['-o',option]),
   '-i',credential.keyFile,'-p',String(source.ssh.port),'-l',source.ssh.user,'--',source.ssh.hostname,service+" '"+path+"'"],{stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:process.env.HOME??'/'}});
  let stderr='',denied:string|null=null,ended=false;
  child.stderr.on('data',(chunk:Buffer)=>{stderr=(stderr+chunk.toString()).slice(-2000);});
  child.stdin.on('error',()=>{});
  child.stdout.pipe(socket);
  const finish=()=>{if(ended)return;ended=true;socket.end();};
  child.once('error',()=>{this.note(grant,source,path,operation,'failed','ssh를 시작하지 못함');finish();});
  child.once('close',code=>{if(!denied)this.note(grant,source,path,operation,code===0?'ok':'failed',code===0?null:refusedHostKey(stderr)?hostKeyReason:(sshSaid(stderr)??'ssh exit '+code).slice(0,200));finish();});
  socket.on('error',()=>child.kill());socket.once('close',()=>{if(!ended)child.kill();});
  // A push is read until its commands' flush and judged before a single byte reaches the host.
  let held:Buffer|null=push?Buffer.alloc(0):null;
  const feed=(chunk:Buffer)=>{
   if(held===null){child.stdin.write(chunk);return;}
   held=Buffer.concat([held,chunk]);
   const commands=parsePushCommands(held);
   if(commands===null&&held.length<=pktFlushLimit)return;
   const refusal=commands===null||commands==='invalid'?'push 명령을 읽을 수 없음':pushRefusal(source,commands.updates);
   if(refusal){denied=refusal;this.note(grant,source,path,operation,'denied',refusal);child.kill();socket.destroy();return;}
   const out=held;held=null;child.stdin.write(out);
  };
  if(header.rest.length)feed(header.rest);
  socket.on('data',feed);socket.on('end',()=>child.stdin.end());socket.resume();
 }
}
