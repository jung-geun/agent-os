import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {Type} from 'typebox';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {actions,reasons} from '@agent-os/contracts/housekeeping';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import type {Housekeeping} from './housekeeping.ts';

export function registerHousekeepingRoutes(app:FastifyInstance,{service,auth}:{service:Housekeeping;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const guard=async(r:FastifyRequest,mutation=true)=>{const denied=()=>new AppError('forbidden','정리 설정과 적용은 소유자 전용입니다.',403);if(currentAgentAuthority())throw denied();const p=await(mutation?auth.requireOwnerMutation(requestHeaders(r)):auth.ownerPrincipal(requestHeaders(r)));requireOwner(p);if(p.delegated||currentAgentAuthority())throw denied();};
 app.get('/api/housekeeping',async(r,reply)=>{await guard(r,false);reply.header('cache-control','no-store');return service.list();});
 app.get('/api/housekeeping/notice',async(r,reply)=>{await guard(r,false);reply.header('cache-control','no-store');return {notice:await service.notice()};});
 app.post('/api/housekeeping/run',async r=>{await guard(r);return service.run('owner');});
 app.put('/api/housekeeping/settings',{bodyLimit:64*1024},async r=>{await guard(r);return service.settings(r.body);});
 app.post('/api/housekeeping/apply',{bodyLimit:128*1024},async r=>{await guard(r);const v=z.object({selected:z.array(z.object({key:z.string().max(512),revision:z.string().max(128)})).min(1).max(500),action:z.enum(['keep','disable','delete','update']),confirmDelete:z.boolean().optional()}).strict().parse(r.body);return service.apply(v.selected,v.action,v.confirmDelete);});
 app.post('/api/housekeeping/restore',async r=>{await guard(r);return service.restore(z.object({id:z.uuid()}).strict().parse(r.body).id);});
}
export function housekeepingTool(service:Housekeeping):AgentTool{const input=z.object({action:z.enum(['list','run'])}).strict();return {name:'housekeeping',label:'housekeeping',description:'List cleanup proposals or inspect unused automations, skills and tools. Inspection only; the owner applies changes in Settings.',parameters:Type.Unsafe(z.toJSONSchema(input)),execute:async(_id,args)=>{const v=input.parse(args).action==='run'?await service.run('agent'):await service.list();return {content:[{type:'text',text:`정리 제안 ${v.items.length}건\n`+v.items.slice(0,100).map(p=>`${p.name}: ${reasons[p.reason]} · ${p.detail} → ${actions[p.recommended]}`).join('\n')}],details:{count:v.items.length}};}};}
