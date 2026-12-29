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
import {sharedText,type NativeShares,type SharedMessage} from './native-share.ts';
import {safety} from './safety-runtime.ts';
import type {PrivateStore} from './config.ts';
import {memberCopyDailyMax,memberCopyKeyFile,memberCopyOffline,memberCopyReservation,memberCopyTextMax,memberCopyTimeout,runMemberCopyModel} from './member-copy-model.ts';

const gone=()=>new AppError('not_found','공유 대화를 찾을 수 없거나 권한이 철회되었습니다.',404);
const executionOff=()=>new AppError('member_copy_execution_off','소유자가 이 멤버의 복사본 실행을 허용하지 않았습니다.',403);
const copyTooLarge=()=>new AppError('member_copy_too_large','복사본 대화가 저장 한도에 도달했습니다.',413);
const inFlight=()=>new AppError('member_copy_busy','복사본 실행이 이미 진행 중입니다.',409);
const copyMessages=z.array(z.object({role:z.enum(['user','assistant']),text:z.string()}).strict()).max(memberCopyLimits.messages);
const dayAt=(now:number)=>new Date(now).toISOString().slice(0,10);
const noStore=(reply:FastifyReply)=>reply.header('cache-control','no-store');
const params=(input:unknown)=>z.object({id:z.uuid()}).parse(input).id;
type Stream={memberId:string;sessionId:string;end:()=>void};
export class CollaborationShares {
 private streams=new Set<Stream>();
 constructor(private readonly db:Database,private readonly shares:Pick<NativeShares,'memberHistory'>,private readonly privateStore:Pick<PrivateStore,'get'>,private readonly secrets:()=>readonly string[]=()=>safety.knownSecrets()){}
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
 private async memberCopy(sql:Sql,session:MemberSession,id:string){
  await this.requireSession(sql,session);
  const [row]=await sql`SELECT c.title,c.messages,c.continued_messages,m.copy_daily_token_cap,m.copy_run_revision
   FROM collaboration_copies c JOIN collaboration_members m ON m.user_id=c.member_id WHERE c.id=${id} AND c.member_id=${session.userId}`;
  if(!row)throw gone();
  return {title:String(row.title),seed:copyMessages.parse(row.messages),turns:copyMessages.parse(row.continued_messages),
   cap:Number(row.copy_daily_token_cap),revision:Number(row.copy_run_revision)};
 }
 async readCopy(session:MemberSession,id:string){
  return this.db.readSnapshot(async sql=>{
   const {title,seed,turns,cap}=await this.memberCopy(sql,session,id);
   return {title,messages:[...seed,...turns],executionEnabled:cap>=memberCopyReservation};
  });
 }
 async setCopyExecution(memberId:string,input:unknown){
  const {dailyTokenCap}=z.object({dailyTokenCap:z.union([z.literal(0),z.number().int().min(memberCopyReservation).max(memberCopyDailyMax)])}).strict().parse(input);
  const [row]=await this.sql`UPDATE collaboration_members SET copy_daily_token_cap=${dailyTokenCap},copy_run_revision=copy_run_revision+1
   WHERE user_id=${memberId} AND enabled RETURNING user_id`;
  if(!row)throw new AppError('not_found','활성 멤버를 찾을 수 없습니다.',404);
  return {memberId,dailyTokenCap};
 }
 async sendCopyMessage(session:MemberSession,id:string,input:unknown){
  const {text}=z.object({text:z.string().trim().min(1).max(memberCopyTextMax)}).strict().parse(input);
  const key=(await this.privateStore.get(memberCopyKeyFile).catch(()=>undefined))?.trim();
  // The snapshot has already been redacted. Never use the owner's secret registry to filter member input or model output.
  const clean=(value:string)=>sharedText(value,key?[key]:[]);
  const run=randomUUID(),memberId=session.userId;
  const reserved=await this.db.tx(async sql=>{
   const {title,seed,turns,cap,revision}=await this.memberCopy(sql,session,id);
   if(cap<memberCopyReservation)throw executionOff();
   if(!key||!/^[!-~]{8,512}$/.test(key))throw memberCopyOffline();
   const user:SharedMessage={role:'user',text:clean(text)};
   const messages=[...seed,...turns,user].map(item=>({role:item.role,text:clean(item.text)}));
   if(messages.length>=memberCopyLimits.messages||Buffer.byteLength(JSON.stringify({title,messages}))>=memberCopyLimits.bytes)throw copyTooLarge();
   const now=Date.now(),day=dayAt(now),until=now+2*memberCopyTimeout;
   if((await sql`SELECT 1 FROM collaboration_copy_usage WHERE member_id=${memberId} AND active_run IS NOT NULL AND active_until>${now}`).length)throw inFlight();
   const [usage]=await sql`SELECT tokens FROM collaboration_copy_usage WHERE member_id=${memberId} AND utc_day=${day}`;
   if(Number(usage?.tokens??0)+memberCopyReservation>cap)throw new AppError('member_copy_budget','오늘의 복사본 실행 토큰이 부족합니다.',429);
   await sql`INSERT INTO collaboration_copy_usage(member_id,utc_day,tokens,active_run,active_until)
    VALUES(${memberId},${day},${memberCopyReservation},${run},${until}) ON CONFLICT(member_id,utc_day) DO UPDATE SET
    tokens=collaboration_copy_usage.tokens+excluded.tokens,active_run=excluded.active_run,active_until=excluded.active_until`;
   return {key,messages,user,revision,day,until};
  });
  try{
   // No network I/O under the database writer lock. The committed reservation is the admission point.
   if(Date.now()+memberCopyTimeout>=reserved.until)throw inFlight();
   const result=await runMemberCopyModel(reserved.key,reserved.messages);
   return await this.db.tx(async sql=>{
    const {title,seed,turns,cap,revision}=await this.memberCopy(sql,session,id);
    if(cap<memberCopyReservation||revision!==reserved.revision)throw executionOff();
    const next:SharedMessage[]=[...turns,reserved.user,{role:'assistant',text:clean(result.text)}];
    const messages=[...seed,...next];
    if(Buffer.byteLength(JSON.stringify({title,messages}))>memberCopyLimits.bytes)throw copyTooLarge();
    const [settled]=await sql`UPDATE collaboration_copy_usage SET tokens=tokens-${memberCopyReservation-result.tokens},active_run=NULL,active_until=NULL
     WHERE member_id=${memberId} AND utc_day=${reserved.day} AND active_run=${run} AND active_until>${Date.now()} RETURNING tokens`;
    if(!settled)throw inFlight();
    await sql`UPDATE collaboration_copies SET continued_messages=${sql.json(next)} WHERE id=${id} AND member_id=${memberId}`;
    return {title,messages,executionEnabled:true};
   });
  }catch(error){
   // Ambiguous provider outcome, lost access or storage failure: release only the lease, never the reservation.
   await this.sql`UPDATE collaboration_copy_usage SET active_run=NULL,active_until=NULL
    WHERE member_id=${memberId} AND utc_day=${reserved.day} AND active_run=${run}`.catch(()=>undefined);
   throw error;
  }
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
 app.put('/api/collaboration/members/:id/copy-execution',async(request,reply)=>{
  await auth.requireOwnerMutation(requestHeaders(request));noStore(reply);return shares.setCopyExecution(params(request.params),request.body);
 });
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
 app.post('/api/member/copies/:id/messages',{...memberAccess,bodyLimit:32*1024},async(request,reply)=>{
  noStore(reply);return shares.sendCopyMessage(await auth.members.session(requestHeaders(request),true),params(request.params),request.body);
 });
 app.get('/api/member/copies/:id',memberAccess,async(request,reply)=>{
  noStore(reply);return shares.readCopy(await auth.members.session(requestHeaders(request)),params(request.params));
 });
}
