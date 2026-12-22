import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import type {Readable} from 'node:stream';
import {SSH_BINARY,sshExecArgv} from '../../host-bridge/src/ssh.ts';
import type {SshHostService} from './ssh-hosts.ts';
import {withSignal} from './ssh-grants.ts';

/*
 * How remote-agents.ts reaches a server: one `ssh -T` exec per command against the owner-pinned host key (sshExecArgv: BatchMode,
 * ClearAllForwardings=yes, no -L/-R/-D/-W, no agent or X11 forwarding). The remote side runs `sh -c <script> agentos-remote <args…>`;
 * stdin carries the message or the source tarball when a command needs one. No port is opened on either machine.
 */

export interface RemoteHost {id:string;alias:string;label:string;user:string;host:string;port:number;revision:number;hostKey:{type:string;fingerprint:string};auth:string}
export interface RemoteRun {shell:'sh'|'bash';script:string;args?:string[];timeoutMs:number;maxOutput:number;stdin?:string|(()=>Readable);signal?:AbortSignal;onOutput?:(chunk:string)=>void}
export interface RemoteResult {code:number|null;output:string;truncated:boolean;timedOut:boolean;aborted:boolean}
/** What RemoteAgentService needs from SSH: the registered hosts and one command run. Tests use a fake. */
export interface RemoteShell {
 hosts():Promise<RemoteHost[]>;
 run(hostId:string,command:RemoteRun):Promise<RemoteResult>;
 /** The ssh argv a run would use (for the "no forwarding" guarantee and diagnostics). */
 argv?(hostId:string,command:Pick<RemoteRun,'shell'|'script'|'args'|'stdin'>):Promise<string[]>;
}

function groupAlive(pid:number){try{process.kill(-pid,0);return true;}catch{return false;}}
/** spawn with optional stdin (string or stream), merged capped output, streaming callback, process-group kill on timeout/abort. */
export async function runWithStdin(program:string,args:readonly string[],options:{env:Record<string,string>|NodeJS.ProcessEnv;timeoutMs:number;maxOutput:number;stdin?:string|(()=>Readable);signal?:AbortSignal;onOutput?:(chunk:string)=>void}):Promise<RemoteResult>{
 options.signal?.throwIfAborted();
 const child=spawn(program,args,{shell:false,detached:true,env:options.env,stdio:[options.stdin===undefined?'ignore':'pipe','pipe','pipe']});
 const completion=Promise.withResolvers<number|null>();child.once('error',error=>completion.reject(error));child.once('close',code=>completion.resolve(code));
 let bytes=0,truncated=false,timedOut=false,aborted=false;const chunks:string[]=[];const decoder={out:new StringDecoder('utf8'),err:new StringDecoder('utf8')};
 const collect=(which:'out'|'err')=>(chunk:Buffer)=>{const text=decoder[which].write(chunk);if(!text)return;options.onOutput?.(text);const available=Math.max(0,options.maxOutput-bytes);if(text.length>available)truncated=true;if(available)chunks.push(text.slice(0,available));bytes+=Math.min(available,text.length);};
 child.stdout!.on('data',collect('out'));child.stderr!.on('data',collect('err'));
 const kill=()=>{if(child.pid&&groupAlive(child.pid)){try{process.kill(-child.pid,'SIGTERM');}catch{/* gone */}setTimeout(()=>{if(child.pid&&groupAlive(child.pid))try{process.kill(-child.pid,'SIGKILL');}catch{/* gone */}},3000).unref();}};
 const timer=setTimeout(()=>{timedOut=true;kill();},options.timeoutMs);
 const onAbort=()=>{aborted=true;kill();};options.signal?.addEventListener('abort',onAbort,{once:true});
 if(child.stdin){
  child.stdin.on('error',()=>{/* remote closed stdin early: the exit code tells */});
  if(typeof options.stdin==='string')child.stdin.end(options.stdin);
  else if(options.stdin){const source=options.stdin();source.on('error',error=>{child.stdin!.destroy(error);kill();});source.pipe(child.stdin);}
 }
 try{const code=await completion.promise;return {code,output:chunks.join(''),truncated,timedOut,aborted};}
 finally{clearTimeout(timer);options.signal?.removeEventListener('abort',onAbort);}
}

/** The real transport over SshHostService (pinned key, host auth, shutdown tracking). */
export class SshRemoteShell implements RemoteShell{
 constructor(private readonly ssh:Pick<SshHostService,'remoteAgentHosts'|'commandContext'|'trackedRun'>,private readonly run_:typeof runWithStdin=runWithStdin){}
 async hosts():Promise<RemoteHost[]>{return (await this.ssh.remoteAgentHosts()).map(host=>({id:host.id,alias:host.alias,label:host.label,user:host.user,host:host.host,port:host.port,revision:host.revision,hostKey:host.hostKey,auth:host.auth}));}
 private async build(hostId:string,command:Pick<RemoteRun,'shell'|'script'|'args'|'stdin'>,timeoutMs=20_000){
  const context=await this.ssh.commandContext(hostId);
  const argv=sshExecArgv(context.config,context.knownHosts,[command.shell,'-c',command.script,'agentos-remote',...command.args??[]],Math.min(30,Math.ceil(timeoutMs/1000)),{...context.extra,stdin:command.stdin!==undefined});
  return {argv,env:context.env,granted:context.signal as AbortSignal|undefined};
 }
 async argv(hostId:string,command:Pick<RemoteRun,'shell'|'script'|'args'|'stdin'>){return (await this.build(hostId,command)).argv;}
 async run(hostId:string,command:RemoteRun):Promise<RemoteResult>{
  // `granted` ends the command when the owner switches the server off.
  const {argv,env,granted}=await this.build(hostId,command,command.timeoutMs);
  const result=await this.ssh.trackedRun(granted?withSignal(granted,command.signal):command.signal,signal=>this.run_(SSH_BINARY,argv,{env,timeoutMs:command.timeoutMs,maxOutput:command.maxOutput,signal,...command.stdin!==undefined?{stdin:command.stdin}:{},...command.onOutput?{onOutput:command.onOutput}:{}}));
  if(granted?.aborted&&!command.signal?.aborted)throw granted.reason;
  return result;
 }
}
