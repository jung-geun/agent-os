import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyReply} from 'fastify';
import {AppError} from '@agent-os/contracts';
import type {Database,Sql} from '@agent-os/db';
import {z} from 'zod';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {memberAccess} from './collaboration-routes.ts';
import {memberSessionLive,type CollaborationAccounts,type MemberSession} from './collaboration-accounts.ts';
import {forkReadableHistory,memberCopyLimits} from './native-branch.ts';
import {sharedText,type NativeShares} from './native-share.ts';
import {safety} from './safety-runtime.ts';

const gone=()=>new AppError('not_found','공유 대화를 찾을 수 없거나 권한이 철회되었습니다.',404);
const noStore=(reply:FastifyReply)=>reply.header('cache-control','no-store');
const params=(input:unknown)=>z.object({id:z.uuid()}).parse(input).id;
type Stream={memberId:string;sessionId:string;end:()=>void};
export class CollaborationShares {
 private streams=new Set<Stream>();
 constructor(private readonly db:Database,private readonly shares:Pick<NativeShares,'memberHistory'>,private readonly secrets:()=>readonly string[]=()=>safety.knownSecrets()){}
 private get sql(){return this.db.sql;}
 private async requireSession(sql:Sql,session:MemberSession){
  if(!await memberSessionLive(sql,session.userId,session.sessionId))throw new AppError('unauthorized','멤버로 다시 로그인하세요.',401);
 }
 private async grant(sql:Sql,session:MemberSession,id:string){
  await this.requireSession(sql,session);
  const [row]=await sql`SELECT mode,revision FROM collaboration_shares WHERE session_id=${id} AND member_id=${session.userId}`;
  if(!row)throw gone();
  return row;
 }
 async grants(id:string){
  const rows=await this.sql`SELECT member_id,mode FROM collaboration_shares WHERE session_id=${id}`;
  return {shares:rows.map(row=>({memberId:String(row.member_id),mode:String(row.mode)}))};
 }
 async set(id:string,memberId:string,input:unknown){
  const {mode}=z.object({mode:z.enum(['watch','copy'])}).strict().parse(input);
  await this.db.tx(async sql=>{
   if(!(await sql`SELECT 1 FROM native_sessions WHERE id=${id} AND parent_session_id IS NULL`).length)throw gone();
   if(!(await sql`SELECT 1 FROM collaboration_members WHERE user_id=${memberId} AND enabled`).length)throw new AppError('not_found','활성 멤버를 찾을 수 없습니다.',404);
   await sql`INSERT INTO collaboration_shares(session_id,member_id,revision,mode) VALUES(${id},${memberId},${randomUUID()},${mode}) ON CONFLICT(session_id,member_id) DO UPDATE SET revision=excluded.revision,mode=excluded.mode`;
  });
  this.disconnect(memberId,id);
  return {memberId,mode};
 }
 async revoke(id:string,memberId:string){
  await this.sql`DELETE FROM collaboration_shares WHERE session_id=${id} AND member_id=${memberId}`;
  this.disconnect(memberId,id);
  return {revoked:true};
 }
 disconnect(memberId?:string,id?:string){for(const stream of this.streams)if((!memberId||stream.memberId===memberId)&&(!id||stream.sessionId===id))stream.end();}
 async list(session:MemberSession){
  return this.db.readSnapshot(async sql=>{
   await this.requireSession(sql,session);
   const shared=await sql`SELECT s.id,s.title,g.mode FROM collaboration_shares g JOIN native_sessions s ON s.id=g.session_id WHERE g.member_id=${session.userId} AND s.parent_session_id IS NULL ORDER BY s.updated_at DESC`;
   const copies=await sql`SELECT id,title FROM collaboration_copies WHERE member_id=${session.userId} ORDER BY created_at DESC`;
   const secrets=this.secrets();
   return {shared:shared.map(row=>({id:String(row.id),title:sharedText(String(row.title),secrets),mode:String(row.mode)})),copies:copies.map(row=>({id:String(row.id),title:String(row.title)}))};
  });
 }
 async view(session:MemberSession,id:string){
  return this.db.readSnapshot(async sql=>{await this.grant(sql,session,id);return this.shares.memberHistory(sql,id);});
 }
 async copy(session:MemberSession,id:string){
  return this.db.tx(async sql=>{
   const grant=await this.grant(sql,session,id);
   if(grant.mode!=='copy')throw new AppError('forbidden','이 대화는 지켜보기만 할 수 있습니다.',403);
   const history=await this.shares.memberHistory(sql,id,{rows:memberCopyLimits.messages*2,bytes:memberCopyLimits.bytes*4});
   return forkReadableHistory(sql,session.userId,history);
  });
 }
 async readCopy(session:MemberSession,id:string){
  return this.db.readSnapshot(async sql=>{
   await this.requireSession(sql,session);
   const [row]=await sql`SELECT title,messages FROM collaboration_copies WHERE id=${id} AND member_id=${session.userId}`;
   if(!row)throw gone();return {title:row.title,messages:row.messages};
  });
 }
 async stream(session:MemberSession,id:string,reply:FastifyReply){
  const first=await this.grant(this.sql,session,id);
  if(this.streams.size>=64||[...this.streams].filter(item=>item.memberId===session.userId).length>=4)throw new AppError('rate_limited','이미 여러 공유 대화를 열고 있습니다.',429);
  const response=reply.raw;
  let closed=false,busy=false,last='',heartbeat=0;
  const write=(value:string)=>{if(!closed)response.write(value);};
  const end=()=>{
   if(closed)return;
   closed=true;clearInterval(timer);this.streams.delete(entry);
   if(!response.destroyed)response.end();
  };
  const entry:Stream={memberId:session.userId,sessionId:id,end};
  const tick=async()=>{
   if(busy||closed)return;busy=true;
   try{
    // Serializes the last authorization check and the write with revoke/disable, across Control generations.
    // This also follows persisted replies from the other generation without subscribing to any raw event payload.
    await this.db.tx(async sql=>{
     const grant=await this.grant(sql,session,id);
     if(grant.revision!==first.revision)throw gone();
     if(closed||response.writableNeedDrain)return;
     const next=JSON.stringify(await this.shares.memberHistory(sql,id));
     if(next!==last){last=next;heartbeat=Date.now();write('event: history\ndata: '+next+'\n\n');}
     else if(Date.now()-heartbeat>=15_000){heartbeat=Date.now();write(': keep-alive\n\n');}
    });
   }catch{end();}finally{busy=false;}
  };
  reply.hijack();
  response.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no','x-content-type-options':'nosniff'});
  this.streams.add(entry);
  const timer=setInterval(()=>void tick(),1500);timer.unref();
  response.once('close',end);
  void tick();
 }
}

