import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {remoteCommand} from '../../host-bridge/src/ssh.ts';
import type {MuxChannel} from './sandbox-connection.ts';

const cap=2*1024*1024;
export type OpenChannel=(argv:string[],pty:boolean)=>Promise<MuxChannel>;
export const startChannel=(p:MuxChannel)=>spawn(p.file,p.args,{cwd:p.localCwd,env:p.env,stdio:'pipe'});
const lost=()=>new AppError('sandbox_disconnected','원격 셸이 종료되었습니다. 실행 결과는 불확실하며 명령을 반복하지 않았습니다. 다음 호출은 새 셸에서 시작합니다.',503);
interface Result {output:string;code:number;truncated:boolean}
/** One PTY per conversation and alias. Binary frames use random tokens and survive split reads, arbitrary output and missing final LF. */
export class SandboxShell {
 private child?:ChildProcessWithoutNullStreams;
 private queue:Promise<unknown>=Promise.resolve();
 private receive?:{data:(b:Buffer)=>void;fail:(e:Error)=>void};
 private disposed=false;
 constructor(private readonly root:string,private readonly channel:OpenChannel){}
 close(){this.disposed=true;this.reset();}
 private reset(){const child=this.child;this.child=undefined;this.receive?.fail(lost());child?.kill();}
 private async start(check:()=>void,signal?:AbortSignal){
  check();if(this.child)return;
  const marker='pty-ready-'+randomUUID();
  const setup='mkdir -p -- "$1" && cd -- "$1" && stty -echo -icanon && export PS1= PS2= PROMPT_COMMAND= HISTFILE=/dev/null && printf "%s\\n" "$2" && exec bash --noprofile --norc --noediting -i';
  const plan=await this.channel(['bash','-lc',setup,'agentos',this.root,marker],true);check();if(this.disposed)throw lost();
  const child=startChannel(plan);this.child=child;child.stdin.on('error',()=>{});
  child.stdout.on('data',(b:Buffer)=>{if(this.child===child)this.receive?.data(b);});child.stderr.resume();
  const end=()=>{if(this.child===child){this.child=undefined;this.receive?.fail(lost());}};child.once('error',end);child.once('close',end);
  // PTYs may discard queued input while the remote program changes terminal modes (notably on macOS).
  // Wait for the peer, rather than guessing a delay or writing a long first request into a canonical tty.
  await new Promise<void>((ok,fail)=>{
   let tail='';const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);this.receive=undefined;};
   const stop=()=>{cleanup();this.reset();fail(lost());};const timer=setTimeout(stop,15000);
   this.receive={data:b=>{tail=(tail+b.toString()).slice(-4096);if(tail.includes(marker)){cleanup();ok();}},fail:e=>{cleanup();fail(e);}};
   signal?.addEventListener('abort',stop,{once:true});
  });
 }
 exec(command:string,cwd:string|undefined,timeoutMs:number,signal:AbortSignal|undefined,check:()=>void){
  const work=this.queue.then(async()=>{
   const allowed=()=>{check();signal?.throwIfAborted();if(this.disposed)throw lost();};
   await this.start(allowed,signal);allowed();const child=this.child!;
   const token=randomUUID(),begin=Buffer.from('\x1e'+token+':B\x1f'),end=Buffer.from('\x1e'+token+':E');
   // ASCII command lines only (embedded newlines, tty control bytes and literal quotes in source never reach the tty driver).
   const encoded=Buffer.from((cwd?'builtin cd -- '+remoteCommand([cwd])+' && ':'')+'builtin eval '+remoteCommand([command])).toString('base64');
   // Short physical lines: Bash collects the quoted string across lines; base64 ignores those newlines on both supported OSes.
   const decode='if [ "$(/usr/bin/uname -s)" = Darwin ]; then /usr/bin/base64 -D; else /usr/bin/base64 -d; fi';
   const line=`builtin printf '\\036${token}:B\\037'; builtin eval "$(builtin printf %s '${encoded.match(/.{1,512}/g)!.join('\n')}' | ${decode})"; builtin printf '\\036${token}:E%s\\037' "$?"\n`;
   return new Promise<Result>((resolve,reject)=>{
    let pending=Buffer.alloc(0),started=false,bytes=0;const chunks:Buffer[]=[];
    const keep=(b:Buffer)=>{if(bytes<cap)chunks.push(Buffer.from(b.subarray(0,cap-bytes)));bytes+=b.length;};
    const finish=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);this.receive=undefined;};
    const stop=(e:Error)=>{finish();child.stdin.write('\x03');this.reset();reject(e);};
    const abort=()=>stop(new Error('샌드박스 명령이 취소되어 셸을 닫았습니다.'));
    const timer=setTimeout(()=>stop(new Error('샌드박스 명령 시간 초과로 셸을 닫았습니다.')),timeoutMs);
    this.receive={fail:e=>{finish();reject(e);},data:b=>{
     pending=Buffer.concat([pending,b]);
     if(!started){const i=pending.indexOf(begin);if(i<0){pending=pending.subarray(Math.max(0,pending.length-begin.length));return;}pending=pending.subarray(i+begin.length);started=true;}
     const i=pending.indexOf(end);
     if(i<0){const n=Math.max(0,pending.length-end.length);keep(pending.subarray(0,n));pending=pending.subarray(n);return;}
     if(i){keep(pending.subarray(0,i));pending=pending.subarray(i);}
     const codeEnd=pending.indexOf(31,end.length);if(codeEnd<0&&pending.length<=end.length+3)return;
     const status=pending.subarray(end.length,codeEnd).toString();if(codeEnd<0||!/^\d{1,3}$/.test(status)){stop(lost());return;}
     finish();resolve({output:Buffer.concat(chunks).toString().replaceAll('\r\n','\n'),code:Number(status),truncated:bytes>cap});
    }};
    signal?.addEventListener('abort',abort,{once:true});child.stdin.write(line);
   });
  });this.queue=work.catch(()=>{});return work;
 }
}
