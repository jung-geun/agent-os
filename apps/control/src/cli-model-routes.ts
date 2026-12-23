import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {CliModelTierChange,CliModelTiers,CliUsageRange,type CliModelProvider,type CliTierModel} from '@agent-os/contracts/cli-models';
import {effortsOf,NativeTier,type EffortModel,type NativeUsageAccount} from '@agent-os/contracts/native-agent';
import {quotaReading,windowLeft,windowView} from '@agent-os/contracts/stored-quota';
import {groupProviders,providerKey} from '@agent-os/contracts/model-catalog';
import {antigravityGemini} from '@agent-os/contracts/antigravity-gemini';
import {isOllamaProvider} from '@agent-os/contracts/ollama';
import {modelTierView} from './model-tier-view.ts';
import {readAutoSlots,autoTierOf} from './model-allowlist.ts';
import {readModelEscalation,readStartEfforts,startEffortLevels} from './native-model-escalation.ts';
import {SubagentModels,readSubagentModels,pickChildModel,resolveModelName,pinnedCandidate,type Candidate,type PinnedTierModel} from './native-subagent-models.ts';
import {modelRefused,needsPayment,tierOrder,type RouterConnection} from './native-model-router.ts';
import {usageOverview} from './native-model-overview.ts';
import type {CliRouteDeps} from './cli-routes.ts';

const agyProblem='Antigravity CLI(agy)는 텍스트 응답만 지원해 도구를 쓰는 등급의 모델로 지정할 수 없습니다.';
const invalid=(message:string)=>new AppError('invalid_input',message,422);
// Never pass through strings from account labels, provider errors, quota labels, or tool inputs.
const cliPublicName=(name:string,max:number)=>name.length>max||! /^[\p{L}\p{N} ._:/()+-]+$/u.test(name)?'이름 가림':name;

/** The quota lines of one provider: windows with a known value, and what a stored reading says about itself (old, failed, unread). */
function quotaOf(accounts:readonly (NativeUsageAccount|undefined)[],now:number):Pick<CliModelProvider,'quota'|'quotaNotes'>{
 const quota:NonNullable<CliModelProvider['quota']>=[],quotaNotes:NonNullable<CliModelProvider['quotaNotes']>=[];
 for(const [index,account] of accounts.entries()){
  if(!account)continue;
  const reading=quotaReading(account,now);
  // The reason of a failed reading may quote the CLI, so only that it failed is told here.
  if(reading.text)quotaNotes.push({account:index+1,text:reading.state==='failed'?reading.text.split(': ')[0]!:reading.text});
  for(const window of account.windows){
   if(windowLeft(account,window,now)===null)continue;
   // The "·" of our own "Claude·GPT" label is not among the characters a public name may have.
   const name=cliPublicName(window.label.replace('Claude·GPT','Claude/GPT'),40).replace('Claude/GPT','Claude·GPT');
   quota.push({account:index+1,window:name,remaining:window.resetsAt!==null&&window.resetsAt*1000<=now?100:100-window.usedPercent,...account.stored?{reset:windowView(account,window,now).reset}:{}});
  }
 }
 return {quota,...quotaNotes.length?{quotaNotes}:{}};
}