export function registerCollaborationShareRoutes(app:FastifyInstance,{auth,shares}:{auth:AuthService & {members:CollaborationAccounts};shares:CollaborationShares}){
 app.get('/api/collaboration/shares/:id',async(request,reply)=>{
  await auth.ownerPrincipal(requestHeaders(request));noStore(reply);return shares.grants(params(request.params));
 });
 app.put<{Params:{id:string;memberId:string}}>('/api/collaboration/shares/:id/:memberId',async request=>{
  await auth.requireOwnerMutation(requestHeaders(request));return shares.set(params(request.params),z.uuid().parse(request.params.memberId),request.body);
 });
 app.delete<{Params:{id:string;memberId:string}}>('/api/collaboration/shares/:id/:memberId',async request=>{
  await auth.requireOwnerMutation(requestHeaders(request));return shares.revoke(params(request.params),z.uuid().parse(request.params.memberId));
 });
 app.get('/api/member/history',memberAccess,async(request,reply)=>{
  noStore(reply);return shares.list(await auth.members.session(requestHeaders(request)));
 });
 app.get('/api/member/shared/:id',memberAccess,async(request,reply)=>{
  noStore(reply);return shares.view(await auth.members.session(requestHeaders(request)),params(request.params));
 });
 app.get('/api/member/shared/:id/live',{...memberAccess,exposeHeadRoute:false},async(request,reply)=>shares.stream(await auth.members.session(requestHeaders(request)),params(request.params),reply));
 app.post('/api/member/shared/:id/copy',memberAccess,async(request,reply)=>{
  noStore(reply).code(201);return shares.copy(await auth.members.session(requestHeaders(request),true),params(request.params));
 });
 app.get('/api/member/copies/:id',memberAccess,async(request,reply)=>{
  noStore(reply);return shares.readCopy(await auth.members.session(requestHeaders(request)),params(request.params));
 });
}
