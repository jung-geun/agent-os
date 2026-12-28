import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamRequest} from '@agent-os/contracts';
import {FirstChange,QuotaControlOverview,firstDurationOf,openCaution} from '@agent-os/contracts/quota-control';
import {appendEvent} from '@agent-os/db';
import {accountFirstFile,readAccountFirsts} from '../../apps/control/src/account-first.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {AccountBalancer,balancerFile} from '../../apps/control/src/native-account-balancer.ts';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';
import {QuotaControlService,quotaControlSettingRows} from '../../apps/control/src/quota-control.ts';
import {registerQuotaControlCliRoutes,registerQuotaControlRoutes} from '../../apps/control/src/quota-control-routes.ts';
import {WindowOpener} from '../../apps/control/src/window-opener.ts';
import {quotaLines,runQuota,type QuotaCall} from '../../scripts/agentos-cli/quota.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

/*
 * 먼저 쓰기 and the owner's controls around both features (docs/quota-control.md). Accounts and models are fakes and the clock of the
 * choices is injected; nothing reaches a provider. The requests of 5시간 창 미리 열기 are in window-opener.test.ts.
 */
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',C='33333333-3333-4333-8333-333333333333',D='44444444-4444-4444-8444-444444444444';
const hour=3600_000,start=Date.now();
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,provider:'anthropic',api:'anthropic-messages',reasoning:true});
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5'),spec('claude-opus-5-5','Claude Opus 5.5')];
const at=(hours:number)=>Math.round(start/1000+hours*3600);
const account=(id:string,label:string,{five=10,seven=10,fiveReset=2,sevenReset=72,...extra}:{five?:number;seven?:number;fiveReset?:number;sevenReset?:number}&Partial<RouterConnection>={}):RouterConnection=>({
 id,label,providerId:'anthropic',methodId:'oauth',status:'configured',models:claude.map(({id:model,name})=>({id:model,name})),
 account:{state:'ok',usage:{checkedAt:new Date(start).toISOString(),fiveHour:{usedPercent:five,resetsAt:at(fiveReset),windowSeconds:18000},sevenDay:{usedPercent:seven,resetsAt:at(sevenReset),windowSeconds:604800}}},...extra});
const opus={connectionId:A,model:'claude-opus-5-5'};
/** A huge plan about to reset against a small one far from it: without a choice every rule prefers A. */
const urgent=()=>account(A,'Claude Max 20x · a@example.invalid',{seven:30,sevenReset:5}),small=(extra:Parameters<typeof account>[2]={})=>account(B,'Claude Pro · b@example.invalid',{seven:60,sevenReset:160,...extra});
const key=(extra:Parameters<typeof account>[2]={}):RouterConnection=>({...account(C,'Claude API',extra),methodId:'api-key',account:undefined});
const memory=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};
const picks=async(balancer:AccountBalancer,list:RouterConnection[],count=6,choice:Parameters<AccountBalancer['pick']>[1]=opus)=>{const out:string[]=[];for(let index=0;index<count;index++)out.push((await balancer.pick(list,choice))!.connection.id);return [...new Set(out)];};

