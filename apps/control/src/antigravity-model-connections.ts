import {isAgyProgress} from './antigravity-stream.ts';
import {dirname,join} from 'node:path';
import {z} from 'zod';
import {AppError,ModelSpec,type AgentProfile,type ModelStreamEvent,type ModelStreamRequest} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {antigravityGemini as spec,neonModelId,AntigravityEffort,antigravityEffortVariant,type AntigravityEffortAliases,type AntigravityConnection,type AntigravityStatus} from '@agent-os/contracts/antigravity-gemini';
import {findCatalogModel} from '@agent-os/contracts/model-catalog';
import {defaultEffort} from '@agent-os/contracts/native-agent';
import {checkModelOrder,type ConnectionCheckResult} from '@agent-os/contracts/model-connection-guide';
import {isWorkerFailure,parseProviderFailure,describeProviderFailure} from '@agent-os/providers/provider-errors';
import type {FastifyInstance} from 'fastify';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {parseModelRequest} from './model-auth-validation.ts';
import {ModelConnectionService} from './model-connections.ts';
import {AntigravityGemini,agyModelName,type AntigravityOptions,type AgyPromptContext} from './antigravity-gemini.ts';
import type {AgyReplyTools} from './antigravity-mcp.ts';
import type {LoginAuthority} from './model-auth-flows.ts';

/*
 * ModelConnectionService plus the one "Gemini (Antigravity CLI)" connection (CLI 위임 mode; packages/contracts/src/antigravity-gemini.ts
 * says what it can and cannot do). The connection is not a provider-catalog connection: it is kept by AntigravityGemini in its own
 * 0600 file next to the model-providers directory, and this class puts it into the places the rest of AgentOS reads connections:
 * the list, its models, the pinned-profile resolution, the model stream (agent runs, background requests), the connection check,
 * usage, rename and disconnect. Every other id goes to the base class untouched.
 */

/** `connectionId`: the connection that advertises the model; null with the `reason` otherwise. */
export type NeonPlanner={connectionId:string;label:string;reason:null}|{connectionId:null;label:string|null;reason:string};
type StreamAuthority={signal:AbortSignal;assertCurrent:()=>Promise<void>;agyPrompt?:AgyPromptContext};
const Rename=z.object({name:z.string().trim().min(1).max(200)}).strict();

/** Keep the raw advertised IDs on disk. Canonicalize only the public model catalog. */
function catalog(connection:AntigravityConnection):z.infer<typeof ModelSpec>[] {
 const models=new Map<string,{id:string;name:string;aliases:AntigravityEffortAliases}>();
 for(const row of connection.models){
  // Old catalog fallbacks were not advertised and must not be sent to agy.
  if(connection.modelSource!=='cli'&&row.id!==spec.defaultModelId)continue;
  const variant=antigravityEffortVariant(row.id),id=variant?.id??row.id;
  const model=models.get(id)??{id,name:variant?agyModelName(id):row.name,aliases:{}};
  if(variant)model.aliases[variant.effort]=row.id;
  else model.name=row.name;
  models.set(id,model);
 }
 return [...models.values()].map(({id,name,aliases})=>{
  const efforts=AntigravityEffort.options.filter(effort=>aliases[effort]);
  return ModelSpec.parse({id,name,api:spec.api,provider:spec.providerId,contextWindow:1_000_000,maxTokens:65_536,reasoning:efforts.length>0,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},efforts:efforts.length?efforts:['off'],...efforts.length?{antigravityEffortAliases:aliases}:{}});
 });
}

