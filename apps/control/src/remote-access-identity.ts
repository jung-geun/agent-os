import {createHmac,createPublicKey,verify,type KeyObject} from 'node:crypto';
import {execFile} from 'node:child_process';
import {access,constants} from 'node:fs/promises';

/*
 * The cryptographic and process checks behind trusted-proxy identity (remote-access.ts decides when they apply):
 *  - Cloudflare Access: the `Cf-Access-Jwt-Assertion` JWT is verified (RS256 only) against the team's public keys from
 *    https://<team>.cloudflareaccess.com/cdn-cgi/access/certs (cached, refetched once for an unknown key id), with the issuer, the
 *    application's AUD tag, exp and nbf checked. A forged or replayed-after-expiry header cannot pass.
 *  - Tailscale Serve: `Tailscale-User-Login` carries no signature, so the connection itself must come from Tailscale: the TCP peer's
 *    process is looked up with lsof. Processes of other accounts (root's tailscaled / the Tailscale system extension) are invisible to
 *    this account, so a visible peer is one of this account's own processes (a script, the agent, the LAN ingress) and is accepted only
 *    when its executable carries a valid Apple-anchored signature of Tailscale Inc. (team W5364U7YZB). lsof must also see Control's own
 *    end of the connection, so a broken or sandboxed lsof fails closed instead of looking like "invisible".
 *  - The session cookie is signed exactly like Better Auth's (better-call signCookieValue: HMAC-SHA256, base64, `token.signature`).
 */

export const loopbackPeers=['127.0.0.1','::1','::ffff:127.0.0.1'];
export const isLoopback=(address:string|undefined)=>address!==undefined&&loopbackPeers.includes(address);

/** Header prefixes only a trusted local proxy may set. Every request loses them before any handler runs. */
const identityPrefixes=['tailscale-','cf-access-'];
/** Removes the identity headers from a request's header object and returns the single-valued ones (lower-case names). */
export function takeIdentityHeaders(headers:Record<string,string|string[]|undefined>):Record<string,string>|null{
 let found:Record<string,string>|null=null;
 for(const name of Object.keys(headers)){
  if(!identityPrefixes.some(prefix=>name.startsWith(prefix)))continue;
  const value=headers[name];
  delete headers[name];
  found??={};
  // A repeated header (Node joins unknown duplicates with ", ") is never one a proxy set: treat it as absent.
  if(typeof value==='string'&&!value.includes(','))found[name]=value.trim();
 }
 return found;
}

export class RemoteIdentityError extends Error{
 constructor(readonly kind:'invalid'|'unavailable',message:string){super(message);}
}

export type JwksFetch=(url:string,init:{signal:AbortSignal;headers:Record<string,string>})=>Promise<{ok:boolean;status:number;json():Promise<unknown>}>;
interface KeySet {keys:Map<string,KeyObject>;fetchedAt:number}
const base64url=(text:string)=>Buffer.from(text,'base64url');
function jsonPart(text:string):Record<string,unknown>{
 try{const value=JSON.parse(base64url(text).toString('utf8')) as unknown;if(value&&typeof value==='object'&&!Array.isArray(value))return value as Record<string,unknown>;}catch{}
 throw new RemoteIdentityError('invalid','Cloudflare Access 토큰 형식이 올바르지 않습니다.');
}

