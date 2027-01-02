import {spawn} from 'node:child_process';
import {remoteLimits,remoteMark,RemoteReport,RemoteServeStatus,type RemoteCloneRequest} from '@agent-os/contracts/remote-clone';
import {remoteCommand,SSH_BINARY,sshFailure} from '../../apps/host-bridge/src/ssh.ts';
import metadata from '../../package.json' with {type:'json'};
import type {Remote} from './remote-registry.ts';
import {redact} from './text.ts';
import {remoteTuiText} from './tui-remote.ts';

/*
 * The SSH side of `agentos remote`: the system's ssh with an argument array (no local shell), the user's own configuration, agent and
 * known_hosts. Whatever the configuration says, an unknown host key is asked about (a terminal) or refused, and a changed one is always
 * refused. Everything that comes back is foreign data: limited in size, checked against a schema and stripped of terminal control.
 */
export interface SshRunner {
 /** The ssh program; only tests replace it. */
 binary?:string;
 env?:NodeJS.ProcessEnv;
 /** A person sits at a plain terminal: ssh may ask for a fingerprint, a passphrase or a password there. */
 ask:boolean;
}
/** Text of the other side for this terminal. */
export const foreign=(text:string,max=2000)=>{const clean=remoteTuiText(text);return clean.length>max?clean.slice(0,max-1)+'…':clean;};
export const foreignLine=(text:string,max=300)=>foreign(text.replace(/[\r\n\t]+/g,' '),max).trim();

/**
 * Finds the CLI without the login shell's PATH (a non-interactive ssh command has a short one), then runs it with the arguments after the
 * home. No backslash in here: POSIX shells and fish read the quoting of remoteCommand alike only without one.
 */
const launcher=['home=$1; shift;','case "$home" in "~/"*) home="$HOME/${home#??}";; esac;','if [ -n "$home" ]; then AGENT_OS_HOME="$home"; export AGENT_OS_HOME; fi;',
 'PATH="$HOME/.local/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH;','cli="$HOME/.local/bin/agentos"; if [ ! -x "$cli" ]; then cli=$(command -v agentos) || { echo AGENTOS_CLI_MISSING >&2; exit 127; }; fi;','exec "$cli" "$@"'].join(' ');
export const remoteAgentos=(remote:Pick<Remote,'home'>,args:readonly string[])=>remoteCommand(['/bin/sh','-c',launcher,'agentos-remote',remote.home??'',...args]);

export function sshArgs(remote:Pick<Remote,'target'|'port'|'identity'|'home'>,args:readonly string[],options:{ask:boolean;tty?:boolean}):string[]{
 const set=['StrictHostKeyChecking='+(options.ask?'ask':'yes'),'NoHostAuthenticationForLocalhost=no','VerifyHostKeyDNS=no',
  // A shared connection may have been opened with the host key check off.
  'ControlMaster=no','ControlPath=none','ForwardAgent=no','ForwardX11=no','ClearAllForwardings=yes','PermitLocalCommand=no','RemoteCommand=none','ConnectTimeout=15','ServerAliveInterval=15','ServerAliveCountMax=4',...options.ask?[]:['BatchMode=yes'],...remote.identity?['IdentitiesOnly=yes']:[]];
 return [options.tty?'-t':'-T',...set.flatMap(item=>['-o',item]),...remote.port?['-p',String(remote.port)]:[],...remote.identity?['-i',remote.identity]:[],'--',remote.target,remoteAgentos(remote,args)];
}

/** Why ssh or the remote command failed, in the owner's words. */
export function remoteFailure(code:number|null,stderr:string,ask:boolean):string{
 if(/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(stderr))return '서버의 호스트 키가 known_hosts에 있는 것과 다릅니다. 중간자 공격일 수 있어 연결을 거절했습니다. 서버 관리자에게 새 지문을 확인하고, 맞다면 ssh-keygen -R 로 이전 키를 직접 지운 뒤 다시 하세요.';
 if(/Host key verification failed|host key is known for/i.test(stderr))return ask?'호스트 키를 확인하지 않아 연결하지 않았습니다.':'아직 확인하지 않은 서버입니다. 터미널에서 agentos remote show 를 한 번 실행해 지문을 확인하세요.';
 if(code===127&&/AGENTOS_CLI_MISSING/.test(stderr))return '원격 서버에서 agentos 명령을 찾지 못했습니다 (~/.local/bin/agentos, PATH). AgentOS를 설치했는지, 접속한 계정이 맞는지 확인하세요.';
 if(code===255){
  const known=sshFailure(code,stderr);
  if(/Permission denied/i.test(stderr))return 'SSH 인증이 거부되었습니다.'+(ask?' 계정, 키, ssh-agent를 확인하세요.':' 여기서는 비밀번호나 암호문을 물을 수 없습니다. ssh-agent에 키를 넣거나 터미널에서 agentos remote 를 쓰세요.');
  return known&&known.code!=='ssh_exit_255'?known.message:'SSH 연결에 실패했습니다: '+(foreignLine(stderr.trim().split('\n').at(-1)??'',300)||'이유를 알 수 없음');
 }
 const lines=stderr.trim().split('\n'),last=foreignLine(redact(lines.findLast(line=>/^(?:agentos:|\w*Error\b)/.test(line))??lines.at(-1)??''),300);
 return '원격 명령이 실패했습니다 (종료 코드 '+(code??'없음')+')'+(last?': '+last:'')+'.';
}
const oldRemote=()=>new Error('원격 서버의 AgentOS에 remote 기능이 없습니다. 원격 서버를 v'+metadata.version+' 이상(이 컴퓨터와 같은 버전)으로 업데이트하세요.');

