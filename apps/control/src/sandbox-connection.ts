import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,mkdir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {SSH_BINARY,remoteCommand} from '../../host-bridge/src/ssh.ts';

/** ControlPath is *relative to the private cwd*. Absolute paths below macOS Application Support can exceed sun_path. */
export interface MuxChannel {file:string;args:string[];env:Record<string,string>;localCwd:string}
export interface MasterPlan {alias:string;options:string[];env:Record<string,string>;/** `-F`: the config file instead of the user's own (typed-in connections read none). */config?:string}
export type LaunchMaster=(plan:MuxChannel)=>ChildProcessWithoutNullStreams;
const launch:LaunchMaster=plan=>spawn(plan.file,plan.args,{cwd:plan.localCwd,env:plan.env,stdio:'pipe'});
export interface ConnectionStatus {state:'connected'|'reconnecting'|'disconnected';openMs:number|null}
interface Slot {forwards?:{socket:string;key:string;ports:Promise<number[]>};status:ConnectionStatus;ready:Promise<void>;fail?:(e:Error)=>void;child?:ChildProcessWithoutNullStreams;socket?:string;retry?:NodeJS.Timeout;attempt:number}
const unavailable=(text:string)=>new AppError('sandbox_disconnected',text,503);
const optionArgs=(options:string[])=>options.flatMap(value=>['-o',value]);

