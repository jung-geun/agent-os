import type {ProjectRunDefaults} from '@agent-os/contracts/projects';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ChatCliTask,ChatHarnessChoice,cliHarnessProblem,nativeChoice,recommendationLimits,type ChatRecommendations} from '@agent-os/contracts/chat-start';
import {requireOwner} from '@agent-os/contracts/security';
import type {Database} from '@agent-os/db';
import {currentAgentAuthority} from './agent-principal.ts';
import type {registerCliAgentRoutes,CliAgentService} from './cli-agents.ts';
import {collectRecommendations} from './chat-recommendations.ts';
import type {NativeAgentService} from './native-agent.ts';
import {requestHeaders} from './request-headers.ts';

/*
 * The chat's start screen (apps/web/src/agent-chat-start.tsx, docs/chat-start.md), the owner's web session only:
 *  - which harness a conversation chose, and a message handed to a CLI agent (NativeAgentService.startCliRun, which executes it as
 *    spawn_agent's engine does). Which CLI agents there are is GET /api/native-agent/cli-agents (cli-agents.ts).
 *  - recommendations (chat-recommendations.ts), while the setting agent.suggestions is on, and which ones the owner dismissed.
 * Both are kept in one private file, bounded; no migration, so an older version beside this one does not notice.
 */
type Auth=Parameters<typeof registerCliAgentRoutes>[1]['auth'];
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const file='chat-start.json',keepChoices=300;
const Stored=z.object({
 dismissed:z.record(z.string(),z.number()).catch({}),
 choices:z.record(z.string(),z.object({at:z.number(),harness:z.string(),model:z.string().nullable()})).catch({}),
});
type Stored=z.infer<typeof Stored>;
export interface ChatStartDeps {
 db:Database;store:Store;cliAgents:Pick<CliAgentService,'status'>;
 agent:Pick<NativeAgentService,'startCliRun'|'getSession'>&{questionQueue:Pick<NativeAgentService['questionQueue'],'list'>};
 /** The setting agent.suggestions (next-input.ts). */
 projectDefaults?:(id:string)=>Promise<ProjectRunDefaults>|undefined;
 suggestions:()=>Promise<boolean>;knownSecrets:()=>readonly string[];now?:()=>number;
}

export class ChatStartService {
 private writing:Promise<unknown>=Promise.resolve();
 constructor(private readonly deps:ChatStartDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 private async load():Promise<Stored>{
  try{
   const parsed=Stored.safeParse(JSON.parse(await this.deps.store.get(file)??'{}'));
   if(parsed.success)return parsed.data;
  }catch{/* unreadable: as if nothing was chosen */}
  return {dismissed:{},choices:{}};
 }
 /** Changes follow one another in this process, so two presses at once lose nothing. */
 private change(apply:(state:Stored)=>void):Promise<void>{
  const next=this.writing.catch(()=>undefined).then(async()=>{const state=await this.load();apply(state);await this.deps.store.set(file,JSON.stringify(state));});
  this.writing=next;
  return next;
 }

 async choice(sessionId:string):Promise<ChatHarnessChoice>{
  const parsed=ChatHarnessChoice.safeParse((await this.load()).choices[sessionId]);
  const defaults=await this.deps.projectDefaults?.(sessionId);
  if(parsed.success&&(!defaults?.allowedHarnesses||defaults.allowedHarnesses.includes(parsed.data.harness))&&
   (!defaults?.environment||defaults.environment.kind==='local'||parsed.data.harness==='native'))return parsed.data;
  const harness=defaults?.preferredHarness??(defaults?.allowedHarnesses&&!defaults.allowedHarnesses.includes('native')?defaults.allowedHarnesses[0]:undefined);
  // Keep the configured choice even when unavailable: the web shows why, and task() refuses rather than silently sending to native.
  return harness?ChatHarnessChoice.parse({harness}):nativeChoice;
 }
 async choose(sessionId:string,input:unknown):Promise<ChatHarnessChoice>{
  const wanted=ChatHarnessChoice.parse(input),choice=wanted.harness==='native'?nativeChoice:wanted,session=await this.deps.agent.getSession(sessionId);
  if(session.parentSessionId!==null)throw new AppError('subsession_read_only','하위 세션에서는 일할 에이전트를 고를 수 없습니다.',409);
  const defaults=await this.deps.projectDefaults?.(sessionId);
  if(defaults?.allowedHarnesses&&!defaults.allowedHarnesses.includes(choice.harness))throw new AppError('forbidden','이 프로젝트에서 허용하지 않은 하니스입니다.',403);
  if(choice.harness!=='native'&&defaults?.environment&&defaults.environment.kind!=='local')throw new AppError('invalid_input','원격 실행 프로젝트의 대화에서는 로컬 CLI를 쓸 수 없습니다.',422);
  await this.change(state=>{
   delete state.choices[sessionId];
   if(choice.harness!=='native'||defaults?.preferredHarness)state.choices[sessionId]={at:this.now(),...choice};
   state.choices=Object.fromEntries(Object.entries(state.choices).sort((a,b)=>b[1].at-a[1].at).slice(0,keepChoices));
  });
  return choice;
 }
 /** The message as a task of the chosen CLI agent, when that can start now. */
 async task(sessionId:string,input:unknown){
  const task=ChatCliTask.parse(input),cli=await this.deps.cliAgents.status(task.harness),problem=cliHarnessProblem(cli);
  if(problem)throw new AppError('provider_not_configured',cli.label+': '+problem,409);
  return this.deps.agent.startCliRun(sessionId,task);
 }

 async recommendations():Promise<ChatRecommendations>{
  const on=await this.deps.suggestions();
  if(!on)return {items:[]};
  const {dismissed}=await this.load();
  return {items:await collectRecommendations({db:this.deps.db,questions:()=>this.deps.agent.questionQueue.list('all'),knownSecrets:this.deps.knownSecrets,now:this.now(),dismissed:new Set(Object.keys(dismissed))})};
 }
 dismiss(id:string){
  return this.change(state=>{
   state.dismissed[id]=this.now();
   state.dismissed=Object.fromEntries(Object.entries(state.dismissed).sort((a,b)=>b[1]-a[1]).slice(0,recommendationLimits.dismissedKept));
  });
 }
}

const Id=z.object({id:z.uuid()}),Dismiss=z.object({id:z.string().regex(/^[0-9a-f]{24}$/)}).strict();
/** Owner-only routes (agent-route-policy: 'deny'): never an agent, a delegated principal, a guest or an artifact viewer. */
export function registerChatStartRoutes(app:FastifyInstance,{service,auth}:{service:ChatStartService;auth:Auth}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 에이전트를 사용할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/chat-start/'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/chat-start/sessions/:id/harness',async request=>{await owner(request);return service.choice(Id.parse(request.params).id);});
 app.put('/api/chat-start/sessions/:id/harness',async request=>{await owner(request,true);return service.choose(Id.parse(request.params).id,request.body);});
 app.post('/api/chat-start/sessions/:id/tasks',{bodyLimit:256*1024},async(request,reply)=>{await owner(request,true);return reply.code(202).send(await service.task(Id.parse(request.params).id,request.body));});
 app.get('/api/chat-start/recommendations',async request=>{await owner(request);return service.recommendations();});
 app.post('/api/chat-start/recommendations/dismiss',async request=>{await owner(request,true);await service.dismiss(Dismiss.parse(request.body).id);return {ok:true};});
}