describe('먼저 쓰기: 고르는 규칙',()=>{
 it('takes every new run over plan, urgency, manual weights, "last" and the conversation\'s own account',async()=>{
  const balancer=new AccountBalancer({now:()=>start}),list=[urgent(),small()];
  expect((await balancer.pick(list,opus))!.connection.id).toBe(A);
  await balancer.setFirst(small(),{connectionId:B,duration:'manual'});
  expect(await picks(balancer,list)).toEqual([B]);
  expect((await balancer.pick(list,opus))!.reason).toBe('first');
  await balancer.update({weights:{[B]:0,[A]:10},accounts:{[B]:{tier:'last'}}});
  expect(await picks(balancer,list)).toEqual([B]);
  await balancer.update({mode:'priority'});
  expect(await picks(balancer,list)).toEqual([B]);
  const {accounts}=await balancer.weigh(list,opus);
  expect(accounts.map(row=>[row.share,row.first??false,row.why])).toEqual([[0,false,'먼저 쓰기 계정을 다 쓴 뒤 사용'],[100,true,'먼저 쓰기 (끌 때까지)']]);
  await balancer.clearFirst('anthropic');
  await balancer.update({mode:'weighted',weights:{[A]:null,[B]:null},accounts:{[B]:null}});
  expect((await balancer.pick(list,opus))!.connection.id).toBe(A);
 });

 it('keeps a working run on its account and respects an exact account pinned for a run',async()=>{
  const balancer=new AccountBalancer({now:()=>start}),list=[urgent(),small()];
  await balancer.setFirst(small(),{connectionId:B,duration:'manual'});
  expect(await balancer.pick(list,opus,{sticky:A})).toMatchObject({connection:{id:A},reason:'sticky'});
  expect(await picks(balancer,list,3,{...opus,pinned:true})).toEqual([A]);
  // A conversation whose last run was on A moves with its next run.
  await balancer.clearFirst('anthropic');
  expect((await balancer.pick(list,opus,{session:'s',runId:'r1'}))!.connection.id).toBe(A);
  await balancer.setFirst(small(),{connectionId:B,duration:'manual'});
  expect(await balancer.pick(list,opus,{session:'s',runId:'r2'})).toMatchObject({connection:{id:B},reason:'first'});
 });

 it('stands aside while it is spent, cooling, refused or signed out, and is used again as soon as it can be',async()=>{
  const cooling=new Map<string,number>(),clock={now:start},balancer=new AccountBalancer({now:()=>clock.now,cooling}),third=account(D,'Claude Pro · d@example.invalid');
  await balancer.setFirst(small(),{connectionId:B,duration:'manual'});
  for(const blocked of [small({five:100}),small({seven:99}),{...small(),account:{state:'rejected'}},{...small(),status:'disconnected'}]){
   const used=await picks(balancer,[urgent(),blocked,third,key()],20);
   expect(used).not.toContain(B);
   // Other sign-ins stand in; the pay-per-use key is not used for it.
   expect(used).not.toContain(C);
  }
  cooling.set(B,clock.now+hour);
  expect(await picks(balancer,[urgent(),small()])).toEqual([A]);
  clock.now+=hour+1;
  expect(await picks(balancer,[urgent(),small()])).toEqual([B]);
  // Its spent 5-hour window has reset: back to it without any new choice.
  expect(await picks(balancer,[urgent(),small({five:100,fiveReset:0.5})])).toEqual([B]);
 });

 it('tarsus-quota-first: keeps a weekly pin through a rejected 5-hour reading and beats the fallback conversation affinity at reset',async()=>{
  const store=memory(),clock={now:start},balancer=new AccountBalancer({store,now:()=>clock.now});
  const pin=small({five:100}),usage=pin.account!.usage!;
  usage.status='rejected'; // The stored Claude OAuth reading, not a rejected login.
  const list=[urgent(),pin,key()],end=at(160)*1000,reset=at(2)*1000;
  await balancer.setFirst(pin,{connectionId:B,duration:'sevenDay'});
  clock.now=reset-1;
  expect(await balancer.pick(list,opus,{session:'same chat',runId:'fallback'})).toMatchObject({connection:{id:A}});
  expect((await balancer.firsts()).anthropic).toMatchObject({connectionId:B,until:new Date(end).toISOString()});
  clock.now=reset;
  expect(await balancer.pick(list,opus,{session:'same chat',runId:'fallback'})).toMatchObject({connection:{id:A},reason:'sticky'});
  expect(await balancer.pick(list,opus,{session:'same chat',runId:'next message'})).toMatchObject({connection:{id:B},reason:'first'});
  expect(await balancer.pick(list,opus,{runId:'new child'})).toMatchObject({connection:{id:B},reason:'first'});
  expect(JSON.parse(store.files.get(accountFirstFile)!).anthropic).toMatchObject({connectionId:B,duration:'sevenDay'});
  const full=small({five:100,seven:100});full.account!.usage!.status='rejected';
  expect(await balancer.pick([urgent(),full,key()],opus)).toMatchObject({connection:{id:A}});
  clock.now=end;
  expect((await balancer.firsts()).anthropic).toBeUndefined();
 });

 it('tarsus-quota-first: waits for an explicit runtime reset even without window utilization headers',async()=>{
  const clock={now:start},balancer=new AccountBalancer({now:()=>clock.now}),list=[urgent(),small(),key()];
  await balancer.setFirst(list[1]!,{connectionId:B,duration:'manual'});
  const reset=start+hour;
  balancer.limited(B,{model:opus.model,provider:'anthropic',login:true,fallbackMs:15*60_000,
   facts:{at:start,status:429,headersSeen:true,resetsAt:reset,
    headers:{'anthropic-ratelimit-unified-status':'rejected','anthropic-ratelimit-unified-representative-claim':'five_hour'}}});
  clock.now=reset-1;
  expect(await balancer.pick(list,opus,{session:'same chat'})).toMatchObject({connection:{id:A}});
  clock.now=reset;
  expect(await balancer.pick(list,opus,{session:'same chat'})).toMatchObject({connection:{id:B},reason:'first'});
  expect((await balancer.firsts()).anthropic).toMatchObject({connectionId:B,until:null});
 });

 it('never opens a new way to a pay-per-use key',async()=>{
  const balancer=new AccountBalancer({now:()=>start});
  await expect(balancer.setFirst(key(),{connectionId:C,duration:'manual'})).rejects.toMatchObject({code:'invalid_input'});
  // With every sign-in spent, the choice changes nothing about what the older rules do.
  const list=[account(A,'A',{five:100}),small({five:100}),key()],before=await new AccountBalancer({now:()=>start}).pick(list,opus);
  await balancer.setFirst(small(),{connectionId:B,duration:'manual'});
  const after=await balancer.pick(list,opus);
  expect([after!.connection.id,after!.reason]).toEqual([before!.connection.id,before!.reason]);
  // A file edited by hand to name a key is ignored.
  const store=memory();
  store.files.set(accountFirstFile,JSON.stringify({anthropic:{connectionId:C,duration:'manual',until:null,setAt:new Date(start).toISOString(),by:'file'}}));
  expect(await picks(new AccountBalancer({store,now:()=>start}),[urgent(),key()])).toEqual([A]);
 });

 it('lasts until the account\'s 5-hour or weekly reset, a time, or until it is switched off',async()=>{
  const clock={now:start},store=memory(),balancer=new AccountBalancer({store,now:()=>clock.now}),list=[urgent(),small()];
  expect((await balancer.setFirst(small(),{connectionId:B,duration:'fiveHour'})).until).toBe(new Date(at(2)*1000).toISOString());
  clock.now=at(2)*1000-1000;expect(await picks(balancer,list)).toEqual([B]);
  clock.now=at(2)*1000+1000;expect(await picks(balancer,list)).toEqual([A]);
  expect((await balancer.setFirst(small(),{connectionId:B,duration:'sevenDay'})).until).toBe(new Date(at(160)*1000).toISOString());
  const until=new Date(clock.now+30*60_000).toISOString();
  await balancer.setFirst(small(),{connectionId:B,duration:'until',until});
  expect(await picks(balancer,list)).toEqual([B]);
  clock.now+=31*60_000;expect(await picks(balancer,list)).toEqual([A]);
  await expect(balancer.setFirst(small(),{connectionId:B,duration:'until',until})).rejects.toThrow('이미 지난 시각');
  await expect(balancer.setFirst({...small(),account:{state:'ok'}},{connectionId:B,duration:'fiveHour'})).rejects.toThrow('초기화 시각을 모릅니다');
  expect(FirstChange.safeParse({connectionId:B,duration:'until'}).success).toBe(false);
  expect(FirstChange.safeParse({connectionId:B,duration:'manual',until}).success).toBe(false);
  expect([firstDurationOf('5h'),firstDurationOf('7d'),firstDurationOf('on'),firstDurationOf('2026-12-31T18:00+09:00'),firstDurationOf('soon')]).toEqual([{duration:'fiveHour'},{duration:'sevenDay'},{duration:'manual'},{duration:'until',until:'2026-12-31T09:00:00.000Z'},null]);
 });

 it('is one per provider, survives a restart, and is followed by the other generation at once',async()=>{
  const store=memory(),old=new AccountBalancer({store,now:()=>start}),next=new AccountBalancer({store,now:()=>start}),list=[urgent(),small()];
  expect(await picks(next,list,1)).toEqual([A]);
  await old.setFirst(small(),{connectionId:B,duration:'manual'});
  expect(await picks(next,list)).toEqual([B]);
  await next.setFirst(urgent(),{connectionId:A,duration:'manual'});
  expect(Object.keys(await readAccountFirsts(store))).toEqual(['anthropic']);
  expect(await picks(old,list)).toEqual([A]);
  const gpt={...account(D,'ChatGPT Plus'),providerId:'openai'};
  await old.setFirst(gpt,{connectionId:D,duration:'manual'});
  expect(Object.keys(await old.firsts()).sort()).toEqual(['anthropic','openai']);
  // The older settings file is left as it was (a generation that does not know the choice rewrites only that one).
  expect(store.files.has(balancerFile)).toBe(false);
  store.files.set(accountFirstFile,'{broken');
  expect((await new AccountBalancer({store,now:()=>start}).settings()).first).toBeUndefined();
 });
});

