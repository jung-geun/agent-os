import {request} from 'node:http';
import {parseArgs} from 'node:util';
import type {AppConfig} from '../../apps/control/src/config.ts';

/*
 * `agentos owner bootstrap`: the first owner account, made from this computer's own terminal (or inside the Docker image with
 * `docker exec -it agentos agentos owner bootstrap`).
 *
 * The web form needs a direct loopback connection to Control (apps/control/src/auth.ts: the raw socket peer must be 127.0.0.1/::1, Host
 * and Origin http://127.0.0.1:<port>, no forwarding headers) plus the 0600 private/bootstrap-secret. A port published by Docker never
 * arrives as loopback (the container sees the bridge gateway or the Docker Desktop VM), so the web form is closed there on purpose —
 * nothing in that rule is relaxed. This command runs where the rule already holds: it reads the bootstrap secret itself (the same
 * owner-only file check as Control), checks that the recorded Control process of this home is alive, and posts over 127.0.0.1.
 * The password is read hidden from the terminal or, for scripts, from the first line of standard input (--password-stdin), never
 * from an argument (it would be visible in `ps` and the shell history).
 */

export const ownerUsage=`agentos owner bootstrap — 첫 소유자 계정 만들기 (이 컴퓨터·컨테이너 안의 터미널에서만)

  agentos owner bootstrap                                   아이디·이름·비밀번호를 묻습니다 (비밀번호는 화면에 안 보임)
  agentos owner bootstrap --username ID [--name 이름] --password-stdin
                                                            비밀번호를 표준 입력 첫 줄에서 읽습니다 (스크립트용)
  옵션: --home PATH  --json
  Docker 이미지: docker exec -it agentos agentos owner bootstrap

private/bootstrap-secret 으로 이 컴퓨터의 소유자임을 확인합니다. 이미 소유자가 있으면 아무것도 바꾸지 않습니다.`;

export interface OwnerIo {out:(text:string)=>void;err:(text:string)=>void;tty:boolean;ask?:((question:string)=>Promise<string>)|undefined}
export interface OwnerResponse {status:number;body:string}
export interface OwnerDeps {
 home:string;io:OwnerIo;
 /** Defaults: loadConfig(home), the private store, the recorded Control process, a 127.0.0.1 HTTP request, hidden TTY input, stdin. */
 config?:()=>Promise<AppConfig>;
 secret?:(config:AppConfig)=>Promise<string|undefined>;
 controlRunning?:(config:AppConfig)=>Promise<boolean>;
 send?:(config:AppConfig,method:'GET'|'POST',path:string,headers:Record<string,string>,body?:string)=>Promise<OwnerResponse>;
 hidden?:(label:string)=>Promise<string>;
 stdinLine?:()=>Promise<string>;
}

const Username=/^[a-zA-Z0-9_.]{3,30}$/;
const errorMessage=(response:OwnerResponse)=>{try{const value=JSON.parse(response.body) as {error?:{message?:string}};return value.error?.message??'HTTP '+response.status;}catch{return 'HTTP '+response.status;}};

/** One HTTP request to Control over 127.0.0.1:<controlPort> (Host and Origin set by the caller). */
export function loopbackRequest(config:AppConfig,method:'GET'|'POST',path:string,headers:Record<string,string>,body?:string):Promise<OwnerResponse>{
 return new Promise((resolve,reject)=>{
  const outgoing=request({host:'127.0.0.1',port:config.controlPort,method,path,headers:{...headers,...body===undefined?{}:{'content-type':'application/json','content-length':String(Buffer.byteLength(body))}},timeout:30_000},response=>{
   const chunks:Buffer[]=[];let size=0;
   response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size<=65536)chunks.push(chunk);});
   response.once('end',()=>resolve({status:response.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}));
   response.once('error',reject);
  });
  outgoing.once('timeout',()=>outgoing.destroy(new Error('Control이 30초 안에 답하지 않았습니다')));
  outgoing.once('error',reject);
  outgoing.end(body);
 });
}

/** Hidden input from the terminal (no echo); Ctrl+C / Ctrl+D cancel. */
export async function hiddenInput(label:string):Promise<string>{
 if(!process.stdin.isTTY)throw new Error('터미널이 아닙니다: --password-stdin 을 쓰세요');
 process.stdout.write(label);
 const previous=process.stdin.isRaw;process.stdin.setRawMode(true);process.stdin.resume();
 const {promise,resolve,reject}=Promise.withResolvers<string>();let value='';
 const data=(chunk:Buffer)=>{for(const ch of chunk.toString()){if(ch==='\u0003'||ch==='\u0004'){reject(new Error('취소했습니다'));return;}if(ch==='\r'||ch==='\n'){resolve(value);return;}if(ch==='\u007f'||ch==='\b')value=Array.from(value).slice(0,-1).join('');else if(ch>=' '&&value.length<1024)value+=ch;}};
 process.stdin.on('data',data);
 try{return await promise;}finally{process.stdin.off('data',data);process.stdin.setRawMode(previous);process.stdin.pause();process.stdout.write('\n');}
}
/** The first line of standard input (the rest is ignored). */
export async function firstStdinLine():Promise<string>{
 let text='';
 for await(const chunk of process.stdin){text+=String(chunk);if(text.includes('\n')||text.length>4096)break;}
 return text.split(/\r?\n/)[0]??'';
}