/** Only transport is shared. No command or PTY is ever replayed after a disconnect. A new generation always gets a new socket. */
export class SandboxConnections {
 private slots=new Map<string,Slot>();
 private paused=new Set<string>();
 constructor(private readonly directory:string,private readonly plan:(alias:string)=>Promise<MasterPlan>,
  private readonly mismatch:(code:number|null,stderr:string)=>boolean,private readonly block:(alias:string)=>Promise<void>,private readonly start:LaunchMaster=launch){}
 status(alias:string):ConnectionStatus{return {...this.slots.get(alias)?.status??{state:'disconnected',openMs:null}};}
 close(alias:string){const slot=this.slots.get(alias);if(!slot)return;this.slots.delete(alias);clearTimeout(slot.retry);slot.fail?.(unavailable('샌드박스 연결을 닫았습니다.'));slot.child?.kill();}
 /** An intentional close is not a network outage. Do not let a bound shell/file call reopen it. */
 pause(alias:string){this.paused.add(alias);this.close(alias);}
 checkChannel(alias:string){if(this.paused.has(alias))throw unavailable('사용자가 연결을 닫았습니다. 연결을 다시 여세요.');}
 closeAll(){for(const alias of this.slots.keys())this.close(alias);}
 async open(alias:string){
  this.paused.delete(alias);
  let slot=this.slots.get(alias);
  if(!slot){slot={status:{state:'reconnecting',openMs:null},ready:Promise.resolve(),attempt:0};this.slots.set(alias,slot);this.connect(alias,slot);}
  await slot.ready;
  if(this.slots.get(alias)!==slot||slot.status.state!=='connected')throw unavailable('샌드박스에 연결되어 있지 않습니다.');
  return this.status(alias);
 }
 private connect(alias:string,slot:Slot){
  const ready=Promise.withResolvers<void>();slot.ready=ready.promise;void slot.ready.catch(()=>{});slot.fail=ready.reject;
  const live=()=>this.slots.get(alias)===slot;
  const started=Date.now(),socket='s-'+randomUUID(),marker='ready-'+randomUUID();
  const retry=(error:Error)=>{ready.reject(error);if(!live())return;slot.status={state:'reconnecting',openMs:null};slot.socket=undefined;
   slot.retry=setTimeout(()=>{if(live())this.connect(alias,slot);},Math.min(30000,500*2**Math.min(slot.attempt++,6)));slot.retry.unref();};
  void (async()=>{
   const plan=await this.plan(alias);await mkdir(this.directory,{recursive:true,mode:0o700});
   if(!live())return;
   const args=['-M','-T','-a','-x','-k','-S',socket,...plan.config?['-F',plan.config]:[],...optionArgs(['ControlPersist=no','ForkAfterAuthentication=no','EscapeChar=none','StdinNull=no',...plan.options.filter(o=>!/^Control(Path|Master)=/.test(o))]),'--',alias,remoteCommand(['sh','-c','printf "%s\\n" "$1"; exec cat >/dev/null','agentos',marker])];
   const child=this.start({file:SSH_BINARY,args,env:plan.env,localCwd:this.directory});slot.child=child;
   let stdout='',stderr='',seen=false,ended=false;
   const timer=setTimeout(()=>child.kill(),20000);timer.unref();
   child.stdin.on('error',()=>{});child.stderr.on('data',(b:Buffer)=>{stderr=(stderr+b.toString()).slice(-8192);});
   child.stdout.on('data',(b:Buffer)=>{if(seen)return;stdout=(stdout+b.toString()).slice(-4096);if(!stdout.split(/\r?\n/).slice(0,-1).includes(marker))return;seen=true;
    void chmod(join(this.directory,socket),0o600).then(()=>{if(!live()||ended)return;clearTimeout(timer);slot.attempt=0;slot.socket=socket;slot.status={state:'connected',openMs:Date.now()-started};ready.resolve();},()=>child.kill());});
   const finish=(code:number|null,error?:Error)=>{if(ended)return;ended=true;clearTimeout(timer);void unlink(join(this.directory,socket)).catch(()=>{});if(!live())return;
    if(this.mismatch(code,stderr)){const pending=this.block(alias);this.close(alias);void pending.catch(()=>{});return;}
    retry(error??unavailable('샌드박스 SSH 연결이 끊겼습니다. 실행 중이던 명령은 재시도하지 않습니다.'));};
   child.once('error',error=>finish(null,error));child.once('close',code=>finish(code));
  })().catch(error=>{ready.reject(error);if(live())this.close(alias);});
 }
 /**
  * Remote forwards on the shared connection: 127.0.0.1:<allocated> on the development computer to 127.0.0.1:<port> here (the Git 소스
  * relay, git-relay.ts). Asked of the master once per connection generation (`ssh -O forward`, the port is allocated by the remote
  * sshd and printed); a reconnect asks again. Only the loopback of the remote computer is bound; nothing is stored there.
  */
 async forward(alias:string,ports:readonly number[]):Promise<number[]>{
  this.checkChannel(alias);await this.open(alias);this.checkChannel(alias);const slot=this.slots.get(alias);
  if(!slot?.socket||slot.status.state!=='connected')throw unavailable('샌드박스가 재연결 중입니다.');
  const key=ports.join(',');
  if(slot.forwards?.socket===slot.socket&&slot.forwards.key===key)return slot.forwards.ports;
  const socket=slot.socket,directory=this.directory;
  const one=(port:number)=>new Promise<number>((done,fail)=>{
   const child=spawn(SSH_BINARY,['-F','/dev/null','-S',socket,'-O','forward','-R','127.0.0.1:0:127.0.0.1:'+port,'--',alias],{cwd:directory,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},stdio:['ignore','pipe','pipe']});
   let out='',err='';const timer=setTimeout(()=>child.kill(),10_000);timer.unref();
   child.stdout.on('data',(b:Buffer)=>{out+=b.toString();});child.stderr.on('data',(b:Buffer)=>{err+=b.toString();});
   child.once('error',error=>{clearTimeout(timer);fail(error);});
   child.once('close',code=>{clearTimeout(timer);const allocated=Number(/(\d{2,5})/.exec(out)?.[1]);if(code===0&&allocated>0&&allocated<65536)done(allocated);else fail(unavailable('개발 컴퓨터에 포트 전달을 열지 못했습니다(sshd AllowTcpForwarding 확인): '+err.trim().slice(0,200)));});
  });
  const pending=(async()=>{const out:number[]=[];for(const port of ports)out.push(await one(port));return out;})();
  slot.forwards={socket,key,ports:pending};
  pending.catch(()=>{if(slot.forwards?.ports===pending)slot.forwards=undefined;});
  return pending;
 }
 async channel(alias:string,argv:readonly string[],pty=false):Promise<MuxChannel>{
  this.checkChannel(alias);await this.open(alias);this.checkChannel(alias);const slot=this.slots.get(alias);
  if(!slot?.socket||slot.status.state!=='connected')throw unavailable('샌드박스가 재연결 중입니다.');
  // A mux client must not read the user's SSH config or fall back to authenticating a fresh connection. ssh escape processing is off even on PTYs.
  return {file:SSH_BINARY,args:['-F','/dev/null','-S',slot.socket,pty?'-tt':'-T','-a','-x','-k','-e','none',...optionArgs(['ControlMaster=no','BatchMode=yes','ClearAllForwardings=yes','PermitLocalCommand=no','ProxyCommand=/usr/bin/false']),'--',alias,remoteCommand(argv)],env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},localCwd:this.directory};
 }
}
