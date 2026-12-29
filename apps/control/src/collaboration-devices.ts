import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {TLSSocket} from 'node:tls';
import {AppError} from '@agent-os/contracts';
import {loopbackHostname,RemoteTuiIds,RemoteTuiToken,remoteTuiHistoryPath,remoteTuiPrefix,remoteTuiProjectsPath} from '@agent-os/contracts/remote-tui';
import type {Database,Sql} from '@agent-os/db';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {memberSessionLive,type CollaborationAccounts,type MemberSession} from './collaboration-accounts.ts';
import {collaborationNoStore,type CollaborationProjects} from './collaboration-projects.ts';
import {memberAccess,remoteTuiAccess} from './collaboration-routes.ts';
import {trustedProxy} from './request-limits.ts';
import {requestHeaders} from './settings.ts';

const devicesPath='/api/member/tui-devices';
const digest=(token:string)=>createHash('sha256').update(token).digest('hex');
const unauthorized=()=>new AppError('unauthorized','유효한 원격 TUI 기기 토큰이 필요합니다.',401);

function requireTransport(request:FastifyRequest){
 const socket=request.raw.socket,peer=socket.remoteAddress??'',headers=request.headers;
 if(socket instanceof TLSSocket&&socket.encrypted)return;
 // Same ingress trust as Control: the loopback proxy must replace both forwarding headers, not relay them.
 if(peer===trustedProxy&&request.protocol==='https'&&headers['x-forwarded-proto']==='https'&&headers['x-forwarded-for'])return;
 const host=headers.host??'';
 const loopbackHost=/^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.exec(host.toLowerCase())?.[1];
 if(loopbackHost&&loopbackHostname(loopbackHost)&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer)&&
  !Object.keys(headers).some(key=>key==='forwarded'||key==='x-real-ip'||key.startsWith('x-forwarded-')))return;
 throw new AppError('forbidden','원격 TUI에는 HTTPS가 필요합니다.',403);
}

export class CollaborationDevices {
 constructor(private readonly db:Database,private readonly now=Date.now){}
 private async liveMember(sql:Sql,session:MemberSession){
  if(!await memberSessionLive(sql,session.userId,session.sessionId))throw new AppError('unauthorized','멤버로 다시 로그인하세요.',401);
  const [member]=await sql`SELECT login_epoch FROM collaboration_members WHERE user_id=${session.userId} AND enabled`;
  return Number(member!.login_epoch);
 }
 async issue(session:MemberSession,input:unknown){
  const {label}=z.object({label:z.string().trim().min(1).max(80)}).strict().parse(input);
  const token=remoteTuiPrefix+randomBytes(32).toString('base64url'),id=randomUUID();
  const now=this.now(),expiresAt=new Date(now+30*86400_000).toISOString();
  await this.db.tx(async sql=>{
   const epoch=await this.liveMember(sql,session);
   await sql`DELETE FROM collaboration_tui_devices WHERE member_id=${session.userId} AND (login_epoch<>${epoch} OR expires_at<=${new Date(now).toISOString()})`;
   const [count]=await sql`SELECT count(*) AS count FROM collaboration_tui_devices WHERE member_id=${session.userId}`;
   if(Number(count?.count)>=16)throw new AppError('rate_limited','등록된 기기가 너무 많습니다. 쓰지 않는 기기를 폐기하세요.',429);
   await sql`INSERT INTO collaboration_tui_devices(id,member_id,login_epoch,label,digest,expires_at) VALUES(${id},${session.userId},${epoch},${label},${digest(token)},${expiresAt})`;
  });
  return {id,label,expiresAt,token};
 }
 async list(session:MemberSession){
  return this.db.readSnapshot(async sql=>{
   const epoch=await this.liveMember(sql,session);
   const rows=await sql`SELECT id,label,expires_at FROM collaboration_tui_devices WHERE member_id=${session.userId} AND login_epoch=${epoch} AND expires_at>${new Date(this.now()).toISOString()} ORDER BY expires_at,id`;
   return {devices:rows.map(row=>({id:String(row.id),label:String(row.label),expiresAt:new Date(row.expires_at as string|Date).toISOString()}))};
  });
 }
 async revoke(session:MemberSession,id:string){
  await this.db.tx(async sql=>{
   await this.liveMember(sql,session);
   await sql`DELETE FROM collaboration_tui_devices WHERE id=${id} AND member_id=${session.userId}`;
  });
  return {revoked:true};
 }
 async authenticate(sql:Sql,token:string){
  const [row]=await sql`SELECT d.member_id FROM collaboration_tui_devices d JOIN collaboration_members m ON m.user_id=d.member_id
   WHERE d.digest=${digest(token)} AND m.enabled AND d.login_epoch=m.login_epoch AND d.expires_at>${new Date(this.now()).toISOString()}`;
  if(!row)throw unauthorized();
  return String(row.member_id);
 }
}

export function registerCollaborationDeviceRoutes(app:FastifyInstance,members:Pick<CollaborationAccounts,'session'>,devices:CollaborationDevices,projects:CollaborationProjects){
 const session=async(request:FastifyRequest,mutation=false)=>{requireTransport(request);return members.session(requestHeaders(request),mutation);};
 app.get(devicesPath,memberAccess,async(request,reply)=>{
  collaborationNoStore(reply);return devices.list(await session(request));
 });
 app.post(devicesPath,memberAccess,async(request,reply)=>{
  collaborationNoStore(reply);const result=await devices.issue(await session(request,true),request.body);return reply.code(201).send(result);
 });
 app.delete(devicesPath+'/:id',memberAccess,async(request,reply)=>{
  collaborationNoStore(reply);return devices.revoke(await session(request,true),z.object({id:z.uuid()}).parse(request.params).id);
 });
 const reader=(request:FastifyRequest)=>{
  requireTransport(request);
  const token=RemoteTuiToken.safeParse(/^Bearer ([^\s,]+)$/i.exec(request.headers.authorization??'')?.[1]);
  if(!token.success)throw unauthorized();
  return (sql:Sql)=>devices.authenticate(sql,token.data);
 };
 app.get(remoteTuiProjectsPath,remoteTuiAccess,async(request,reply)=>{
  collaborationNoStore(reply);return projects.list(reader(request));
 });
 app.get(remoteTuiHistoryPath,remoteTuiAccess,async(request,reply)=>{
  collaborationNoStore(reply);const read=reader(request),{projectId,sessionId}=RemoteTuiIds.parse(request.params);return projects.view(read,projectId,sessionId);
 });
}