export class AntigravityModelConnectionService extends ModelConnectionService {
 readonly antigravity:AntigravityGemini;
 constructor(privateRoot:string,options:ConstructorParameters<typeof ModelConnectionService>[1]&{antigravity?:AntigravityOptions;antigravityFile?:string}={}){
  super(privateRoot,options);
  this.antigravity=new AntigravityGemini(options.antigravityFile??join(dirname(privateRoot),'antigravity-gemini.json'),options.antigravity);
 }
 private async mine(id:string):Promise<AntigravityConnection|null>{
  const connection=await this.antigravity.connection();
  return connection&&connection.id===id?connection:null;
 }
 private async item(connection:AntigravityConnection){
  const installed=await this.antigravity.installed();
  const health=this.health.get(connection.id),activity=this.activityOf(connection.id);
  // As for the other providers, a live model list and an answer from the account count as checked; a reply or a failure is in `activity`.
  const discovered=connection.modelSource==='cli'&&connection.usage?.available===true;
  return {id:connection.id,providerId:spec.providerId,label:connection.label,methodId:spec.methodId,status:installed?'configured' as const:'disconnected' as const,
   verification:discovered?'discovered' as const:'unverified' as const,createdAt:connection.createdAt,plan:{name:'Antigravity 구독 (CLI)',known:true},
   ...health?{health}:{},...activity?{activity}:{},
   models:catalog(connection),
   ...connection.usage?{antigravityUsage:connection.usage}:{},
   ...installed?{}:{issues:[{code:'provider_not_configured',message:'Antigravity CLI(agy)를 이 컴퓨터에서 찾지 못했습니다. 설치: '+spec.installCommand}]},
  };
 }

 override async arenaConnections(){
  const [base,own]=await Promise.all([super.arenaConnections(),this.antigravity.connection()]);
  return own?[...base,await this.item(own)]:base;
 }
 override async connections(){
  const base=await super.connections(),mine=await this.antigravity.connection();
  // A plan whose shape the shared list does not know is left out of the base row type on purpose: the list rows are plain JSON.
  return {items:[...base.items,...mine?[await this.item(mine) as unknown as (typeof base.items)[number]]:[]]};
 }
 async status():Promise<AntigravityStatus>{
  const [probe,connection]=await Promise.all([this.antigravity.probe(),this.antigravity.connection()]);
  const blocked=!probe.installed?'Antigravity CLI(agy)가 설치되어 있지 않습니다.':probe.login==='ok'?null:probe.login==='required'?'Antigravity CLI에 로그인되어 있지 않습니다. 터미널에서 '+spec.loginCommand+' 을 실행하세요.':'Antigravity CLI의 로그인 상태를 확인하지 못했습니다.';
  return {probe,connection,mode:'cli-delegation',canConnect:blocked===null,blocked,login:{command:spec.loginCommand,hint:spec.loginHint},install:{command:spec.installCommand}};
 }
 /** Makes or refreshes the connection. The bundled Gemini list is not shipped, so a CLI list that cannot be read leaves only the CLI default model. */
 async connectAntigravity(input:unknown):Promise<{created:boolean;status:AntigravityStatus}>{
  const body=z.object({name:z.string().trim().min(1).max(200).optional()}).strict().safeParse(input??{});
  if(!body.success)throw new AppError('invalid_input','Enter a connection name of 1 to 200 characters',422);
  const result=await this.antigravity.connect({name:body.data.name});
  return {created:result.created,status:await this.status()};
 }

