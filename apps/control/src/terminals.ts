import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import WebSocket, { type RawData } from 'ws';
import { z } from 'zod';
import { AppError, TerminalCreate, type Principal } from '@agent-os/contracts';
import type { SandboxRef, SandboxRuntime, TerminalTransport } from '@agent-os/contracts/runtime';
import { appendEvent, currentAgentPrincipal, type Database } from '@agent-os/db';
import type { AuthService } from './auth.ts';
import { commandCancel, commandLaunch, commandPrepare, commandResult, killPaneTree, terminalInit, terminalName, terminalToolSchemas, tmuxArgs, transcriptPipe, transcriptRead, type TerminalToolName } from '../../../packages/runner/src/terminal-tools.ts';

export interface TerminalRecord {id:string;agent_id:string;sandbox_id:string;generation:number;owner_run_id:string|null;created_by:string;tmux_session:string;cols:number;rows:number;state:'opening'|'open'|'closed'|'lost'|'error';created_at:Date;closed_at:Date|null}
export interface TerminalOptions {getSandboxRef(agentId:string):Promise<SandboxRef>;authorizeAgent?:(principal:Principal,agentId:string,action:string)=>Promise<void>}
interface CommandResult {pending?:boolean;lost?:boolean;exit_code:number|null;signal?:string;error?:string;timed_out:boolean;cancelled:boolean;output_truncated:boolean;quiescent:boolean;output:string}
const dimensions=z.object({cols:z.number().int().min(10).max(500),rows:z.number().int().min(2).max(200)}).strict();
const inputFrame=z.discriminatedUnion('type',[z.object({type:z.literal('resize'),...dimensions.shape}).strict(),z.object({type:z.literal('detach')}).strict()]);
const headersOf=(request:FastifyRequest)=>{const headers=new Headers();for(const [name,value] of Object.entries(request.headers))if(value!==undefined)headers.set(name,Array.isArray(value)?value.join(','):value);return headers;};
const record=(value:unknown)=>value as TerminalRecord;

