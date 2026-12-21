import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {ResetPassModeSchema,resetPassExpiryHours,resetPassExpiryMinutes} from '@agent-os/contracts/reset-passes';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {ResetPassService} from './reset-passes.ts';

/*
 * 설정 › AI 프로바이더의 "초기화권" 줄 (apps/web/src/reset-passes.tsx). The real owner only: an agent is refused here
 * (agent-route-policy.ts deny) — spending a pass or switching an automatic mode on is the owner's decision.
 */
export function registerResetPassRoutes(app:FastifyInstance,{resetPasses,auth}:{resetPasses:ResetPassService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','초기화권은 실제 소유자만 보거나 사용할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 초기화권을 보거나 사용할 수 없습니다',403);
  return principal;
 };
 const id=(request:FastifyRequest)=>z.object({id:z.uuid()}).parse(request.params).id;
 const body=<T>(schema:z.ZodType<T>,request:FastifyRequest):T=>{const parsed=schema.safeParse(request.body);if(!parsed.success)throw new AppError('invalid_input','요청 형식이 맞지 않습니다',422);return parsed.data;};
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/reset-passes'))reply.header('cache-control','no-store');});
 app.get('/api/reset-passes',async request=>{await owner(request);return resetPasses.overview();});
 app.post('/api/reset-passes/settings',{bodyLimit:1024},async request=>{
  await owner(request,true);
  const input=body(z.object({mode:ResetPassModeSchema.optional(),expiryMinutes:z.number().int().min(resetPassExpiryMinutes.min).max(resetPassExpiryMinutes.max).optional(),expiryHours:z.number().int().min(resetPassExpiryHours.min).max(resetPassExpiryHours.max).optional()}).strict(),request);
  if(input.expiryMinutes!==undefined)await resetPasses.setExpiryMinutes(input.expiryMinutes);
  else if(input.expiryHours!==undefined)await resetPasses.setExpiryHours(input.expiryHours);
  if(input.mode)await resetPasses.setMode(null,input.mode);
  return resetPasses.overview();
 });
 app.post('/api/reset-passes/:id/mode',{bodyLimit:1024},async request=>{await owner(request,true);return resetPasses.setMode(id(request),body(z.object({mode:ResetPassModeSchema.nullable()}).strict(),request).mode);});
 // `confirm: true` is the screen's confirmation dialog: a request without it never spends a pass.
 app.post('/api/reset-passes/:id/use',{bodyLimit:1024},async request=>{await owner(request,true);const input=body(z.object({passId:z.string().min(1).max(120),confirm:z.literal(true)}).strict(),request);return resetPasses.useNow(id(request),input.passId);});
}
