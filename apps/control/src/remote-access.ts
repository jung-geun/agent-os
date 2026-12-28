import {hasMemberCookie,memberBrowsers} from './collaboration-accounts.ts';
import {stat} from 'node:fs/promises';
import {basename,isAbsolute,join} from 'node:path';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {
 RemoteAccessConfig,RemoteCommandId,PublicOriginChange,RunRemoteCommand,defaultRemoteAccessConfig,
 type CloudflareTunnelStatus,type RemoteAccessStatus,type RemoteAuditEntry,type RemoteCommand,type RemoteCommandResult,type RemoteHealth,
 type RemoteServeEntry,type RemoteSession,type TailscaleStatus,
} from '@agent-os/contracts/remote-access';
import type {Database} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {
 CloudflareAccessVerifier,RemoteIdentityError,TailscalePeerVerifier,isLoopback,runCommand,serializeCookie,signedCookieValue,takeIdentityHeaders,withCookie,
 type CommandRunner,type CookieAttributes,type PeerSocket,type PeerVerdict,
} from './remote-access-identity.ts';
import {publicOriginValue,type PublicOriginStore} from './remote-access-setting.ts';

/*
 * Safe remote access to the web console (the 원격 접속 control-panel page, apps/web/src/remote-access.tsx).
 *
 * 1. Detection and guided setup: finds the Tailscale CLI (logged in? tailnet, MagicDNS name, does `tailscale serve` already map a port
 *    to Control?) and cloudflared (version, running tunnels through its local metrics servers). It shows the exact commands; only the
 *    predefined `tailscale serve` commands may be run from the console (fixed argv, no shell, owner + CSRF + confirm, audited).
 * 2. Trusted proxy identity (off by default): a request whose TCP peer is loopback and that carries
 *     - Cloudflare Access's `Cf-Access-Jwt-Assertion` (verified against the team's keys and AUD tag), or
 *     - Tailscale Serve's `Tailscale-User-Login` (host *.ts.net = this machine's MagicDNS name, not sent from this machine's own tailnet
 *       address, and the connecting process verified to be Tailscale, see remote-access-identity.ts),
 *    with an identity on the owner's allowlist, gets the normal owner session cookie (a Better Auth session, so CSRF still applies to
 *    writes and the session shows in the list below). A trusted identity that is not on the list is refused with 403. Anything else —
 *    mode off, a non-loopback peer, a failed check, a request with an Authorization header — just has the headers removed: every
 *    `tailscale-*` / `cf-access-*` header is stripped from every request before any handler runs. X-Forwarded-For never grants anything
 *    (it is only used to refuse a request that tailscaled says came from this machine itself). /api/cli/* still refuses every proxied
 *    request (cli-routes.ts); /api/hooks/in/* and bearer-token requests are never upgraded.
 * 3. The public origin (`remote.publicOrigin`, also in agentos_settings) is config.json `publicUrl`: the one origin Control signs in on and
 *    builds links from. It takes effect on restart.
 *    Outside login-security password mode (login-security.ts) the trusted identity is not signed in: the owner goes through the sign-in
 *    page and its second factor like everyone else.
 * 4. Owner sessions (remote and password) are listed with revoke; logins, refusals, setting changes, commands and revokes are audited
 *    (event log `remote_access.*` and the page's recent list).
 */

const configFile='remote-access.json',sessionsFile='remote-access-sessions.json',auditFile='remote-access-audit.json';
const auditLimit=200,sessionRecordLimit=300;
const SessionRecord=z.object({sessionId:z.string(),via:z.enum(['tailscale','cloudflare']),identity:z.string(),createdAt:z.string()});
type SessionRecord=z.infer<typeof SessionRecord>;
const AuditEntry=z.object({at:z.string(),type:z.string(),summary:z.string(),via:z.enum(['tailscale','cloudflare']).optional(),identity:z.string().nullable().optional()}).loose();

interface AuthContextLike {
 secret:string;
 sessionConfig:{expiresIn:number};
 authCookies:{sessionToken:{name:string;attributes:CookieAttributes}};
 internalAdapter:{createSession(userId:string,dontRememberMe?:boolean,override?:Record<string,unknown>):Promise<{id:string;token:string;expiresAt:Date|string}|null>};
}
export interface RemoteAccessDeps {
 db:Pick<Database,'sql'>;
 /** proxySignInAllowed (login-security.ts): outside password mode a trusted identity no longer skips the AgentOS sign-in. */
 auth:Pick<AuthService,'auth'|'proxySignInAllowed'>;
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 config:{origin:string;publicUrl?:string|undefined;controlPort:number};
 audit:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 /** Writes config.json `publicUrl` (updatePrivateConfig in main.ts). */
 writePublicOrigin:(value:string|null)=>Promise<void>;
 /** Environment the CLIs are searched in (PATH) and run with; default process.env. */
 env?:Record<string,string|undefined>;
 /** Install locations searched after PATH. */
 knownPaths?:{tailscale:string[];cloudflared:string[]};
 run?:CommandRunner;
 fetch?:(url:string,init?:RequestInit)=>Promise<Response>;
 cloudflare?:CloudflareAccessVerifier;
 peer?:{verify(socket:PeerSocket):Promise<PeerVerdict>};
 cloudflaredMetricsPorts?:number[];
 now?:()=>number;
 onError?:(error:unknown)=>void;
}