export async function ownerCommand(argv:readonly string[],deps:OwnerDeps):Promise<number>{
 const {values,positionals}=parseArgs({args:[...argv],allowPositionals:true,strict:true,options:{username:{type:'string'},name:{type:'string'},'password-stdin':{type:'boolean'},home:{type:'string'},json:{type:'boolean'},help:{type:'boolean',short:'h'}}});
 const {io}=deps;
 if(values.help||positionals.length===0){io.out(ownerUsage);return values.help?0:2;}
 if(positionals.length!==1||positionals[0]!=='bootstrap'){io.err('알 수 없는 명령: agentos owner '+positionals.join(' ')+'\n\n'+ownerUsage);return 2;}
 const config=await (deps.config??(async()=>{const {loadConfig}=await import('../../apps/control/src/config.ts');return loadConfig(deps.home);}))();
 const secret=(await (deps.secret??(async(value:AppConfig)=>{const {PrivateStore}=await import('../../apps/control/src/config.ts');return new PrivateStore(value.privateDir).get('bootstrap-secret');}))(config))?.trim();
 if(!secret)throw new Error(config.privateDir+'/bootstrap-secret 가 없습니다. 설정(agent-os setup)이 끝난 홈인지 확인하세요.');
 const running=await (deps.controlRunning??(async(value:AppConfig)=>{const {inspectService}=await import('../services.ts');return Boolean(await inspectService(value,'control'));}))(config);
 if(!running)throw new Error('이 홈('+config.home+')의 Control이 실행 중이 아닙니다 (agentos up). 실행 중인 AgentOS Control에만 보냅니다.');
 const send=deps.send??loopbackRequest;
 // Owner already there: nothing to do (the server would refuse with 409 anyway).
 const status=await send(config,'GET','/api/owner/status',{host:new URL(config.origin).host});
 if(status.status!==200)throw new Error('소유자 상태를 확인하지 못했습니다: '+errorMessage(status));
 if((JSON.parse(status.body) as {ownerConfigured?:boolean}).ownerConfigured){io.err('이미 소유자 계정이 있습니다. 로그인: '+config.origin+'/sign-in (잊었다면 agent-os reset-password)');return 1;}
 // Who and which password.
 let username=values.username?.trim()??'',name=values.name?.trim()??'',password='';
 if(values['password-stdin']){
  if(!username)throw new Error('--password-stdin 에는 --username 이 필요합니다');
  password=await (deps.stdinLine??firstStdinLine)();
 }else{
  if(!io.tty||!io.ask)throw new Error('터미널이 아닙니다: --username ID --password-stdin 으로 비밀번호를 표준 입력에 주세요 (docker exec 는 -it 로 실행)');
  if(!username)username=(await io.ask('아이디 (영문·숫자·_ . 3–30자): ')).trim();
  if(!name&&values.name===undefined)name=(await io.ask('이름 (비우면 아이디): ')).trim();
  const hidden=deps.hidden??hiddenInput;
  password=await hidden('비밀번호 (12–128자): ');
  if(await hidden('비밀번호 확인: ')!==password)throw new Error('비밀번호 확인이 다릅니다. 아무것도 바꾸지 않았습니다.');
 }
 if(!Username.test(username))throw new Error('아이디는 영문·숫자·밑줄(_)·마침표(.) 3–30자입니다.');
 if(password.length<12||password.length>128)throw new Error('비밀번호는 12–128자입니다.');
 if(name.length>200)throw new Error('이름은 200자까지입니다.');
 // The local-proof route: Host and Origin exactly http://127.0.0.1:<controlPort> (auth.ts), over the loopback socket.
 const local='http://127.0.0.1:'+config.controlPort;
 const result=await send(config,'POST','/api/owner/bootstrap',{host:new URL(local).host,origin:local},JSON.stringify({username,...name?{name}:{},password,secret}));
 if(result.status!==201){io.err('소유자 등록 실패: '+errorMessage(result));return 1;}
 const signIn=config.origin+'/sign-in';
 io.out(values.json?JSON.stringify({ownerConfigured:true,username,signInUrl:signIn},null,2):'소유자 계정을 만들었습니다: '+username+'\n로그인: '+signIn+' (Docker 이미지면 게시한 포트의 주소)');
 return 0;
}
