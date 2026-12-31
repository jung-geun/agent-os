import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {autoModeByLabel,autoModeDefaults} from '@agent-os/contracts/auto-mode';
import {withPipelineAnswerChannel} from './dev-pipeline.ts';
import type {AutoMode} from './auto-mode.ts';

/*
 * The owner's routes of the auto mode classifier (auto-mode.ts), the same under /api/auto-mode (web console) and /api/cli/auto-mode
 * (owner CLI token on the loopback). `guard` lets only the owner through; agent-route-policy.ts denies both to agent principals.
 */
export function registerAutoModeRoutes(app:FastifyInstance,base:'/api/auto-mode'|'/api/cli/auto-mode',deps:{auto:AutoMode;by:string;cwd():string;guard(request:FastifyRequest,mutation:boolean):Promise<void>}){
 const {auto,by,guard}=deps;
 app.get(base,async request=>{await guard(request,false);return auto.view();});
 app.put(base,async request=>{await guard(request,true);await auto.save(request.body,by);return auto.view();});
 app.post(base+'/entries',async request=>{await guard(request,true);await auto.add(request.body,by);return auto.view();});
 app.post(base+'/reset',async request=>{await guard(request,true);await auto.reset(by);return auto.view();});
 app.get(base+'/defaults',async request=>{await guard(request,false);const {label}=z.object({label:z.string().max(200).optional()}).parse(request.query??{});return autoModeByLabel(autoModeDefaults,label);});
 app.post(base+'/critique',async request=>{await guard(request,true);return auto.critique();});
 app.post(base+'/setup',async request=>{
  await guard(request,true);
  const {cwd}=z.object({cwd:z.string().min(1).max(4096).optional()}).strict().parse(request.body??{});
  if(cwd&&!cwd.startsWith('/'))throw new AppError('invalid_input','폴더는 절대 경로로 적으세요.',422);
  return auto.draft(cwd??deps.cwd());
 });
 app.post(base+'/setup/:id/accept',async request=>{await guard(request,true);const {id}=z.object({id:z.string().regex(/^ad-[0-9a-f]{12}$/)}).parse(request.params);await auto.acceptDraft(id,by);return auto.view();});
 app.post(base+'/blocked/:id/approve',async request=>{await guard(request,true);const {id}=z.object({id:z.string().regex(/^ab-[0-9a-f]{12}$/)}).parse(request.params);return withPipelineAnswerChannel(base==='/api/auto-mode'?'web':'cli',()=>auto.approve(id,by));});
}