 override async models(id:string){
  const mine=await this.mine(id);if(!mine)return super.models(id);
  return {items:catalog(mine),verification:'unverified' as const};
 }
 override async resolveProfile(profile:AgentProfile):Promise<AgentProfile['modelSpec']>{
  const mine=profile.modelConnectionId?await this.mine(profile.modelConnectionId):null;
  if(!mine)return super.resolveProfile(profile);
  if(profile.harness!=='pi'||profile.authMode!=='connection'||!profile.model||profile.modelEndpoint)throw new AppError('invalid_input','A Pi connection profile must pin exactly one connection and model',422);
  if(profile.provider!==spec.providerId)throw new AppError('model_unavailable','The profile provider does not match its pinned connection',422);
  const resolved=findCatalogModel(catalog(mine),profile.model);
  if(!resolved)throw new AppError('model_unavailable','The selected model is absent from this connection catalog; discover models or select another model',422);
  if(!await this.antigravity.installed())throw new AppError('provider_not_configured','The selected provider connection is not configured',409);
  if(profile.modelSpec&&(profile.modelSpec.id!==resolved.id||profile.modelSpec.provider!==resolved.provider||profile.modelSpec.api!==resolved.api))throw new AppError('model_unavailable','The pinned model routing identity has changed',409);
  return resolved;
 }
 private async *run(connectionId:string,model:z.infer<typeof ModelSpec>,request:ModelStreamRequest,authority:StreamAuthority,maxTokens:number,exactAlias?:string,plan?:{timeoutMs:number},replyTools?:AgyReplyTools,reportProgress=false):AsyncIterable<ModelStreamEvent>{
  const parsed=parseModelRequest(request,maxTokens);
  const aliases=model.antigravityEffortAliases;
  let cliModelId=exactAlias??model.id;
  if(!exactAlias&&aliases){
   const effort=AntigravityEffort.safeParse(parsed.options.reasoning??defaultEffort(model));
   const alias=effort.success?aliases[effort.data]:undefined;
   if(!alias)throw new AppError('model_unavailable','The selected effort is not advertised for this Antigravity model',422);
   cliModelId=alias;
  }
  await authority.assertCurrent();
  authority.signal.throwIfAborted();
  const events=this.antigravity.stream({modelId:model.id,cliModelId,context:parsed.context as never,signal:authority.signal,plan,replyTools,promptContext:authority.agyPrompt});
  try{
   for await(const event of this.watched(connectionId,spec.providerId,model.id,events,authority.signal)){await authority.assertCurrent();if(reportProgress||!isAgyProgress(event))yield event;}
  }finally{await events.return(undefined);}
 }
 override async *stream(profile:AgentProfile,request:ModelStreamRequest,authority:StreamAuthority):AsyncIterable<ModelStreamEvent>{
  const mine=profile.modelConnectionId?await this.mine(profile.modelConnectionId):null;
  if(!mine){yield* super.stream(profile,request,authority);return;}
  await authority.assertCurrent();
  const resolved=await this.resolveProfile(profile);if(!resolved)throw new AppError('model_unavailable','Selected model is unavailable',422);
  yield* this.run(mine.id,resolved,request,authority,Math.min(resolved.maxTokens,profile.limits.maxTokens));
 }
 /** Advisory use only: require the exact CLI-advertised alias, with no catalog normalization or provider fallback. */
 async *streamNeonAdvisory(connectionId:string,request:ModelStreamRequest,authority:StreamAuthority):AsyncIterable<ModelStreamEvent>{
  authority.signal.throwIfAborted();
  const mine=await this.mine(connectionId);
  const model=mine?.modelSource==='cli'&&mine.models.some(row=>row.id===neonModelId)?catalog(mine).find(row=>row.id===neonModelId):undefined;
  if(!mine||!model)throw new AppError('model_unavailable','The pinned Antigravity connection does not advertise Gemini Neon.',422);
  yield* this.run(mine.id,model,request,authority,1024,neonModelId);
 }
 /** Where a Neon plan would run now, or why it cannot. Reads the stored connection only: no process is started, nothing is connected or refreshed. */
 async neonPlanner():Promise<NeonPlanner>{
  const mine=await this.antigravity.connection();
  if(!mine)return {connectionId:null,label:null,reason:'Antigravity CLI 연결이 없습니다. 설정 › AI 프로바이더 › Gemini › CLI 실행에서 연결하세요.'};
  if(!await this.antigravity.installed())return {connectionId:null,label:mine.label,reason:'Antigravity CLI(agy)를 이 컴퓨터에서 찾지 못했습니다.'};
  if(mine.modelSource!=='cli'||!mine.models.some(row=>row.id===neonModelId))return {connectionId:null,label:mine.label,reason:'"'+mine.label+'" 연결의 모델 목록에 '+neonModelId+' 이(가) 없습니다. 연결에서 "모델 목록 갱신"을 누르거나 이 계정의 Antigravity 요금제를 확인하세요.'};
  return {connectionId:mine.id,label:mine.label,reason:null};
 }
 /** One planning run on the exact advertised model (neon-plans.ts). No other model, account or paid API is ever tried. */
 async *streamNeonPlan(connectionId:string,request:ModelStreamRequest,authority:StreamAuthority,timeoutMs:number):AsyncIterable<ModelStreamEvent>{
  authority.signal.throwIfAborted();
  const planner=await this.neonPlanner(),mine=await this.mine(connectionId);
  const model=mine&&planner.connectionId===connectionId?catalog(mine).find(row=>row.id===neonModelId):undefined;
  if(!mine||!model)throw new AppError('provider_not_configured',planner.reason??'Neon 오케스트레이터를 쓸 수 있는 Antigravity 연결이 없습니다.',409);
  yield* this.run(mine.id,model,request,authority,model.maxTokens,neonModelId,{timeoutMs});
 }
 override async *streamApproved(connectionId:string,modelId:string,request:ModelStreamRequest,authority:StreamAuthority&{agyTools?:AgyReplyTools;agyProgress?:true},outputLimit=8192):AsyncIterable<ModelStreamEvent>{
  const mine=await this.mine(connectionId);
  if(!mine){yield* super.streamApproved(connectionId,modelId,request,authority,outputLimit);return;}
  const model=findCatalogModel(catalog(mine),modelId);
  if(!model)throw new AppError('model_unavailable','The approved model is absent from this connection',422);
  yield* this.run(mine.id,model,request,authority,outputLimit,undefined,undefined,authority.agyTools,authority.agyProgress);
 }