const defaultKnownPaths={
 tailscale:['/Applications/Tailscale.app/Contents/MacOS/Tailscale','/opt/homebrew/bin/tailscale','/usr/local/bin/tailscale','/usr/bin/tailscale'],
 cloudflared:['/opt/homebrew/bin/cloudflared','/usr/local/bin/cloudflared','/usr/bin/cloudflared'],
};
const TailscaleStatusJson=z.object({
 Version:z.string().optional(),BackendState:z.string().optional(),
 Self:z.object({DNSName:z.string().optional(),TailscaleIPs:z.array(z.string()).nullish(),UserID:z.number().optional()}).loose().nullish(),
 CurrentTailnet:z.object({Name:z.string().optional(),MagicDNSSuffix:z.string().optional(),MagicDNSEnabled:z.boolean().optional()}).loose().nullish(),
 User:z.record(z.string(),z.object({LoginName:z.string().optional()}).loose()).nullish(),
}).loose();
const ServeWeb=z.record(z.string(),z.object({Handlers:z.record(z.string(),z.object({Proxy:z.string().optional()}).loose()).nullish()}).loose());
const ServeConfigJson=z.object({Web:ServeWeb.nullish(),AllowFunnel:z.record(z.string(),z.boolean()).nullish()}).loose();
const ServeStatusJson=ServeConfigJson.extend({Foreground:z.record(z.string(),ServeConfigJson).nullish()});
const short=(text:string,limit=300)=>text.length>limit?text.slice(0,limit-1)+'…':text;
const quote=(value:string)=>/^[\w@%+=:,./-]+$/.test(value)?value:"'"+value.replace(/'/g,"'\\''")+"'";
const commandText=(error:unknown)=>error instanceof Error?error.message:'알 수 없는 오류';

interface Detection {tailscale:TailscaleStatus;selfIps:string[];cloudflare:CloudflareTunnelStatus;at:number}
interface TrustedIdentity {via:'tailscale'|'cloudflare';identity:string}

/** Public files index.html names; the member page asks for them too. */
const memberPageFiles=new Set(['/manifest.webmanifest','/icon.svg','/apple-touch-icon.png','/favicon.ico']);
export class RemoteAccessService implements PublicOriginStore{
 private config:RemoteAccessConfig=defaultRemoteAccessConfig;
 private detection?:Detection;
 private detecting?:Promise<Detection>;
 private writing:Promise<unknown>=Promise.resolve();
 private running=false;
 private issued=new Map<string,number[]>();
 private reuse=new Map<string,{sessionId:string;cookie:string;setCookie:string;at:number}>();
 private ignoredAt=new Map<string,number>();
 private peerVerdicts=new WeakMap<object,Promise<PeerVerdict>>();
 private readonly cloudflare:CloudflareAccessVerifier;
 private readonly peer:{verify(socket:PeerSocket):Promise<PeerVerdict>};
 constructor(private deps:RemoteAccessDeps){
  this.cloudflare=deps.cloudflare??new CloudflareAccessVerifier(deps.fetch?{fetch:deps.fetch}:{});
  this.peer=deps.peer??new TailscalePeerVerifier(deps.run?{run:deps.run}:{});
 }
 private now(){return this.deps.now?.()??Date.now();}
 private get env(){return this.deps.env??process.env;}

 /** Reads the stored settings; a missing or damaged file means everything off. */
 async load():Promise<this>{
  const text=await this.deps.store.get(configFile).catch(()=>undefined);
  try{this.config=text?RemoteAccessConfig.parse(JSON.parse(text)):defaultRemoteAccessConfig;}catch{this.config=defaultRemoteAccessConfig;}
  return this;
 }
 settings():RemoteAccessConfig{return this.config;}

 // ---- public origin (config.json publicUrl) ----
 async readPublicOrigin():Promise<string|null>{
  const text=await this.deps.store.get('config.json').catch(()=>undefined);
  try{const value=text?(JSON.parse(text) as {publicUrl?:unknown}).publicUrl:undefined;return typeof value==='string'?value:null;}catch{return null;}
 }
 async writePublicOrigin(value:string|null):Promise<void>{await this.deps.writePublicOrigin(publicOriginValue(value));}
 async publicOriginStatus():Promise<RemoteAccessStatus['publicOrigin']>{
  const stored=await this.readPublicOrigin(),env=this.env.AGENT_OS_PUBLIC_URL?.trim()||null;
  const next=env??stored,runningPublic=this.deps.config.publicUrl?new URL(this.deps.config.publicUrl).origin:null;
  return {stored,running:this.deps.config.origin,env,pendingRestart:(next?new URL(next).origin:null)!==runningPublic};
 }

 // ---- detection ----
 private async which(name:'tailscale'|'cloudflared'):Promise<{path:string;onPath:boolean}|null>{
  const dirs=(this.env.PATH??'').split(':').filter(dir=>isAbsolute(dir));
  const known=(this.deps.knownPaths??defaultKnownPaths)[name];
  for(const [path,onPath] of [...dirs.map(dir=>[join(dir,name),true] as const),...known.map(path=>[path,false] as const)]){
   try{const info=await stat(path);if(info.isFile()&&(info.mode&0o111))return {path,onPath};}catch{}
  }
  return null;
 }
 private runEnv(){return {PATH:this.env.PATH??'/usr/bin:/bin:/usr/sbin:/sbin',HOME:this.env.HOME??process.env.HOME??'/',LANG:'en_US.UTF-8'};}
 private run(file:string,args:string[],timeoutMs=8000){return (this.deps.run??runCommand)(file,args,{timeoutMs,env:this.runEnv()});}
 private matchesControl(target:string):boolean{
  try{
   const value=/^\d+$/.test(target)?'http://127.0.0.1:'+target:/^[a-z+]+:\/\//i.test(target)?target:'http://'+target;
   const url=new URL(value);
   const port=Number(url.port||(url.protocol==='https:'?443:80));
   return ['127.0.0.1','localhost','[::1]','::1'].includes(url.hostname)&&port===this.deps.config.controlPort&&['http:','https+insecure:','https:'].includes(url.protocol);
  }catch{return false;}
 }
 private async detectTailscale():Promise<{status:TailscaleStatus;selfIps:string[]}>{
  const empty:TailscaleStatus={installed:false,path:null,version:null,backendState:null,loggedIn:false,login:null,tailnet:null,magicDnsName:null,url:null,serve:null,error:null};
  const found=await this.which('tailscale');
  if(!found)return {status:empty,selfIps:[]};
  const status:TailscaleStatus={...empty,installed:true,path:found.path};
  let selfIps:string[]=[];
  const result=await this.run(found.path,['status','--json']);
  try{
   const parsed=TailscaleStatusJson.parse(JSON.parse(result.stdout));
   status.version=parsed.Version?.split('-')[0]??null;
   status.backendState=parsed.BackendState??null;
   status.loggedIn=parsed.BackendState==='Running';
   const userId=parsed.Self?.UserID;
   status.login=userId!==undefined?parsed.User?.[String(userId)]?.LoginName??null:null;
   status.tailnet=parsed.CurrentTailnet?.Name??null;
   const dns=parsed.Self?.DNSName?.replace(/\.$/,'').toLowerCase()||null;
   status.magicDnsName=dns&&dns.endsWith('.ts.net')?dns:null;
   status.url=status.magicDnsName?'https://'+status.magicDnsName:null;
   selfIps=parsed.Self?.TailscaleIPs??[];
  }catch{status.error=short((result.stderr||result.stdout||'tailscale status를 읽지 못했습니다.').trim());}
  if(status.loggedIn){
   const serve=await this.run(found.path,['serve','status','--json']);
   try{
    const parsed=ServeStatusJson.parse(JSON.parse(serve.stdout||'{}'));
    const configs=[parsed,...Object.values(parsed.Foreground??{})];
    const entries:RemoteServeEntry[]=[];
    for(const config of configs)for(const [hostPort,web] of Object.entries(config.Web??{}))for(const [path,handler] of Object.entries(web.Handlers??{}))if(handler.Proxy)
     entries.push({host:hostPort,path,target:handler.Proxy,matchesControl:this.matchesControl(handler.Proxy)&&path==='/',funnel:Boolean(config.AllowFunnel?.[hostPort])});
    status.serve={entries,mapped:entries.some(entry=>entry.matchesControl),funnel:entries.some(entry=>entry.funnel)};
   }catch{status.serve={entries:[],mapped:false,funnel:false};status.error??=short((serve.stderr||'tailscale serve status를 읽지 못했습니다.').trim());}
  }
  return {status,selfIps};
 }
 private async detectCloudflared():Promise<CloudflareTunnelStatus>{
  const status:CloudflareTunnelStatus={installed:false,path:null,version:null,tunnels:[],error:null};
  const found=await this.which('cloudflared');
  if(found){
   status.installed=true;status.path=found.path;
   const version=await this.run(found.path,['--version']);
   status.version=(version.stdout+version.stderr).match(/version\s+(\S+)/i)?.[1]??null;
   if(version.code!==0&&!status.version)status.error=short((version.stderr||'cloudflared --version 실패').trim());
  }
  // cloudflared serves /ready (and /quicktunnel for a quick tunnel) on the first free port of 127.0.0.1:20241–20245.
  const fetcher=this.deps.fetch??fetch;
  const probes=await Promise.all((this.deps.cloudflaredMetricsPorts??[20241,20242,20243,20244,20245]).map(async port=>{
   const base='http://127.0.0.1:'+port;
   try{
    const ready=await fetcher(base+'/ready',{signal:AbortSignal.timeout(800),headers:{accept:'application/json'}});
    const body=await ready.json() as {readyConnections?:unknown};
    if(!body||typeof body!=='object'||!('readyConnections' in body))return null;
    let quickTunnel:string|null=null;
    try{const quick=await (await fetcher(base+'/quicktunnel',{signal:AbortSignal.timeout(800),headers:{accept:'application/json'}})).json() as {hostname?:unknown};if(typeof quick.hostname==='string'&&/^[a-z0-9.-]+$/i.test(quick.hostname))quickTunnel=quick.hostname||null;}catch{}
    return {metrics:'127.0.0.1:'+port,ready:ready.ok,connections:typeof body.readyConnections==='number'?body.readyConnections:null,quickTunnel};
   }catch{return null;}
  }));
  status.tunnels=probes.filter(item=>item!==null);
  return status;
 }
 async detect(force=false):Promise<Detection>{
  if(!force&&this.detection&&this.now()-this.detection.at<10_000)return this.detection;
  if(this.detecting)return this.detecting;
  this.detecting=(async()=>{
   const [tailscale,cloudflare]=await Promise.all([this.detectTailscale().catch(error=>({status:{installed:false,path:null,version:null,backendState:null,loggedIn:false,login:null,tailnet:null,magicDnsName:null,url:null,serve:null,error:commandText(error)} as TailscaleStatus,selfIps:[] as string[]})),this.detectCloudflared().catch(error=>({installed:false,path:null,version:null,tunnels:[],error:commandText(error)}))]);
   this.detection={tailscale:tailscale.status,selfIps:tailscale.selfIps,cloudflare,at:this.now()};
   return this.detection;
  })();
  try{return await this.detecting;}finally{this.detecting=undefined;}
 }

 // ---- commands ----
 private argv(id:RemoteCommandId):string[]{
  if(id==='tailscale-serve')return ['serve','--bg','--https=443','http://127.0.0.1:'+this.deps.config.controlPort];
  if(id==='tailscale-serve-off')return ['serve','--https=443','off'];
  return ['serve','status'];
 }
 commands(detection:Detection,publicOrigin:string|null):RemoteCommand[]{
  const ts=detection.tailscale,program=ts.path&&!(basename(ts.path)==='tailscale'&&this.onPath(ts.path))?quote(ts.path):'tailscale';
  const notInstalled='Tailscale CLI를 찾지 못했습니다. 먼저 Tailscale을 설치하세요.',notLoggedIn='Tailscale에 로그인되어 있지 않습니다 (tailscale up).';
  const port=this.deps.config.controlPort,cfHost=publicOrigin&&!publicOrigin.endsWith('.ts.net')?new URL(publicOrigin).hostname:'agentos.example.com';
  const tailscale=(id:RemoteCommandId,title:string,description:string,needsLogin:boolean):RemoteCommand=>({id,provider:'tailscale',title,description,display:[program,...this.argv(id)].join(' '),runnable:ts.installed&&(!needsLogin||ts.loggedIn),blocked:!ts.installed?notInstalled:needsLogin&&!ts.loggedIn?notLoggedIn:null});
  const guide=(id:string,provider:'tailscale'|'cloudflare',title:string,display:string,description:string):RemoteCommand=>({id,provider,title,description,display,runnable:false,blocked:'터미널에서 직접 실행하세요 (대화형이거나 계속 실행되는 명령입니다).'});
  return [
   ...ts.installed&&!ts.loggedIn?[guide('tailscale-up','tailscale','Tailscale 로그인',program+' up','브라우저가 열리면 tailnet 계정으로 로그인합니다.')]:[],
   tailscale('tailscale-serve','tailnet에 콘솔 공개','tailnet 안의 기기에서만 https://'+(ts.magicDnsName??'<이 Mac>.<tailnet>.ts.net')+' 로 AgentOS 콘솔에 접속하게 합니다 (인터넷 공개 아님).',true),
   tailscale('tailscale-serve-off','공개 중지','443 포트의 tailscale serve 연결을 끕니다.',true),
   tailscale('tailscale-serve-status','serve 상태 보기','지금 tailscale serve가 연결한 주소를 보여 줍니다 (읽기 전용).',false),
   guide('cloudflared-login','cloudflare','Cloudflare 로그인','cloudflared tunnel login','브라우저에서 터널을 만들 도메인을 고릅니다.'),
   guide('cloudflared-create','cloudflare','터널 만들기','cloudflared tunnel create agentos','agentos라는 이름의 터널과 자격 증명 파일을 만듭니다.'),
   guide('cloudflared-route','cloudflare','도메인 연결','cloudflared tunnel route dns agentos '+cfHost,'공개 주소의 호스트 이름을 터널에 연결합니다. 먼저 Cloudflare Zero Trust에서 이 호스트에 Access 애플리케이션을 만드세요.'),
   guide('cloudflared-run','cloudflare','터널 실행','cloudflared tunnel run --url http://127.0.0.1:'+port+' agentos','터널을 실행합니다. 상시 실행은 cloudflared service install을 참고하세요.'),
  ];
 }
 private onPath(path:string){return (this.env.PATH??'').split(':').some(dir=>dir&&join(dir,basename(path))===path);}
 /** Runs one predefined command (fixed argv, no shell) for the owner; audited before and after. */
 async runPredefined(id:RemoteCommandId):Promise<RemoteCommandResult>{
  if(this.running)throw new AppError('revision_conflict','다른 명령이 실행 중입니다. 끝난 뒤 다시 시도하세요.',409);
  this.running=true;
  try{
   const detection=await this.detect(true);
   const command=this.commands(detection,await this.readPublicOrigin()).find(item=>item.id===id);
   if(!command?.runnable||!detection.tailscale.path)throw new AppError('revision_conflict',command?.blocked??'이 명령은 지금 실행할 수 없습니다.',409);
   const file=detection.tailscale.path,args=this.argv(id);
   await this.record({type:'command',summary:'실행: '+command.display});
   const result=await this.run(file,args,30_000);
   const output=short((result.stdout+(result.stderr?(result.stdout?'\n':'')+result.stderr:'')).trim(),4000);
   const done:RemoteCommandResult={id,display:command.display,exitCode:result.code,output,ok:result.code===0,at:new Date(this.now()).toISOString()};
   await this.record({type:'command',summary:(done.ok?'완료':'실패 (종료 코드 '+String(result.code)+')')+': '+command.display});
   this.detection=undefined;
   return done;
  }finally{this.running=false;}
 }

 // ---- status and health ----
 candidates(detection:Detection,origin:RemoteAccessStatus['publicOrigin']):string[]{
  const list=[origin.env,origin.stored,origin.running.startsWith('https:')?origin.running:null,detection.tailscale.serve?.mapped?detection.tailscale.url:null,...detection.cloudflare.tunnels.map(item=>item.quickTunnel?'https://'+item.quickTunnel:null)];
  return [...new Set(list.filter((item):item is string=>typeof item==='string'&&item.startsWith('https://')).map(item=>new URL(item).origin))];
 }
 /** The addresses this install answers on, by who can reach them (external-agent-access.ts). A Tailscale address opened with Funnel is public. */
 async origins():Promise<{local:string;tailnet:string|null;public:string[]}>{
  const [detection,publicOrigin]=await Promise.all([this.detect(),this.publicOriginStatus()]),serve=detection.tailscale.serve;
  const tailnet=serve?.mapped&&detection.tailscale.url?new URL(detection.tailscale.url).origin:null;
  return {local:'http://127.0.0.1:'+this.deps.config.controlPort,tailnet,public:this.candidates(detection,publicOrigin).filter(origin=>origin!==tailnet||serve?.funnel===true)};
 }
 async status(force=false):Promise<RemoteAccessStatus>{
  const [detection,publicOrigin]=await Promise.all([this.detect(force),this.publicOriginStatus()]);
  return {controlPort:this.deps.config.controlPort,localOrigin:'http://127.0.0.1:'+this.deps.config.controlPort,publicOrigin,
   tailscale:detection.tailscale,cloudflare:detection.cloudflare,config:this.config,commands:this.commands(detection,publicOrigin.env??publicOrigin.stored),
   audit:(await this.auditEntries()).slice(0,30),candidates:this.candidates(detection,publicOrigin),checkedAt:new Date(detection.at).toISOString()};
 }
 /** Asks a detected address (never an arbitrary URL) for /api/health from this machine. */
 async health(url:string):Promise<RemoteHealth>{
  const status=await this.status();
  if(!status.candidates.includes(url))throw new AppError('invalid_input','확인할 수 있는 주소는 공개 주소와 감지된 터널 주소뿐입니다.',422);
  const started=this.now(),at=new Date(started).toISOString(),fetcher=this.deps.fetch??fetch;
  try{
   const response=await fetcher(url+'/api/health',{redirect:'manual',signal:AbortSignal.timeout(6000),headers:{accept:'application/json'}});
   const latencyMs=this.now()-started;
   const location=response.headers.get('location')??'';
   if(response.status>=300&&response.status<400){
    const access=/cloudflareaccess\.com/i.test(location);
    return {url,ok:access,status:response.status,latencyMs,agentOS:false,at,detail:access?'Cloudflare Access 로그인 화면으로 보냅니다 (보호되고 있음).':'다른 주소로 보냅니다: '+short(location,120)};
   }
   let agentOS=false;try{agentOS=((await response.json()) as {service?:unknown}).service==='agent-os';}catch{}
   const ok=response.ok&&agentOS;
   return {url,ok,status:response.status,latencyMs,agentOS,at,detail:ok?'AgentOS가 응답했습니다.':response.ok?'응답했지만 AgentOS가 아닙니다.':'HTTP '+response.status+' 응답'};
  }catch(error){return {url,ok:false,status:null,latencyMs:null,agentOS:false,at,detail:'연결하지 못했습니다: '+short(commandText(error),160)};}
 }

 // ---- settings ----
 async saveConfig(input:unknown):Promise<RemoteAccessConfig>{
  const next=RemoteAccessConfig.parse(input),previous=this.config;
  await this.deps.store.set(configFile,JSON.stringify(next,null,1));
  this.config=next;this.reuse.clear();
  // Sessions issued through a way or for an identity that is no longer trusted end now.
  const records=await this.sessionRecords();
  const stale=records.filter(record=>!(record.via==='tailscale'?next.tailscale.trustIdentity:next.cloudflare.trustIdentity)||!next.allowlist.includes(record.identity));
  let ended=0;for(const record of stale)ended+=await this.deleteSession(record.sessionId);
  const describe=(config:RemoteAccessConfig)=>'Tailscale '+(config.tailscale.trustIdentity?'켬':'끔')+' · Cloudflare '+(config.cloudflare.trustIdentity?'켬':'끔')+' · 허용 '+config.allowlist.length+'명';
  await this.record({type:'settings',summary:'신뢰 프록시 설정: '+describe(previous)+' → '+describe(next)+(ended?' · 세션 '+ended+'개 종료':'')});
  return next;
 }

 // ---- sessions ----
 private async ownerUserId():Promise<string|null>{const [row]=await this.deps.db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;return typeof row?.user_id==='string'?row.user_id:null;}
 private async sessionRecords():Promise<SessionRecord[]>{
  const text=await this.deps.store.get(sessionsFile).catch(()=>undefined);
  try{return z.array(SessionRecord).parse(text?JSON.parse(text):[]);}catch{return [];}
 }
 private async writeRecords(change:(items:SessionRecord[])=>SessionRecord[]){
  const next=this.writing.then(async()=>{await this.deps.store.set(sessionsFile,JSON.stringify(change(await this.sessionRecords()).slice(-sessionRecordLimit)));});
  this.writing=next.catch(()=>undefined);await next;
 }
 private async deleteSession(id:string):Promise<number>{
  const owner=await this.ownerUserId();if(!owner)return 0;
  const rows=await this.deps.db.sql`DELETE FROM auth_session WHERE id=${id } AND user_id=${owner } RETURNING id`;
  for(const [key,entry] of this.reuse)if(entry.sessionId===id)this.reuse.delete(key);
  return rows.length;
 }
 async sessions(headers:Headers):Promise<RemoteSession[]>{
  const owner=await this.ownerUserId();if(!owner)return [];
  const current=await this.deps.auth.auth.api.getSession({headers}).then(value=>value?.session.id??null,()=>null);
  const records=new Map((await this.sessionRecords()).map(record=>[record.sessionId,record]));
  const rows=await this.deps.db.sql`SELECT id,created_at,expires_at,ip_address,user_agent FROM auth_session WHERE user_id=${owner }`;
  const now=this.now(),iso=(value:unknown)=>{const time=value instanceof Date?value.getTime():Date.parse(String(value));return Number.isFinite(time)?new Date(time).toISOString():String(value);};
  return rows.filter(row=>Date.parse(iso(row.expires_at))>now).map((row):RemoteSession=>{
   const id=String(row.id),record=records.get(id);
   return {id,via:record?.via??'password',identity:record?.identity??null,createdAt:iso(row.created_at),expiresAt:iso(row.expires_at),client:typeof row.ip_address==='string'&&row.ip_address?row.ip_address:null,userAgent:typeof row.user_agent==='string'&&row.user_agent?short(row.user_agent,200):null,current:id===current};
  }).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
 }
 async revoke(id:string):Promise<{revoked:true}>{
  const record=(await this.sessionRecords()).find(item=>item.sessionId===id);
  if(!await this.deleteSession(id))throw new AppError('not_found','이 세션은 이미 끝났거나 없습니다.',404);
  await this.record({type:'revoke',summary:'세션 종료: '+(record?record.identity+' ('+record.via+')':'비밀번호 로그인 세션')+' · '+id.slice(0,8),via:record?.via,identity:record?.identity??null});
  return {revoked:true};
 }

 // ---- audit ----
 private async auditEntries():Promise<RemoteAuditEntry[]>{
  const text=await this.deps.store.get(auditFile).catch(()=>undefined);
  try{return (z.array(AuditEntry).parse(text?JSON.parse(text):[]) as RemoteAuditEntry[]).slice(-auditLimit).reverse();}catch{return [];}
 }
 async record(entry:Omit<RemoteAuditEntry,'at'>&Record<string,unknown>):Promise<void>{
  const full={at:new Date(this.now()).toISOString(),...entry};
  await this.deps.audit('remote_access.'+entry.type,full).catch(error=>this.deps.onError?.(error));
  const {type,summary,via,identity}=full;
  const next=this.writing.then(async()=>{const items=(await this.auditEntries()).reverse();await this.deps.store.set(auditFile,JSON.stringify([...items,{at:full.at,type,summary,...via?{via}:{},...identity!==undefined?{identity}:{}}].slice(-auditLimit)));});
  this.writing=next.catch(()=>undefined);
  await next.catch(error=>this.deps.onError?.(error));
 }
 private async ignored(via:'tailscale'|'cloudflare',reason:string,identity:string|null){
  const key=via+':'+reason,last=this.ignoredAt.get(key)??0;
  if(this.now()-last<60_000)return;
  this.ignoredAt.set(key,this.now());
  await this.record({type:'ignored',summary:'신원 헤더를 믿지 않음: '+reason,via,identity});
 }

 // ---- trusted proxy identity ----
 /** Installs the request hook: strips identity headers from every request and signs in a trusted, allowlisted remote owner. */
 install(app:FastifyInstance){app.addHook('onRequest',async(request,reply)=>{await this.onRequest(request,reply);});}
 async onRequest(request:FastifyRequest,reply:FastifyReply):Promise<void>{
  const taken=takeIdentityHeaders(request.headers);
  if(!taken)return;
  const config=this.config;
  if(!config.tailscale.trustIdentity&&!config.cloudflare.trustIdentity)return;
  const path=request.url.split('?')[0]??'';
  if(path.startsWith('/api/cli/')||path.startsWith('/api/hooks/in/')||path.startsWith('/api/channels/')||path==='/mcp'||path.startsWith('/mcp/'))return;
  // Viewers of shared artifacts have accounts of their own: a proxy identity signs nobody in there, and refuses nobody.
  if(path==='/shared'||path.startsWith('/shared/'))return;
  // Members (collaboration-accounts.ts) sign in with their own account: the proxy's word never makes them the owner, nor refuses them.
  // Their page loads the same public build files; a member's browser is known by its cookie on any other path.
  if(path==='/member'||path.startsWith('/member/')||path.startsWith('/api/member/')||path.startsWith('/assets/')||memberPageFiles.has(path))return;
  if(memberBrowsers.has(request)||hasMemberCookie(request.headers.cookie))return;
  if(!isLoopback(request.raw.socket.remoteAddress))return;
  if(request.headers.authorization!==undefined)return;
  const trusted=await this.identity(request,taken,config);
  if(!trusted)return;
  if(!config.allowlist.includes(trusted.identity)){
   await this.record({type:'refused',summary:'허용 목록에 없는 '+(trusted.via==='tailscale'?'Tailscale 로그인':'Cloudflare Access 이메일')+': '+trusted.identity,via:trusted.via,identity:trusted.identity});
   throw new AppError('forbidden','"'+trusted.identity+'"은(는) 이 AgentOS의 원격 접속 허용 목록에 없습니다. 소유자가 설정 → 원격 접속에서 추가할 수 있습니다.',403);
  }
  const owner=await this.ownerUserId();
  if(!owner)return;
  const headers=requestHeaders(request);
  const existing=await this.deps.auth.auth.api.getSession({headers}).catch(()=>null);
  if(existing?.user.id===owner)return;
  // Login security: in a 2fa, passkey or token mode the trusted identity is not a substitute for the owner's factors.
  if(this.deps.auth.proxySignInAllowed&&!await this.deps.auth.proxySignInAllowed()){await this.ignored(trusted.via,'로그인 보안 모드가 2차 인증·패스키·토큰을 요구해 자동 로그인하지 않습니다 (로그인 화면을 거칩니다).',trusted.identity);return;}
  const issued=await this.issue(trusted,owner,request);
  request.headers.cookie=withCookie(request.headers.cookie,issued.name,issued.value);
  reply.header('set-cookie',issued.setCookie);
 }
 private async identity(request:FastifyRequest,taken:Record<string,string>,config:RemoteAccessConfig):Promise<TrustedIdentity|null>{
  const jwt=taken['cf-access-jwt-assertion'];
  if(config.cloudflare.trustIdentity&&jwt&&config.cloudflare.team&&config.cloudflare.audience){
   try{
    const {email}=await this.cloudflare.verify(jwt,{team:config.cloudflare.team,audience:config.cloudflare.audience});
    const claimed=taken['cf-access-authenticated-user-email']?.toLowerCase();
    if(claimed&&claimed!==email)throw new RemoteIdentityError('invalid','Cloudflare Access 이메일 헤더가 토큰과 다릅니다.');
    return {via:'cloudflare',identity:email};
   }catch(error){
    if(!(error instanceof RemoteIdentityError))throw error;
    await this.record({type:'refused',summary:'Cloudflare Access 토큰 거부: '+error.message,via:'cloudflare',identity:null});
    if(error.kind==='unavailable')throw new AppError('remote_identity_unavailable',error.message+' 잠시 뒤 다시 시도하세요.',503,true);
    throw new AppError('forbidden',error.message,403);
   }
  }
  const login=taken['tailscale-user-login']?.toLowerCase();
  if(config.tailscale.trustIdentity&&login){
   if(!/^[^\s@,;<>"]+@[^\s@,;<>"]+$/.test(login)||login.length>320){await this.ignored('tailscale','로그인 형식이 올바르지 않습니다.',null);return null;}
   const host=String(request.headers.host??'').toLowerCase().replace(/:\d+$/,'');
   if(!host.endsWith('.ts.net')){await this.ignored('tailscale','요청 주소('+short(host,80)+')가 Tailscale(…ts.net) 주소가 아닙니다.',login);return null;}
   const detection=await this.detect().catch(()=>null);
   const expected=config.tailscale.host??detection?.tailscale.magicDnsName??null;
   if(!expected||host!==expected){await this.ignored('tailscale',expected?'요청 주소('+short(host,80)+')가 이 Mac의 MagicDNS 이름('+expected+')과 다릅니다.':'이 Mac의 MagicDNS 이름을 확인하지 못했습니다 (tailscale status).',login);return null;}
   // tailscaled sets X-Forwarded-For to the tailnet address that connected. A request from this machine itself (the agent or any local
   // program going through its own tailnet name) would carry this machine's own login, so it is never trusted. Used only to refuse.
   const forwarded=String(request.headers['x-forwarded-for']??'').split(',').map(part=>part.trim()).filter(Boolean).at(-1);
   if(!forwarded){await this.ignored('tailscale','tailscale serve가 넣는 접속 주소(X-Forwarded-For)가 없습니다.',login);return null;}
   if(!detection||!detection.selfIps.length){await this.ignored('tailscale','이 Mac의 tailnet 주소를 확인하지 못했습니다.',login);return null;}
   if(detection.selfIps.includes(forwarded)){await this.ignored('tailscale','이 Mac 자신의 tailnet 주소에서 온 요청입니다 (이 Mac에서는 비밀번호로 로그인하세요).',login);return null;}
   const socket=request.raw.socket;
   let verdict=this.peerVerdicts.get(socket);
   if(!verdict){verdict=this.peer.verify({remoteAddress:socket.remoteAddress,remotePort:socket.remotePort,localPort:socket.localPort}).catch(error=>({ok:false as const,reason:'연결한 프로그램을 확인하지 못했습니다: '+commandText(error)}));this.peerVerdicts.set(socket,verdict);}
   const result=await verdict;
   if(!result.ok){await this.ignored('tailscale',result.reason,login);return null;}
   return {via:'tailscale',identity:login};
  }
  return null;
 }
 private async issue(trusted:TrustedIdentity,owner:string,request:FastifyRequest):Promise<{name:string;value:string;setCookie:string}>{
  const context=await authContext(this.deps.auth.auth);
  const name=context.authCookies.sessionToken.name,userAgent=short(String(request.headers['user-agent']??''),500);
  const key=trusted.via+'\0'+trusted.identity+'\0'+userAgent,recent=this.reuse.get(key);
  // A page load fires many requests before the browser stores the cookie: they share the session issued a moment ago.
  if(recent&&this.now()-recent.at<120_000){
   const [alive]=await this.deps.db.sql`SELECT id,expires_at FROM auth_session WHERE id=${recent.sessionId }`;
   if(alive&&Date.parse(String(alive.expires_at instanceof Date?alive.expires_at.toISOString():alive.expires_at))>this.now())return {name,value:recent.cookie,setCookie:recent.setCookie};
   this.reuse.delete(key);
  }
  const window=(this.issued.get(trusted.identity)??[]).filter(time=>this.now()-time<600_000);
  if(window.length>=20)throw new AppError('rate_limited','원격 로그인 세션을 너무 자주 만들었습니다. 잠시 뒤 다시 시도하세요.',429,true);
  window.push(this.now());this.issued.set(trusted.identity,window);
  const session=await context.internalAdapter.createSession(owner,false,{ipAddress:short(request.ip??'',100),userAgent});
  if(!session)throw new AppError('internal_error','원격 로그인 세션을 만들지 못했습니다.',500);
  const value=signedCookieValue(session.token,context.secret);
  const setCookie=serializeCookie(name,value,{...context.authCookies.sessionToken.attributes,maxAge:context.sessionConfig.expiresIn});
  this.reuse.set(key,{sessionId:session.id,cookie:value,setCookie,at:this.now()});
  await this.writeRecords(items=>[...items.filter(item=>item.sessionId!==session.id),{sessionId:session.id,via:trusted.via,identity:trusted.identity,createdAt:new Date(this.now()).toISOString()}]);
  await this.record({type:'login',summary:(trusted.via==='tailscale'?'Tailscale':'Cloudflare Access')+'로 원격 로그인: '+trusted.identity+(request.ip?' ('+short(request.ip,60)+')':''),via:trusted.via,identity:trusted.identity,sessionId:session.id.slice(0,8),client:request.ip??null,userAgent:short(userAgent,120)});
  return {name,value,setCookie};
 }
}

async function authContext(auth:AuthService['auth']):Promise<AuthContextLike>{
 const context=(auth as unknown as {$context?:Promise<AuthContextLike>}).$context;
 if(!context)throw new AppError('internal_error','인증 모듈을 사용할 수 없습니다.',500);
 return context;
}

export interface RemoteAccessRouteDeps {
 remote:RemoteAccessService;
 auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;
 /** The settings catalogue, so a public origin change is the same audited change as through agentos_settings. */
 settings?:{ownerSet(input:{key:string;value:unknown;reason:string;confirm?:boolean|undefined},via?:string):Promise<{key:string;old:unknown;new:unknown;changed:boolean;message:string}>}|undefined;
}
const Id=z.object({id:z.string().min(1).max(200)});
const CommandParams=z.object({id:RemoteCommandId});
const HealthInput=z.object({url:z.string().url().max(2048)}).strict();

/** Owner-only routes of the 원격 접속 page (every one is `deny` for agent credentials in agent-route-policy.ts). */
export function registerRemoteAccessRoutes(app:FastifyInstance,{remote,auth,settings}:RemoteAccessRouteDeps){
 const read=async(request:FastifyRequest,reply:FastifyReply)=>{reply.header('cache-control','no-store');return auth.ownerPrincipal(requestHeaders(request));};
 const write=async(request:FastifyRequest,reply:FastifyReply)=>{reply.header('cache-control','no-store');return auth.requireOwnerMutation(requestHeaders(request));};
 app.get('/api/remote-access',async(request,reply)=>{await read(request,reply);return remote.status((request.query as {refresh?:string}|undefined)?.refresh==='1');});
 app.put('/api/remote-access/settings',async(request,reply)=>{await write(request,reply);return {config:await remote.saveConfig(request.body)};});
 app.put('/api/remote-access/public-origin',async(request,reply)=>{
  await write(request,reply);
  const input=PublicOriginChange.parse(request.body??{}),value=publicOriginValue(input.publicOrigin);
  const reason='웹 콘솔 원격 접속 화면에서 소유자가 변경';
  let result:{old:unknown;new:unknown;changed:boolean;message:string};
  if(settings)result=await settings.ownerSet({key:'remote.publicOrigin',value,reason,confirm:input.confirm},'웹 콘솔');
  else{
   const old=await remote.readPublicOrigin();
   if(old!==value&&input.confirm!==true)throw new AppError('confirmation_required','공개 주소를 바꾸면 다음 재시작부터 새 주소에서만 로그인할 수 있습니다. 확인 후 다시 보내세요.',409);
   if(old!==value)await remote.writePublicOrigin(value);
   result={old,new:value,changed:old!==value,message:old!==value?'변경했습니다.':'바뀐 것이 없습니다.'};
  }
  if(result.changed)await remote.record({type:'public-origin',summary:'공개 주소: '+String(result.old??'(없음)')+' → '+String(result.new??'(없음)')});
  return {...result,publicOrigin:await remote.publicOriginStatus()};
 });
 app.post('/api/remote-access/commands/:id/run',async(request,reply)=>{
  await write(request,reply);
  const {id}=CommandParams.parse(request.params);RunRemoteCommand.parse(request.body??{});
  return remote.runPredefined(id);
 });
 app.post('/api/remote-access/health',async(request,reply)=>{
  await write(request,reply);
  const {url}=HealthInput.parse(request.body??{});
  const result=await remote.health(new URL(url).origin);
  await remote.record({type:'health',summary:'상태 확인 '+result.url+': '+result.detail});
  return result;
 });
 app.get('/api/remote-access/sessions',async(request,reply)=>{await read(request,reply);return {items:await remote.sessions(requestHeaders(request))};});
 app.post('/api/remote-access/sessions/:id/revoke',async(request,reply)=>{await write(request,reply);return remote.revoke(Id.parse(request.params).id);});
}