describe('먼저 쓰기: 실행 안에서',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();await writeEagerTools(f.store,['agentos_settings','spawn_agent','wait_agent']);workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60_000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60_000);
 const isChild=(request:ModelStreamRequest)=>/sub-agent|child agent/i.test(systemPromptOf(request))&&!systemPromptOf(request).includes('spawn_agent');
 async function make(decide:(request:ModelStreamRequest,connectionId:string)=>Turn,accounts:RouterConnection[]){
  const served:{connectionId:string;title:boolean;request:ModelStreamRequest}[]=[];
  let current='';
  const base=scriptedModel(request=>decide(request,current),claude);
  const models:NativeModels={connections:async()=>({items:accounts}),models:async()=>({items:claude}),
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current=connectionId;served.push({connectionId,title:systemPromptOf(request).startsWith('You write the title'),request:structuredClone(request)});
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   }};
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false,fallbacks:[]});
  return {service,served,models};
 }
 const ask=async(service:NativeAgentService,sessionId:string,message:string)=>service.completion((await service.submit(sessionId,{message,idempotencyKey:message})).runId,AbortSignal.timeout(20_000));
 const blocks=(request:ModelStreamRequest)=>(request.context as {messages:{role:string;content:unknown}[]}).messages.filter(message=>message.role==='assistant').flatMap(message=>message.content as {type:string;thinking?:string;text?:string}[]);

 const runs=(served:{connectionId:string;title:boolean;request:ModelStreamRequest}[])=>served.filter(item=>!item.title);
 it('a change in the middle of a run waits for the next one: the tool loop keeps its reasoning, the next run needs none',async()=>{
  const list=[urgent(),small()];
  const {service,served}=await make((request,connection)=>connection===A&&!toolResults(request).length?{hiddenThinking:true,text:'볼게요',tools:[{name:'list_dir',args:{path:'.'}}]}:{hiddenThinking:true,text:(connection===A?'A':'B')+' 답'},list);
  const session=await service.createSession({}),balancer=service.balancer,pick=balancer.pick.bind(balancer);
  // The owner chooses B right after A was given the run, before its first request.
  let chosen=false;
  balancer.pick=async(...args)=>{const picked=await pick(...args);if(!chosen){chosen=true;await balancer.setFirst(list[1]!,{connectionId:B,duration:'manual'});}return picked;};
  expect(await ask(service,session.id,'첫 질문')).toMatchObject({state:'succeeded',finalText:'A 답'});
  expect(runs(served).map(item=>item.connectionId)).toEqual([A,A]);
  // The second request of the loop carries A's signed reasoning back to A.
  expect(blocks(runs(served)[1]!.request).filter(block=>block.type==='thinking')).toHaveLength(1);
  expect(await ask(service,session.id,'둘째 질문')).toMatchObject({finalText:'B 답'});
  expect(runs(served).map(item=>item.connectionId)).toEqual([A,A,B]);
  // B gets the conversation without any reasoning block it could not read.
  const moved=blocks(runs(served)[2]!.request);
  expect(moved.filter(block=>block.type==='text').map(block=>block.text)).toEqual(['볼게요','A 답']);
  expect(moved.filter(block=>block.type!=='text')).toEqual([]);
  // The same is sent when the conversation stays where it is, so moving loses nothing.
  await ask(service,session.id,'셋째 질문');
  expect(blocks(runs(served)[3]!.request).filter(block=>block.type==='thinking')).toEqual([]);
 },30_000);

 it('the chosen account runs out in the middle of a run: another sign-in goes on without its reasoning, and the choice stays',async()=>{
  const {service,served}=await make((request,connection)=>connection===A?{text:'A가 끝냄'}:toolResults(request).length?{fail:{message:'429 rate_limit_error: usage limit reached',code:'rate_limited'}}:{hiddenThinking:true,text:'볼게요',tools:[{name:'list_dir',args:{path:'.'}}]},[urgent(),small()]);
  await service.balancer.setFirst(small(),{connectionId:B,duration:'manual'});
  expect(await ask(service,(await service.createSession({})).id,'목록')).toMatchObject({state:'succeeded',finalText:'A가 끝냄'});
  expect(runs(served).map(item=>item.connectionId)).toEqual([B,B,A]);
  const carried=blocks(runs(served)[2]!.request);
  expect(carried.filter(block=>block.type!=='text')).toEqual([]);
  expect(carried.map(block=>block.text).join('\n')).toContain('[AgentOS: tool call list_dir');
  expect((await service.balancer.firsts()).anthropic?.connectionId).toBe(B);
 },30_000);

 it('sends titles and sub-agents to the chosen account too, and leaves it within the run when its quota ends',async()=>{
  let spent=false;
  const {service,served}=await make((request,connection)=>{
   if(spent&&connection===B)return {fail:{message:'429 rate_limit_error: usage limit reached',code:'rate_limited'}};
   if(isChild(request))return {text:'child done'};
   const results=toolResults(request);
   if(!results.length&&!spent)return {tools:[{name:'spawn_agent',args:{role:'task',task:'작은 일',tier:'heavy'}}]};
   const id=/agent ([0-9a-f-]{36})/.exec(results.find(item=>item.name==='spawn_agent')?.text??'')?.[1];
   if(id&&!results.some(item=>item.name==='wait_agent')&&!spent)return {tools:[{name:'wait_agent',args:{runIds:[id],timeoutMs:15_000}}]};
   return {text:'끝'};
  },[urgent(),small()]);
  await service.balancer.setFirst(small(),{connectionId:B,duration:'manual'});
  const session=await service.createSession({});
  expect((await ask(service,session.id,'나눠서 해')).state).toBe('succeeded');
  await expect.poll(()=>served.some(item=>item.title),{timeout:10_000}).toBe(true);
  expect([...new Set(served.map(item=>item.connectionId))]).toEqual([B]);
  served.length=0;spent=true;
  expect(await ask(service,(await service.createSession({})).id,'한도 끝')).toMatchObject({state:'succeeded',finalText:'끝'});
  expect(served.filter(item=>!item.title).map(item=>item.connectionId).slice(0,2)).toEqual([B,A]);
 },40_000);

 it('/usages names the choice, and an agent cannot switch either control with its settings tool',async()=>{
  const list=[urgent(),small()];
  let call:Record<string,unknown>={};
  const {service,models}=await make(request=>toolResults(request).length?{text:'끝'}:{tools:[{name:'agentos_settings',args:call}]},list);
  const store=memory(),opener=new WindowOpener({store,models:models as never,claims:null as never,record:async()=>({input:0,output:0}),leader:()=>false});
  const audits:string[]=[],quotaControl=new QuotaControlService({balancer:service.balancer,models,opener,audit:async type=>{audits.push(type);}});
  service.quotaControl=quotaControl;
  const settings=installAgentOSSettings(service,{agent:service,quotaControl,store:f.store,audit:async()=>{}} as never);
  const results:string[]=[];
  for(const [settingKey,value] of [['models.accountFirst',{[B]:'on'}],['models.windowOpen',{[A]:true}],['models.windowOpenHours',{from:'08:00',to:'20:00'}]] as const){
   call={action:'set',key:settingKey,value,reason:'에이전트가 바꾸려 함',confirm:true};
   const session=await service.createSession({});
   await ask(service,session.id,'바꿔 '+settingKey);
   results.push(JSON.stringify((await service.detail(session.id)).events.filter(event=>event.type==='tool.result').map(event=>event.payload)));
  }
  expect(results.every(text=>text.includes('소유자가 설정 화면 또는 CLI에서 직접'))).toBe(true);
  expect([await service.balancer.firsts(),store.files.size,audits]).toEqual([{},0,[]]);
  // The owner's own client can, and switching the requests on needs the caution confirmed.
  await settings.ownerSet({key:'models.accountFirst',value:{'b@example.invalid':'7d'},reason:'test'});
  await expect(settings.ownerSet({key:'models.windowOpen',value:{[A]:true},reason:'test'})).rejects.toMatchObject({code:'confirmation_required'});
  await settings.ownerSet({key:'models.windowOpen',value:{[A]:true},reason:'test',confirm:true});
  expect(audits).toEqual(['quota_control.first','quota_control.window_open']);
  const {text}=await service.sideCommand({message:'/usages'});
  expect(text).toContain('⭐ 먼저 쓰는 중 · ');
  expect(text).toContain('⏱ 5시간 창 미리 열기: 켜짐 · 다음 ');
 },30_000);
});