/** Verifies Cloudflare Access application tokens. */
export class CloudflareAccessVerifier{
 private sets=new Map<string,KeySet>();
 private loading=new Map<string,Promise<KeySet>>();
 constructor(private options:{fetch?:JwksFetch;now?:()=>number;ttlMs?:number;refetchMs?:number;leewaySeconds?:number}={}){}
 static certsUrl(team:string){return 'https://'+team+'.cloudflareaccess.com/cdn-cgi/access/certs';}
 static issuer(team:string){return 'https://'+team+'.cloudflareaccess.com';}
 private now(){return this.options.now?.()??Date.now();}
 private async load(team:string):Promise<KeySet>{
  const pending=this.loading.get(team);if(pending)return pending;
  const work=(async()=>{
   const fetcher=this.options.fetch??(globalThis.fetch as unknown as JwksFetch);
   let body:unknown;
   try{
    const response=await fetcher(CloudflareAccessVerifier.certsUrl(team),{signal:AbortSignal.timeout(5000),headers:{accept:'application/json'}});
    if(!response.ok)throw new Error('HTTP '+response.status);
    body=await response.json();
   }catch(error){throw new RemoteIdentityError('unavailable','Cloudflare Access 공개 키를 가져오지 못했습니다 ('+(error instanceof Error?error.message:'알 수 없는 오류')+').');}
   const keys=new Map<string,KeyObject>();
   const list=body&&typeof body==='object'&&Array.isArray((body as {keys?:unknown}).keys)?(body as {keys:unknown[]}).keys:[];
   for(const item of list){
    if(!item||typeof item!=='object')continue;
    const jwk=item as {kid?:unknown;kty?:unknown;n?:unknown;e?:unknown;alg?:unknown;use?:unknown};
    if(typeof jwk.kid!=='string'||jwk.kty!=='RSA'||typeof jwk.n!=='string'||typeof jwk.e!=='string')continue;
    if(jwk.alg!==undefined&&jwk.alg!=='RS256')continue;
    if(jwk.use!==undefined&&jwk.use!=='sig')continue;
    try{keys.set(jwk.kid,createPublicKey({key:{kty:'RSA',n:jwk.n,e:jwk.e},format:'jwk'}));}catch{}
   }
   if(!keys.size)throw new RemoteIdentityError('unavailable','Cloudflare Access 공개 키 목록이 비어 있습니다.');
   const set={keys,fetchedAt:this.now()};this.sets.set(team,set);return set;
  })();
  this.loading.set(team,work);
  try{return await work;}finally{this.loading.delete(team);}
 }
 private async key(team:string,kid:string):Promise<KeyObject>{
  const ttl=this.options.ttlMs??3600_000,refetch=this.options.refetchMs??30_000;
  let set=this.sets.get(team);
  if(!set||this.now()-set.fetchedAt>ttl)set=await this.load(team);
  let key=set.keys.get(kid);
  // A key rotation: fetch again, but at most once per `refetch` so unknown key ids cannot make us hammer the endpoint.
  if(!key&&this.now()-set.fetchedAt>refetch){set=await this.load(team);key=set.keys.get(kid);}
  if(!key)throw new RemoteIdentityError('invalid','Cloudflare Access 토큰의 서명 키를 팀 공개 키에서 찾지 못했습니다.');
  return key;
 }
 /** The verified email (lower case) of an Access token for this team and application. */
 async verify(token:string,expected:{team:string;audience:string}):Promise<{email:string;claims:Record<string,unknown>}>{
  const parts=token.split('.');
  if(parts.length!==3||parts.some(part=>!/^[A-Za-z0-9_-]+$/.test(part)))throw new RemoteIdentityError('invalid','Cloudflare Access 토큰 형식이 올바르지 않습니다.');
  const header=jsonPart(parts[0]!);
  if(header.alg!=='RS256'||typeof header.kid!=='string')throw new RemoteIdentityError('invalid','Cloudflare Access 토큰은 RS256 서명이어야 합니다.');
  const key=await this.key(expected.team,header.kid);
  if(!verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),key,base64url(parts[2]!)))throw new RemoteIdentityError('invalid','Cloudflare Access 토큰 서명이 맞지 않습니다.');
  const claims=jsonPart(parts[1]!),now=Math.floor(this.now()/1000),leeway=this.options.leewaySeconds??30;
  if(claims.iss!==CloudflareAccessVerifier.issuer(expected.team))throw new RemoteIdentityError('invalid','Cloudflare Access 토큰의 발급자(팀)가 설정과 다릅니다.');
  const audiences=Array.isArray(claims.aud)?claims.aud:[claims.aud];
  if(!audiences.includes(expected.audience))throw new RemoteIdentityError('invalid','Cloudflare Access 토큰이 이 애플리케이션(AUD 태그)용이 아닙니다.');
  if(typeof claims.exp!=='number'||claims.exp+leeway<now)throw new RemoteIdentityError('invalid','Cloudflare Access 토큰이 만료되었습니다.');
  if(typeof claims.nbf==='number'&&claims.nbf-leeway>now)throw new RemoteIdentityError('invalid','Cloudflare Access 토큰이 아직 유효하지 않습니다.');
  if(typeof claims.email!=='string'||!claims.email.includes('@'))throw new RemoteIdentityError('invalid','Cloudflare Access 토큰에 사용자 이메일이 없습니다 (서비스 토큰은 소유자로 로그인할 수 없습니다).');
  return {email:claims.email.trim().toLowerCase(),claims};
 }
}

