import {frontierFiltered,permitsModel,readSubagentModels} from './native-subagent-models.ts';
import {reauthenticationCode,reauthenticationRequired} from './provider-health.ts';
import type {Binding} from './native-failover.ts';
import {redactSecretPatterns} from './secret-patterns.ts';
import {AppError,type ModelSpec,type ModelStreamRequest} from '@agent-os/contracts';
import {effortsOf} from '@agent-os/contracts/native-agent';
import type {z} from 'zod';
import {HostAssistant} from '../../../packages/runner/src/harness/pi-model-stream.ts';
import type {NativeModels} from './native-agent.ts';
import {autoEligible} from './model-allowlist.ts';
import {pickTierModel,type RouterConnection} from './native-model-router.ts';
import {LlmRedaction,redactedStream} from './llm-redaction.ts';
import {safety} from './safety-runtime.ts';
import {isOllamaProvider} from '@agent-os/contracts/ollama';
import {ollamaLightChoice} from './ollama-light.ts';

/*
 * One short request to the small ("light" tier) model, without tools, for AgentOS's own background jobs (skill-workshop.ts,
 * agent-vault-dream.ts). It goes the same way as the agent's title and side requests (NativeAgentService.titleRequest): the central
 * model connections' `streamApproved`, the default model's connection, its light-tier family member (Haiku, Luna, Flash-Lite, …)
 * or else its cheapest small-looking model, then the default model itself. Reasoning is off where the model allows it.
 */
export interface LightModelHost {
 recoverBackgroundModel?:(from:Binding,attempted:readonly Binding[])=>Promise<Binding|null>;
 /** The agent's configuration (NativeAgentService.status): its default connection and model. */
 status():Promise<{config:{enabled?:boolean;connectionId?:string|null|undefined;model?:string|null|undefined}}>;
 /** `store`: the private store, for agent.redactLlm (secrets in the prompt become placeholders, llm-redaction.ts). */
 options:{models:NativeModels;store?:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}};
 /** The owner's 먼저 쓰기 account for a request naming `choice` (NativeAgentService.firstAccount, account-first.ts). */
 firstAccount?(choice:{connectionId:string;model:string}):Promise<string>;
}
export interface LightResult {text:string;model:string|null;problem:string|null}
type Spec=z.infer<typeof ModelSpec>;
const smallName=/haiku|luna|(?:^|[-_.\s])(?:mini|nano|flash|lite|small|instant)(?=$|[-_.\s])/i;

/** The configured background choice: an opted-in local model, otherwise the default provider's light tier.
 * Never infer a light model by name or fall back to the default conversation model. */
export async function backgroundLightModel(models:Pick<NativeModels,'connections'|'models'>,store:Pick<NonNullable<LightModelHost['options']['store']>,'get'>|undefined,connectionId:string|null|undefined,first?:LightModelHost['firstAccount']):Promise<{connectionId:string;spec:Spec}|null>{
 const policy=await readSubagentModels(store);
 const connections=frontierFiltered(policy,(await models.connections()).items as RouterConnection[]);
 const own=connections.find(item=>item.id===connectionId);
 const choice=await ollamaLightChoice(store,connections)??(own?pickTierModel(connections,own,'light')??(reauthenticationRequired(own)?pickTierModel([{...own,health:undefined}],own,'light'):null):null);
 if(!choice)return null;
 const using=await first?.(choice)??choice.connectionId;
 const spec=(await models.models(using)).items.find(item=>item.id===choice.model&&item.input.includes('text'));
 return spec&&permitsModel(policy,spec,spec.provider)?{connectionId:using,spec}:null;
}

/** Continue only a confirmed sign-in failure; other failures keep the caller's existing behavior. */
export async function backgroundWithRecovery<T>(models:Pick<NativeModels,'models'>,from:Binding,spec:Spec,recover:LightModelHost['recoverBackgroundModel'],ask:(id:string,spec:Spec)=>Promise<T>,signal?:AbortSignal):Promise<T>{
 let current=from,currentSpec=spec;
 const attempted:Binding[]=[];
 for(;;){
  attempted.push(current);
  try{return await ask(current.connectionId,currentSpec);}
  catch(error){
   if(!(error instanceof AppError)||error.code!==reauthenticationCode||!recover||attempted.length>=10||signal?.aborted)throw error;
   const next=await recover(from,attempted);
   if(!next||attempted.some(item=>item.connectionId===next.connectionId&&item.model===next.model))throw error;
   const found=(await models.models(next.connectionId)).items.find(item=>item.id===next.model&&item.input.includes('text'));
   if(!found)throw error;
   current=next;currentSpec=found;
  }
 }
}

