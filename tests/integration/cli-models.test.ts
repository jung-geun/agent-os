import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {antigravityGemini} from '@agent-os/contracts/antigravity-gemini';
import {CliModelTiers,type CliModelTierChange,type CliUsageStats} from '@agent-os/contracts/cli-models';
import {registerCliModelRoutes} from '../../apps/control/src/cli-model-routes.ts';
import {authorizeCli,type CliRouteDeps} from '../../apps/control/src/cli-routes.ts';
import {AccountBalancer} from '../../apps/control/src/native-account-balancer.ts';
import {availability,billingKind,pickChildModel,SubagentModels,readSubagentModels,subagentModelsFile} from '../../apps/control/src/native-subagent-models.ts';
import {startEffortsFile} from '../../apps/control/src/native-model-escalation.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {ModelsScreen} from '../../scripts/agentos-cli/tui-models.ts';
import {StatusScreen} from '../../scripts/agentos-cli/tui-status.ts';
import type {AppContext} from '../../scripts/agentos-cli/tui-app.ts';
import {painter,stripAnsi,textWidth} from '../../scripts/agentos-cli/text.ts';

const connection=(providerId:string,methodId:string,model:string):RouterConnection=>({id:randomUUID(),providerId,methodId,status:'configured',label:['account','example.invalid'].join('@'),models:[{id:model}]});
const sub=connection('anthropic','oauth','claude-haiku-4-5'),api=connection('anthropic','api-key','claude-haiku-4-5');
const fallback=connection('openai-codex','oauth','gpt-6.2-luna');
const agy=connection(antigravityGemini.providerId,'login','gemini-3.5-flash-lite');
const choose=(c:RouterConnection)=>({connectionId:c.id,model:c.models[0]!.id});
const totals={requests:2,failed:0,tokens:42,cost:null,unpriced:1,included:1,unknown:0,share:100};
const usage:CliUsageStats={range:'24h',totals,models:[{name:'한글 모델',...totals}],providers:[{name:'Anthropic',...totals}],accountKinds:[],tools:[{name:'read_file',calls:2,failed:1,totalMs:120,averageMs:60,share:100}],toolsTruncated:false,toolsProblem:null};

async function setup(){
 const app=Fastify(),rows=new Map<string,string>(),store={get:async(name:string)=>rows.get(name),set:async(name:string,value:string)=>{rows.set(name,value);}};
 const balancer=new AccountBalancer({store}),items=[sub,api,fallback,agy];
 const discover=vi.fn(async(id:string)=>{if(id===api.id)throw new Error(api.label);});
 const ownerSet=vi.fn(async({key,value}:{key:string;value:unknown})=>store.set(key==='agent.subagentModels'?subagentModelsFile:startEffortsFile,JSON.stringify(value)));
 const deps={agent:{status:async()=>({config:{connectionId:sub.id,model:sub.models[0]!.id}}),cliTierRouting:async(list:RouterConnection[])=>{
  const weights=await balancer.settings();return {...availability(choice=>balancer.weighWith(weights,list,choice).accounts),kind:billingKind(),accounts:weights.accounts,load:new Map(),rotation:new Map()};
 },cliUsageStats:async()=>usage},models:{connections:async()=>({items}),discover},settings:{ownerSet},store};
 const nonce=randomUUID(),host='localhost:4310';
 app.setErrorHandler((error,_request,reply)=>reply.code((error as {status?:number}).status??422).send({message:(error as Error).message}));
 registerCliModelRoutes(app,request=>authorizeCli(request,nonce,4310),deps as unknown as CliRouteDeps);
 const headers={host,authorization:'Bearer '+nonce};
 return {app,store,discover,ownerSet,headers};
}