/** Runs `remote-serve` there and returns what follows its status line. */
async function serve(remote:Remote,operation:'inspect'|'clone',input:string,limit:number,run:SshRunner):Promise<Buffer>{
 const child=spawn(run.binary??SSH_BINARY,sshArgs(remote,['remote-serve',operation],{ask:run.ask}),{shell:false,env:run.env??process.env,stdio:['pipe','pipe','pipe']});
 const chunks:Buffer[]=[],errors:Buffer[]=[];let size=0,errorSize=0,tooBig=false;
 // Nothing from the other side for five minutes (a prompt at the terminal included) ends it.
 let timer:NodeJS.Timeout|undefined,late=false;
 const alive=()=>{clearTimeout(timer);timer=setTimeout(()=>{late=true;child.kill('SIGKILL');},5*60_000);};
 alive();
 child.stdout.on('data',(chunk:Buffer)=>{alive();size+=chunk.length;if(size>limit+64*1024){tooBig=true;child.kill('SIGKILL');return;}chunks.push(chunk);});
 child.stderr.on('data',(chunk:Buffer)=>{alive();if(errorSize<64*1024)errors.push(chunk);errorSize+=chunk.length;});
 child.stdin.on('error',()=>undefined);child.stdin.end(input);
 const code=await new Promise<number|null>((done,fail)=>{child.once('error',()=>fail(new Error('ssh를 실행하지 못했습니다: '+(run.binary??SSH_BINARY))));child.once('close',done);}).finally(()=>clearTimeout(timer));
 if(tooBig)throw new Error('원격 서버의 답이 너무 커서 받지 않았습니다.');
 if(late)throw new Error('원격 서버가 답하지 않아 연결을 끊었습니다.');
 const out=Buffer.concat(chunks),stderr=Buffer.concat(errors).toString('utf8');
 // What a login shell prints first is skipped; the mark starts a line within the first 64 KB.
 const head=out.subarray(0,64*1024);
 let at=head.indexOf(remoteMark);
 while(at>0&&head[at-1]!==10)at=head.indexOf(remoteMark,at+1);
 const end=at<0?-1:out.indexOf(10,at);
 if(at<0||end<0||end-at>8192){
  if(code===2||/알 수 없는 명령|remote-serve/.test(stderr)&&code!==255&&code!==0)throw oldRemote();
  throw new Error(code===0?'원격 서버가 알 수 없는 답을 보냈습니다.':remoteFailure(code,stderr,run.ask));
 }
 let status:RemoteServeStatus;
 try{status=RemoteServeStatus.parse(JSON.parse(out.subarray(at+remoteMark.length,end).toString('utf8')));}catch{throw new Error('원격 서버가 알 수 없는 답을 보냈습니다.');}
 if(!status.ok)throw new Error('원격 서버: '+foreignLine(status.message,600));
 if(code!==0)throw new Error(remoteFailure(code,stderr,run.ask));
 return out.subarray(end+1);
}

/** Every string a terminal may show, cleaned once where it comes in. */
function clean<T>(value:T):T{
 if(typeof value==='string')return foreignLine(value,2048) as T;
 if(Array.isArray(value))return value.map(clean) as T;
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,clean(item)])) as T;
 return value;
}
export async function inspectRemote(remote:Remote,run:SshRunner):Promise<RemoteReport>{
 const body=await serve(remote,'inspect','',remoteLimits.inventory,run);
 let raw:unknown;
 try{raw=JSON.parse(body.toString('utf8'));}catch{throw new Error('원격 서버의 목록을 읽지 못했습니다.');}
 const protocol=(raw as {protocol?:unknown}|null)?.protocol;
 const parsed=RemoteReport.safeParse(clean(raw));
 if(!parsed.success)throw new Error(typeof protocol==='number'&&protocol>1?'원격 서버의 AgentOS가 더 새롭습니다. 이 컴퓨터를 먼저 업데이트하세요.':'원격 서버의 목록 형식이 맞지 않습니다. 두 쪽을 같은 버전으로 맞추세요.');
 return parsed.data;
}
/** The sealed stream for `request`; opening it is the caller's. */
export const fetchClone=(remote:Remote,request:RemoteCloneRequest,run:SshRunner)=>serve(remote,'clone',JSON.stringify(request)+'\n',remoteLimits.bytes+1024*1024,run);

/** The remote's own TUI on this terminal. Its owner token is used there and never sent here. */
export async function openRemote(remote:Remote,session:string|undefined,run:SshRunner):Promise<number>{
 const child=spawn(run.binary??SSH_BINARY,sshArgs(remote,session?['chat','--session',session]:['tui'],{ask:true,tty:true}),{shell:false,env:run.env??process.env,stdio:'inherit'});
 // Ctrl+C belongs to the program on the other side.
 const ignore=()=>undefined;
 process.on('SIGINT',ignore);
 try{return await new Promise<number>((done,fail)=>{child.once('error',()=>fail(new Error('ssh를 실행하지 못했습니다.')));child.once('close',code=>done(code??1));});}
 finally{process.off('SIGINT',ignore);}
}