/** A bounded, tool-free background summary with sign-in recovery. */
export async function backgroundSummary(host:LightModelHost,system:string,content:string,signal:AbortSignal):Promise<string>{
 const {config}=await host.status();
 if(config.enabled===false||signal.aborted)return '';
 const models=host.options.models,model=await backgroundLightModel(models,host.options.store,config.connectionId,host.firstAccount&&(choice=>host.firstAccount!(choice)));
 if(!model||signal.aborted)return '';
 const result=await backgroundWithRecovery(models,{connectionId:model.connectionId,model:model.spec.id},model.spec,host.recoverBackgroundModel,(id,spec)=>request(models,id,spec,system,content,{maxTokens:600,timeoutMs:30_000,signal},host.options.store),signal).catch(error=>{
  if(error instanceof AppError&&error.code===reauthenticationCode)return {text:''};
  throw error;
 });
 return result.text;
}

/** One tool-free diagnostic call, never a failover or an authentication retry. */
export async function backgroundDiagnosis(host:LightModelHost,system:string,content:string,signal:AbortSignal):Promise<string>{
 const {config}=await host.status();
 if(config.enabled===false||signal.aborted)return '';
 const model=await backgroundLightModel(host.options.models,host.options.store,config.connectionId);
 if(!model||signal.aborted)return '';
 return (await request(host.options.models,model.connectionId,model.spec,system,content,{maxTokens:600,timeoutMs:30_000,signal},host.options.store)).text;
}

/** The models to try, best first: the light tier of the default model's family, the cheapest small-looking model, the default model. */
export async function lightCandidates(host:LightModelHost):Promise<{connectionId:string;spec:Spec}[]>{
 const {config}=await host.status();
 if(!config.connectionId||!config.model)return [];
 const models=host.options.models,connectionId=config.connectionId;
 const policy=await readSubagentModels(host.options.store);
 const connections=frontierFiltered(policy,(await models.connections().catch(()=>({items:[]}))).items as RouterConnection[]);
 const own=connections.find(item=>item.id===connectionId);
 const tier=own?pickTierModel(connections,own,'light'):null;
 const out:{connectionId:string;spec:Spec}[]=[];
 const use=async(connection:string,model:string)=>await host.firstAccount?.({connectionId:connection,model})??connection;
 const add=async(connection:string,model:string|undefined,pick?:(items:Spec[])=>Spec|undefined)=>{
  const items=(await models.models(connection).catch(()=>({items:[] as Spec[]}))).items;
  const spec=pick?pick(items):items.find(item=>item.id===model);
  if(spec&&permitsModel(policy,spec,spec.provider)&&spec.input.includes('text')&&!out.some(item=>item.connectionId===connection&&item.spec.id===spec.id))out.push({connectionId:connection,spec});
 };
 // A local Ollama model the owner switched on for background requests goes first (ollama-light.ts; off by default).
 const local=await ollamaLightChoice(host.options.store,connections);
 if(local)await add(local.connectionId,local.model);
 if(tier)await add(await use(tier.connectionId,tier.model),tier.model);
 const main=await use(connectionId,config.model);
 // On an Ollama connection no other model is picked by its name: the default model itself answers (docs/ollama.md).
 if(!isOllamaProvider(own?.providerId))await add(main,undefined,items=>items.filter(item=>item.input.includes('text')&&permitsModel(policy,item,item.provider)&&autoEligible(item)&&smallName.test(item.id)).sort((a,b)=>a.cost.input+a.cost.output-b.cost.input-b.cost.output)[0]);
 await add(main,config.model);
 return out;
}

/** What the light model answers to one prompt; '' with the problem when no candidate answered. Never throws for a model failure. */
export async function lightText(host:LightModelHost,system:string,content:string,options:{maxTokens?:number;timeoutMs?:number;signal?:AbortSignal}={}):Promise<LightResult>{
 const candidates=await lightCandidates(host).catch(()=>[]);
 if(!candidates.length)return {text:'',model:null,problem:'기본 모델이 선택되지 않았습니다.'};
 let problem='no reply';
 for(const {connectionId,spec} of candidates){
  if(options.signal?.aborted)break;
  const result=await backgroundWithRecovery(host.options.models,{connectionId,model:spec.id},spec,host.recoverBackgroundModel,(id,model)=>request(host.options.models,id,model,system,content,options,host.options.store),options.signal).catch((error:unknown)=>({text:'',problem:error instanceof Error?error.message:String(error)}));
  if(result.text)return {text:result.text,model:spec.id,problem:null};
  problem=spec.id+': '+result.problem;
 }
 return {text:'',model:null,problem};
}