export type CommandRunner=(file:string,args:string[],options?:{timeoutMs?:number;env?:Record<string,string>})=>Promise<{code:number|null;stdout:string;stderr:string}>;
/** Runs an executable with a fixed argument vector (no shell), a minimal environment and a time limit. */
export const runCommand:CommandRunner=(file,args,options={})=>new Promise(resolve=>{
 execFile(file,args,{timeout:options.timeoutMs??10_000,maxBuffer:1<<20,windowsHide:true,env:options.env??{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME??'/',LANG:'en_US.UTF-8'}},(error,stdout,stderr)=>{
  const code=error?(typeof (error as {code?:unknown}).code==='number'?(error as {code:number}).code:null):0;
  resolve({code,stdout:String(stdout),stderr:String(stderr)+(error&&code===null?(stderr?'\n':'')+error.message:'')});
 });
});

/** Tailscale Inc.'s Apple developer team: its signed apps, network/system extensions and tailscaled builds. */
export const tailscaleTeamId='W5364U7YZB';
export interface PeerSocket {remoteAddress?:string|undefined;remotePort?:number|undefined;localPort?:number|undefined}
export type PeerVerdict={ok:true;detail:string}|{ok:false;reason:string};
interface LsofProcess {pid:number;command:string;names:string[]}
/** Parses `lsof -F pcn` output into processes and their file names. */
export function parseLsof(text:string):LsofProcess[]{
 const list:LsofProcess[]=[];let current:LsofProcess|undefined;
 for(const line of text.split('\n')){
  if(line.startsWith('p')){current={pid:Number(line.slice(1)),command:'',names:[]};list.push(current);}
  else if(line.startsWith('c')&&current)current.command=line.slice(1);
  else if(line.startsWith('n')&&current)current.names.push(line.slice(1));
 }
 return list.filter(item=>Number.isInteger(item.pid));
}
const ports=(name:string)=>{const match=name.match(/:(\d+)->.*:(\d+)$/);return match?{local:Number(match[1]),remote:Number(match[2])}:null;};