export class TerminalService {
 private readonly attachments=new Map<string,Set<TerminalTransport>>();
 private readonly locks=new Map<string,Promise<void>>();
 constructor(readonly db:Database,readonly runtime:SandboxRuntime,readonly options:TerminalOptions){}
 private async locked<T>(key:string,fn:()=>Promise<T>):Promise<T>{const previous=this.locks.get(key)??Promise.resolve();const gate=Promise.withResolvers<void>();const next=previous.then(()=>gate.promise);this.locks.set(key,next);await previous;try{return await fn();}finally{gate.resolve();if(this.locks.get(key)===next)this.locks.delete(key);}}
 private async authorize(principal:Principal,agentId:string,action:string):Promise<Principal>{
  z.uuid().parse(agentId);const [agent]=await this.db.sql`SELECT id,lifecycle FROM agents WHERE id=${agentId}`;if(!agent)throw new AppError('not_found','Agent does not exist',404);
  if(principal.kind==='owner'){const [owner]=await this.db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;if(principal.id!=='owner:'+owner?.user_id)throw new AppError('forbidden','Owner identity does not match',403);}
  else if(principal.kind==='agent'&&principal.agentId===agentId&&principal.runId&&principal.leaseEpoch!==undefined){principal=await currentAgentPrincipal(this.db.sql,agentId,principal.runId,principal.leaseEpoch);if(!principal.permissions.includes(action))throw new AppError('forbidden','Terminal permission was not granted',403);}
  else throw new AppError('forbidden','Only the owner or the active owning agent can access terminals',403);
  await this.options.authorizeAgent?.(principal,agentId,action);return principal;
 }
 private async ref(agentId:string):Promise<{ref:SandboxRef;sandboxId:string}>{const ref=await this.options.getSandboxRef(agentId);const [row]=await this.db.sql`SELECT s.id FROM sandboxes s JOIN agents a ON a.sandbox_id=s.id AND a.id=s.agent_id WHERE a.id=${agentId} AND s.upstream_id=${ref.id} AND s.generation=${ref.generation}`;if(ref.agentId!==agentId||!row)throw new AppError('runtime_identity_mismatch','Terminal sandbox is not the agent’s current sandbox',409);const status=await this.runtime.inspect(ref);if(status.state!=='running'){if(['stopped','deleted'].includes(status.state))await this.markSandboxLost(agentId);throw new AppError('runtime_unavailable','Sandbox is not running',503);}return {ref,sandboxId:row.id};}
 private async exec(ref:SandboxRef,argv:string[],maxBytes=1048576,signal?:AbortSignal):Promise<{code:number;output:string;truncated:boolean}>{const chunks:Buffer[]=[];let bytes=0,truncated=false,code:number|undefined;for await(const event of this.runtime.exec(ref,argv,signal)){if('type'in event){code=event.exitCode;continue;}const remaining=maxBytes-bytes;if(event.data.length>remaining)truncated=true;if(remaining>0){const part=event.data.subarray(0,remaining);chunks.push(part);bytes+=part.length;}}if(code===undefined)throw new AppError('operation_uncertain','Sandbox command exit was not confirmed',503);return {code,output:Buffer.concat(chunks).toString('utf8'),truncated};}
 private async required(ref:SandboxRef,argv:string[],maxBytes=1048576){const result=await this.exec(ref,argv,maxBytes);if(result.code!==0)throw new AppError('runtime_unavailable','Linux terminal command failed',503,false,{exitCode:result.code});return result;}
 private async audit(principal:Principal,terminal:TerminalRecord,action:string,payload:Record<string,unknown>={}){await this.db.tx(async sql=>{const seq=await appendEvent(sql,{agentId:terminal.agent_id,runId:terminal.owner_run_id??undefined,type:'terminal.'+action,payload:{terminalId:terminal.id,...payload}});await sql`INSERT INTO audit_log(principal_id,action,resource_type,resource_id,run_id,event_seq,payload) VALUES(${principal.id},${'terminal.'+action},'terminal',${terminal.id},${terminal.owner_run_id},${seq},${sql.json(z.json().parse(payload))})`;});}
 async authorizeTerminal(principal:Principal,id:string,action='terminal:use'):Promise<TerminalRecord>{z.uuid().parse(id);const [row]=await this.db.sql`SELECT * FROM terminals WHERE id=${id}`;if(!row)throw new AppError('not_found','Terminal does not exist',404);const value=record(row);await this.authorize(principal,value.agent_id,action);if(principal.kind==='agent'&&value.owner_run_id!==principal.runId)throw new AppError('forbidden','Agent tools cannot control an owner terminal or another run’s terminal',403);return value;}
 private async live(terminal:TerminalRecord){if(terminal.state!=='open')throw new AppError('terminal_'+terminal.state,terminal.state==='lost'?'Terminal processes were lost; create a new terminal':'Terminal is not open',409);const current=await this.ref(terminal.agent_id);if(current.sandboxId!==terminal.sandbox_id||current.ref.generation!==terminal.generation){await this.lose(terminal);throw new AppError('terminal_lost','Sandbox generation changed; create a new terminal',409);}const exists=await this.exec(current.ref,tmuxArgs('has-session','-t',terminal.tmux_session));if(exists.code!==0){await this.lose(terminal);throw new AppError('terminal_lost','The tmux session no longer exists',409);}return current.ref;}
 private detach(id:string){for(const transport of this.attachments.get(id)??[])transport.cancel();this.attachments.delete(id);}
 private async lose(terminal:TerminalRecord){await this.db.sql`UPDATE terminals SET state='lost',closed_at=now() WHERE id=${terminal.id} AND state IN ('opening','open')`;this.detach(terminal.id);await this.db.tx(sql=>appendEvent(sql,{agentId:terminal.agent_id,runId:terminal.owner_run_id??undefined,type:'terminal.lost',payload:{terminalId:terminal.id,generation:terminal.generation}}));}
 async markSandboxLost(agentId:string):Promise<void>{const rows=await this.db.sql`SELECT * FROM terminals WHERE agent_id=${agentId} AND state IN ('opening','open')`;for(const row of rows)await this.lose(record(row));await this.db.sql`UPDATE terminal_commands SET state='interrupted',completed_at=now() WHERE state='running' AND terminal_id IN (SELECT id FROM terminals WHERE agent_id=${agentId} AND state='lost')`;}
 async list(principal:Principal,agentId:string){await this.authorize(principal,agentId,'terminal:use');const rows=principal.kind==='owner'?await this.db.sql`SELECT * FROM terminals WHERE agent_id=${agentId} ORDER BY created_at DESC LIMIT 100`:await this.db.sql`SELECT * FROM terminals WHERE agent_id=${agentId} AND owner_run_id=${principal.runId!} ORDER BY created_at DESC LIMIT 100`;for(const row of rows)if(row.state==='open'){try{await this.live(record(row));}catch(error){if(!(error instanceof AppError)||!['terminal_lost','runtime_unavailable'].includes(error.code))throw error;}}const ids=rows.map(row=>String(row.id));return {terminals:ids.length?await this.db.sql`SELECT * FROM terminals WHERE id IN ${this.db.sql(ids)} ORDER BY created_at DESC`:[]};}
 async create(principal:Principal,agentId:string,input:unknown={}):Promise<TerminalRecord>{
  const value=TerminalCreate.parse(input);
  if(value.ownerRunId!==undefined)throw new AppError('invalid_input','Run ownership is derived from authentication, not input');
  return this.locked(agentId,async()=>{
   principal=await this.authorize(principal,agentId,'terminal:use');
   const {ref,sandboxId}=await this.ref(agentId),id=randomUUID(),name=terminalName(id);
   const [row]=await this.db.sql`INSERT INTO terminals(id,agent_id,sandbox_id,generation,owner_run_id,created_by,tmux_session,cols,rows) VALUES(${id},${agentId},${sandboxId},${ref.generation},${principal.kind==='agent'?principal.runId!:null},${principal.id},${name},${value.cols},${value.rows}) RETURNING *`;
   const terminal=record(row);
   try{
    await this.required(ref,terminalInit);
    await this.required(ref,tmuxArgs('new-session','-d','-s',name,'-x',String(value.cols),'-y',String(value.rows),'-c','/sandbox/work','env HISTFILE=/dev/null /bin/bash --noprofile --norc'));
    await this.required(ref,tmuxArgs('set-option','-s','set-clipboard','off'));
    await this.required(ref,tmuxArgs('set-option','-t',name,'history-limit','32768'));
    await this.required(ref,tmuxArgs('pipe-pane','-t',name,transcriptPipe(id)));
    await this.db.sql`UPDATE terminals SET state='open' WHERE id=${id}`;
    terminal.state='open';
    await this.audit(principal,terminal,'created',{cols:value.cols,rows:value.rows,executionLocation:'linux-sandbox'});
    return terminal;
   }catch(error){
    await this.stopTerminal(terminal,ref);
    await this.db.sql`UPDATE terminals SET state='error',closed_at=now() WHERE id=${id}`;
    throw error;
   }
  });
 }
 async attach(principal:Principal,id:string):Promise<{terminal:TerminalRecord;transport:TerminalTransport;detach:()=>Promise<void>}>{
  const terminal=await this.authorizeTerminal(principal,id),ref=await this.live(terminal);
  const transport=await this.runtime.openTerminal(ref,tmuxArgs('attach-session','-t',terminal.tmux_session));
  void transport.done.catch(()=>{});
  transport.resize(terminal.cols,terminal.rows);
  const set=this.attachments.get(id)??new Set<TerminalTransport>();set.add(transport);this.attachments.set(id,set);
  try{await this.audit(principal,terminal,'attached');}catch(error){set.delete(transport);transport.cancel();throw error;}
  let detached=false;
  return {terminal,transport,detach:async()=>{if(detached)return;detached=true;set.delete(transport);if(!set.size)this.attachments.delete(id);transport.cancel();await this.audit(principal,terminal,'detached');}};
 }
 async resize(principal:Principal,id:string,cols:number,rows:number){dimensions.parse({cols,rows});const terminal=await this.authorizeTerminal(principal,id);const ref=await this.live(terminal);await this.required(ref,tmuxArgs('resize-window','-t',terminal.tmux_session,'-x',String(cols),'-y',String(rows)));for(const transport of this.attachments.get(id)??[])transport.resize(cols,rows);await this.db.sql`UPDATE terminals SET cols=${cols},rows=${rows} WHERE id=${id}`;return {cols,rows};}
 private async stopTerminal(terminal:TerminalRecord,ref:SandboxRef){
  const commands=await this.db.sql`SELECT id FROM terminal_commands WHERE terminal_id=${terminal.id} AND state IN ('running','interrupted')`;
  for(const command of commands){
   const stopped=await this.exec(ref,commandCancel(String(command.id)));
   if(stopped.code!==0)throw new AppError('operation_uncertain','Command process group termination is unconfirmed',503);
  }
  const panes=await this.exec(ref,tmuxArgs('list-panes','-t',terminal.tmux_session,'-F','#{pane_pid}:#{pane_dead}'));
  if(panes.code===0)for(const value of panes.output.trim().split(/\s+/).filter(Boolean)){
   const [pid,dead]=value.split(':');if(dead==='1')continue;
   const result=await this.exec(ref,killPaneTree(Number(pid)));
   if(result.code!==0)throw new AppError('operation_uncertain','Terminal descendants are still running',503);
  }
  const exists=await this.exec(ref,tmuxArgs('has-session','-t',terminal.tmux_session));
  if(exists.code===0)await this.required(ref,tmuxArgs('kill-session','-t',terminal.tmux_session));
  const gone=await this.exec(ref,tmuxArgs('has-session','-t',terminal.tmux_session));
  if(gone.code===0)throw new AppError('operation_uncertain','Terminal termination was not confirmed',503);
  this.detach(terminal.id);
 }
 async close(principal:Principal,id:string){const terminal=await this.authorizeTerminal(principal,id);return this.locked(terminal.agent_id,async()=>{if(['closed','lost'].includes(terminal.state))return {state:terminal.state};const ref=await this.live(terminal);await this.stopTerminal(terminal,ref);await this.db.sql`UPDATE terminals SET state='closed',closed_at=now() WHERE id=${id}`;await this.db.sql`UPDATE terminal_commands SET state='cancelled',completed_at=now() WHERE terminal_id=${id} AND state='running'`;await this.audit(principal,terminal,'closed');return {state:'closed'};});}
 async cancelRun(runId:string):Promise<void>{z.uuid().parse(runId);const rows=await this.db.sql`SELECT * FROM terminals WHERE owner_run_id=${runId} AND state IN ('open','opening')`;for(const row of rows){const terminal=record(row);await this.locked(terminal.agent_id,async()=>{const {ref}=await this.ref(terminal.agent_id);await this.stopTerminal(terminal,ref);await this.db.sql`UPDATE terminals SET state='closed',closed_at=now() WHERE id=${terminal.id}`;await this.db.sql`UPDATE terminal_commands SET state='cancelled',completed_at=now() WHERE terminal_id=${terminal.id} AND state='running'`;await this.db.tx(sql=>appendEvent(sql,{agentId:terminal.agent_id,runId,type:'terminal.cancelled',payload:{terminalId:terminal.id}}));});}}
 async invokeTool(principal:Principal,name:string,args:unknown):Promise<unknown>{if(!(name in terminalToolSchemas))throw new AppError('not_found','Unknown terminal tool',404);if(principal.kind!=='agent'||!principal.agentId)throw new AppError('forbidden','Terminal tools require an active agent execution',403);principal=await this.authorize(principal,principal.agentId,name==='sandbox_exec'?'sandbox:exec':'terminal:use');const tool=name as TerminalToolName;
  switch(tool){case 'terminal_create':return this.create(principal,principal.agentId!,terminalToolSchemas.terminal_create.parse(args));case 'terminal_close':return this.close(principal,terminalToolSchemas.terminal_close.parse(args).terminal_id);case 'terminal_resize':{const input=terminalToolSchemas.terminal_resize.parse(args);return this.resize(principal,input.terminal_id,input.cols,input.rows);}case 'terminal_send':{const input=terminalToolSchemas.terminal_send.parse(args);return this.locked(principal.agentId!,async()=>{const terminal=await this.authorizeTerminal(principal,input.terminal_id),ref=await this.live(terminal);await this.required(ref,tmuxArgs('send-keys','-t',terminal.tmux_session,'-l','--',input.data));return {sent_bytes:Buffer.byteLength(input.data)};});}case 'terminal_read':{const input=terminalToolSchemas.terminal_read.parse(args),terminal=await this.authorizeTerminal(principal,input.terminal_id),ref=await this.live(terminal);const output=await this.required(ref,tmuxArgs('capture-pane','-p','-t',terminal.tmux_session,'-S','-32768'),input.max_bytes);return {output:output.output,output_truncated:output.truncated,state:terminal.state};}case 'sandbox_exec':return this.execute(principal,terminalToolSchemas.sandbox_exec.parse(args));}
 }
 private async execute(principal:Principal,input:z.infer<typeof terminalToolSchemas.sandbox_exec>){
  const terminal=await this.createForCommand(principal,input);const id=String(terminal.commandId),ref=terminal.ref;let result:CommandResult|undefined;
  try{const deadline=Date.now()+input.timeout_ms+15000;while(true){const value=await this.required(ref,commandResult(id),7000000);result=JSON.parse(value.output) as CommandResult;if(!result.pending)break;if(result.lost||Date.now()>deadline)throw new AppError('operation_uncertain','Command wrapper completion is unconfirmed',503);await this.authorize(principal,terminal.record.agent_id,'sandbox:exec');await delay(200);}if(!result.quiescent)throw new AppError('operation_uncertain','Command descendants did not stop',503);const state=result.cancelled?'cancelled':result.exit_code===0&&!result.timed_out&&!result.error?'succeeded':'failed';await this.db.sql`UPDATE terminal_commands SET state=${state},exit_code=${result.exit_code},output=${result.output},output_truncated=${result.output_truncated},completed_at=now() WHERE id=${id} AND state='running'`;await this.audit(principal,terminal.record,'command_completed',{commandId:id,exitCode:result.exit_code,timedOut:result.timed_out,truncated:result.output_truncated,state});return {command_id:id,terminal_id:terminal.record.id,...result};}catch(error){const stopped=await this.exec(ref,commandCancel(id));await this.db.sql`UPDATE terminal_commands SET state='interrupted',completed_at=CASE WHEN ${stopped.code===0} THEN now() ELSE NULL END WHERE id=${id} AND state='running'`;if(stopped.code!==0)throw new AppError('operation_uncertain','Command process group shutdown remains unconfirmed',503);throw error;}
 }
 private async createForCommand(principal:Principal,input:z.infer<typeof terminalToolSchemas.sandbox_exec>){
  return this.locked(principal.agentId!,async()=>{
   principal=await this.authorize(principal,principal.agentId!,'sandbox:exec');
   const {ref,sandboxId}=await this.ref(principal.agentId!),terminalId=randomUUID(),commandId=randomUUID(),name=terminalName(terminalId);
   const [row]=await this.db.sql`INSERT INTO terminals(id,agent_id,sandbox_id,generation,owner_run_id,created_by,tmux_session,cols,rows) VALUES(${terminalId},${principal.agentId!},${sandboxId},${ref.generation},${principal.runId!},${principal.id},${name},100,30) RETURNING *`;
   const terminal=record(row);let launchAttempted=false;
   await this.db.sql`INSERT INTO terminal_commands(id,terminal_id,run_id,command,cwd,state) VALUES(${commandId},${terminalId},${principal.runId!},${input.command},${input.cwd},'running')`;
   try{
    await this.required(ref,terminalInit);
    await this.required(ref,commandPrepare(commandId,input.command,input.cwd,input.timeout_ms));
    await this.required(ref,tmuxArgs('new-session','-d','-s',name,'-x','100','-y','30','-c','/sandbox/work'));
    await this.required(ref,tmuxArgs('set-option','-t',name,'remain-on-exit','on'));
    await this.required(ref,tmuxArgs('set-option','-s','set-clipboard','off'));
    await this.required(ref,tmuxArgs('pipe-pane','-t',name,transcriptPipe(terminalId)));
    launchAttempted=true;
    await this.required(ref,tmuxArgs('respawn-pane','-k','-t',name,commandLaunch(commandId)));
    await this.db.sql`UPDATE terminals SET state='open' WHERE id=${terminalId}`;
    terminal.state='open';
    await this.audit(principal,terminal,'command_started',{commandId,cwd:input.cwd,timeoutMs:input.timeout_ms});
    return {record:terminal,commandId,ref};
   }catch(error){
    if(!launchAttempted)await this.db.sql`UPDATE terminal_commands SET state='failed',completed_at=now() WHERE id=${commandId}`;
    await this.stopTerminal(terminal,ref);
    await this.db.sql`UPDATE terminals SET state='error',closed_at=now() WHERE id=${terminalId}`;
    await this.db.sql`UPDATE terminal_commands SET state='interrupted',completed_at=now() WHERE id=${commandId} AND state='running'`;
    throw error;
   }
  });
 }
 async dispose(){for(const id of this.attachments.keys())this.detach(id);}
 async transcript(principal:Principal,id:string){const terminal=await this.authorizeTerminal(principal,id);const [command]=await this.db.sql`SELECT output,output_truncated FROM terminal_commands WHERE terminal_id=${id} AND completed_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`;if(command?.output!==null&&command?.output!==undefined)return {output:String(command.output),output_truncated:Boolean(command.output_truncated)};const {ref}=await this.ref(terminal.agent_id);const result=await this.required(ref,transcriptRead(id),7000000);return JSON.parse(result.output) as {output:string;output_truncated:boolean};}
}

