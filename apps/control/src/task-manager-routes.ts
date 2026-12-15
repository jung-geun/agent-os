import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {TaskManagerService} from './task-manager.ts';

function pidParam(params:unknown):number{
 const raw=params&&typeof params==='object'&&'pid' in params?String(params.pid):'';
 if(!/^\d{1,10}$/.test(raw))throw new AppError('invalid_input','PID는 숫자여야 합니다.',422);
 const pid=Number(raw);
 if(!Number.isSafeInteger(pid)||pid>2**31)throw new AppError('invalid_input','PID 범위를 벗어났습니다.',422);
 return pid;
}

/**
 * 작업 관리자 routes: the human owner only. Agent credentials (alone or mixed with an owner cookie) are refused by the central route
 * policy (agent-route-policy.ts, every row 'deny') and again here; delegated owner projections are refused too. Mutations (signal,
 * launch, reverse DNS) need the owner's session-bound CSRF token.
 */
export function registerTaskManagerRoutes(app:FastifyInstance,{taskManager,auth}:{taskManager:TaskManagerService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 async function owner(request:FastifyRequest,reply:FastifyReply,mutation=false){
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('forbidden','The task manager is not available to agent credentials',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Delegated owner projections cannot use the task manager',403);
 }
 app.get('/api/system/task-manager/processes',async(request,reply)=>{await owner(request,reply);return taskManager.processes();});
 app.get('/api/system/task-manager/processes/:pid',async(request,reply)=>{await owner(request,reply);return taskManager.process(pidParam(request.params));});
 app.post('/api/system/task-manager/processes/:pid/signal',{bodyLimit:1024},async(request,reply)=>{await owner(request,reply,true);return taskManager.signal(pidParam(request.params),request.body);});
 app.get('/api/system/task-manager/resources',async(request,reply)=>{await owner(request,reply);return taskManager.resources();});
 app.get('/api/system/task-manager/network',async(request,reply)=>{await owner(request,reply);return taskManager.network();});
 app.post('/api/system/task-manager/network/reverse-dns',{bodyLimit:512},async(request,reply)=>{await owner(request,reply,true);return taskManager.reverseDns(request.body);});
 app.post('/api/system/task-manager/launch',{bodyLimit:256*1024},async(request,reply)=>{await owner(request,reply,true);return taskManager.launch(request.body);});
 app.get('/api/system/task-manager/launches',async(request,reply)=>{await owner(request,reply);return {items:taskManager.launches()};});
 app.get('/api/system/task-manager/events',async(request,reply)=>{await owner(request,reply);return {items:taskManager.events()};});
}
