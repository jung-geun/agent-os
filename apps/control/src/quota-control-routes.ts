import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {QuotaControlService} from './quota-control.ts';

/*
 * 먼저 쓰기 and 5시간 창 미리 열기 (quota-control.ts, docs/quota-control.md) for the web console and the local CLI. The real owner only: an agent
 * is refused here and by agent-route-policy.ts. Every change answers with the whole overview.
 */
const Clear=z.object({family:z.string().trim().min(1).max(100)}).strict(),Hours=z.object({hours:z.unknown()}).strict();
const idOf=(request:FastifyRequest)=>z.object({id:z.uuid()}).parse(request.params).id;
const body=<T>(schema:z.ZodType<T>,request:FastifyRequest):T=>{const parsed=schema.safeParse(request.body);if(!parsed.success)throw new AppError('invalid_input','요청 형식이 맞지 않습니다',422);return parsed.data;};
/** `guard` refuses anyone but the owner and names who asks (kept with the change and in the audit). */
function register(app:FastifyInstance,prefix:string,service:()=>QuotaControlService,guard:(request:FastifyRequest,mutation:boolean)=>Promise<string>){
 const small={bodyLimit:1024};
 app.get(prefix,async request=>{await guard(request,false);return service().overview();});
 app.post(prefix+'/first',small,async request=>{const by=await guard(request,true);return service().setFirst(request.body,by);});
 app.post(prefix+'/first/clear',small,async request=>{const by=await guard(request,true);return service().clearFirst(body(Clear,request).family,by);});
 // `confirm: true` says the caution was shown: without it, switching on answers 409 with the text to show.
 app.post(prefix+'/open/:id',small,async request=>{const by=await guard(request,true);return service().setOpen(idOf(request),request.body,by);});
 app.post(prefix+'/active-hours',small,async request=>{const by=await guard(request,true);return service().setActiveHours(body(Hours,request).hours??null,by);});
}
export function registerQuotaControlRoutes(app:FastifyInstance,{quotaControl,auth}:{quotaControl:QuotaControlService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/quota-control'))reply.header('cache-control','no-store');});
 register(app,'/api/quota-control',()=>quotaControl,async(request,mutation)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','구독 한도 제어는 실제 소유자만 보거나 바꿀 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 구독 한도 제어를 보거나 바꿀 수 없습니다',403);
  return 'owner';
 });
}
/** `agentos quota`: the same calls for the local CLI (`local` is the owner check of cli-routes.ts). */
export function registerQuotaControlCliRoutes(app:FastifyInstance,local:(request:FastifyRequest)=>void,service:()=>QuotaControlService|undefined){
 register(app,'/api/cli/quota-control',()=>{const found=service();if(!found)throw new AppError('not_found','이 Control에는 구독 한도 제어가 없습니다.',404);return found;},async request=>{local(request);return 'owner (CLI)';});
}
