import {Agent, request, type IncomingHttpHeaders, type RequestOptions} from 'node:http';
import {Agent as TlsAgent, request as tlsRequest} from 'node:https';
import {execFile,spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {realpath,stat,statfs} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {Readable, Duplex} from 'node:stream';
import {isIP} from 'node:net';
import {AppError} from '@agent-os/contracts';
import {resolveLocalDockerEndpoint,type LocalDockerEndpoint} from '@agent-os/runtime/docker-context';

const exec=promisify(execFile);
export interface DockerResponse {statusCode:number;headers:IncomingHttpHeaders;body:Readable}
/** `freeBytes` is the binding minimum; `vmBytes`/`hostBytes` are the two measured filesystems. */
export interface DockerDisk {freeBytes:number;vmBytes:number;hostBytes:number}
/** The only capability an owner-console engine needs; external engines never offer upgrades or disk probes.
 * `close` releases pooled connections (ssh children, TLS sockets) when the endpoint is deselected or removed. */
export interface DockerRequester {
 request(method:string,path:string,body?:Readable|Buffer,headers?:IncomingHttpHeaders,signal?:AbortSignal):Promise<DockerResponse>;
 close?():void;
}
export interface DockerEngine extends DockerRequester {
 upgrade(method:string,path:string,body:Buffer,headers:IncomingHttpHeaders):Promise<{statusCode:number;headers:IncomingHttpHeaders;socket:Duplex;head:Buffer}>;
 disk():Promise<DockerDisk>;
}
function send(options:RequestOptions,body:Readable|Buffer|undefined,secure=false):Promise<DockerResponse>{
 options.signal?.throwIfAborted();const done=Promise.withResolvers<DockerResponse>();
 const outgoing=(secure?tlsRequest:request)(options,response=>done.resolve({statusCode:response.statusCode??502,headers:response.headers,body:response}));
 outgoing.once('error',done.reject);if(body instanceof Readable){body.once('error',error=>outgoing.destroy(error));body.pipe(outgoing);}else outgoing.end(body);
 return done.promise;
}
export class HostDockerEngine implements DockerEngine {
 private selected:Promise<LocalDockerEndpoint>|undefined;
 constructor(readonly context?:string){}
 private selection():Promise<LocalDockerEndpoint>{
  return this.selected??=resolveLocalDockerEndpoint(this.context).catch(error=>{this.selected=undefined;throw error;});
 }
 private async docker(args:string[]){
  const selected=await this.selection(),env={...process.env};delete env.DOCKER_CONTEXT;delete env.DOCKER_HOST;
  return exec('docker',['--host',selected.endpoint,...args],{env,timeout:15_000,maxBuffer:65536});
 }
 async request(method:string,path:string,body?:Readable|Buffer,headers:IncomingHttpHeaders={},signal?:AbortSignal):Promise<DockerResponse>{
  return send({socketPath:(await this.selection()).socketPath,path,method,headers,signal},body);
 }
 async upgrade(method:string,path:string,body:Buffer,headers:IncomingHttpHeaders){
  const socketPath=(await this.selection()).socketPath,done=Promise.withResolvers<{statusCode:number;headers:IncomingHttpHeaders;socket:Duplex;head:Buffer}>();
  const outgoing=request({socketPath,path,method,headers:{...headers,connection:'Upgrade',upgrade:'tcp','content-length':String(body.length)} });
  outgoing.once('upgrade',(response,socket,head)=>done.resolve({statusCode:response.statusCode??101,headers:response.headers,socket,head}));
  outgoing.once('response',response=>{response.resume();done.reject(new AppError('docker_upgrade_failed','Docker refused stream upgrade',response.statusCode??502));});
  outgoing.once('error',done.reject);outgoing.end(body);return done.promise;
 }
 async disk():Promise<DockerDisk>{
  // Docker system df is object usage, not free capacity. Only Docker Desktop's
  // container backing filesystem and the host volume holding its sparse disk count.
  const info=JSON.parse((await this.docker(['info','--format','{{json .}}'])).stdout) as {OperatingSystem?:string};
  if(info.OperatingSystem!=='Docker Desktop')throw new AppError('docker_disk_unknown','Selected daemon is not Docker Desktop',503);
  // Resolve the actual file, not just its default parent: a relocated/missing disk
  // must never silently sample unrelated free space on the Mac home filesystem.
  let hostBytes:number;
  try{
   const disk=await realpath(join(homedir(),'Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw'));
   if(!(await stat(disk)).isFile())throw new Error('Docker disk is not a regular file');
   const host=await statfs(disk,{bigint:true});hostBytes=Number(host.bavail*host.bsize);
  }catch{throw new AppError('docker_disk_unknown','Docker Desktop disk image location is unavailable; no host capacity fallback is permitted',503);}
  if(!Number.isSafeInteger(hostBytes)||hostBytes<0)throw new AppError('docker_disk_unknown','Host volume capacity is unavailable',503);
  // No host mounts, socket, ports, networking, privileges or foreign objects.
  const image=(await this.docker(['image','inspect','agent-os-agent:0.1.0','--format','{{.Id}}'])).stdout.trim();
  if(!/^sha256:[a-f0-9]{64}$/.test(image))throw new AppError('docker_disk_unknown','Disk probe helper image is unavailable',503);
  const id=(await this.docker(['create','--label','ai.agent-os.docker.probe=true','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','16','--memory','32m','--entrypoint','/bin/df',image,'-Pk','/'])).stdout.trim();
  if(!/^[a-f0-9]{64}$/.test(id))throw new AppError('docker_disk_unknown','Disk probe identity is unavailable',503);
  let result:string;
  try{result=(await this.docker(['start','--attach',id])).stdout;}
  finally{await this.docker(['rm','--force','--volumes',id]);}
  const values=result.trim().split('\n').slice(1).map(line=>Number(line.trim().split(/\s+/)[3])*1024);
  if(values.length!==1||values.some(value=>!Number.isSafeInteger(value)||value<0))throw new AppError('docker_disk_unknown','Docker data-filesystem probe failed',503);
  const vmBytes=values[0]!;return {freeBytes:Math.min(vmBytes,hostBytes),vmBytes,hostBytes};
 }
}

/** Explicit owner-registered Unix socket. The resolver re-validates path, kind and owner on every connection. */
export class SocketDockerEngine implements DockerRequester {
 constructor(private readonly socketPath:()=>Promise<string>){}
 async request(method:string,path:string,body?:Readable|Buffer,headers:IncomingHttpHeaders={},signal?:AbortSignal):Promise<DockerResponse>{
  return send({socketPath:await this.socketPath(),path,method,headers,signal},body);
 }
}
export interface DockerTlsFiles {ca:string;cert:string;key:string}
export const loopbackLiteral=(host:string)=>host==='::1'||isIP(host)===4&&host.startsWith('127.');
/** Mutual TLS with full certificate verification; plaintext only for an explicitly approved loopback literal. */
export class TcpDockerEngine implements DockerRequester {
 // A sample fans out to dozens of requests; a small keep-alive pool bounds concurrent TCP/TLS handshakes.
 private readonly agent:Agent;
 constructor(readonly target:{host:string;port:number},private readonly tls:(()=>Promise<DockerTlsFiles>)|null){
  if(!tls&&!loopbackLiteral(target.host))throw new AppError('docker_endpoint_plaintext_refused','Plaintext Docker TCP is refused for non-loopback hosts',422);
  this.agent=tls?new TlsAgent({keepAlive:true,maxSockets:6,maxFreeSockets:6}):new Agent({keepAlive:true,maxSockets:6,maxFreeSockets:6});
 }
 async request(method:string,path:string,body?:Readable|Buffer,headers:IncomingHttpHeaders={},signal?:AbortSignal):Promise<DockerResponse>{
  const base={host:this.target.host,port:this.target.port,path,method,headers,signal,agent:this.agent};
  if(!this.tls)return send(base,body);
  const material=await this.tls();
  return send({...base,...material,rejectUnauthorized:true,minVersion:'TLSv1.2',...(isIP(this.target.host)?{}:{servername:this.target.host})} as RequestOptions,body,true);
 }
 close(){this.agent.destroy();}
}
export interface SshTarget {user:string|null;host:string;port:number|null}
/** Host user's own ssh config and keys; never prompts, forwards, allocates a TTY or accepts unknown host keys. */
export function sshDialArgs(target:SshTarget):string[]{
 if(target.host.startsWith('-')||target.user?.startsWith('-'))throw new AppError('invalid_input','Invalid SSH target',422);
 return ['-T','-x','-a','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','PasswordAuthentication=no','-o','KbdInteractiveAuthentication=no','-o','ForwardAgent=no','-o','ForwardX11=no','-o','ClearAllForwardings=yes','-o','PermitLocalCommand=no','-o','RequestTTY=no','-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2',...(target.port?['-p',String(target.port)]:[]),...(target.user?['-l',target.user]:[]),'--',target.host,'docker','system','dial-stdio'];
}
/** Minimal environment: no askpass/display helpers can be reached, so ssh cannot obtain a password or passphrase. */
export function sshEnvironment(source:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv{
 const env:NodeJS.ProcessEnv={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:source.HOME??homedir(),LANG:'C',LC_ALL:'C'};
 for(const key of ['USER','LOGNAME','SSH_AUTH_SOCK'] as const)if(source[key])env[key]=source[key];
 return env;
}
function sshFailure(stderr:string):string{
 if(/permission denied.*docker\.sock|docker\.sock.*permission denied/is.test(stderr))return '원격 사용자에게 Docker 소켓 권한이 없습니다. 이 사용자를 docker 그룹에 추가하거나 rootless Docker를 사용하세요.';
 if(/Cannot connect to the Docker daemon|Is the docker daemon running/i.test(stderr))return '원격 서버의 Docker 데몬이 실행 중이 아닙니다.';
 if(/host key verification failed|no .*host key is known|remote host identification has changed/i.test(stderr))return '호스트 키를 신뢰할 수 없습니다. 고정된 키와 다르거나 known_hosts에 없습니다. SSH 서버로 등록해 지문을 확인한 뒤 다시 시도하세요.';
 if(/permission denied/i.test(stderr))return 'SSH 인증에 실패했습니다. 사용하는 SSH 키가 원격 authorized_keys에 있는지 확인하세요. 암호 입력은 지원하지 않습니다.';
 if(/could not resolve hostname/i.test(stderr))return 'SSH 호스트 이름을 확인할 수 없습니다.';
 if(/connection refused|timed out|no route to host|network is unreachable/i.test(stderr))return 'SSH 서버에 연결할 수 없습니다.';
 if(/command not found|not found/i.test(stderr))return '원격 호스트에서 docker 명령을 찾을 수 없습니다.';
 return 'SSH 연결 또는 원격 docker system dial-stdio가 실패했습니다.';
}
type SpawnSsh=(command:string,args:string[],options:{stdio:['pipe','pipe','pipe'];env:NodeJS.ProcessEnv;shell:false})=>ChildProcessWithoutNullStreams;
const SSH_IDLE_MS=15_000;
/** Keep-alive pool of `docker system dial-stdio` sessions. One handshake per request would exceed sshd MaxStartups
 * during a sample fan-out; at most four sessions run, extra requests queue, and idle sessions are reaped. */
class SshDialAgent extends Agent {
 private readonly idle=new Map<Duplex,NodeJS.Timeout>();
 constructor(private readonly dial:()=>Duplex){super({keepAlive:true,maxSockets:4,maxFreeSockets:4});}
 override createConnection():Duplex{const socket=this.dial();socket.once('close',()=>this.forget(socket));return socket;}
 // A stdio stream has no TCP keep-alive or ref/unref; keep it pooled and reap it after an idle period instead.
 override keepSocketAlive(socket:Duplex):boolean{this.forget(socket);this.idle.set(socket,setTimeout(()=>socket.destroy(),SSH_IDLE_MS).unref());return true;}
 override reuseSocket(socket:Duplex):void{this.forget(socket);}
 private forget(socket:Duplex){clearTimeout(this.idle.get(socket));this.idle.delete(socket);}
 override destroy(){for(const timer of this.idle.values())clearTimeout(timer);this.idle.clear();super.destroy();}
}
/** A resolved ssh invocation. Server-linked endpoints re-resolve it per request, so a revoked server or missing key fails closed. */
export interface SshDial {args:string[];env:NodeJS.ProcessEnv}
export class SshDockerEngine implements DockerRequester {
 private readonly agent:SshDialAgent;
 private readonly prepare:()=>Promise<SshDial>;
 private dial:SshDial|undefined;
 constructor(target:SshTarget|(()=>Promise<SshDial>),private readonly spawnProcess:SpawnSsh=spawn as SpawnSsh){
  if(typeof target==='function')this.prepare=target;else{const args=sshDialArgs(target);this.prepare=async()=>({args,env:sshEnvironment()});}
  this.agent=new SshDialAgent(()=>this.connection());
 }
 private connection():Duplex{
  const dial=this.dial;if(!dial)throw new AppError('docker_endpoint_unreachable','SSH 연결 정보가 준비되지 않았습니다.',503);
  const child=this.spawnProcess('/usr/bin/ssh',dial.args,{stdio:['pipe','pipe','pipe'],env:dial.env,shell:false});
  let stderr='';child.stderr.setEncoding('utf8');child.stderr.on('data',(chunk:string)=>{if(stderr.length<4096)stderr+=chunk.slice(0,4096-stderr.length);});
  // EOF is delivered only after a zero exit, so an ssh failure surfaces as its classified error instead of a bare hang-up.
  const socket=new Duplex({
   read(){child.stdout.resume();},
   write(chunk,encoding,callback){child.stdin.write(chunk,encoding,callback);},
   final(callback){child.stdin.end(callback);},
   destroy(error,callback){child.stdin.destroy();child.stdout.destroy();callback(error);},
  });
  child.stdout.on('data',(chunk:Buffer)=>{if(!socket.push(chunk))child.stdout.pause();});
  child.once('error',()=>socket.destroy(new AppError('docker_endpoint_unreachable','호스트의 /usr/bin/ssh를 실행할 수 없습니다.',503)));
  child.once('close',code=>{if(code===0)socket.push(null);else if(!socket.destroyed)socket.destroy(new AppError('docker_endpoint_unreachable',sshFailure(stderr),503));});
  socket.once('close',()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');});
  return socket;
 }
 async request(method:string,path:string,body?:Readable|Buffer,headers:IncomingHttpHeaders={},signal?:AbortSignal):Promise<DockerResponse>{
  this.dial=await this.prepare();
  return send({host:'docker',path,method,headers,signal,agent:this.agent},body);
 }
 close(){this.agent.destroy();}
}
