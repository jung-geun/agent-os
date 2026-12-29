import {remoteTuiPrefix} from '@agent-os/contracts/remote-tui';
import type {FastifyInstance,FastifyReply,FastifyRequest,HTTPMethods} from 'fastify';
import {requestHeaders} from './settings.ts';
import type {AuthService} from './auth.ts';
import {collaborationClosed,hasMemberCookie,memberBrowsers,memberRunMessage,withoutMemberCookie,type CollaborationAccounts} from './collaboration-accounts.ts';

// This symbol is local to Control; plugin route declarations cannot opt in accidentally (including future routes under /api/member).
const memberOptIn=Symbol('collaborationMember'),remoteTuiOptIn=Symbol('collaborationRemoteTui');
const remoteTuiBearer=new RegExp('^\\s*Bearer\\s+'+remoteTuiPrefix,'i');
declare module 'fastify' {interface FastifyContextConfig {collaborationMember?:typeof memberOptIn;remoteTui?:typeof remoteTuiOptIn}}
export const remoteTuiAccess={config:{remoteTui:remoteTuiOptIn},exposeHeadRoute:false} as const;
export const memberAccess={config:{collaborationMember:memberOptIn}} as const;
/**
 * The owner's sign-in surface, open to anyone who is signed out: the page itself and what it calls before there is a session. A left-over
 * member cookie must not lock the owner out of it; the request goes on without that cookie, as any signed-out browser's.
 */
const signInSurface:readonly RegExp[]=[
 /^GET \/(sign-in)?$/,/^GET \/api\/(setup\/status|owner\/(status|session)|shell\/session|auth\/login\/options)$/,
 /^POST \/api\/auth\/(login\/(password|token|passkey|passkey\/options|second-factor|cancel)|sign-in\/(username|email))$/,
];
export const ownerSignInSurface=(method:string,url:string)=>signInSurface.some(item=>item.test((method==='HEAD'?'GET':method)+' '+url.split('?')[0]));
export function installMemberBoundary(app:FastifyInstance,webRoot:string|undefined,opened:()=>Promise<boolean>,ownerSignedIn:(headers:Headers)=>Promise<boolean>=async()=>false){
 const staticRoot=webRoot?.replace(/\/$/,'')+'/';
 app.addHook('onRequest',async(request,reply)=>{
  const route=request.routeOptions.url,config=request.routeOptions.config as {collaborationMember?:unknown;remoteTui?:unknown;file?:unknown;rootPath?:unknown}|undefined;
  const upgrade=request.headers.upgrade!==undefined;
  if(remoteTuiBearer.test(request.headers.authorization??'')){
   if(!upgrade&&request.method==='GET'&&config?.remoteTui===remoteTuiOptIn)return;
   if(upgrade)reply.header('connection','close');
   return reply.code(403).header('cache-control','no-store').send({error:{code:'remote_tui_route_forbidden',message:'기기 토큰은 원격 TUI 읽기 전용 API에서만 쓸 수 있습니다.',retryable:false}});
  }
  if(!upgrade&&config?.collaborationMember===memberOptIn){
   if(await opened())return;
   const error=collaborationClosed();
   return reply.code(error.status).header('cache-control','no-store').send({error:{code:error.code,message:error.message,retryable:false}});
  }
  if(!hasMemberCookie(request.headers.cookie))return;
  // Only frontend build assets, not arbitrary files or a catch-all static fallback.
  if(!upgrade&&webRoot&&config?.rootPath===staticRoot&&typeof config.file==='string'&&route&&/^\/assets\/[\w.-]+$/.test(route)&&['GET','HEAD'].includes(request.method))return;
  // The owner's own session in the same browser stands on its own: every owner route still checks it. Without one only the sign-in surface opens.
  if(!upgrade&&ownerSignInSurface(request.method,request.url)||await ownerSignedIn(requestHeaders(request))){
   memberBrowsers.add(request);
   const cookie=withoutMemberCookie(request.headers.cookie);
   if(cookie)request.headers.cookie=cookie;else delete request.headers.cookie;
   return;
  }
  const messageSend=request.method==='POST'&&['/api/native-agent/sessions/:id/messages','/api/cli/sessions/:id/messages','/api/sessions/:id/runs'].includes(route??'');
  if(upgrade)reply.header('connection','close');
  // A scoped route can have its own error handler (webhooks, artifact viewer, compat APIs).
  return reply.code(403).header('cache-control','no-store').send({error:{code:messageSend?'member_execution_unavailable':'member_route_forbidden',message:messageSend?memberRunMessage:'멤버는 이 기능을 사용할 수 없습니다.',retryable:false}});
 });
}

// Every tuple is also classified as agent-denied in agent-route-policy.ts. Prefer specific paths to an auth wildcard.
export const memberAuthRoutes:readonly (readonly [HTTPMethods,string])[]=[
 ['POST','/api/member/accept'],['POST','/api/member/login/password'],['POST','/api/member/login/cancel'],
 ['POST','/api/member/login/passkey/options'],['POST','/api/member/login/second-factor'],['POST','/api/member/logout'],
 ['GET','/api/member/security'],['POST','/api/member/security/reauth'],['POST','/api/member/security/mode'],
 ['POST','/api/member/security/passkeys/challenge'],['POST','/api/member/security/passkeys'],
 ['POST','/api/member/security/passkeys/:id/confirm'],['POST','/api/member/security/passkeys/:id/rename'],['DELETE','/api/member/security/passkeys/:id'],
 ['POST','/api/member/security/totp/begin'],['POST','/api/member/security/totp/confirm'],['DELETE','/api/member/security/totp'],
 ['POST','/api/member/security/backup-codes'],['DELETE','/api/member/security/trusted-devices'],['DELETE','/api/member/security/trusted-devices/:id'],
 ['POST','/api/member/security/sessions/revoke-others'],['POST','/api/member/security/sessions/:id/revoke'],
];
export function registerCollaborationAccountRoutes(app:FastifyInstance,{auth,handler,onDisable}:{auth:AuthService & {members:CollaborationAccounts};handler:(request:FastifyRequest,reply:FastifyReply)=>Promise<unknown>;onDisable?:(id:string)=>void}){
 for(const [method,url] of memberAuthRoutes)app.route({method,url,...memberAccess,handler});
 app.get('/api/member/session',memberAccess,async(request,reply)=>{
  reply.header('cache-control','no-store');
  const {name,username,csrfToken}=await auth.members.session(requestHeaders(request));return {name,username,csrfToken};
 });
 app.get('/api/collaboration/members',async(request,reply)=>{
  await auth.ownerPrincipal(requestHeaders(request));reply.header('cache-control','no-store');return auth.members.list();
 });
 app.post('/api/collaboration/invites',async(request,reply)=>{
  await auth.requireOwnerMutation(requestHeaders(request));reply.code(201).header('cache-control','no-store');return auth.members.invite(request.body);
 });
 app.patch<{Params:{id:string}}>('/api/collaboration/members/:id',async request=>{
  await auth.requireOwnerMutation(requestHeaders(request));const result=await auth.members.enable(request.params.id,request.body);if(!result.enabled)onDisable?.(result.id);return result;
 });
}
