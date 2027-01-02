import type {NativeQuestion} from '@agent-os/contracts/native-agent';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {neonModelId} from '@agent-os/contracts/antigravity-gemini';
import {groupProviders} from '@agent-os/contracts/model-catalog';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {autoTierFor,findModel,pickTierModel,tierOf,type Choice,type RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {accountWeights,candidatesOf} from '../../apps/control/src/native-account-balancer.ts';
import {modelTiers,rankTierModels,tierEntry} from '../../apps/control/src/model-tiers.ts';
import {SubagentModels,availability,billingKind,billingNote,groupsBy,namesFrontier,pickChildModel,resolveModelName,subagentModelSettingRows,subagentModelsFile,tierCandidates,readSubagentModels,permitsBinding,type Candidate,type SubagentModels as Setting} from '../../apps/control/src/native-subagent-models.ts';
import {defaultAutoSlots,modelTiersFile,useAutoSlots} from '../../apps/control/src/model-allowlist.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

/*
 * Sub-agent models across providers (2026-12-18): fake connections, each with a small, a middle and a large model. Claude and
 * Codex are subscriptions (OAuth), Gemini an API key unless a test says otherwise: children go to the subscriptions, the API
 * key only when no subscription can serve (owner request "구독 계정들만 먼저 LB로 거치고 api들은 fallback으로만").
 */
const C='11111111-1111-4111-8111-111111111111',O='22222222-2222-4222-8222-222222222222',G='33333333-3333-4333-8333-333333333333',CK='44444444-4444-4444-8444-444444444444';
type Spec=z.infer<typeof ModelSpec>;
const spec=(id:string,name:string,provider:string,efforts?:Spec['efforts']):Spec=>({...nativeSpec,id,name,provider,reasoning:true,...efforts?{efforts}:{}});
const claudeSpecs=[spec('claude-haiku-5-5','Claude Haiku 5.5','anthropic'),spec('claude-sonnet-5-5','Claude Sonnet 5.5','anthropic'),spec('claude-opus-5-5','Claude Opus 5.5','anthropic')];
const specs:Record<string,Spec[]>={
 [C]:claudeSpecs,
 [CK]:claudeSpecs,
 [O]:[spec('gpt-6-luna','GPT-6 Luna','openai-codex'),spec('gpt-5.4-mini','GPT-5.4 mini','openai-codex'),spec('gpt-6.1-terra','GPT-6.1 Terra','openai-codex'),spec('gpt-6.2-sol','GPT-6.2 Sol','openai-codex'),spec('gpt-6.3-astra','GPT-6.3 Astra','openai-codex')],
 // Gemini here knows low..high only: a wanted xhigh becomes high, minimal becomes low.
 [G]:[spec('gemini-3.5-flash-lite','Gemini 3.5 Flash-Lite','google',['low','medium','high']),spec('gemini-3.8-flash','Gemini 3.8 Flash','google',['low','medium','high']),spec('gemini-3.1-pro-preview','Gemini 3.1 Pro','google',['low','medium','high'])],
};
const now=Date.now();
const spent={account:{state:'ok',usage:{checkedAt:new Date(now).toISOString(),fiveHour:{usedPercent:100,resetsAt:Math.round(now/1000+3600)},sevenDay:{usedPercent:40,resetsAt:Math.round(now/1000+86400*3)}}}};
const conn=(id:string,providerId:string,label:string,extra:Partial<RouterConnection>={}):RouterConnection=>({id,label,providerId,status:'configured',models:specs[id]!.map(({id:model,name})=>({id:model,name})),...extra});
/** Claude and Codex subscriptions, Gemini by API key (or by a subscription sign-in with gemini 'oauth'). */
const three=(gemini='api-key')=>[conn(C,'anthropic','Claude a',{methodId:'oauth'}),conn(O,'openai-codex','Codex b',{methodId:'oauth'}),conn(G,'google','Gemini c',{methodId:gemini})];
const parse=(value:unknown):Setting=>SubagentModels.parse(value);
const always=()=>true;
/** The balancer's own account rows (subscriptions first within a provider), with these connections out of quota or quarantined. */
const balancerRows=(list:RouterConnection[],blocked:Record<string,'spent'|'quarantined'>={})=>{
 const at=(item:RouterConnection):RouterConnection=>blocked[item.id]==='spent'?{...item,...spent}:blocked[item.id]==='quarantined'?{...item,health:{state:'quarantined',code:'provider_auth',reason:'test',since:new Date(now).toISOString(),until:new Date(now+600_000).toISOString()}}:item;
 const live=list.map(at);
 return {...availability((choice:Choice)=>accountWeights(candidatesOf(live,choice),{now,model:choice.model})),quotaConfirmed:(item:RouterConnection)=>blocked[item.id]==='spent'};
};

// Gemini has no slots by default (model-allowlist.ts: automatic choices use only Claude and OpenAI's listed families); these tests are about
// the spread over all providers, so the owner's slots (agent.modelTiers) add Gemini's.
const withGemini={...defaultAutoSlots,google:{light:['flash-lite'],standard:['hydrogen','flash'],heavy:['carbon','neon','pro']}};
beforeEach(()=>{useAutoSlots(withGemini);});
afterEach(()=>{useAutoSlots();});

describe('sub-agent model choice',()=>{
 it('groups every provider\'s models by size, subscriptions first',()=>{
  const list=three(),own=list[0]!;
  const models=(tier:'light'|'standard'|'heavy')=>tierCandidates(list,tier,parse({}),own).map(item=>item.model);
  expect(models('light')).toEqual(['claude-haiku-5-5','gpt-6-luna','gemini-3.5-flash-lite']);
  // The tier table: GPT-6.2 Sol is standard (before Terra); OpenAI has no heavy model (Sol stands in, never Astra); Gemini 3.1 Pro stays heavy for its generation.
  expect(models('standard')).toEqual(['claude-sonnet-5-5','gpt-6.2-sol','gemini-3.8-flash']);
  expect(models('heavy')).toEqual(['claude-opus-5-5','gpt-6.2-sol','gemini-3.1-pro-preview']);
  expect(tierCandidates(list,'light',parse({}),own).map(item=>item.billing)).toEqual(['subscription','subscription','api']);
 });

 it('spreads consecutive children over the subscriptions only, fewest working first, and skips those that cannot serve',()=>{
  const list=three(),own=list[0]!,rotation=new Map<string,number>();
  const pick=(open:(item:Candidate)=>boolean=always,load=new Map<string,number>())=>pickChildModel(list,{own,tier:'light',setting:parse({}),open,load,rotation})!;
  const models=Array.from({length:4},()=>pick()).map(item=>item.binding.model);
  // Gemini is an API key: never picked while a subscription can serve.
  expect(models).toEqual(['claude-haiku-5-5','gpt-6-luna','claude-haiku-5-5','gpt-6-luna']);
  expect(pick(always,new Map([['anthropic',2],['openai-codex',1]]))).toMatchObject({binding:{model:'gpt-6-luna'},billing:'subscription'});
  // A subscription provider out of quota or quarantined is skipped while another subscription can serve — still not the API key.
  const blocked=(item:Candidate)=>item.connectionId!==O;
  expect(new Set(Array.from({length:4},()=>pick(blocked).binding.model))).toEqual(new Set(['claude-haiku-5-5']));
  // Nothing can serve: still a subscription candidate (the balancer then reports the soonest recovery), not the API key.
  expect(pick(()=>false).binding.model).toMatch(/haiku|luna/);
 });

 it('shares heavy work between Opus and Sol whichever of the two the main agent runs on, and never picks Astra for it',()=>{
  const list=three();
  for(const own of [list[0]!,list[1]!]){
   const rotation=new Map<string,number>(),pick=(load=new Map<string,number>())=>pickChildModel(list,{own,tier:'heavy',setting:parse({}),open:always,load,rotation})!;
   expect(new Set([pick(),pick()].map(item=>item.binding.model))).toEqual(new Set(['claude-opus-5-5','gpt-6.2-sol']));
   expect(pick(new Map([['anthropic',3],['openai-codex',1]]))).toMatchObject({binding:{model:'gpt-6.2-sol'},standIn:'standard'});
   expect(pick(new Map([['anthropic',1],['openai-codex',3]]))).toMatchObject({binding:{model:'claude-opus-5-5'}});
  }
  expect(['openai:astra','gpt-6.3-astra','openai:frontier'].map(name=>namesFrontier(list,name))).toEqual([true,true,true]);
  expect(['openai:sol','claude:opus','claude:heavy'].map(name=>namesFrontier(list,name))).toEqual([false,false,false]);
 });

 it('leaves the text-only Antigravity CLI out of automatic picks, keeps explicit choices, and opens no paid route for it',()=>{
  const agy:RouterConnection={id:G,label:'Gemini CLI',providerId:'antigravity-cli',methodId:'cli-login',status:'configured',models:[{id:'gemini-3.8-flash',name:'Gemini 3.8 Flash'}]};
  const claude=conn(C,'anthropic','Claude a',{methodId:'oauth'}),codex=conn(O,'openai-codex','Codex b',{methodId:'oauth'}),key=conn(CK,'anthropic','Claude key',{methodId:'api-key'});
  const list=[claude,codex,agy],rotation=new Map<string,number>();
  const pick=(from:RouterConnection[],extra:{model?:string;setting?:Setting;open?:(item:Candidate)=>boolean}={})=>
   pickChildModel(from,{own:claude,tier:'standard',setting:parse({}),open:always,load:new Map(),rotation,...extra});
  expect(Array.from({length:4},()=>pick(list)!.binding.model)).toEqual(['claude-sonnet-5-5','gpt-6.2-sol','claude-sonnet-5-5','gpt-6.2-sol']);
  // Named by the main agent or in the owner's list: used as named.
  expect(pick(list,{model:'gemini:flash'})!.binding.connectionId).toBe(G);
  expect(pick(list,{setting:parse({standard:['gemini:flash']})})!.binding.connectionId).toBe(G);
  // The only subscription left is the CLI: no API key takes its place, mix (the owner's opt-in) still does.
  const paid=[agy,key];
  expect(pick(paid)).toBeNull();
  expect(pick(paid,{setting:parse({api:'mix'})})).toBeNull();
  expect(pick([claude,agy,key],{open:item=>item.connectionId!==C})).toBeNull();
  // A CLI that cannot serve either changes nothing: the usual fallback.
  expect(pick([claude,agy,key],{open:item=>item.billing==='api'})).toMatchObject({billing:'subscription'});
 });

 it('excludes Ollama from automatic child picks but honors the owner tier list',()=>{
  const claude=conn(C,'anthropic','Claude',{methodId:'oauth'});
  for(const providerId of ['ollama','ollama-cloud']){
   const local:RouterConnection={id:O,label:'Ollama fixture',providerId,methodId:'no-auth',status:'configured',models:[{id:'gpt-6.2-sol',name:'GPT-6.2 Sol'}]};
   const pick=(setting:Setting)=>pickChildModel([claude,local],{own:claude,tier:'standard',setting,open:always,load:new Map(),rotation:new Map()});
   expect(pick(parse({}))?.binding.connectionId).toBe(C);
   expect(pick(parse({standard:[providerId+'/gpt-6.2-sol']}))?.binding.connectionId).toBe(O);
  }
 });

 it('spreads over all three when all three are subscriptions',()=>{
  const list=three('oauth'),own=list[0]!,rotation=new Map<string,number>();
  const pick=()=>pickChildModel(list,{own,tier:'light',setting:parse({}),open:always,load:new Map(),rotation})!.binding.model;
  expect([pick(),pick(),pick(),pick()]).toEqual(['claude-haiku-5-5','gpt-6-luna','gemini-3.5-flash-lite','claude-haiku-5-5']);
 });

 it('falls back to the API key only when every subscription candidate is confirmed spent, and says why',()=>{
  const list=three(),own=list[0]!;
  const pick=(blocked:Record<string,'spent'|'quarantined'>)=>{const {open,why,quotaConfirmed}=balancerRows(list,blocked);return pickChildModel(list,{own,tier:'standard',setting:parse({}),open,why,quotaConfirmed,load:new Map(),rotation:new Map()})!;};
  expect(pick({[C]:'spent'})).toMatchObject({binding:{connectionId:O,model:'gpt-6.2-sol'},billing:'subscription'});
  const both=pick({[C]:'spent',[O]:'spent'});
  expect(both).toMatchObject({binding:{connectionId:G,model:'gemini-3.8-flash'},billing:'api'});
  expect(billingNote(both)).toContain(both.fallback);
  const mixed=pick({[C]:'spent',[O]:'quarantined'});
  expect(mixed.billing).toBe('subscription');
  expect(mixed.fallback).toBeUndefined();
  // No subscription offers the tier at all: the API key, with that reason.
  const geminiOnly=[conn(G,'google','Gemini c',{methodId:'api-key'})];
  expect(pickChildModel(geminiOnly,{tier:'light',setting:parse({}),open:always,load:new Map(),rotation:new Map()})).toBeNull();
 });

 it('uses a provider\'s subscription before its own API key (the balancer\'s rule), and the key when the subscription is spent',()=>{
  const list=[conn(C,'anthropic','Claude sub',{methodId:'oauth'}),conn(CK,'anthropic','Claude key',{methodId:'api-key'})];
  const pick=(blocked:Record<string,'spent'>={},model?:string)=>{const {open,why,quotaConfirmed}=balancerRows(list,blocked);return pickChildModel(list,{tier:'light',...model?{model}:{},setting:parse({}),open,why,quotaConfirmed,load:new Map(),rotation:new Map()})!;};
  expect(pick()).toMatchObject({binding:{connectionId:C,model:'claude-haiku-5-5'},billing:'subscription'});
  expect(pick({[C]:'spent'})).toMatchObject({binding:{connectionId:CK,model:'claude-haiku-5-5'},billing:'api',fallback:expect.any(String)});
  // A model the main agent names: the subscription connection offering it first, the API key only when it cannot serve.
  expect(pick({},'claude-opus-5-5')).toMatchObject({binding:{connectionId:C,model:'claude-opus-5-5'},billing:'subscription',named:true});
  expect(pick({[C]:'spent'},'claude-opus-5-5')).toMatchObject({binding:{connectionId:CK},billing:'api',named:true});
 });

 it('requires quota evidence even with api "mix" and never uses them with api "never"',()=>{
  const list=three(),own=list[0]!;
  const mix=parse({api:'mix'}),never=parse({api:'never'}),rotation=new Map<string,number>();
  const picks=Array.from({length:3},()=>pickChildModel(list,{own,tier:'light',setting:mix,open:always,load:new Map(),rotation})!);
  expect(picks.map(item=>item.binding.model)).toEqual(['claude-haiku-5-5','gpt-6-luna','claude-haiku-5-5']);
  expect(picks[2]!.billing).toBe('subscription');
  // never: even with both subscriptions blocked the child stays on a subscription; a model only an API key offers is refused.
  expect(tierCandidates(list,'light',never,own).map(item=>item.model)).toEqual(['claude-haiku-5-5','gpt-6-luna']);
  expect(pickChildModel(list,{own,tier:'light',setting:never,open:()=>false,load:new Map(),rotation:new Map()})!.billing).toBe('subscription');
  expect(()=>pickChildModel(list,{own,tier:'light',model:'gemini:flash',setting:never,open:always,load:new Map(),rotation:new Map()})).toThrow(/API key/);
  expect(pickChildModel([conn(G,'google','Gemini c',{methodId:'api-key'})],{tier:'light',setting:never,open:always,load:new Map(),rotation:new Map()})).toBeNull();
 });

 it('resolves the names and aliases the main agent uses',()=>{
  const list=three(),own=list[0]!,groups=groupProviders(list,{first:'anthropic'});
  const first=(name:string)=>resolveModelName(groups,name,own)[0]?.model;
  expect(first('claude:haiku')).toBe('claude-haiku-5-5');
  expect(first('openai:luna')).toBe('gpt-6-luna');
  expect(first('openai:mini')).toBe('gpt-5.4-mini');
  expect(first('gemini:flash')).toBe('gemini-3.8-flash');
  expect(first('gemini:flash-lite')).toBe('gemini-3.5-flash-lite');
  expect(first('gemini:light')).toBe('gemini-3.5-flash-lite');
  expect(first('codex:heavy')).toBe('gpt-6.2-sol');
  expect(first('codex:frontier')).toBe('gpt-6.3-astra');
  expect(first('codex:standard')).toBe('gpt-6.2-sol');
  expect(first('codex/gpt-6.1-terra')).toBe('gpt-6.1-terra');
  expect(first('gemini-3.1-pro-preview')).toBe('gemini-3.1-pro-preview');
  expect(first('sonnet')).toBe('claude-sonnet-5-5');
  expect(first('terra')).toBe('gpt-6.1-terra');
  expect(resolveModelName(groups,'muse:spark',own)).toEqual([]);
  expect(()=>pickChildModel(list,{own,tier:'standard',model:'muse:spark',setting:parse({}),open:always,load:new Map(),rotation:new Map()})).toThrow(/No connected model matches/);
  // The named model keeps its own tier.
  expect(pickChildModel(list,{own,tier:'standard',model:'openai:luna',setting:parse({}),open:always,load:new Map(),rotation:new Map()})).toMatchObject({binding:{connectionId:O,model:'gpt-6-luna'},tier:'light',named:true,billing:'subscription'});
  // Named on an API key only: used, and the reply says it is the API fallback.
  const gemini=pickChildModel(list,{own,tier:'standard',model:'google:flash',setting:parse({}),open:always,load:new Map(),rotation:new Map()})!;
  expect(billingNote(gemini)).toBe('API');
 });

 it('follows the owner\'s candidates, order and exclusions',()=>{
  const list=three(),own=list[0]!;
  // Default (api fallback): the owner's order within each layer, the subscriptions first.
  const ordered=parse({mode:'ordered',light:['gemini:flash-lite','claude:haiku']});
  expect(tierCandidates(list,'light',ordered,own).map(item=>item.model)).toEqual(['claude-haiku-5-5','gemini-3.5-flash-lite']);
  expect(pickChildModel(list,{own,tier:'light',setting:ordered,open:always,load:new Map(),rotation:new Map()})!.binding.model).toBe('claude-haiku-5-5');
  expect(pickChildModel(list,{own,tier:'light',setting:ordered,open:item=>item.connectionId!==C,load:new Map(),rotation:new Map()})!.binding.model).toBe('claude-haiku-5-5');
  // api mix: the owner's order as written, API key included.
  const mixed=parse({mode:'ordered',api:'mix',light:['gemini:flash-lite','claude:haiku']});
  expect(tierCandidates(list,'light',mixed,own).map(item=>item.model)).toEqual(['gemini-3.5-flash-lite','claude-haiku-5-5']);
  expect(pickChildModel(list,{own,tier:'light',setting:mixed,open:always,load:new Map(),rotation:new Map()})!.binding.model).toBe('claude-haiku-5-5');
  expect(tierCandidates(list,'heavy',parse({exclude:['google','openai:astra']}),own).map(item=>item.model)).toEqual(['claude-opus-5-5','gpt-6.2-sol']);
  expect(tierCandidates(list,'light',parse({exclude:['gpt-6-luna']}),own).map(item=>item.model)).toEqual(['claude-haiku-5-5','gemini-3.5-flash-lite']);
  expect(()=>pickChildModel(list,{own,tier:'light',model:'gemini:flash',setting:parse({exclude:['gemini']}),open:always,load:new Map(),rotation:new Map()})).toThrow(/excluded/);
  // parent: the old rule, the parent's provider only.
  expect(tierCandidates(list,'standard',parse({mode:'parent'}),list[1]).map(item=>item.model)).toEqual(['gpt-6.2-sol']);
 });

 it('is one settings row: auto, parent, ordered or a JSON object',async()=>{
  const files=new Map<string,string>();
  const store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const [row]=subagentModelSettingRows(store);
  expect(row!.key).toBe('agent.subagentModels');
  expect(row!.description).toContain('docs/model-tiers.md');
  expect(await row!.read()).toBe('auto');
  expect(row!.parse('parent')).toMatchObject({mode:'parent',api:'fallback'});
  const value=row!.parse('{"light":["claude:haiku","openai:luna"],"exclude":["google"]}');
  await row!.write(value);
  expect(await row!.read()).toMatchObject({mode:'spread',api:'fallback',light:['claude:haiku','openai:luna'],exclude:['google']});
  await row!.write(row!.parse('{"api":"never"}'));
  expect(await row!.read()).toMatchObject({api:'never'});
  expect(()=>row!.parse('{"api":"sometimes"}')).toThrow(/형식/);
  expect(()=>row!.parse('{"light":"haiku"}')).toThrow(/형식/);
  expect(()=>row!.parse('whatever')).toThrow();
  await row!.write(row!.parse('auto'));
  expect(await row!.read()).toBe('auto');
 });
});

describe('a ChatGPT subscription next to an OpenAI API key without credit',()=>{
 const SUB='55555555-5555-4555-8555-555555555555',KEY='66666666-6666-4666-8666-666666666666';
 const model=(id:string,name:string)=>({id,name});
 const subModels=[model('gpt-6-luna','GPT-6 Luna'),model('gpt-6.1-terra','GPT-6.1 Terra'),model('gpt-6.2-sol','GPT-6.2 Sol'),model('gpt-6.2-astra','GPT-6.2 Astra')];
 const at=(minutes:number)=>new Date(now+minutes*60_000).toISOString();
 const unpaid={activity:{lastFailure:{at:at(-1),code:'provider_billing'}}};
 const list=(key:Partial<RouterConnection>={})=>[
  {id:SUB,label:'ChatGPT Prolite',providerId:'openai',status:'configured',methodId:'oauth',models:subModels},
  {id:KEY,label:'OpenAI API',providerId:'openai',status:'configured',methodId:'api-key',models:[...subModels,model('gpt-6.3-astra','GPT-6.3 Astra')],...key},
 ] as RouterConnection[];
 const pick=(connections:RouterConnection[],options:{model?:string;tier?:'light'|'standard'|'heavy';setting?:Setting;blocked?:Record<string,'spent'>}={})=>{
  const {open,why,quotaConfirmed}=balancerRows(connections,options.blocked);
  return pickChildModel(connections,{tier:options.tier??'heavy',...options.model?{model:options.model}:{},setting:options.setting??parse({}),open,why,quotaConfirmed,load:new Map(),rotation:new Map()});
 };
 it('does not replace a named Astra model or implicitly select its paid route',()=>{
  expect(()=>pick(list(),{model:'gpt-6.3-astra'})).toThrow(/GPT-6.3 Astra 사용 여부를 아직 확인하지 못했습니다/);
  const explicit=pick(list(),{model:'openai-api/gpt-6.3-astra'})!;
  expect(explicit.binding).toEqual({connectionId:KEY,model:'gpt-6.3-astra'});
  expect(billingNote(explicit)).toBe('API');
  const mixed=list();
  mixed[0]!.models=[...mixed[1]!.models]; // Both listings confirm the id, but billing routes are not interchangeable.
  expect(candidatesOf(mixed,explicit.binding).map(item=>item.id)).toEqual([KEY]);
  expect(candidatesOf(mixed,{connectionId:SUB,model:explicit.binding.model}).map(item=>item.id)).toEqual([SUB]);
  expect(tierCandidates(list(),'heavy',parse({heavy:['gpt-6.3-astra']}))).toEqual([]);
  expect(tierCandidates(list(),'heavy',parse({top:'allow',heavy:['gpt-6.3-astra']})).map(item=>[item.connectionId,item.model])).toEqual([[SUB,'gpt-6.2-astra']]);
  expect(pick(list())!.binding).toEqual({connectionId:SUB,model:'gpt-6.2-sol'});
 });
 it('leaves an API key that failed for lack of credit out of automatic choices until a request on it works, and says 결제 필요',()=>{
  const broken=list(unpaid);
  // Spent subscription: before, the key took the child and failed with insufficient_quota; now the key is no candidate.
  expect(pick(list(),{tier:'standard',blocked:{[SUB]:'spent'}})).toMatchObject({binding:{connectionId:KEY},billing:'api'});
  expect(pick(broken,{tier:'standard',blocked:{[SUB]:'spent'}})).toMatchObject({binding:{connectionId:SUB},billing:'subscription'});
  expect(tierCandidates(broken,'heavy',parse({})).map(item=>item.connectionId)).toEqual([SUB]);
  const rows=accountWeights(candidatesOf(broken,{connectionId:KEY,model:'gpt-6.3-astra'}),{now});
  expect(rows.find(row=>row.connectionId===KEY)).toMatchObject({blocked:'billing',weight:0,why:'결제 필요 → 크레딧 충전 후 연결 시험 전까지 제외'});
  // Only that key offers the model: refused with the reason instead of a request that cannot work.
  const keyOnly=[broken[1]!];
  expect(()=>pick(keyOnly,{model:'openai-api/gpt-6.3-astra'})).toThrow(/needs payment/);
  // A request on the key worked again (after topping up, the connection test): it is a candidate again.
  const paid=list({activity:{lastFailure:{at:at(-2),code:'provider_billing'},lastOkAt:at(-1)}});
  // (Sol on either; the key stays behind the sign-in, as for every tier.)
  expect(tierCandidates(paid,'heavy',parse({})).map(item=>[item.connectionId,item.model])).toEqual([[SUB,'gpt-6.2-sol'],[KEY,'gpt-6.2-sol']]);
  // A subscription's quota error is not a payment problem.
  expect(accountWeights([{...broken[0]!,...unpaid}],{now})[0]!.blocked).not.toBe('billing');
 });
 it('moves a retry to a stronger model on the same billing kind and never onto a key that needs payment',()=>{
  const sub=list()[0]!;
  // Astra is OpenAI's frontier model since the four-tier ladder (2026-12-19: Fable's price class); OpenAI has no heavy model.
  expect(pickTierModel(list(),sub,'frontier')).toMatchObject({connectionId:SUB,model:'gpt-6.2-astra'});
  expect(pickTierModel(list(),list()[1]!,'frontier')).toMatchObject({connectionId:KEY,model:'gpt-6.3-astra'});
  expect(pickTierModel(list(unpaid),list(unpaid)[1]!,'frontier')).toBeNull();
  expect(pickTierModel(list(),sub,'heavy')).toBeNull();
 });
});

describe('the model tier table',()=>{
 it('decides the tier of the models it lists, the name rule only the others',()=>{
  const tier=(id:string)=>tierOf({id});
  // Four tiers since 2026-12-19 (haiku < sonnet < opus < fable): Fable and Astra ($8/$40) are frontier, Opus and Gemini Carbon/Neon heavy.
  expect(['gpt-6.3-astra','claude-opus-5-5','claude-fable-5-2','gemini-4-carbon','gemini-4-neon'].map(tier)).toEqual(['frontier','heavy','frontier','heavy','heavy']);
  expect(['gpt-6.2-sol','gpt-6.1-terra','claude-sonnet-5-5','gemini-4-hydrogen','gemini-3.8-flash'].map(tier)).toEqual(['standard','standard','standard','standard','standard']);
  expect(['gpt-6-luna','claude-haiku-5-5','gemini-3.5-flash-lite'].map(tier)).toEqual(['light','light','light']);
  // Ids as providers report them: dated snapshots, "models/" prefixes, Bedrock ids.
  expect(tierEntry({id:'claude-opus-5-5-20260922'})?.id).toBe('claude-opus-5-5');
  expect(tier('models/gemini-3.5-flash-lite')).toBe('light');
  expect(tier('global.anthropic.claude-opus-5-5')).toBe('heavy');
  // Deprecated and non-chat models are never picked by tier.
  expect(tier('gemini-4-argon')).toBeNull();
  expect(tier('gemini-3.8-flash-tts')).toBeNull();
  expect(tier('gemini-3.8-flash-lite-tts')).toBeNull();
  // The orchestrators of the Antigravity CLI only plan (neon-plans.ts): in no tier and no slot, whatever family word their names hold.
  for(const id of [neonModelId,'gemini-pro-orchestrator']){expect(tier(id),id).toBeNull();expect(autoTierFor({id,name:'Orchestrator (Neon)'}),id).toBeNull();}
  const cli=conn(C,'antigravity-cli','agy',{models:[{id:neonModelId,name:'Orchestrator (Neon)'}]} as never);
  for(const level of ['light','standard','heavy','frontier'] as const)expect(pickTierModel([cli],cli,level),level).toBeNull();
  expect(findModel([cli],cli,'neon')).toBeNull();expect(findModel([cli],cli,neonModelId)?.model).toBe(neonModelId);
  const both=groupsBy([conn(C,'antigravity-cli','agy',{models:[{id:neonModelId,name:'Orchestrator (Neon)'},{id:'gemini-4-neon',name:'Gemini 4 Neon'}]} as never)],billingKind(),null).all;
  for(const word of ['gemini:neon','neon'])expect(resolveModelName(both,word).map(item=>item.model),word).toEqual(['gemini-4-neon']);
  expect(resolveModelName(both,neonModelId)[0]?.model).toBe(neonModelId);
  // Not in the table: the name rule (in step with the table).
  expect(tierEntry({id:'gpt-7-sol'})).toBeUndefined();
  expect(['gpt-7-sol','gpt-7-astra','claude-haiku-6','gemini-5-neon','gemini-5-hydrogen','claude-fable-6'].map(tier)).toEqual(['standard','frontier','light','heavy','standard','frontier']);
 });

 it('orders a tier by the table (capability for the price), a newer unlisted model first',()=>{
  const ids=(list:string[])=>rankTierModels(list.map(id=>({id}))).map(model=>model.id);
  expect(ids(['claude-opus-5','claude-fable-5-2','claude-opus-5-5'])).toEqual(['claude-opus-5-5','claude-fable-5-2','claude-opus-5']);
  expect(ids(['claude-opus-5-5','claude-opus-6'])).toEqual(['claude-opus-6','claude-opus-5-5']);
  expect(ids(['claude-opus-3','claude-opus-5-5'])).toEqual(['claude-opus-5-5','claude-opus-3']);
  // The main model's tier mapping (/model, orchestrator.mainTier) and retries use the same order.
  const codex=conn(O,'openai-codex','Codex b',{methodId:'oauth'});
  expect(pickTierModel([codex],codex,'frontier')?.model).toBe('gpt-6.3-astra');
  expect(pickTierModel([codex],codex,'standard')?.model).toBe('gpt-6.2-sol');
  expect(pickTierModel([codex],codex,'light')?.model).toBe('gpt-6-luna');
 });

 it('lists every row with a tier, a score, a source and no guessed price',()=>{
  for(const row of modelTiers){
   expect(row.score,row.id).toBeGreaterThanOrEqual(0);
   expect(row.score,row.id).toBeLessThanOrEqual(100);
   expect(row.basis.length,row.id).toBeGreaterThan(3);
   if(row.price)expect(row.cost,row.id).toBe(Math.round(row.price.output/10*100)/100);
  }
  expect(new Set(modelTiers.map(row=>row.id)).size).toBe(modelTiers.length);
 });
});

describe('sub-agents on other providers',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});await f.store.set(modelTiersFile,JSON.stringify(withGemini));},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');

 async function make(spawns:Record<string,unknown>[],accounts:RouterConnection[]=three(),failChildOn?:string,/** Models on which a child says it could not do the task. */gaveUpOn:(model:string)=>boolean=()=>false,options:{answer?:'한 번 허용'|'거절';full?:boolean;automated?:boolean;fullWhileWaiting?:boolean;refuseSecond?:boolean;mainTier?:boolean;direct?:boolean}={}){
  const served:{connectionId:string;model:string}[]=[],children:{connectionId:string;model:string}[]=[];
  let current={connectionId:'',model:''};
  const decide=(request:ModelStreamRequest):Turn=>{
   if(isChild(request))return current.connectionId===failChildOn?{fail:{message:'429 quota exhausted',code:'rate_limited'}}:{text:(gaveUpOn(current.model)?'FAILED: 끝내지 못했습니다. ':'')+'done on '+current.model};
   const results=toolResults(request);
   if(!spawns.length)return {text:'done on '+current.model};
   if(!results.length)return {tools:spawns.map(args=>({name:'spawn_agent',args:{role:'task',...args}}))};
   if(!results.some(item=>item.name==='wait_agent')){
    const ids=results.filter(item=>item.name==='spawn_agent').map(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]).filter(Boolean);
    if(ids.length)return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:20000}},{name:'list_agents',args:{}}]};
   }
   return {text:results.filter(item=>item.name==='spawn_agent'||item.name==='list_agents').map(item=>item.text).join('\n')};
  };
  const base=scriptedModel(decide,Object.values(specs).flat());
  const api:NativeModels={
   connections:async()=>({items:accounts}),
   models:async id=>({items:specs[id]??[]}),
   usage:async()=>({}),
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current={connectionId,model:modelId};
    if(!systemPromptOf(request).startsWith('You write the title')){served.push(current);if(isChild(request))children.push(current);}
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   },
  };
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,taintConfirmMs:options.answer?5_000:45,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:options.mainTier?O:C,model:options.mainTier?'gpt-6-luna':'claude-opus-5-5',restrictToWorkspace:false});
  const session=await service.createSession({});
  if(options.mainTier)service.projects={prompt:async()=>'',tier:()=>({tier:'heavy',project:true}),workerLimit:()=>null};
  if(options.direct)await service.setSessionModel(session.id,{connectionId:O,model:'gpt-6.3-astra'});
  if(options.full)await service.setSessionPermissionMode(session.id,{mode:'full',duration:'8h'});
  const accepted=await service.submit(session.id,{message:'나눠서 해 줘',idempotencyKey:'s1'},options.automated?{kind:'automation',id:'fixture'}:undefined);
  const cards:NativeQuestion[]=[];
  if(options.answer){
   for(let index=0;index<(options.refuseSecond?2:1);index++){
    let question:NativeQuestion|undefined;
    await expect.poll(async()=>{
     const asked=(await service.detail(session.id)).events.filter(event=>event.type==='run.question'&&event.payload.state==='asked').map(event=>event.payload.ask as NativeQuestion);
     question=asked.filter(card=>card.call?.tool==='frontier_model')[index];return !!question;
    },{timeout:3500}).toBe(true);
    cards.push(question!);
    if(index===0)expect(children).toHaveLength(0);
    if(options.fullWhileWaiting){
     await service.setSessionPermissionMode(session.id,{mode:'full',duration:'8h'});
     expect((await service.detail(session.id)).events.some(event=>event.type==='run.question'&&event.payload.state==='answered')).toBe(false);
    }
    const message='질문: '+question!.question+'\n답변: '+(index===0?options.answer:'거절');
    await expect(service.submit(session.id,{message,idempotencyKey:'bad:'+index},{kind:'automation',id:'fixture'})).rejects.toMatchObject({code:'forbidden'});
    await service.submit(session.id,{message,idempotencyKey:'answer:'+index});
   }
  }
  const result=await service.completion(accepted.runId,AbortSignal.timeout(30_000));
  const detail=await service.detail(session.id);
  const started=detail.events.filter(event=>event.type==='run.started'&&event.runId!==accepted.runId).map(event=>event.payload as {model:string;provider:string;effort?:string;tier?:string});
  return {result,served,children,started,cards,events:detail.events};
 }

 it('tries the exact ordered main, then its first fallback on a live quota error without trying an unlisted paid account',async()=>{
  await f.store.set(subagentModelsFile,JSON.stringify({ordered:['light'],light:[
   {connectionId:C,model:'claude-haiku-5-5',provider:'anthropic',billing:'subscription'},
   {connectionId:O,model:'gpt-6-luna',provider:'openai-codex',billing:'subscription'},
   {connectionId:G,model:'gemini-3.5-flash-lite',provider:'google',billing:'api'},
  ]}));
  const {result,served}=await make([{task:'한 작업',tier:'light'}],[...three(),conn(CK,'anthropic','API',{methodId:'api-key'})],C);
  expect(result.state).toBe('succeeded');
  expect(served.filter(item=>item.model!=='claude-opus-5-5')).toEqual([{connectionId:C,model:'claude-haiku-5-5'},{connectionId:O,model:'gpt-6-luna'}]);
 });

 it('keeps an ordered Astra binding pinned when its ChatGPT login runs out of quota',async()=>{
  const other='77777777-7777-4777-8777-777777777777',paid='88888888-8888-4888-8888-888888888888';
  const astra='gpt-6.3-astra';
  const signIn=conn(O,'openai-codex','Pinned ChatGPT',{methodId:'oauth'});
  await f.store.set(subagentModelsFile,JSON.stringify({top:'allow',ordered:['frontier'],frontier:[
   {connectionId:O,model:astra,provider:'openai-codex',billing:'subscription'},
  ]}));
  const {result,served,started}=await make([{task:'한 작업',tier:'frontier'}],[
   conn(C,'anthropic','Claude',{methodId:'oauth'}),signIn,{...signIn,id:other,label:'Other ChatGPT'},
   {...signIn,id:paid,label:'OpenAI API',providerId:'openai',methodId:'api-key'},
  ],O);
  expect(result.state).toBe('succeeded');
  expect(started).toEqual([expect.objectContaining({model:astra,provider:'openai-codex'})]);
  expect(served.filter(item=>item.model!=='claude-opus-5-5')).toEqual([{connectionId:O,model:astra}]);
 });

 it('stops the failure ladder at heavy and reports that high-cost use needs approval',async()=>{
  await f.store.set(subagentModelsFile,JSON.stringify({standard:['openai:sol']}));
  await f.store.set('model-escalation.json',JSON.stringify({maxAttempts:12}));
  const climbed=await make([{task:'한 작업',tier:'standard'}],three(),undefined,()=>true);
  const models=climbed.children.map(item=>item.model).filter((model,index,all)=>model!==all[index-1]);
  expect(models).toEqual(['gpt-6.2-sol','claude-opus-5-5']);
  expect(JSON.stringify(climbed.events)).toContain('고비용 모델은 승인하면 사용할 수 있습니다.');
 });

 it('approves one named child and its retries, but asks again for the next child',async()=>{
  let tries=0;
  const run=await make([{task:'첫 작업',model:'openai:astra',modelReason:'긴 검토가 필요합니다.'},{task:'둘째 작업',tier:'frontier'}],three(),undefined,()=>tries++===0,{answer:'한 번 허용',refuseSecond:true});
  expect(run.cards[0]?.question).toMatch(/gpt-6.3-astra.*구독.*입력 \$8.*출력 \$40.*MTok[\s\S]*첫 작업[\s\S]*긴 검토/);
  expect(run.cards[0]?.options?.map(item=>item.label)).toEqual(['한 번 허용','거절']);
  expect(new Set(run.events.filter(event=>event.type==='run.started'&&event.role!=='main').map(event=>event.runId)).size).toBe(1);
  expect(run.children.map(item=>item.model)).toEqual(['gpt-6.3-astra','gpt-6.3-astra']);
  expect(run.result.finalText).toContain('heavy로 계속하세요');
 });

 it.each([{answer:'거절' as const,fullWhileWaiting:true},{},{automated:true}])('does not start blocked frontier without approval: %j',async options=>{
  const run=await make([{task:'고비용 작업',tier:'frontier'}],three(),undefined,()=>false,options);
  expect(run.started).toEqual([]);
  expect(run.result.finalText).toContain('heavy로 계속하세요');
  const states=run.events.filter(event=>event.type==='safety.taint_confirm').map(event=>event.payload.state);
  expect(states).toEqual('automated' in options?[]:['asked','answer' in options?'refused':'timeout']);
 });

 it('full mode approves a blocked frontier sub-agent at once, without a card (docs/guest-safety.md 4.2.1a)',async()=>{
  const run=await make([{task:'고비용 작업',tier:'frontier'}],three(),undefined,()=>false,{full:true});
  expect(run.started).toHaveLength(1);
  // No card was asked; the approval is on record.
  expect(run.events.filter(event=>event.type==='safety.taint_confirm').map(event=>event.payload)).toMatchObject([{state:'auto',by:'full',tool:'spawn_agent'}]);
 });

 it('uses Sol high for the OpenAI orchestrator but keeps a conversation model choice',async()=>{
  const first=await make([],three(),undefined,()=>false,{mainTier:true});
  expect(first.events.find(event=>event.type==='run.started')?.payload).toMatchObject({model:'gpt-6.2-sol',effort:'high'});
  const second=await make([],three(),undefined,()=>false,{mainTier:true,direct:true});
  expect(second.events.find(event=>event.type==='run.started')?.payload.model).toBe('gpt-6.3-astra');
 });

 it('accepts a manager’s direct frontier setting command but not a member’s',async()=>{
  await make([]);
  const service=services.at(-1)!;
  service.chatRoster=()=>({isAllowed:()=>true,isManager:id=>id==='manager'});
  service.discordManager=id=>id==='manager';
  const base={channel:'discord' as const,externalRef:'fake-channel'};
  expect((await service.side({...base,userId:'member',message:'/settings frontier allow'}))?.text).toContain('관리자만');
  expect((await readSubagentModels(f.store)).top).toBeUndefined();
  expect((await service.side({...base,userId:'manager',message:'/settings frontier openai,fable'}))?.text).toContain('openai, fable 허용');
  expect((await readSubagentModels(f.store)).top).toEqual(['openai','fable']);
  await service.side({...base,userId:'manager',message:'/settings frontier off'});
  expect((await readSubagentModels(f.store)).top).toBeUndefined();
 });

 it('stores scoped top without changing the legacy file format and preserves explicit allow',async()=>{
  const [row]=subagentModelSettingRows(f.store);
  await row!.write(row!.parse({top:['astra'],mode:'parent'}));
  const legacy=JSON.parse((await f.store.get(subagentModelsFile))!);
  expect(legacy).toMatchObject({mode:'parent'});expect(legacy.top).toBeUndefined();
  const setting=await readSubagentModels(f.store);
  expect(setting.top).toEqual(['astra']);
  expect(permitsBinding(setting,three(),{connectionId:O,model:'gpt-6.3-astra'})).toBe(true);
  expect(permitsBinding(setting,three(),{connectionId:C,model:'claude-fable-5-2'})).toBe(false);
  await row!.write(row!.parse({...setting,top:'allow'}));
  expect((await readSubagentModels(f.store)).top).toBe('allow');
  expect(JSON.parse((await f.store.get(subagentModelsFile))!).top).toBe('allow');
 });

 it('starts light children on the two subscriptions, not on the API key, and says so',async()=>{
  const {result,started}=await make([{task:'하나'},{task:'둘'},{task:'셋'}].map(args=>({...args,tier:'light'})));
  expect(result.state).toBe('succeeded');
  expect(new Set(started.map(item=>item.provider+'/'+item.model))).toEqual(new Set(['anthropic/claude-haiku-5-5','openai-codex/gpt-6-luna']));
  expect(started.every(item=>item.tier==='light'&&item.effort==='low')).toBe(true);
  expect(result.finalText).toMatch(/on gpt-6-luna \(Codex, 구독, light, effort low/);
  // list_agents shows what each child ran on and how it is billed.
  expect(result.finalText).toMatch(/\[claude-haiku-5-5[^\]]*구독\]/);
 });

 it('starts three light children on three providers when all three are subscriptions',async()=>{
  const {result,started}=await make([{task:'하나'},{task:'둘'},{task:'셋'}].map(args=>({...args,tier:'light'})),three('oauth'));
  expect(result.state).toBe('succeeded');
  expect(started.map(item=>item.provider+'/'+item.model).sort()).toEqual(['anthropic/claude-haiku-5-5','google/gemini-3.5-flash-lite','openai-codex/gpt-6-luna']);
  expect(result.finalText).toMatch(/\[gemini-3\.5-flash-lite[^\]]*\]/);
 });

 it('runs a named model with the effort fitted to it, and leaves out a provider out of quota',async()=>{
  const named=await make([{task:'조사',model:'google:flash',effort:'xhigh'}]);
  expect(named.started).toEqual([expect.objectContaining({provider:'google',model:'gemini-3.8-flash',effort:'high',tier:'standard'})]);
  expect(named.result.finalText).toContain('xhigh is not supported by this model');
  expect(named.result.finalText).toContain('API');
  for(const service of services.splice(0))await service.close();
  const accounts=three();accounts[1]={...accounts[1]!,...spent};
  const busy=await make([{task:'a',tier:'heavy'},{task:'b',tier:'heavy'},{task:'c',tier:'heavy'}],accounts);
  expect(busy.started.map(item=>item.model)).not.toContain('gpt-6.3-astra');
  // Codex is spent but Claude's subscription can serve: the Gemini API key is not used.
  expect(new Set(busy.started.map(item=>item.provider))).toEqual(new Set(['anthropic']));
 });

 it('moves children to the API key when both subscriptions are spent, with the reason',async()=>{
  const accounts=three();accounts[0]={...accounts[0]!,...spent};accounts[1]={...accounts[1]!,...spent};
  const {result,started}=await make([{task:'a',tier:'standard'}],accounts);
  expect(started).toEqual([expect.objectContaining({provider:'google',model:'gemini-3.8-flash'})]);
  expect(result.finalText).toContain('API');
  expect(result.finalText).toMatch(/\[gemini-3\.8-flash[^\]]*API 대체[^\]]*\]/);
 });
});