/** Decides whether the TCP peer of a loopback connection is Tailscale (see the header comment). */
export class TailscalePeerVerifier{
 constructor(private options:{run?:CommandRunner;lsof?:string[];codesign?:string;pid?:number;platform?:NodeJS.Platform}={}){}
 private async tool(candidates:string[]){for(const path of candidates){try{await access(path,constants.X_OK);return path;}catch{}}return null;}
 async verify(socket:PeerSocket):Promise<PeerVerdict>{
  const run=this.options.run??runCommand,pid=this.options.pid??process.pid,platform=this.options.platform??process.platform;
  if(!isLoopback(socket.remoteAddress)||!socket.remotePort||!socket.localPort)return {ok:false,reason:'루프백 연결이 아닙니다.'};
  const lsof=await this.tool(this.options.lsof??['/usr/sbin/lsof','/usr/bin/lsof','/bin/lsof']);
  if(!lsof)return {ok:false,reason:'lsof가 없어 연결한 프로그램을 확인할 수 없습니다.'};
  const listed=await run(lsof,['-nP','-iTCP:'+socket.remotePort,'-sTCP:ESTABLISHED','-Fpcn'],{timeoutMs:8000});
  const processes=parseLsof(listed.stdout);
  const own=processes.some(item=>item.pid===pid&&item.names.some(name=>{const p=ports(name);return p!==null&&p.local===socket.localPort&&p.remote===socket.remotePort;}));
  if(!own)return {ok:false,reason:'연결한 프로그램을 확인하지 못했습니다 (lsof가 이 연결을 보지 못함).'};
  const peers=processes.filter(item=>item.names.some(name=>{const p=ports(name);return p!==null&&p.local===socket.remotePort&&p.remote===socket.localPort;}));
  if(!peers.length)return {ok:true,detail:'다른 계정(root)의 프로세스가 연결했습니다 (tailscaled 또는 Tailscale 시스템 확장).'};
  for(const peer of peers){
   if(peer.pid===pid)return {ok:false,reason:'AgentOS Control 자신이 보낸 요청입니다.'};
   if(platform!=='darwin')return {ok:false,reason:'이 계정의 다른 프로그램('+peer.command+')이 보낸 요청입니다.'};
   const files=await run(lsof,['-nP','-a','-p',String(peer.pid),'-d','txt','-Fn'],{timeoutMs:8000});
   const executable=parseLsof(files.stdout)[0]?.names[0];
   if(!executable?.startsWith('/'))return {ok:false,reason:'연결한 프로그램('+peer.command+')의 실행 파일을 확인하지 못했습니다.'};
   const codesign=this.options.codesign??'/usr/bin/codesign';
   const valid=await run(codesign,['--verify','--strict','-R=anchor apple generic',executable],{timeoutMs:15_000});
   const described=valid.code===0?await run(codesign,['-dv',executable],{timeoutMs:15_000}):null;
   const team=described?(described.stderr+'\n'+described.stdout).match(/^TeamIdentifier=(\S+)$/m)?.[1]:undefined;
   if(valid.code!==0||team!==tailscaleTeamId)return {ok:false,reason:'Tailscale이 아닌 프로그램('+peer.command+')이 보낸 요청입니다.'};
  }
  return {ok:true,detail:'Tailscale 서명이 확인된 프로그램이 연결했습니다.'};
 }
}

/** Better Auth's signed cookie value for a session token (better-call signCookieValue). */
export function signedCookieValue(token:string,secret:string):string{
 return encodeURIComponent(token+'.'+createHmac('sha256',secret).update(token).digest('base64'));
}
export interface CookieAttributes {maxAge?:number|undefined;path?:string|undefined;domain?:string|undefined;httpOnly?:boolean|undefined;secure?:boolean|undefined;sameSite?:string|boolean|undefined}
export function serializeCookie(name:string,value:string,attributes:CookieAttributes):string{
 const parts=[name+'='+value];
 if(attributes.maxAge!==undefined)parts.push('Max-Age='+Math.floor(attributes.maxAge));
 if(attributes.domain)parts.push('Domain='+attributes.domain);
 parts.push('Path='+(attributes.path??'/'));
 if(attributes.httpOnly)parts.push('HttpOnly');
 if(attributes.secure)parts.push('Secure');
 const sameSite=typeof attributes.sameSite==='string'?attributes.sameSite:attributes.sameSite?'strict':undefined;
 if(sameSite)parts.push('SameSite='+sameSite.charAt(0).toUpperCase()+sameSite.slice(1).toLowerCase());
 return parts.join('; ');
}
/** The cookie header with `name` set to `value` (any earlier value of that cookie is replaced). */
export function withCookie(header:string|undefined,name:string,value:string):string{
 const kept=(header??'').split(';').map(part=>part.trim()).filter(part=>part&&!part.startsWith(name+'='));
 return [...kept,name+'='+value].join('; ');
}