describe('구독 한도 제어: 소유자 API·설정·CLI',()=>{
 function control(list:RouterConnection[]){
  const store=memory(),balancer=new AccountBalancer({store,now:()=>start}),models={connections:async()=>({items:list})},audits:{type:string;payload:Record<string,unknown>}[]=[];
  const opener=new WindowOpener({store,models:models as never,claims:null as never,record:async()=>({input:0,output:0}),leader:()=>false,timeZone:'Asia/Seoul'});
  return {store,list,audits,balancer,service:new QuotaControlService({balancer,models,opener,audit:async(type,payload)=>{audits.push({type,payload});}})};
 }
 const cli=(app:ReturnType<typeof Fastify>):QuotaCall=>async(method,path,body)=>{
  const answer=await app.inject({method,url:'/api/cli/quota-control'+path,...body?{payload:body as object}:{}});
  if(answer.statusCode!==200)throw new Error((answer.json() as {error:{message:string}}).error.message);
  return QuotaControlOverview.parse(answer.json());
 };
 const server=(service:QuotaControlService)=>{
  const app=Fastify(),who={principal:{kind:'owner'} as {kind:string;delegated?:boolean},local:true};
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message,details:error.details}}):reply.code((error as {statusCode?:number}).statusCode??500).send({error:{code:'error',message:'error'}}));
  registerQuotaControlRoutes(app,{quotaControl:service,auth:{ownerPrincipal:async()=>who.principal,requireOwnerMutation:async()=>who.principal} as never});
  registerQuotaControlCliRoutes(app,()=>{if(!who.local)throw new AppError('unauthorized','fake',401);},()=>service);
  return {app,who};
 };

 it('answers with every sign-in, why the chosen one waits and who stands in',async()=>{
  const w=control([urgent(),small(),key(),{...account(D,'Gemini'),providerId:'antigravity-cli',methodId:'cli'}]),{app}=server(w.service);
  try{
   const first=await app.inject({method:'POST',url:'/api/quota-control/first',payload:{connectionId:B,duration:'sevenDay'}});
   expect(first.headers['cache-control']).toBe('no-store');
   expect(first.json()).toMatchObject({first:[{family:'anthropic',connectionId:B,duration:'sevenDay',until:new Date(at(160)*1000).toISOString(),state:'active',reason:null,standIn:null}],activeHours:null,history:[],timeZone:'Asia/Seoul',
    accounts:[{connectionId:A,provider:'Anthropic',canFirst:true,fiveHour:{usedPercent:10,resetsAt:new Date(at(2)*1000).toISOString()},open:{support:'documented',enabled:false}},{connectionId:B,canFirst:true},{connectionId:D,canFirst:false,open:{support:'unsupported'}}]});
   expect(first.json().accounts).toHaveLength(3);
   w.list[1]=small({five:100});
   expect((await app.inject({url:'/api/quota-control'})).json().first[0]).toMatchObject({state:'waiting',reason:'5시간 한도 초기화 대기',recoverAt:new Date(at(2)*1000).toISOString(),standIn:{connectionId:A}});
   w.list[1]={...small(),status:'disconnected'};
   expect((await app.inject({url:'/api/quota-control'})).json().first[0]).toMatchObject({state:'waiting',reason:'로그인이 끊겨 있음',standIn:{connectionId:A}});
   w.list[1]={...small(),account:{state:'rejected'}};
   expect((await app.inject({url:'/api/quota-control'})).json().first[0]).toMatchObject({state:'waiting',reason:expect.stringContaining('다시 로그인')});
   w.list.splice(1,1);
   expect((await app.inject({url:'/api/quota-control'})).json().first[0]).toMatchObject({state:'waiting',reason:'연결이 삭제됨'});
   expect((await app.inject({method:'POST',url:'/api/quota-control/first/clear',payload:{family:'anthropic'}})).json().first).toEqual([]);
   expect(w.audits.map(item=>[item.type,item.payload.by])).toEqual([['quota_control.first','owner'],['quota_control.first','owner']]);
  }finally{await app.close();}
 });

 it('switches 미리 열기 on only with the caution confirmed, never for a key, and validates every body',async()=>{
  const w=control([urgent(),small(),key()]),{app}=server(w.service),post=(url:string,payload:object)=>app.inject({method:'POST',url:'/api/quota-control'+url,payload});
  try{
   const asked=await post('/open/'+A,{enabled:true});
   expect([asked.statusCode,asked.json().error]).toEqual([409,{code:'confirmation_required',message:openCaution,details:{risk:openCaution}}]);
   expect(w.store.files.size).toBe(0);
   expect((await post('/open/'+A,{enabled:true,confirm:true})).json().accounts[0].open).toMatchObject({enabled:true,paused:null});
   expect((await post('/open/'+C,{enabled:true,confirm:true})).statusCode).toBe(422);
   expect((await post('/active-hours',{hours:{from:'08:00',to:'23:00'}})).json().activeHours).toEqual({from:'08:00',to:'23:00'});
   expect((await post('/active-hours',{hours:null})).json().activeHours).toBeNull();
   expect((await post('/open/'+A,{enabled:false})).json().accounts[0].open.enabled).toBe(false);
   for(const [url,payload] of [['/active-hours',{hours:{from:'8',to:'23:00'}}],['/active-hours',{hours:{from:'08:00',to:'08:00'}}],['/open/'+A,{enabled:'yes'}],['/first',{connectionId:B}],['/first',{connectionId:B,duration:'forever'}],['/first',{connectionId:C,duration:'manual'}],['/first/clear',{}]] as const)expect((await post(url,payload)).statusCode,url+JSON.stringify(payload)).toBe(422);
  }finally{await app.close();}
 });

 it('is the owner\'s alone: agents, other principals and delegates are refused',async()=>{
  for(const [method,path] of [['GET','/api/quota-control'],['POST','/api/quota-control/first'],['POST','/api/quota-control/first/clear'],['POST','/api/quota-control/open/:id'],['POST','/api/quota-control/active-hours']] as const)for(const route of [path,path.replace('/api/','/api/cli/')])expect(agentRoutePolicy(method,route),route).toBe('deny');
  const w=control([urgent(),small()]),{app,who}=server(w.service);
  try{
   for(const principal of [{kind:'agent'},{kind:'owner',delegated:true}]){
    who.principal=principal;
    expect((await app.inject({url:'/api/quota-control'})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:'/api/quota-control/open/'+A,payload:{enabled:true,confirm:true}})).statusCode).toBe(403);
   }
   who.local=false;
   expect((await app.inject({url:'/api/cli/quota-control'})).statusCode).toBe(401);
   expect(w.store.files.size).toBe(0);
  }finally{await app.close();}
  expect(quotaControlSettingRows(w.service).every(row=>row.who==='owner'&&row.ownerClientOnly)).toBe(true);
 });

 it('agentos quota: shows, chooses by name, asks before switching on, and sets the hours',async()=>{
  const w=control([urgent(),small()]),{app}=server(w.service),call=cli(app);
  const out:string[]=[],err:string[]=[],io={out:(text:string)=>{out.push(text);},err:(text:string)=>{err.push(text);}};
  const run=async(line:string,ask?:(question:string)=>Promise<string>)=>{out.length=0;err.length=0;return runQuota(line.split(' '),call,{...io,ask});};
  try{
   expect(await run('status')).toBe(0);
   expect(out.join('\n')).toContain('Claude Pro · b@example.invalid');
   expect(await run('first b@example 5h')).toBe(0);
   expect(out.join('\n')).toContain('⭐ Claude Pro · b@example.invalid — 먼저 쓰는 중');
   expect(await run('first b@example soon')).toBe(2);
   expect(await run('first b@example off')).toBe(0);
   expect(out.join('\n')).not.toContain('⭐');
   await expect(run('first example on')).rejects.toThrow('여러 개');
   // Without a terminal to ask in, the caution is shown and nothing changes.
   expect(await run('open a@example on')).toBe(1);
   expect([out.join('\n').includes(openCaution),err[0]!.includes('--yes'),w.store.files.has('native-window-open.json')]).toEqual([true,true,false]);
   expect(await run('open a@example on',async()=>'n')).toBe(1);
   expect(await run('open a@example on',async()=>'y')).toBe(0);
   expect(out.at(-1)).toContain('미리 열기: 켜짐');
   expect(await run('hours 08:00-23:00')).toBe(0);
   expect(out.join('\n')).toContain('미리 여는 시간대: 08:00~23:00 (Asia/Seoul)');
   expect(await run('hours off')).toBe(0);
   expect(await run('open a@example off')).toBe(0);
   expect(await run('log')).toBe(0);
   expect(out).toEqual(['미리 열기 기록이 없습니다.']);
   expect(await run('nonsense')).toBe(2);
   expect(await run('status --json')).toBe(0);
   expect(QuotaControlOverview.parse(JSON.parse(out[0]!)).accounts).toHaveLength(2);
   expect(quotaLines(await call('GET','')).at(-1)).toBe('미리 여는 시간대: 하루 종일 (Asia/Seoul)');
  }finally{await app.close();}
 });
});
