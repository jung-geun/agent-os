import type {AppConfig} from '../../apps/control/src/config.ts';
import type {CliCommand} from './args.ts';

/*
 * `agentos auth status|reset|token`: the local way out of a login-security lockout (lost phone, lost passkey, lost login token).
 * It works only on this Mac: it reads <home>/private/recovery-secret (0600, owner only) and sends it over a loopback socket that lsof
 * shows belongs to the verified running Control (scripts/reset-password.ts sendLocalProof) to /api/owner/recover-login, which also
 * refuses anything that is not a direct loopback connection. reset and token consume the proof (Control rotates it) and end every
 * owner session. The new login token is printed once and never logged.
 */
export interface AuthIo {out:(text:string)=>void;err:(text:string)=>void;tty:boolean;ask?:((question:string)=>Promise<string>)|undefined}
export interface AuthDeps {
 loadConfig:(home:string)=>Promise<AppConfig>;
 readProof:(config:AppConfig)=>Promise<string>;
 send:(config:AppConfig,path:'/api/owner/recover-login',payload:unknown)=>Promise<{status:number;body:string}>;
}
const labels:Record<string,string>={'password':'비밀번호','password+2fa':'비밀번호 + 2차 인증','passkey-only':'패스키만','token':'로그인 토큰','token+2fa':'로그인 토큰 + 2차 인증'};

async function defaultDeps():Promise<AuthDeps>{
 const [{loadConfig},{readRecoveryProof,sendLocalProof}]=await Promise.all([import('../../apps/control/src/config.ts'),import('../reset-password.ts')]);
 return {loadConfig,readProof:readRecoveryProof,send:(config,path,payload)=>sendLocalProof(config,path,payload,'login recovery proof')};
}

export async function authCommand(command:Extract<CliCommand,{kind:'auth'}>,home:string,io:AuthIo,given?:AuthDeps):Promise<number>{
 const deps=given??await defaultDeps();
 const config=await deps.loadConfig(home);
 const action=command.action==='reset'&&command.all?'reset-all':command.action;
 if(action!=='status'){
  if(!io.tty||!io.ask){io.err('agentos auth '+command.action+'는 이 Mac의 터미널에서 직접 실행하세요.');return 2;}
  const warning=action==='token'
   ?'새 로그인 토큰을 발급합니다. 이전 토큰은 즉시 무효가 되고 모든 로그인 세션이 끝납니다. 토큰 모드가 아니면 토큰 모드로 바뀝니다.'
   :action==='reset-all'
    ?'로그인 방식을 비밀번호로 되돌리고 OTP·패스키·백업 코드·로그인 토큰을 모두 지웁니다. 모든 로그인 세션이 끝납니다.'
    :'로그인 방식을 비밀번호로 되돌립니다 (등록된 OTP·패스키는 남지만 쓰지 않습니다). 모든 로그인 세션이 끝납니다.';
  io.out(warning);
  const answer=(await io.ask('계속하려면 RESET 을 입력하세요: ')).trim();
  if(answer!=='RESET'){io.err('취소했습니다. 바뀐 것이 없습니다.');return 1;}
 }
 const secret=(await deps.readProof(config)).trim();
 const response=await deps.send(config,'/api/owner/recover-login',{secret,action});
 let body:Record<string,unknown>={};
 try{body=JSON.parse(response.body) as Record<string,unknown>;}catch{/* not JSON */}
 if(response.status!==200){
  const message=(body.error as {message?:string}|undefined)?.message??'HTTP '+response.status;
  io.err('로그인 복구 실패: '+message);return 1;
 }
 if(command.json&&action==='status'){io.out(JSON.stringify(body,null,2));return 0;}
 const mode=String(body.mode??'?');
 if(action==='status'){
  io.out('로그인 방식: '+(labels[mode]??mode));
  io.out('OTP 앱: '+(body.totp?'등록됨':'없음')+' · 확인된 패스키 '+String(body.passkeys??0)+'개 · 남은 백업 코드 '+String(body.backupCodes??0)+'개 · 로그인 토큰 '+(body.token?'발급됨':'없음'));
  return 0;
 }
 io.out('완료: 로그인 방식이 "'+(labels[mode]??mode)+'"입니다. 모든 로그인 세션을 끝냈습니다.');
 if(typeof body.token==='string'){
  io.out('');io.out('새 로그인 토큰 (지금 한 번만 표시합니다. 비밀번호 관리자에 저장하세요):');io.out(body.token);io.out('');
  io.out('로그인: '+config.origin+'/sign-in 에 붙여 넣거나, 이 Mac 브라우저에서 '+config.origin+'/sign-in#token=<토큰> 을 여세요 (#token= 은 서버로 전송되지 않고 즉시 지워집니다).');
 }else io.out('로그인: '+config.origin+'/sign-in (비밀번호를 잊었다면 agent-os reset-password)');
 return 0;
}