async function request(models:NativeModels,connectionId:string,spec:Spec,system:string,content:string,options:{maxTokens?:number;timeoutMs?:number;signal?:AbortSignal},store?:LightModelHost['options']['store']):Promise<{text:string;problem:string}>{
 const efforts=effortsOf(spec),lowest=spec.reasoning===false||efforts.includes('off')?undefined:efforts.find(level=>level!=='off');
 const maxTokens=Math.min(spec.maxTokens,options.maxTokens??2048)+(lowest?2048:0);
 const body:ModelStreamRequest=JSON.parse(JSON.stringify({context:{systemPrompt:system,messages:[{role:'user',content,timestamp:Date.now()}],tools:[]},options:{maxTokens:Math.min(spec.maxTokens,maxTokens),...lowest?{reasoning:lowest}:{}}}));
 const timeout=AbortSignal.timeout(options.timeoutMs??90_000),signal=options.signal?AbortSignal.any([timeout,options.signal]):timeout;
 let text='',problem='no reply';
 // These jobs belong to no conversation: their placeholders live for this one request.
 const redactor=await new LlmRedaction(store,()=>safety.knownSecrets()).forScope(null);
 for await(const event of redactedStream(redactor,body,masked=>models.streamApproved(connectionId,spec.id,masked,{signal,assertCurrent:async()=>{if(options.signal?.aborted)throw new AppError('cancelled','취소되었습니다.',409);}}))){
  if(event.type==='error'){
   const failed=HostAssistant.safeParse(event.error);
   return {text:'',problem:failed.success?(failed.data.errorCode?failed.data.errorCode+': ':'')+(failed.data.errorMessage??'error'):'error'};
  }
  if(event.type==='done'){
   const reply=HostAssistant.parse(event.message);
   text=reply.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('').trim();
   if(!text)problem='empty reply (stop: '+reply.stopReason+')';
  }
 }
 return {text,problem};
}

/** The first JSON object in a model's reply (bare, or in a ```json block); null when there is none. */
export function jsonOf(text:string):Record<string,unknown>|null{
 const fenced=/```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
 for(const candidate of [fenced,text]){
  if(!candidate)continue;
  const start=candidate.indexOf('{'),end=candidate.lastIndexOf('}');
  if(start<0||end<=start)continue;
  try{const value=JSON.parse(candidate.slice(start,end+1)) as unknown;if(value&&typeof value==='object'&&!Array.isArray(value))return value as Record<string,unknown>;}catch{/* next */}
 }
 return null;
}

/*
 * Secret-looking text is replaced before anything leaves for a model or is stored: API keys and tokens of the usual providers, JWTs,
 * bearer and basic credentials, key=value secrets, private keys, credentials in URLs, token-looking query values and path segments.
 */
// The shared shapes (secret-patterns.ts: keys, tokens, JWTs, bearer, URL credentials, hashes, long opaque tokens), then the rules that
// read the context: "Token …", key=value secrets, token-looking query values and path segments.
const contextPatterns:[RegExp,string][]=[
 [/\b(Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi,'$1 [redacted]'],
 [/\b((?:api[_-]?key|access[_-]?key|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|password|passwd|pwd|auth)["']?\s*[:=]\s*)["']?[^\s"',;&]{4,}["']?/gi,'$1[redacted]'],
 [/([?&](?:key|token|sig|signature|secret|access_token|auth|code)=)[^\s&#]+/gi,'$1[redacted]'],
 // A path segment that is a long random-looking string (a token or session id in a path or URL).
 [/(\/)(?=[A-Za-z0-9_-]{32,}(?:[/\s?#"'`)]|$))(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}/g,'$1[redacted]'],
];
export function redactSecrets(text:string,home?:string):string{
 let out=redactSecretPatterns(text).text;
 for(const [pattern,replacement] of contextPatterns)out=out.replace(pattern,replacement);
 // The owner's home folder reads as ~ so a draft never carries the account name.
 if(home&&home.length>1)out=out.split(home.replace(/\/+$/,'')+'/').join('~/');
 out=out.replace(/\/Users\/[^/\s]+\//g,'~/').replace(/\/home\/[^/\s]+\//g,'~/');
 return out;
}