export function registerTerminalRoutes(app:FastifyInstance,{terminals,auth,origin}:{terminals:TerminalService;auth:AuthService;origin:string}):void {
 app.get('/api/agents/:id/terminals',async request=>terminals.list(await auth.ownerPrincipal(headersOf(request)),z.object({id:z.uuid()}).parse(request.params).id));
 app.post('/api/agents/:id/terminals',async(request,reply)=>reply.code(201).send(await terminals.create(await auth.requireOwnerMutation(headersOf(request)),z.object({id:z.uuid()}).parse(request.params).id,request.body??{})));
 app.post('/api/terminals/:id/close',async request=>terminals.close(await auth.requireOwnerMutation(headersOf(request)),z.object({id:z.uuid()}).parse(request.params).id));
 app.get('/api/terminals/:id/transcript',async request=>terminals.transcript(await auth.ownerPrincipal(headersOf(request)),z.object({id:z.uuid()}).parse(request.params).id));
 app.get('/terminals/:id/stream',{websocket:true,preValidation:async request=>{if(request.headers.origin!==origin||request.headers.host!==new URL(origin).host)throw new AppError('forbidden','Terminal Origin or Host is not allowed',403);if(new URL(request.url,origin).search)throw new AppError('invalid_input','Terminal websocket does not accept query credentials');await terminals.authorizeTerminal(await auth.ownerPrincipal(headersOf(request)),z.object({id:z.uuid()}).parse(request.params).id);}},(socket,request)=>{
  let closed=false,transport:TerminalTransport|undefined,detach:(()=>Promise<void>)|undefined,queued=0,totalOutput=0;let serial=Promise.resolve();const maxBuffered=1048576,maxOutput=16777216;
  const fail=(code:number,message:string)=>{if(!closed)socket.close(code,message);};
  const receive=(data:RawData,binary:boolean)=>{const size=Array.isArray(data)?data.reduce((sum,part)=>sum+part.length,0):data.byteLength;queued+=size;if(size>65536||queued>262144){fail(1009,'Input limit exceeded');return;}serial=serial.then(async()=>{if(closed)return;const principal=await auth.ownerPrincipal(headersOf(request));if(!transport)throw new AppError('runtime_unavailable','Terminal is not attached',503);const id=z.object({id:z.uuid()}).parse(request.params).id;await terminals.authorizeTerminal(principal,id);if(binary){const bytes=Array.isArray(data)?Buffer.concat(data):Buffer.isBuffer(data)?data:Buffer.from(data);transport.write(bytes);}else{const frame=inputFrame.parse(JSON.parse(data.toString()));if(frame.type==='detach')socket.close(1000,'Detached');else await terminals.resize(principal,id,frame.cols,frame.rows);}}).catch(()=>fail(1008,'Terminal input was rejected')).finally(()=>{queued-=size;});};
  socket.on('message',receive);socket.once('close',()=>{closed=true;clearInterval(authTimer);void detach?.().catch(()=>{});});socket.on('error',()=>{closed=true;void detach?.().catch(()=>{});});
  const authTimer=setInterval(()=>{void auth.ownerPrincipal(headersOf(request)).catch(()=>fail(1008,'Owner session expired'));},15000);
  void (async()=>{const principal=await auth.ownerPrincipal(headersOf(request));const id=z.object({id:z.uuid()}).parse(request.params).id;const attached=await terminals.attach(principal,id);transport=attached.transport;detach=attached.detach;if(closed){await detach();return;}socket.send(JSON.stringify({type:'attached',terminal:attached.terminal}));for await(const event of transport.output){if(closed)break;if('type'in event){socket.send(JSON.stringify({type:'exit',exit_code:event.exitCode}));break;}totalOutput+=event.data.length;if(socket.bufferedAmount+event.data.length>maxBuffered||totalOutput>maxOutput){fail(1013,'Output limit reached; reconnect to the same terminal');break;}socket.send(event.data,{binary:true});}if(!closed&&socket.readyState===WebSocket.OPEN)socket.close(1000,'Terminal attachment ended');})().catch((error:unknown)=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'error',code:error instanceof AppError?error.code:'runtime_unavailable',message:error instanceof AppError?error.message:'Terminal attachment failed'}));fail(1011,'Terminal attachment failed');});
 });
 app.addHook('onClose',async()=>terminals.dispose());
}