describe('owner model tiers',()=>{
 it('checks local authorization and omits account labels, including on partial refresh failure',async()=>{
  const {app,discover,headers}=await setup();
  try{
   expect((await app.inject({url:'/api/cli/model-tiers',headers:{host:headers.host}})).statusCode).toBe(401);
   expect((await app.inject({url:'/api/cli/stats',headers:{...headers,origin:'http://localhost'}})).statusCode).toBe(403);
   const list=await app.inject({url:'/api/cli/model-tiers',headers});
   expect(list.statusCode).toBe(200);
   expect(list.body).not.toContain(sub.label);
   const data=CliModelTiers.parse(list.json());
   expect(data.providers.flatMap(p=>p.models).find(m=>m.connectionId===agy.id)?.problem).toContain('텍스트');
   const refreshed=await app.inject({method:'POST',url:'/api/cli/model-providers/anthropic/refresh',headers});
   expect(refreshed.statusCode).toBe(200);expect(discover.mock.calls.map(([id])=>id)).toEqual([sub.id,api.id]);
   expect(refreshed.body).not.toContain(api.label);
   expect(CliModelTiers.parse(refreshed.json()).providers.find(p=>p.key==='anthropic')).toMatchObject({refreshedAt:expect.any(String),problem:'2개 연결 중 1개 갱신 실패'});
  }finally{await app.close();}
 });
 it('saves exact ordered choices via the settings service, returns to auto, and rejects agy and invalid effort',async()=>{
  const {app,headers,store,ownerSet}=await setup();
  const put=(payload:CliModelTierChange)=>app.inject({method:'PUT',url:'/api/cli/model-tiers/light',headers,payload});
  try{
   expect((await put({main:choose(agy)})).body).toContain('텍스트');
   expect((await put({main:choose(sub),fallbacks:[choose(agy)]})).statusCode).toBe(422);
   expect((await put({main:choose(sub),effort:'xhigh'})).statusCode).toBe(422);
   expect(ownerSet).not.toHaveBeenCalled();
   const saved=await put({main:choose(sub),fallbacks:[choose(fallback),choose(api)],effort:'high'});
   expect(saved.statusCode).toBe(200);
   expect(CliModelTiers.parse(saved.json()).tiers[0]).toMatchObject({auto:false,main:choose(sub),fallbacks:[choose(fallback),choose(api)],effort:'high'});
   expect(await readSubagentModels(store)).toMatchObject({mode:'spread',ordered:['light'],light:[choose(sub),choose(fallback),choose(api)]});
   expect((await put({main:null})).statusCode).toBe(200);
   expect(await readSubagentModels(store)).not.toHaveProperty('ordered');
  }finally{await app.close();}
 });
 it('keeps old settings and avoids an unlisted paid switch when the exact main is exhausted',async()=>{
  const list=[{...sub,account:{usage:{checkedAt:new Date().toISOString(),fiveHour:{usedPercent:100}}}},api,fallback];
  const balancer=new AccountBalancer(undefined),weights=await balancer.settings();
  const routing=availability(choice=>balancer.weighWith(weights,list,choice).accounts);
  const pick=(setting:unknown)=>pickChildModel(list,{tier:'light',setting:SubagentModels.parse(setting),...routing,load:new Map([[fallback.providerId!,99]]),rotation:new Map()});
  const pinned={...choose(sub),provider:'anthropic',billing:'subscription'};
  const second={...choose(fallback),provider:'openai-codex',billing:'subscription'};
  expect(SubagentModels.parse({light:['claude:haiku']})).toEqual({mode:'spread',api:'fallback',exclude:[],light:['claude:haiku']});
  expect(pick({ordered:['light'],light:[pinned]})).toBeNull();
  expect(pick({ordered:['light'],light:[pinned,second,{...choose(api),provider:'anthropic',billing:'api'}]})?.binding).toMatchObject({...choose(fallback),pinned:true});
  const ready=pickChildModel([sub,api,fallback],{tier:'light',setting:SubagentModels.parse({ordered:['light'],light:[pinned,second]}),open:()=>true,load:new Map([['anthropic',99]]),rotation:new Map()});
  expect(ready?.binding).toMatchObject({...choose(sub),pinned:true});
 });
});

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const usageAnswer=usage;
afterEach(()=>vi.unstubAllEnvs());
for(const [name,usage,expected] of [
 ['fresh',{available:true,checkedAt:new Date().toISOString(),lines:['Gemini Models › Weekly Limit (weekly): 98.2% 남음 · 초기화 '+new Date(Date.now()+76*3_600_000+60_000).toISOString(),'Claude and GPT models › Five Hour Limit (5h): 100% 남음']},['Gemini 7d ██████████ 98.2% 남음 · 3d 4h 뒤 초기화','Claude·GPT 5h ██████████ 100.0% 남음 · 초기화 시각 알 수 없음','방금 읽음']],
 ['old',{available:true,checkedAt:new Date(Date.now()-3*3_600_000).toISOString(),lines:['Gemini Models › Weekly Limit (weekly): 100% 남음']},['오래된 기록 (3시간 전)']],
 ['failed',{available:false,checkedAt:new Date().toISOString(),lines:[],reason:'secret words of the CLI'},['한도를 읽지 못했습니다 (방금)']],
] as const)it(`shows a ${name} Antigravity reading in /status and keeps the CLI's own words out`,async()=>{
 const stored=agy as RouterConnection&{antigravityUsage?:unknown};stored.antigravityUsage=usage;
 try{
  const {app,headers}=await setup(),answer=await app.inject({url:'/api/cli/model-tiers',headers});await app.close();
  expect(answer.body).not.toContain('secret words');
  const data=CliModelTiers.parse(answer.json());
  // A CLI from before `quotaNotes` and `reset` drops them (its schema is not strict) and reads the rest.
  expect(data.providers.find(item=>item.key===antigravityGemini.providerId)!.quota!.every(row=>typeof row.window==='string'&&row.remaining<=100)).toBe(true);
  const ctx={paint:painter(false),invalidate:vi.fn(),go:vi.fn(),client:async()=>({modelTiers:async()=>data,usageStats:async()=>usageAnswer})} as unknown as AppContext;
  const status=new StatusScreen(ctx,async()=>({home:'',port:4310,at:'',services:[],paused:false,health:{ok:true,detail:''},overview:null,overviewProblem:null}));
  status.enter();await flush();
  const text=stripAnsi(status.render(140,60).lines.join('\n'));
  for(const value of expected)expect(text).toContain(value);
  if(name!=='fresh')expect(text).not.toMatch(/Gemini 7d|\b0\.0% 남음/);
 }finally{delete stored.antigravityUsage;}
});
for(const width of [60,120]){
 it(`drives the models and status screens at ${width} columns`,async()=>{
  if(width===60){vi.stubEnv('AGENTOS_TUI_ASCII','1');vi.stubEnv('NO_COLOR','1');}
  const {app,headers}=await setup();
  const data=CliModelTiers.parse((await app.inject({url:'/api/cli/model-tiers',headers})).json());await app.close();
  const moved=vi.fn(),setModelTier=vi.fn(async()=>{throw new Error('save failed');}),refreshProvider=vi.fn(async()=>data),usageStats=vi.fn(async()=>usage);
  const ctx={paint:painter(false),invalidate:vi.fn(),go:moved,client:async()=>({modelTiers:async()=>data,setModelTier,refreshProvider,usageStats})} as unknown as AppContext;
  const models=new ModelsScreen(ctx);models.enter();await flush();
  models.key({name:'down'});models.key({name:'enter'});models.key({name:'paste',text:'haiku'});
  const fits=(lines:string[])=>{expect(lines.every(l=>textWidth(l)<=width)).toBe(true);return stripAnsi(lines.join('\n'));};
  expect(fits(models.render(width,20).lines)).toContain('haiku');
  models.key({name:'enter'});await flush();expect(setModelTier).toHaveBeenCalledWith('standard',expect.objectContaining({main:choose(sub)}));
  expect(fits(models.render(width,20).lines)).toContain('저장하지 못했습니다');
  models.key({name:'escape'});expect(moved).not.toHaveBeenCalled();
  models.key({name:'char',text:'R'});await flush();expect(refreshProvider).toHaveBeenCalledTimes(3);
  models.key({name:'escape'});expect(moved).toHaveBeenCalledWith('chat');
  const status=new StatusScreen(ctx,async()=>({home:'',port:4310,at:'',services:[],paused:false,health:{ok:true,detail:''},overview:null,overviewProblem:null}));
  status.enter();await flush();status.key({name:'char',text:'3'});await flush();expect(usageStats).toHaveBeenLastCalledWith('7d');
  status.key({name:'tab'});status.key({name:'tab'});
  const rendered=fits(status.render(width,30).lines);expect(rendered).toContain('read_file');
  expect(rendered).toContain(width===60?'##########':'██████████');
  status.key({name:'escape'});expect(moved).toHaveBeenCalledTimes(2);
 });
}
