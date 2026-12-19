import {randomUUID} from 'node:crypto';
import type {ServerResponse} from 'node:http';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ShellActor,ShellCommand,ShellCommandInput,ShellStateInput} from '@agent-os/contracts/shell';
import {appendEvent,type Database} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {assertMainInvocationAdmission} from './host-invocation.ts';
import {lockScheduler} from './scheduler.ts';
import type {TrustedMainInvocation} from './host-invocation.ts';
import {HostApprovalDecision} from '@agent-os/contracts/host-approvals';
import {payloadHash} from '@agent-os/contracts/security';
import {hostPolicy,updateHostPolicy,shellScopeAllowed} from './host-approval-policy.ts';

const CommandRequest=ShellCommandInput.extend({targetId:z.uuid().optional()});

/** `close` ends the target's transport (its stream); the client then registers again on the Control that serves new connections. */
export interface ShellTarget {id:string;kind:'owner'|'screen';identity?:string;send(command:ShellCommand):void;cancel?(id:string):void;close?():void}
interface ConnectedTarget extends ShellTarget {connection:string;identity:string;focused:boolean;focusOrder:number}
export class ShellTargetRegistry {
 readonly targets=new Map<string,ConnectedTarget>();
 private focusOrder=0;
 register(target:ShellTarget):()=>void{const existing=this.targets.get(target.id),identity=target.identity??target.id;if(existing&&(existing.kind!==target.kind||existing.identity!==identity))throw new AppError('shell_target_conflict','다른 주체의 바탕화면 연결을 대신할 수 없습니다.',409);const connected={...target,id:z.uuid().parse(target.id),identity,connection:randomUUID(),focused:false,focusOrder:existing?.focusOrder??0};this.targets.set(target.id,connected);return()=>{if(this.targets.get(target.id)===connected)this.targets.delete(target.id);};}
 reportFocus(id:string,focused:boolean){const target=this.targets.get(id);if(!target)return;if(focused&&!target.focused)target.focusOrder=++this.focusOrder;target.focused=focused;}
 selected(){const all=[...this.targets.values()],owners=all.filter(t=>t.kind==='owner');return owners.sort((a,b)=>b.focusOrder-a.focusOrder)[0]??all.find(t=>t.kind==='screen');}
}
export class ShellService {
 private readonly timers=new Set<NodeJS.Timeout>();
 private readonly connections=new Map<string,Promise<void>>();
 constructor(readonly db:Database,readonly targets=new ShellTargetRegistry(),readonly ttlMs=15_000){}
 async connect(target:ShellTarget){
  const id=z.uuid().parse(target.id),identity=target.identity??id,previous=this.connections.get(id)??Promise.resolve(),done=Promise.withResolvers<void>();this.connections.set(id,done.promise);
  await previous;
  try{
   const existing=this.targets.targets.get(id);if(existing&&(existing.kind!==target.kind||existing.identity!==identity))throw new AppError('shell_target_conflict','다른 주체의 바탕화면 연결을 대신할 수 없습니다.',409);
   await this.db.tx(async sql=>{
    await sql`INSERT INTO shell_states(target_id,kind,identity,snapshot) VALUES(${id},${target.kind},${identity},${sql.json({clientId:id,focused:false,windows:[]})}) ON CONFLICT(target_id) DO NOTHING`;
    const [bound]=await sql`SELECT kind,identity FROM shell_states WHERE target_id=${id} FOR UPDATE`;
    if(!bound||bound.kind!==target.kind||bound.identity!==identity)throw new AppError('shell_target_conflict','다른 주체의 바탕화면 연결을 대신할 수 없습니다.',409);
    // Only the same principal's reconnect can expire that target's pending commands.
    await sql`UPDATE shell_commands SET state='expired',reason='target_reconnected',settled_at=now() WHERE target_id=${id} AND state='pending'`;
   });
   return this.targets.register({...target,id,identity});
  }finally{done.resolve();if(this.connections.get(id)===done.promise)this.connections.delete(id);}
 }
 async command(actor:z.infer<typeof ShellActor>,input:unknown,invocation?:TrustedMainInvocation,signal?:AbortSignal){
  signal?.throwIfAborted();
  const {targetId:expectedTarget,...value}=CommandRequest.parse(input),target=this.targets.selected();if(!target)throw new AppError('no_shell_target','연결된 AgentOS 바탕화면이 없습니다.',409);
  if(expectedTarget&&target.id!==expectedTarget)throw new AppError('stale_shell_target','소유자가 선택한 바탕화면 대상이 변경되었습니다.',409);
  const command=ShellCommand.parse({...value,id:randomUUID(),actor,targetId:target.id,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+this.ttlMs).toISOString()});
  await this.db.tx(async sql=>{await lockScheduler(sql);signal?.throwIfAborted();if(invocation)await assertMainInvocationAdmission(sql,invocation);signal?.throwIfAborted();await sql`INSERT INTO shell_commands(id,actor,target_id,target_connection,kind,args,invocation,expires_at) VALUES(${command.id},${sql.json(command.actor)},${command.targetId},${target.connection},${command.kind},${sql.json(command.args)},${invocation?sql.json({...invocation}):null},${command.expiresAt})`;await appendEvent(sql,{type:'shell.command_requested',payload:{id:command.id,actor:command.actor,targetId:command.targetId,kind:command.kind}});signal?.throwIfAborted();});
  if(this.targets.targets.get(target.id)!==target){await this.db.sql`UPDATE shell_commands SET state='expired',reason='target_disconnected',settled_at=now() WHERE id=${command.id} AND state='pending'`;return {command,state:'expired'};}
  try{await this.db.tx(async sql=>{await lockScheduler(sql);signal?.throwIfAborted();const [pending]=await sql`SELECT 1 FROM shell_commands WHERE id=${command.id} AND state='pending'`;if(!pending)throw new AppError('main_execution_cancelled','Native Main shell command was cancelled',409);if(invocation)await assertMainInvocationAdmission(sql,invocation);signal?.throwIfAborted();if(this.targets.targets.get(target.id)!==target)throw new AppError('stale_shell_target','바탕화면 연결이 명령 전달 전에 변경되었습니다.',409);target.send(command);});}catch(error){await this.db.sql`UPDATE shell_commands SET state='rejected',reason=${signal?.aborted?'ack_timeout':error instanceof AppError?error.code:'target_delivery_failed'},settled_at=now() WHERE id=${command.id} AND state='pending'`;if(error instanceof AppError)throw error;return {command,state:'rejected'};}
  const timer=setTimeout(()=>{this.timers.delete(timer);void this.db.sql`UPDATE shell_commands SET state='expired',reason='ack_timeout',settled_at=now() WHERE id=${command.id} AND state='pending'`.catch(()=>{});},this.ttlMs);timer.unref();this.timers.add(timer);
  return {command,state:'pending'};
 }
 async report(kind:'owner'|'screen',identity:string,body:unknown){
  const value=ShellStateInput.parse(body),target=this.targets.targets.get(value.clientId);if(!target||target.kind!==kind||target.identity!==identity)throw new AppError('stale_shell_target','바탕화면 연결이 만료되었습니다.',409);
  this.targets.reportFocus(target.id,value.focused);
  const {ack,...snapshot}=value;
  return this.db.tx(async sql=>{
   await sql`INSERT INTO shell_states(target_id,kind,identity,snapshot) VALUES(${target.id},${kind},${identity},${sql.json(snapshot)}) ON CONFLICT(target_id) DO UPDATE SET kind=excluded.kind,identity=excluded.identity,snapshot=excluded.snapshot,updated_at=now()`;
   if(!ack)return {accepted:true};
   await lockScheduler(sql);const [pending]=await sql`SELECT invocation,actor FROM shell_commands WHERE id=${ack.id} AND target_id=${target.id} AND target_connection=${target.connection} AND state='pending' FOR UPDATE`;
   if(pending?.invocation){try{await assertMainInvocationAdmission(sql,pending.invocation as TrustedMainInvocation);}catch(error){if(!(error instanceof AppError)||error.code!=='main_execution_cancelled')throw error;await sql`UPDATE shell_commands SET state='rejected',reason='main_execution_cancelled',settled_at=now() WHERE id=${ack.id} AND state='pending'`;await appendEvent(sql,{type:'shell.command_settled',payload:{id:ack.id,actor:pending.actor,state:'rejected',reason:'main_execution_cancelled',targetId:target.id}});return {accepted:true,settled:true,state:'rejected'};}}
   const [row]=await sql`UPDATE shell_commands SET state=CASE WHEN expires_at<=now() THEN 'expired' ELSE ${ack.status} END,reason=${ack.reason??null},settled_at=now() WHERE id=${ack.id} AND target_id=${target.id} AND target_connection=${target.connection} AND state='pending' RETURNING state,actor`;
   if(row)await appendEvent(sql,{type:'shell.command_settled',payload:{id:ack.id,actor:row.actor,state:row.state,targetId:target.id}});
   return {accepted:true,settled:Boolean(row),state:row?.state??null};
  });
 }
 async fenceSession(scope:{sessionKey:string;sessionId:string}){
  const rows=await this.db.tx(async sql=>{await lockScheduler(sql);return sql`UPDATE shell_commands SET state='rejected',reason='main_execution_cancelled',settled_at=now() WHERE state='pending' AND invocation->>'sessionKey'=${scope.sessionKey} AND invocation->>'sessionId'=${scope.sessionId} RETURNING id,target_id,target_connection,actor`;});
  for(const row of rows){const target=this.targets.targets.get(row.target_id);if(target&&target.connection===row.target_connection)target.cancel?.(row.id);await appendEvent(this.db.sql,{type:'shell.command_settled',payload:{id:row.id,actor:row.actor,state:'rejected',reason:'main_execution_cancelled',targetId:row.target_id}});}
 }
 async state(){const target=this.targets.selected();if(!target)return {targetId:null,state:null};const [row]=await this.db.sql`SELECT snapshot,updated_at FROM shell_states WHERE target_id=${target.id} AND identity=${target.identity}`;return {targetId:target.id,state:row?.snapshot??null,updatedAt:row?.updated_at??null};}
 /**
  * A draining Control generation (control-generation.ts) ends every shell stream it holds: the browsers reconnect through the router
  * to the active generation and register there, so its reports and agent shell commands find this desktop again (no 409
  * `stale_shell_target` for minutes while old runs finish). Registrations go away with the streams.
  */
 releaseTransports(){let released=0;for(const target of [...this.targets.targets.values()]){try{target.close?.();released++;}catch{/* A transport that is already gone unregisters on its own close. */}}return released;}
 close(){for(const timer of this.timers)clearTimeout(timer);this.timers.clear();this.targets.targets.clear();}
}
/** `draining`: this Control generation is being replaced (control-generation.ts); new shell streams must register on the active one. */
export function registerShellRoutes(app:FastifyInstance,{shell,auth,origin,draining}:{shell:ShellService;auth:AuthService;origin:string;draining?:()=>boolean}){
 const streams=new Set<ServerResponse>();
 async function identity(request:FastifyRequest,mutation=false){const agent=currentAgentAuthority();if(agent)return {kind:'screen' as const,id:'agent:'+agent.actor.kind+':'+agent.actor.id};const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));return {kind:'owner' as const,id:principal.id};}
 app.get('/api/shell/session',async(request,reply)=>{const agent=currentAgentAuthority();reply.header('cache-control','no-store');if(agent)return {principal:await auth.ownerPrincipal(requestHeaders(request)),csrfToken:null,agent:{actor:agent.actor,purpose:agent.purpose}};const response=await auth.handler(new Request(origin+'/api/owner/session',{headers:requestHeaders(request)}));reply.code(response.status);return response.json();});
 app.get('/api/shell/events',async(request,reply)=>{
  const who=await identity(request),{clientId}=z.object({clientId:z.uuid()}).strict().parse(request.query);
  if(currentAgentAuthority()?.purpose==='tools')throw new AppError('forbidden','Only screen principals can register a rendered desktop',403);
  // A draining generation registers nothing new: this answer closes the connection (Connection: close), and the browser's next
  // attempt goes through the router to the active generation (web-shell-link.ts reopens quietly).
  if(draining?.())throw new AppError('generation_draining','Control is switching to a new version; reconnect',503);
  let unregister=()=>{},closed=false;reply.raw.once('close',()=>{closed=true;unregister();streams.delete(reply.raw);});
  // close: end the stream and its TCP connection too. The router is layer 4, so a kept-alive connection would carry the browser's
  // automatic reconnect straight back to this (draining) generation.
  const release=()=>{if(closed)return;const socket=reply.raw.socket;reply.raw.end(()=>socket?.destroy());setTimeout(()=>{if(!closed)socket?.destroy();},1000).unref();};
  unregister=await shell.connect({id:clientId,kind:who.kind,identity:who.id,send:command=>{if(closed||reply.raw.writableLength>1024*1024)throw new Error('Shell transport unavailable');reply.raw.write('event: command\ndata: '+JSON.stringify(command)+'\n\n');},cancel:id=>{if(!closed)reply.raw.write('event: command-cancel\ndata: '+JSON.stringify({id})+'\n\n');},close:release});
  if(closed){unregister();return;}
  reply.hijack();reply.raw.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no'});streams.add(reply.raw);reply.raw.write('retry: 1000\nevent: connected\ndata: '+JSON.stringify({targetId:clientId})+'\n\n');
  const heartbeat=setInterval(()=>{if(!closed)reply.raw.write(': keepalive\n\n');},10_000);heartbeat.unref();reply.raw.once('close',()=>clearInterval(heartbeat));
 });
 app.get('/api/shell/state',async request=>{await identity(request);return shell.state();});
 app.post('/api/shell/state',async request=>{const who=await identity(request,true);if(currentAgentAuthority()?.purpose==='tools')throw new AppError('forbidden','Tools cannot acknowledge screen commands',403);return shell.report(who.kind,who.id,request.body);});
 app.post('/api/shell/commands',async request=>{const agent=currentAgentAuthority(),who=await identity(request,true);return shell.command(agent?agent.actor:{kind:'owner',id:who.id},request.body,agent?.invocation);});
 app.get('/api/host/approval-policy',async(request,reply)=>{if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Owner policy only',403);await auth.ownerPrincipal(requestHeaders(request));reply.header('cache-control','no-store');return shell.db.tx(hostPolicy);});
 app.put('/api/host/approval-policy',async request=>{if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Owner policy only',403);const owner=await auth.requireOwnerMutation(requestHeaders(request));return shell.db.tx(sql=>updateHostPolicy(sql,request.body,owner.id));});
 app.get('/api/host/approval-scopes',async(request,reply)=>{if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Owner scopes only',403);await auth.ownerPrincipal(requestHeaders(request));reply.header('cache-control','no-store');return {items:await shell.db.sql`SELECT id,actor,method,path,input_hash,expires_at AS "expiresAt",remaining FROM agent_host_scopes WHERE revoked_at IS NULL AND expires_at>now() AND remaining>0 ORDER BY created_at DESC`};});
 app.delete('/api/host/approval-scopes/:id',async request=>{if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Owner scopes only',403);const owner=await auth.requireOwnerMutation(requestHeaders(request)),{id}=z.object({id:z.uuid()}).parse(request.params);await shell.db.tx(async sql=>{await sql`UPDATE agent_host_scopes SET revoked_at=now() WHERE id=${id} AND revoked_at IS NULL`;await appendEvent(sql,{type:'agent.host_scope_revoked',payload:{id,owner:owner.id}});});return {revoked:true};});
 app.get('/api/shell/approvals',async(request,reply)=>{if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Only the owner can inspect approval requests',403);await auth.ownerPrincipal(requestHeaders(request));reply.header('cache-control','no-store');await shell.db.sql`UPDATE agent_host_approvals SET state='expired',resolved_at=now() WHERE state='pending' AND expires_at<=now()`;const policy=await shell.db.tx(hostPolicy);return {items:(await shell.db.sql`SELECT id,actor,method,path,body,state,expires_at AS "expiresAt",execution_kind AS "executionKind" FROM agent_host_approvals WHERE state='pending' ORDER BY created_at LIMIT 100`).map(row=>({...row,scopeEligible:row.executionKind==='owner-replay'&&policy.mode==='automatic'&&shellScopeAllowed(row.method,row.path,row.body)}))};});
 app.post('/api/shell/approvals/:id',async(request,reply)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Only authenticated owner buttons can approve host actions',403);
  const owner=await auth.requireOwnerMutation(requestHeaders(request)),{id}=z.object({id:z.uuid()}).parse(request.params),{decision}=HostApprovalDecision.parse(request.body);
  const approval=await shell.db.tx(async sql=>{
   const [pending]=await sql`SELECT * FROM agent_host_approvals WHERE id=${id} AND state='pending' AND expires_at>now() FOR UPDATE`;
   if(!pending)throw new AppError('stale_approval','Approval already resolved or expired',409);
   const policy=await hostPolicy(sql);
   // computer-retry and ssh-retry approve one exact authenticated agent retry; neither is ever scope-eligible or replayed with owner credentials.
   const eligible=pending.execution_kind==='owner-replay'&&policy.mode==='automatic'&&shellScopeAllowed(pending.method,pending.path,pending.body);
   if(decision==='scope'&&!eligible)throw new AppError('forbidden','Only exact sync requests support scoped automation in automatic mode; risky actions require approval every time',403);
   await sql`UPDATE agent_host_approvals SET state=${decision==='deny'?'denied':'approved'},resolved_at=now(),resolved_by=${owner.id},policy_revision=${pending.execution_kind!=='owner-replay'?policy.revision:pending.policy_revision} WHERE id=${id}`;return {actor:pending.actor,execution_kind:pending.execution_kind,method:pending.method,path:pending.path,body:pending.body,scopePolicyRevision:policy.revision};
  });
  await appendEvent(shell.db.sql,{type:'agent.host_approval_resolved',payload:{id,actor:approval.actor,owner:owner.id,decision}});
  if(decision==='deny')return {id,state:'denied'};
  if(approval.execution_kind==='computer-retry')return {id,state:'approved',execution:'awaiting_agent_retry',message:'소유자가 정확한 컴퓨터 요청의 권한을 승인했습니다. 대기 중인 Pi 도구 또는 외부 에이전트의 동일 요청이 원본 권한을 다시 검사한 뒤 실행합니다. 이 응답은 실행 성공이 아닙니다.'};
  if(approval.execution_kind==='ssh-retry')return {id,state:'approved',execution:'awaiting_agent_retry',message:'소유자가 정확한 SSH 명령 한 번을 승인했습니다. 에이전트가 같은 인자로 다시 요청하면 원본 권한과 서버 등록을 다시 검사한 뒤 한 번만 실행합니다. 이 응답은 실행 성공이 아닙니다.'};
  // Replay only this immutable captured request, with this button's owner session and CSRF proof.
  const headers:Record<string,string>={};for(const name of ['cookie','x-agent-os-csrf','host','origin'])if(typeof request.headers[name]==='string')headers[name]=request.headers[name];headers['content-type']='application/json';
  const response=await app.inject({method:approval.method,url:approval.path,headers,payload:approval.body});
  await shell.db.sql`UPDATE agent_host_approvals SET state=${response.statusCode<400?'approved':'failed'},result_status=${response.statusCode} WHERE id=${id}`;
  if(decision==='scope'&&response.statusCode<400)await shell.db.tx(async sql=>{
   const policy=await hostPolicy(sql);if(policy.mode!=='automatic'||policy.revision!==approval.scopePolicyRevision)return;
   const [scope]=await sql`INSERT INTO agent_host_scopes(actor,method,path,input_hash,approved_by) VALUES(${sql.json(approval.actor)},${approval.method},${approval.path},${payloadHash(approval.body)},${owner.id}) RETURNING id`;
   await appendEvent(sql,{type:'agent.host_scope_created',payload:{id:scope!.id,approvalId:id,actor:approval.actor,owner:owner.id,minutes:15,uses:10}});
  });
  return reply.code(response.statusCode).send({id,state:response.statusCode<400?'approved':'failed',result:response.json()});
 });
 app.addHook('preClose',async()=>{for(const stream of streams)stream.destroy();streams.clear();shell.close();});
}
