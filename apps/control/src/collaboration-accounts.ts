import {createHash,createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import type {Database,Sql} from '@agent-os/db';
import {z} from 'zod';
import {serializeCookie,signedCookieValue} from './remote-access-identity.ts';

export const memberCookie='agentos_member_session';
export const memberLoginPath='/api/member/login';
export const memberSecurityPath='/api/member/security';
export const memberRunMessage='멤버는 아직 메시지를 보내거나 에이전트를 실행할 수 없습니다. 개인별 실행 환경과 모델 사용 방식이 준비되면 사용할 수 있습니다.';
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const signingKey=(secret:string)=>createHmac('sha256',secret).update('agentos-member-session-v1').digest('hex');
const timestamp=(value:unknown)=>new Date(value as string|Date).toISOString();
const getCookie=(header:string|null|undefined)=>header?.split(';').map(part=>part.trim()).find(part=>part.startsWith(memberCookie+'='))?.slice(memberCookie.length+1);
export const hasMemberCookie=(header:string|undefined)=>getCookie(header)!==undefined;
/** A browser that sent a member cookie, also after the boundary took it off (collaboration-routes.ts): no proxy identity signs it in. */
export const memberBrowsers=new WeakSet<object>();
export function withoutMemberCookie(header:string|undefined):string|undefined{
 return header?.split(';').map(part=>part.trim()).filter(part=>part&&!part.startsWith(memberCookie+'=')).join('; ')||undefined;
}
export function memberSessionCookie(token:string,secret:string,secure:boolean,maxAge:number){
 return serializeCookie(memberCookie,token?signedCookieValue(token,signingKey(secret)):'',{httpOnly:true,secure,sameSite:'strict',maxAge});
}
function equal(a:string,b:string){const left=Buffer.from(a),right=Buffer.from(b);return left.length===right.length&&timingSafeEqual(left,right);}
const signedOut=()=>new AppError('unauthorized','멤버로 다시 로그인하세요.',401);
export async function collaborationOpened(sql:Sql):Promise<boolean>{
 const [row]=await sql`SELECT 1 FROM collaboration_invites UNION ALL SELECT 1 FROM collaboration_members LIMIT 1`;
 return Boolean(row);
}
export const collaborationClosed=()=>new AppError('not_found','멤버 기능을 사용할 수 없습니다.',404);
export const memberPasswordConcurrency=2;
/** Keep capacity for owner and other host work. Reject overload rather than queue requests or hold DB locks. */
export function memberPasswordLimiter(){
 let active=0;
 return async <T>(work:()=>Promise<T>):Promise<T>=>{
  if(active>=memberPasswordConcurrency)throw new AppError('rate_limited','잠시 후 다시 시도하세요.',429);
  active++;
  try{return await work();}finally{active--;}
 };
}
export interface MemberSession {userId:string;sessionId:string;name:string;username:string;csrfToken:string}
export async function memberSessionLive(sql:Sql,userId:string,sessionId:string){
 const [row]=await sql`SELECT s.expires_at FROM auth_session s JOIN collaboration_members m ON m.user_id=s.user_id WHERE s.id=${sessionId} AND s.user_id=${userId} AND m.enabled`;
 return Boolean(row&&new Date(row.expires_at as string|Date).getTime()>Date.now());
}
const name=z.string().trim().min(1).max(100);
const acceptInput=z.object({invite:z.string().regex(/^[\w-]{43}$/),username:z.string().min(3).max(30).regex(/^[a-zA-Z0-9_.]+$/),email:z.email().max(320),password:z.string().min(12).max(128)}).strict();
export class CollaborationAccounts {
 constructor(private readonly db:Database,private readonly config:{origin:string;authSecret:string},private readonly hashPassword:(value:string)=>Promise<string>,private readonly now=Date.now){}
 async session(headers:Headers,mutation=false):Promise<MemberSession>{
  const value=getCookie(headers.get('cookie'));
  if(!value||value.length>512)throw signedOut();
  const token=value.split('.')[0]!;
  if(!equal(value,signedCookieValue(token,signingKey(this.config.authSecret))))throw signedOut();
  const [row]=await this.db.sql`SELECT s.id,s.user_id,s.expires_at,u.name,u.username FROM auth_session s JOIN collaboration_members m ON m.user_id=s.user_id JOIN auth_user u ON u.id=s.user_id WHERE s.token=${token} AND m.enabled`;
  if(!row||Date.parse(timestamp(row.expires_at))<=Date.now())throw signedOut();
  const csrfToken=createHmac('sha256',this.config.authSecret).update('member-csrf:'+row.id).digest('base64url');
  if(mutation){this.sameOrigin(headers);if(!equal(headers.get('x-agent-os-csrf')??'',csrfToken))throw new AppError('forbidden','멤버 요청 확인 값이 필요합니다.',403);}
  return {sessionId:String(row.id),userId:String(row.user_id),name:String(row.name),username:String(row.username),csrfToken};
 }
 sameOrigin(headers:Headers){if(headers.get('origin')!==this.config.origin||headers.get('sec-fetch-site')==='cross-site')throw new AppError('forbidden','같은 주소에서 보낸 요청만 받습니다.',403);}
 async signOut(headers:Headers){
  this.sameOrigin(headers);const session=await this.session(headers,true).catch(error=>{if(error instanceof AppError&&error.status===401)return null;throw error;});
  if(session)await this.db.sql`DELETE FROM auth_session WHERE id=${session.sessionId} AND user_id=${session.userId}`;
  return memberSessionCookie('',this.config.authSecret,this.config.origin.startsWith('https:'),0);
 }
 async list(){
  const rows=await this.db.sql`SELECT u.id,u.name,u.username,u.email,m.enabled,m.copy_daily_token_cap FROM collaboration_members m JOIN auth_user u ON u.id=m.user_id ORDER BY m.created_at,u.id`;
  return {members:rows.map(row=>({id:String(row.id),name:String(row.name),username:String(row.username),email:String(row.email),enabled:Boolean(row.enabled),copyDailyTokenCap:Number(row.copy_daily_token_cap)}))};
 }
 async invite(input:unknown){
  const parsed=z.object({name,hours:z.number().int().min(1).max(168).default(24)}).strict().parse(input);
  const token=randomBytes(32).toString('base64url'),expiresAt=new Date(this.now()+parsed.hours*3600_000).toISOString();
  await this.db.sql`INSERT INTO collaboration_invites(digest,name,expires_at) VALUES(${digest(token)},${parsed.name},${expiresAt})`;
  return {path:'/member#invite='+token,expiresAt};
 }
 async accept(input:unknown){
  const {invite,username,email,password}=acceptInput.parse(input),key=digest(invite);
  const gone=()=>new AppError('not_found','초대가 만료되었거나 이미 사용되었습니다.',404);
  const available=await this.db.sql`SELECT 1 FROM collaboration_invites WHERE digest=${key} AND used_at IS NULL AND expires_at>${new Date(this.now()).toISOString()}`;
  if(!available.length)throw gone();
  const hash=await this.hashPassword(password),userId=randomUUID();
  await this.db.tx(async sql=>{
   const at=new Date(this.now()).toISOString();
   const [invitation]=await sql`UPDATE collaboration_invites SET used_at=${at} WHERE digest=${key} AND used_at IS NULL AND expires_at>${at} RETURNING name`;
   if(!invitation)throw gone();
   const user=username.toLowerCase(),address=email.toLowerCase();
   if((await sql`SELECT 1 FROM auth_user WHERE lower(email)=${address} OR username=${user}`).length)throw new AppError('identity_taken','이미 쓰는 아이디 또는 이메일입니다.',409);
   await sql`INSERT INTO auth_user(id,name,email,username,display_username) VALUES(${userId},${invitation.name},${address},${user},${username})`;
   await sql`INSERT INTO auth_account(id,account_id,provider_id,user_id,password) VALUES(${randomUUID()},${userId},'credential',${userId},${hash})`;
   await sql`INSERT INTO collaboration_members(user_id) VALUES(${userId})`;
  });
  return {accepted:true};
 }
 async enable(id:string,input:unknown){
  const {enabled}=z.object({enabled:z.boolean()}).strict().parse(input);
  return this.db.tx(async sql=>{
   const set=await sql`UPDATE collaboration_members SET enabled=${enabled},copy_daily_token_cap=CASE WHEN ${enabled} THEN copy_daily_token_cap ELSE 0 END,login_epoch=login_epoch+CASE WHEN NOT ${enabled} THEN 1 ELSE 0 END WHERE user_id=${id} RETURNING user_id`;
   if(!set.length)throw new AppError('not_found','멤버를 찾을 수 없습니다.',404);
   if(!enabled){
    await sql`DELETE FROM auth_session WHERE user_id=${id}`;
    await sql`DELETE FROM auth_trusted_devices WHERE user_id=${id}`;
   }
   return {id,enabled};
  });
 }
}