 /** "모델 목록 갱신": the CLI's list again (needs the CLI installed and signed in). */
 override async discover(id:string,authority:LoginAuthority){
  const mine=await this.mine(id);if(!mine)return super.discover(id,authority);
  await authority.assertCurrent();
  await this.antigravity.connect({});
  const next=await this.antigravity.connection();
  return {items:catalog(next??mine),verification:'discovered' as const};
 }
 override async check(id:string,authority:LoginAuthority,input?:unknown):Promise<ConnectionCheckResult>{
  const mine=await this.mine(id);if(!mine)return super.check(id,authority,input);
  const body=z.object({inference:z.boolean().default(true),model:z.string().min(1).max(200).optional()}).strict().safeParse(input??{});
  if(!body.success)throw new AppError('invalid_input','Check options are { inference?: boolean, model?: string }',422);
  const checkedAt=()=>new Date().toISOString(),started=Date.now();
  const probe=await this.antigravity.probe();
  if(!probe.installed)return {ok:false,stage:'models',models:0,code:'provider_not_configured',message:'Antigravity CLI(agy)가 설치되어 있지 않습니다. 설치: '+spec.installCommand,checkedAt:checkedAt()};
  if(probe.login!=='ok')return {ok:false,stage:'models',models:0,code:'provider_reauthentication_required',message:probe.login==='required'?'Antigravity CLI에 로그인되어 있지 않습니다. 터미널에서 '+spec.loginCommand+' 을 실행하세요.':'Antigravity CLI의 로그인 상태를 확인하지 못했습니다: '+(probe.detail??'알 수 없음'),checkedAt:checkedAt()};
  const items=catalog(mine);
  if(!body.data.inference)return {ok:true,stage:'models',models:items.length,checkedAt:checkedAt()};
  const model=body.data.model?findCatalogModel(items,body.data.model):checkModelOrder(items)[0]??items[0];
  if(!model)return {ok:false,stage:'models',models:items.length,model:body.data.model??'',code:'model_unavailable',message:'The model is not advertised by Antigravity CLI',checkedAt:checkedAt()};
  const timeout=AbortSignal.timeout(90_000),signal=authority.signal?AbortSignal.any([timeout,authority.signal]):timeout;
  const request:ModelStreamRequest={context:{systemPrompt:'Connection test. Reply with the single word OK.',messages:[{role:'user',content:'ping',timestamp:Date.now()}],tools:[]},options:{maxTokens:32}} as never;
  try{
   for await(const event of this.run(id,model,request,{signal,assertCurrent:authority.assertCurrent},32)){
    if(event.type==='error'){
     const failed=(event as {error?:{errorMessage?:string;errorCode?:string;providerMessage?:string}}).error??{};
     const classified=isWorkerFailure(failed.errorMessage)?parseProviderFailure(failed.errorMessage):undefined;
     return {ok:false,stage:'inference',models:items.length,model:model.id,code:classified?.code??failed.errorCode??'provider_error',message:(failed.providerMessage??(classified?describeProviderFailure(classified,'Gemini (Antigravity CLI)'):'모델 요청이 실패했습니다')).slice(0,400),checkedAt:checkedAt()};
    }
   }
  }catch(error){
   if(signal.aborted&&authority.signal?.aborted)throw error;
   return {ok:false,stage:'inference',models:items.length,model:model.id,code:timeout.aborted?'provider_timeout':'provider_error',message:(timeout.aborted?'90초 안에 답이 오지 않았습니다':error instanceof Error?error.message:'모델 요청이 실패했습니다').slice(0,400),checkedAt:checkedAt()};
  }
  return {ok:true,stage:'done',models:items.length,model:model.id,ms:Date.now()-started,checkedAt:checkedAt()};
 }
 /** The owner's 새로고침: the quota lines `agy usage --json` gives, kept with the connection ("조회 불가" with a reason when it cannot be read). */
 override async usage(id:string,authority:LoginAuthority,options?:{withoutRequest?:boolean}){
  const mine=await this.mine(id);if(!mine)return super.usage(id,authority,options);
  await authority.assertCurrent();
  const usage=await this.antigravity.readUsage();
  return {...await this.item({...mine,usage}),antigravityUsage:usage} as never;
 }
 /** The automatic reading of the same lines (AntigravityGemini.refreshUsage), used by integration tests and direct callers. True when one was made. */
 async refreshStoredUsage(id:string):Promise<boolean>{return await this.mine(id)?this.antigravity.refreshUsage():false;}
 override async close(){await this.antigravity.close();await super.close();}
 override async inspect(id:string,authority:LoginAuthority){
  const mine=await this.mine(id);if(!mine)return super.inspect(id,authority);
  await authority.assertCurrent();
  const {models:_models,...row}=await this.item(mine);return row as never;
 }
 override async rename(id:string,input:unknown,authority:LoginAuthority){
  const mine=await this.mine(id);if(!mine)return super.rename(id,input,authority);
  const body=Rename.safeParse(input);
  if(!body.success)throw new AppError('invalid_input','Enter a connection name of 1 to 200 characters',422);
  await authority.assertCurrent();
  const {models:_models,...row}=await this.item(await this.antigravity.rename(body.data.name));return row as never;
 }
 override async disconnect(id:string,authority:LoginAuthority){
  const mine=await this.mine(id);if(!mine)return super.disconnect(id,authority);
  await authority.assertCurrent();
  this.health.reset(id);await this.antigravity.remove();return {disconnected:true};
 }
}

/** `GET /api/model-cli/antigravity` (install, version, login, connection, what it can do) and `POST …/connect`. Owner only. */
export function registerAntigravityRoutes(app:FastifyInstance,{models,auth}:{models:AntigravityModelConnectionService;auth:AuthService}){
 const owner=async(request:Parameters<typeof requestHeaders>[0],mutation=false)=>{const headers=requestHeaders(request),principal=await (mutation?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));requireOwner(principal);};
 app.get('/api/model-cli/antigravity',async request=>{await owner(request);return models.status();});
 app.post('/api/model-cli/antigravity/connect',{logLevel:'silent',bodyLimit:4096},async request=>{await owner(request,true);return models.connectAntigravity(request.body);});
}