export function registerCliModelRoutes(app:FastifyInstance,local:(request:FastifyRequest)=>void,deps:CliRouteDeps){
 const refreshed=new Map<string,{refreshedAt:string;problem:string|null}>();
 const store=deps.store.get?{get:deps.store.get.bind(deps.store)}:undefined;
 const agent=()=>{
  if(!deps.agent.cliTierRouting||!deps.agent.cliUsageStats)throw new AppError('service_unavailable','모델 등급 서비스가 없습니다.',503);
  return deps.agent as Required<Pick<typeof deps.agent,'cliTierRouting'|'cliUsageStats'>> & typeof deps.agent;
 };
 const catalogue=async()=>{
  if(!deps.models)throw new AppError('service_unavailable','모델 연결 서비스가 없습니다.',503);
  const items=(await deps.models.connections()).items as RouterConnection[];
  return {items,groups:groupProviders(items)};
 };
 const state=async()=>{
  const {items,groups}=await catalogue();
  const [setting,status,escalation]=await Promise.all([readSubagentModels(store),deps.agent.status(),readModelEscalation(store),readAutoSlots(store),readStartEfforts(store)]);
  const own=items.find(item=>item.id===status.config.connectionId),routing=await agent().cliTierRouting(items);
  const view=modelTierView({connections:items,accounts:routing.accounts,config:status.config,background:'light',subagents:setting,escalation});
  return {items,groups,setting,own,routing,view};
 };
 const snapshot=async()=>{
  const {items,groups,setting,own,routing,view}=await state();
  const show=(candidate:Candidate):CliTierModel=>{
   const connection=items.find(item=>item.id===candidate.connectionId),spec=connection?.models.find(m=>m.id===candidate.model) as (EffortModel|undefined);
   const problem=connection?.providerId===antigravityGemini.providerId?agyProblem:connection?.status!=='configured'?'연결되지 않음':
    modelRefused(connection,candidate.model)?'계정이 이 모델을 거부함':needsPayment(connection)?'결제 필요':routing.open(candidate)?null:routing.why(candidate)??'지금 사용할 수 없음';
   return {provider:candidate.provider,providerName:cliPublicName(connection?.label===candidate.providerName?connection.providerId??'기타 연결':candidate.providerName,200),connectionId:candidate.connectionId,model:cliPublicName(candidate.model,256),name:candidate.name?cliPublicName(candidate.name,256):null,billing:candidate.billing,efforts:spec?.reasoning===false?['off']:[...effortsOf(spec)],problem};
  };
  const now=Date.now(),usage=usageOverview(items,{now});
  return CliModelTiers.parse({tiers:tierOrder.map(tier=>{
   const list=setting[tier],pick=pickChildModel(items,{own,tier,setting,...routing});
   const configured=list?.flatMap(entry=>{
    if(typeof entry==='string'){
     const candidate=resolveModelName(groups,entry,own)[0];
     return candidate?[show({...candidate,billing:routing.kind(items.find(c=>c.id===candidate.connectionId)!)})]:[];
    }
    const resolved=pinnedCandidate(groups,entry);
    return [resolved?show(resolved):{...entry,model:cliPublicName(entry.model,256),providerName:cliPublicName(entry.provider,200),name:null,efforts:[],problem:'연결 또는 모델이 목록에 없음'}];
   });
   const chosen=pick?.candidates.find(item=>item.connectionId===pick.binding.connectionId&&item.model===pick.binding.model);
   return {tier,main:list?.length?configured?.[0]??null:chosen?show(chosen):null,fallbacks:configured?.slice(1)??[],auto:!list?.length,effort:view.startEffort[tier],defaultEffort:view.defaultStartEffort[tier]};
  }),providers:groups.slice(0,50).map(group=>({key:group.key,name:cliPublicName(group.providerId&&group.name!==group.connections[0]?.label?group.name:group.providerId??'기타 연결',200),accounts:group.connections.length,refreshable:!!deps.models?.discover,...(refreshed.get(group.key)??{refreshedAt:null,problem:null}),
   ...quotaOf(group.connections.map(connection=>usage.providers.flatMap(p=>p.accounts).find(account=>account.connectionId===connection.id)),now),
   models:group.connections.flatMap(connection=>connection.models.map(model=>({...show({provider:group.key,providerName:group.name,connectionId:connection.id,model:model.id,name:model.name,billing:routing.kind(connection),pinned:true}),tier:autoTierOf(model)}))).slice(0,500)}))});
 };
 app.get('/api/cli/model-tiers',request=>{local(request);return snapshot();});
 // Serialize the CLI's read/modify/write changes so simultaneous changes to different tiers do not clobber one another.
 let writes=Promise.resolve();
 app.put('/api/cli/model-tiers/:tier',async request=>{
  local(request);
  const {tier}=z.object({tier:NativeTier}).parse(request.params),change=CliModelTierChange.parse(request.body);
  if(change.effort&&!startEffortLevels.some(level=>level===change.effort))throw invalid('시작 effort는 low, medium, high만 설정할 수 있습니다.');
  if(change.main===null&&change.fallbacks?.length)throw invalid('자동 선택에는 대체 모델을 지정할 수 없습니다.');
  const write=writes.then(async()=>{
   const {items,groups,setting,own,routing,view}=await state();
   const pin=(choice:{connectionId:string;model:string}):PinnedTierModel=>{
    const connection=items.find(item=>item.id===choice.connectionId);
    if(connection?.providerId===antigravityGemini.providerId)throw invalid(agyProblem);
    if(!connection?.models.some(model=>model.id===choice.model))throw invalid('해당 연결의 정확한 모델을 다시 선택하세요.');
    const billing=routing.kind(connection);
    if(billing==='api'&&setting.api==='never')throw invalid('현재 하위 에이전트 설정이 API 키 사용을 금지합니다.');
    return {...choice,provider:providerKey(connection),billing};
   };
   const set=(key:string,value:unknown)=>deps.settings.ownerSet({key,value,reason:'CLI 모델 등급 변경'});
   const modelsChanged=change.main!==undefined||change.fallbacks!==undefined;
   if(modelsChanged){
    const ordered=new Set(setting.ordered),next={...setting};
    if(change.main===null){delete next[tier];ordered.delete(tier);}
    else{
     const current=setting[tier]??[],candidate=pickChildModel(items,{own,tier,setting,...routing})?.binding;
     const choice=change.main??current[0]??candidate;
     const convert=(item:string|{connectionId:string;model:string},index:number)=>{
      if(typeof item!=='string'){
       if('billing' in item)return item as PinnedTierModel;
       const retained=current.find((p):p is PinnedTierModel=>typeof p!=='string'&&p.connectionId===item.connectionId&&p.model===item.model);
       if(retained)return retained;
       const exact=pin({connectionId:item.connectionId,model:item.model});
       if(index===0&&!change.main&&exact.billing==='api')throw invalid('유료 API 주 모델은 직접 선택하세요.');
       return exact;
      }
      const found=resolveModelName(groups,item,own)[0];
      if(!found)throw invalid('기존 모델을 찾을 수 없습니다. 먼저 주 모델을 다시 지정하세요.');
      const exact=pin({connectionId:found.connectionId,model:found.model});
      if(exact.billing==='api')throw invalid('기존 후보를 유료 API로 자동 고정하지 않습니다. 해당 모델을 직접 선택하세요.');
      return exact;
     };
     if(!choice)throw invalid('주 모델을 먼저 지정하세요.');
     const list=[choice,...change.fallbacks??current.slice(1)].map(convert);
     if(new Set(list.map(p=>JSON.stringify([p.connectionId,p.model]))).size!==list.length)throw invalid('같은 모델과 연결을 중복 지정할 수 없습니다.');
     next[tier]=list;ordered.add(tier);
    }
    if(ordered.size)next.ordered=[...ordered];else delete next.ordered;
    await set('agent.subagentModels',SubagentModels.parse(next));
   }
   try{if(change.effort)await set('agent.modelTierEfforts',{...view.startEffort,[tier]:change.effort});}
   catch(error){if(modelsChanged)await set('agent.subagentModels',setting);throw error;}
   return snapshot();
  });
  writes=write.then(()=>{},()=>{});
  return write;
 });
 app.post('/api/cli/model-providers/:key/refresh',async request=>{
  local(request);
  const {key}=z.object({key:z.string().min(1).max(200)}).parse(request.params),{groups}=await catalogue();
  const group=groups.find(item=>item.key===key);
  if(!group)throw new AppError('not_found','프로바이더가 없습니다.',404);
  if(!deps.models?.discover)throw new AppError('service_unavailable','모델 목록 갱신 서비스가 없습니다.',503);
  const models=deps.models;
  const results=await Promise.allSettled(group.connections.map(async account=>{
   const authority={assertCurrent:async()=>{local(request);}};
   if(isOllamaProvider(account.providerId)&&deps.ollama){const result=await deps.ollama.refresh(account.id,authority);if(!result.reachable||result.discoverError)throw new Error('갱신 실패');}
   else await models.discover!(account.id,authority);
  }));
  const failed=results.filter(item=>item.status==='rejected').length;
  refreshed.set(key,{refreshedAt:new Date().toISOString(),problem:failed?`${results.length}개 연결 중 ${failed}개 갱신 실패`:null});
  return snapshot();
 });
 app.get('/api/cli/stats',request=>{
  local(request);
  return agent().cliUsageStats(z.object({range:CliUsageRange.default('24h')}).parse(request.query??{}).range);
 });
}
