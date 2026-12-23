import {createHash,randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {NativeStats,type NativeModelUsage} from '@agent-os/contracts/native-stats';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {modelUsage,NativeUsageStats,priceOf} from '../../apps/control/src/native-stats.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf} from './native-model.ts';

const minute=60_000,hour=60*minute,day=24*hour;
const now=Date.parse('2026-03-10T12:00:00.000Z');
const sonnet={input:3,output:15,cacheRead:0.3,cacheWrite:3.75},haiku={input:1,output:5,cacheRead:0.1,cacheWrite:1.25};
const accountA='0b9f3a52-0f3b-4f43-8f1d-6b2f0e6f9a01',accountB='0b9f3a52-0f3b-4f43-8f1d-6b2f0e6f9a02',accountC='0b9f3a52-0f3b-4f43-8f1d-6b2f0e6f9a03';
const connections=async()=>({items:[
 {id:accountA,label:'Claude Max (owner)',providerId:'anthropic',account:{state:'ok'}},
 {id:accountB,label:'Anthropic API 키',providerId:'anthropic'},
 {id:accountC,label:'ChatGPT Pro',providerId:'openai-codex',account:{state:'ok'}},
]});
const reply=(usage:{input:number;output:number;cacheRead?:number;cacheWrite?:number;cost?:number},stopReason='stop',errorMessage?:string)=>({role:'assistant',provider:'ignored-when-given',api:'anthropic-messages',stopReason,...errorMessage?{errorMessage}:{},
 usage:{input:usage.input,output:usage.output,cacheRead:usage.cacheRead??0,cacheWrite:usage.cacheWrite??0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:usage.cost??0}}});

describe('model usage records',()=>{
 it('prices a reply from the provider when it reports a cost, else from the catalog, and marks an unpriced one',()=>{
  const counts={input:1000,output:500,cacheRead:10000,cacheWrite:2000};
  expect(priceOf(counts,sonnet)).toBeCloseTo(0.021,10);
  const catalog=modelUsage({source:'main',connectionId:accountA,model:'claude-sonnet-4-5',provider:'anthropic',price:sonnet,message:{...reply(counts),provider:'anthropic'},startedAt:1000,firstAt:1500,endedAt:3000});
  expect(catalog).toMatchObject({...counts,cost:expect.closeTo(0.021,10),costSource:'catalog',durationMs:2000,ttftMs:500,stopReason:'stop',provider:'anthropic'});
  // Cache reads saved the difference between the uncached and the cached input price.
  expect(catalog.cacheSaved).toBeCloseTo(10000*(3-0.3)/1e6,10);
  expect(modelUsage({source:'coding',connectionId:accountC,model:'gpt-5',price:sonnet,message:{...reply({input:10,output:10,cost:0.5}),provider:'openai-codex'}})).toMatchObject({cost:0.5,costSource:'provider',provider:'openai-codex'});
  const free=modelUsage({source:'main',connectionId:accountB,model:'local',price:{input:0,output:0,cacheRead:0,cacheWrite:0},message:reply({input:10,output:10})});
  expect(free).toMatchObject({cost:0,costSource:'none'});
  expect(free.durationMs).toBeUndefined();
  // Garbage from a provider never throws and never counts negative tokens.
  expect(modelUsage({source:'side',connectionId:accountB,model:'m',message:{usage:{input:-5,output:Number.NaN}}})).toMatchObject({input:0,output:0,cost:0,stopReason:'unknown'});
  const failed=modelUsage({source:'main',connectionId:accountB,model:'m',message:reply({input:0,output:0},'error','429 rate limited')});
  expect(failed).toMatchObject({stopReason:'error',errorMessage:'429 rate limited',errorCode:'provider_rate_limited',errorType:'rate_limit_error',errorStatus:429});
 });
 it('turns the worker\'s classified failure into the Korean text and keeps its code, type and status',()=>{
  const failed=modelUsage({source:'main',connectionId:accountA,model:'claude-opus-5-5',provider:'anthropic',message:{...reply({input:300000,output:0},'error','overloaded_error (529): overloaded'),provider:'anthropic'}});
  expect(failed).toMatchObject({stopReason:'error',errorCode:'provider_overloaded',errorType:'overloaded_error',errorStatus:529,input:300000,
   errorMessage:'모델 공급자 오류: Anthropic 과부하(529, overloaded_error) — 잠시 후 다시 시도하면 됩니다. [provider_overloaded · overloaded]'});
  const timeout=modelUsage({source:'coding',connectionId:accountA,model:'claude-opus-5-5',provider:'anthropic',message:reply({input:0,output:0},'error','timeout: stream idle timeout after 300s')});
  expect(timeout).toMatchObject({errorCode:'provider_timeout',errorType:'timeout',errorMessage:expect.stringContaining('응답 대기 시간 초과(300초)')});
  expect(timeout.errorStatus).toBeUndefined();
 });
});

describe('usage statistics over seeded runs',()=>{
 let f:IntegrationFixture,clock:number;
 beforeEach(async()=>{f=await integrationFixture();clock=now;},60000);
 afterEach(async()=>{await f.close();},60000);
 const iso=(at:number)=>new Date(at).toISOString();
 const session=async(parent?:string)=>{const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},'대화','console',${parent??null})`;return id;};
 const run=async(sessionId:string,input:{role?:'main'|'coding'|'task';parent?:string;state?:string;at:number;turns?:number;tokens?:number;model?:string;errorCode?:string;errorMessage?:string})=>{
  const id=randomUUID(),prompt='요청 '+id;
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,model,total_tokens,turns,error_code,error_message,created_at,started_at,finished_at)
   VALUES(${id},${sessionId},${input.parent??null},${input.role??'main'},${prompt},${createHash('sha256').update(prompt).digest('hex')},${input.state??'succeeded'},${input.model??null},${input.tokens??0},${input.turns??1},${input.errorCode??null},${input.errorMessage??null},${iso(input.at-minute)},${iso(input.at-minute)},${iso(input.at)})`;
  return id;
 };
 const record=async(owner:{sessionId:string;runId:string},at:number,usage:NativeModelUsage)=>{await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${owner.sessionId},${owner.runId},'model.usage',${f.db.sql.json(usage)},${iso(at)})`;};

 async function seed(){
  const main=await session(),child=await session(main);
  const mainRun=await run(main,{at:now-5*minute,model:'claude-sonnet-4-5'}),childRun=await run(child,{role:'coding',parent:mainRun,at:now-3*hour,model:'gpt-5'});
  const m={sessionId:main,runId:mainRun},c={sessionId:child,runId:childRun};
  // In the last hour: a main reply on the subscription account (with timing) and its title on the small model.
  await record(m,now-10*minute,modelUsage({source:'main',connectionId:accountA,connectionLabel:'옛 이름',model:'claude-sonnet-4-5',provider:'anthropic',price:sonnet,message:{...reply({input:1000,output:500,cacheRead:10000,cacheWrite:2000}),provider:'anthropic'},startedAt:1000,firstAt:1500,endedAt:3000}));
  await record(m,now-9*minute,modelUsage({source:'title',connectionId:accountA,model:'claude-haiku-4-5',provider:'anthropic',price:haiku,message:{...reply({input:300,output:20}),provider:'anthropic'}}));
  // Earlier today: a failed request on the API-key account, and a child's request whose provider reported the cost.
  await record(m,now-70*minute,modelUsage({source:'main',connectionId:accountB,model:'claude-sonnet-4-5',provider:'anthropic',price:sonnet,message:{...reply({input:0,output:0},'error','429 Too Many Requests'),provider:'anthropic'}}));
  await record(c,now-3*hour,modelUsage({source:'coding',connectionId:accountC,model:'gpt-5',provider:'openai-codex',price:{input:1.25,output:10,cacheRead:0.125,cacheWrite:0},message:{...reply({input:2000,output:1000,cost:0.05}),provider:'openai-codex'}}));
  // Five days ago (only in 7d and longer), 45 days ago (beyond the journal's retention: never counted).
  await record(m,now-5*day,modelUsage({source:'main',connectionId:accountA,model:'claude-sonnet-4-5',provider:'anthropic',price:sonnet,message:{...reply({input:100000,output:0}),provider:'anthropic'}}));
  await record(m,now-45*day,modelUsage({source:'main',connectionId:accountA,model:'claude-sonnet-4-5',provider:'anthropic',price:sonnet,message:{...reply({input:9_000_000,output:0}),provider:'anthropic'}}));
  // A run that failed two hours ago, and one from before records were kept (only its token total is known).
  const other=await session();
  await run(other,{state:'failed',at:now-2*hour,model:'claude-sonnet-4-5',errorCode:'budget_exceeded',errorMessage:'이 실행의 모델 토큰 한도를 모두 썼습니다.'});
  await run(other,{at:now-6*day,turns:3,tokens:12345,model:'claude-sonnet-4-5'});
  return {main,mainRun};
 }
 const service=()=>new NativeUsageStats(f.db,{connections,retentionMs:30*day,now:()=>clock});

 it('sums tokens and API-equivalent cost per model, provider, account and source within the range',async()=>{
  await seed();
  const stats=NativeStats.parse(await service().stats({range:'24h',tzOffset:-540}));
  const mainCost=0.021,titleCost=(300*1+20*5)/1e6,childCost=0.05;
  expect(stats.totals).toMatchObject({requests:4,failed:1,input:3300,output:1520,cacheRead:10000,cacheWrite:2000,unpriced:0});
  expect(stats.totals.cost).toBeCloseTo(mainCost+titleCost+childCost,10);
  expect(stats.totals.cacheSaved).toBeCloseTo(10000*2.7/1e6,10);
  // Timing comes only from requests that measured it: one reply of 2s with its first token after 0.5s and 500 output tokens.
  expect(stats.totals.avgLatencyMs).toBe(2000);
  expect(stats.totals.avgTtftMs).toBe(500);
  expect(stats.totals.tokensPerSecond).toBeCloseTo(500/1.5,6);
  expect(stats.models.map(item=>[item.label,item.detail,item.requests])).toEqual([['gpt-5','OpenAI (ChatGPT)',1],['claude-sonnet-4-5','Anthropic',2],['claude-haiku-4-5','Anthropic',1]]);
  expect(stats.providers.map(item=>[item.key,item.label,item.detail,item.requests])).toEqual([['openai-codex','OpenAI (ChatGPT)','1개 계정',1],['anthropic','Anthropic','2개 계정',3]]);
  // Accounts carry their current label (the connection was renamed since) and whether they are a subscription.
  expect(stats.accounts.map(item=>[item.label,item.subscription,item.requests,item.failed])).toEqual([['ChatGPT Pro',true,1,0],['Claude Max (owner)',true,2,0],['Anthropic API 키',false,1,1]]);
  expect(stats.sources.map(item=>[item.key,item.label,item.requests])).toEqual([['coding','코딩 하위 에이전트',1],['main','메인 에이전트',2],['title','제목 생성',1]]);
  expect(stats.latest.map(item=>[item.source,item.model,item.status])).toEqual([['title','claude-haiku-4-5','ok'],['main','claude-sonnet-4-5','ok'],['main','claude-sonnet-4-5','error'],['coding','gpt-5','ok']]);
  expect(stats.latest[1]).toMatchObject({account:'Claude Max (owner)',provider:'Anthropic',durationMs:2000,ttftMs:500,costSource:'catalog'});
  // Errors: the failed request and the failed run, newest first.
  expect(stats.errors.map(item=>[item.kind,item.code,item.message])).toEqual([['request','provider_rate_limited','429 Too Many Requests'],['run','budget_exceeded','이 실행의 모델 토큰 한도를 모두 썼습니다.']]);
  // Failed requests by kind (the 오류 tab), with the statuses seen and the latest time.
  expect(stats.errorKinds).toEqual([{code:'provider_rate_limited',label:'사용량·속도 제한',type:'rate_limit_error',count:1,statuses:[429],lastAt:new Date(now-70*minute).toISOString()}]);
  expect(stats.failedRuns).toBe(1);
  expect(stats.unrecorded).toEqual({runs:0,tokens:0});
  expect(stats.retentionDays).toBe(30);
 });

 it('cuts the range into local hours, five-minute steps or local days',async()=>{
  await seed();
  const stats=service();
  const day1=await stats.stats({range:'24h',tzOffset:-540});
  expect(day1.bucket).toBe('hour');
  expect(day1.series).toHaveLength(25);
  expect(day1.series.reduce((sum,bucket)=>sum+bucket.requests,0)).toBe(4);
  expect(day1.series.find(bucket=>bucket.start==='2026-03-10T11:00:00.000Z')).toMatchObject({requests:2,cost:expect.closeTo(0.021+0.0004,10)});
  expect(day1.series.find(bucket=>bucket.start==='2026-03-10T10:00:00.000Z')).toMatchObject({requests:1,failed:1});
  const hour1=await stats.stats({range:'1h',tzOffset:-540});
  expect(hour1.bucket).toBe('5m');
  expect(hour1.series).toHaveLength(13);
  expect(hour1.totals.requests).toBe(2);
  expect(hour1.errors).toEqual([]);
  // Daily buckets start at local midnight: 15:00 UTC for Korea (UTC+9), so 2026-03-10 12:00Z falls on the local day that began 03-09 15:00Z.
  const week=await stats.stats({range:'7d',tzOffset:-540});
  expect(week.bucket).toBe('day');
  expect(week.series.every(bucket=>bucket.start.endsWith('T15:00:00.000Z'))).toBe(true);
  expect(week.series.at(-1)).toMatchObject({start:'2026-03-09T15:00:00.000Z',requests:4});
  expect(week.totals.requests).toBe(5);
  // The run from before request records were kept is reported apart, with its token total.
  expect(week.unrecorded).toEqual({runs:1,tokens:12345});
  expect((await stats.stats({range:'7d',tzOffset:0})).series.every(bucket=>bucket.start.endsWith('T00:00:00.000Z'))).toBe(true);
  // A record older than the journal keeps is never counted, not even in 90 days or "all".
  for(const range of ['90d','all'] as const)expect((await stats.stats({range,tzOffset:-540})).totals.requests,range).toBe(5);
  const all=await stats.stats({range:'all',tzOffset:-540});
  expect(all.since).toBe(new Date(now-5*day).toISOString());
  expect(all.from).toBe(all.since);
  await expect(stats.stats({range:'5y'})).rejects.toBeInstanceOf(z.ZodError);
 });

 it('aggregates bounded CLI tool events and does not include account labels or tool input',async()=>{
  const {main,mainRun}=await seed(),stats=service();
  const event=async(type:string,at:number,payload:Record<string,unknown>)=>f.db.sql`INSERT INTO native_events(run_id,session_id,type,payload,created_at) VALUES(${mainRun},${main},${type},${f.db.sql.json(payload)},${iso(at)})`;
  await event('tool.start',now-2000,{toolCallId:'one',name:'read_file',input:{private:'placeholder'}});
  await event('tool.result',now-1900,{toolCallId:'one',isError:true,durationMs:100});
  await event('tool.start',now-1600,{toolCallId:'two',name:'read_file'});
  await event('tool.result',now-1400,{toolCallId:'two',isError:false});
  await event('tool.start',now-1300,{toolCallId:'three',name:'list_dir'});
  const first=await stats.cliStats('1h');
  expect(first.tools).toEqual([
   {name:'read_file',calls:2,failed:1,totalMs:300,averageMs:150,share:expect.closeTo(200/3)},
   {name:'list_dir',calls:1,failed:0,totalMs:0,averageMs:null,share:expect.closeTo(100/3)},
  ]);
  expect(JSON.stringify(first)).not.toMatch(/@|placeholder|toolCallId/);
  await event('tool.result',now-1000,{toolCallId:'three',isError:false,durationMs:300});
  expect(await stats.cliStats('1h')).toBe(first);
  clock=now+16_000;
  expect((await stats.cliStats('1h')).tools[1]).toMatchObject({averageMs:300});
 });

 it('adds the tokens of each account per bucket only when asked, by connection id and adding up to the account totals',async()=>{
  await seed();
  const usage=service();
  expect(await usage.stats({range:'7d'})).not.toHaveProperty('accountSeries');
  const stats=await usage.stats({range:'7d',accountSeries:'1'});
  expect(stats.accountSeries!.map(item=>item.key).sort()).toEqual(stats.accounts.map(item=>item.key).sort());
  for(const account of stats.accounts){
   const tokens=stats.accountSeries!.find(item=>item.key===account.key)!.tokens;
   expect(tokens).toHaveLength(stats.series.length);
   expect(tokens.reduce((sum,value)=>sum+value,0)).toBe(account.input+account.output+account.cacheRead+account.cacheWrite);
  }
 });
 it('answers from a 15 second cache and then reads only the records added since',async()=>{
  const {main,mainRun}=await seed();
  const stats=service();
  expect((await stats.stats({range:'24h'})).totals.requests).toBe(4);
  await record({sessionId:main,runId:mainRun},now-minute,modelUsage({source:'side',connectionId:accountA,model:'claude-sonnet-4-5',provider:'anthropic',price:sonnet,message:reply({input:10,output:10})}));
  expect((await stats.stats({range:'24h'})).totals.requests).toBe(4);
  clock=now+16_000;
  const later=await stats.stats({range:'24h'});
  expect(later.totals.requests).toBe(5);
  expect(later.sources.find(item=>item.key==='side')).toMatchObject({label:'곁가지 답변 (/btw)',requests:1});
 });

 it('reports an empty install without inventing numbers',async()=>{
  const stats=await service().stats({range:'24h'});
  expect(stats.totals).toMatchObject({requests:0,cost:0,avgLatencyMs:null,avgTtftMs:null,tokensPerSecond:null});
  expect(stats.since).toBeNull();
  expect(stats.models).toEqual([]);
  expect(stats.series).toHaveLength(25);
 });
});

describe('the agent records every model request',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();},60000);
 const until=async(check:()=>Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('timed out waiting for '+what);};

 it('journals replies, titles and side answers with their source and cost, and keeps them out of the conversation',async()=>{
  // Titles go only to the light model of the provider, never to the conversation's model: the fixture lists both.
  const priced={...nativeSpec,cost:sonnet},small={...nativeSpec,id:'claude-haiku-5-5',name:'Fixture Haiku',cost:haiku};
  const model=scriptedModel(()=>({text:'답변입니다'}),[priced,small],request=>({text:systemPromptOf(request).startsWith('You write the title')?'통계 제목':'?'}));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:priced.id,restrictToWorkspace:false});
  const session=await agent.createSession({});
  const {runId}=await agent.submit(session.id,{message:'안녕',idempotencyKey:'s1'});
  await agent.completion(runId);await agent.whenIdle();
  const side=await agent.sideCommand({message:'/btw 방금 뭐라고 했어?',sessionId:session.id});
  expect(side.command).toBe('btw');
  let stats=await agent.stats({range:'1h'});
  await until(async()=>{stats=await agent!.stats({range:'1h'});return stats.totals.requests>=4;},'four usage records');
  // The conversation is titled at its first message and checked again after its first answer: two title requests.
  // The fixture model reports 10 input and 5 output tokens and no cost, so the catalog price applies.
  const each=(10*3+5*15)/1e6,title=(10*1+5*5)/1e6;
  expect(stats.sources.map(item=>[item.key,item.requests]).sort()).toEqual([['main',1],['side',1],['title',2]]);
  expect(stats.totals).toMatchObject({requests:4,input:40,output:20,failed:0,unpriced:0});
  expect(stats.totals.cost).toBeCloseTo(2*each+2*title,12);
  expect(stats.models.map(item=>[item.label,item.detail,item.requests]).sort()).toEqual([[small.id,'Anthropic',2],[priced.id,'Anthropic',2]].sort());
  expect(stats.accounts[0]).toMatchObject({key:connectionId,requests:4});
  const main=stats.latest.find(item=>item.source==='main')!;
  expect(main).toMatchObject({runId,sessionId:session.id,status:'ok',costSource:'catalog'});
  expect(main.durationMs).not.toBeNull();
  // The records are not conversation steps: the view, the export and the live replay leave them out.
  const detail=await agent.detail(session.id);
  expect(detail.events.some(event=>event.type==='model.usage')).toBe(false);
  expect((await agent.transcript(session.id)).events.some(event=>event.type==='model.usage')).toBe(false);
  expect((await agent.eventsAfter(session.id,0)).some(event=>event.type==='model.usage')).toBe(false);
  const [{n}]=await f.db.sql`SELECT count(*) AS n FROM native_events WHERE type='model.usage'` as unknown as [{n:number}];
  expect(Number(n)).toBe(4);
 });

 it('shows a classified provider failure in Korean with its code and groups it in the statistics',async()=>{
  const model=scriptedModel(()=>({fail:{message:'overloaded_error (529): overloaded',code:'529'}}));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0,backoffMs:[0]}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await agent.createSession({});
  const {runId}=await agent.submit(session.id,{message:'안녕',idempotencyKey:'fail-1'});
  const done=await agent.completion(runId);await agent.whenIdle();
  expect(done.state).toBe('failed');
  expect(done.errorMessage).toBe('모델 공급자 오류: Anthropic 과부하(529, overloaded_error) — 잠시 후 다시 시도하면 됩니다. [provider_overloaded · overloaded]');
  const finished=(await agent.detail(session.id)).events.filter(event=>event.type==='run.finished'&&event.runId===runId).at(-1);
  expect(finished?.payload).toMatchObject({state:'failed',errorDetail:'provider_overloaded'});
  let stats=await agent.stats({range:'1h'});
  await until(async()=>{stats=await agent!.stats({range:'1h'});return (stats.errorKinds??[]).some(kind=>kind.code==='provider_overloaded');},'classified usage record');
  expect(stats.errorKinds?.find(kind=>kind.code==='provider_overloaded')).toMatchObject({label:'공급자 과부하',type:'overloaded_error',statuses:[529]});
  expect(stats.errors.find(item=>item.kind==='request')).toMatchObject({code:'provider_overloaded',message:expect.stringContaining('Anthropic 과부하(529, overloaded_error)')});
  expect(stats.errors.find(item=>item.kind==='run')).toMatchObject({code:'provider_overloaded'});
 });
});

describe('usage statistics route',()=>{
 let f:IntegrationFixture,app:FastifyInstance,service:NativeAgentService,base:string,principal:()=>Principal;
 beforeEach(async()=>{
  f=await integrationFixture();
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:scriptedModel(()=>({text:'ok'})).api,store:f.store,audit:async()=>{}});
  await service.start();
  principal=()=>f.owner;
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>principal();
  registerNativeAgentRoutes(app,{agent:service,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60000);
 afterEach(async()=>{await service.close();await app.close();await f.close();},60000);

 it('answers the owner, refuses a delegated (agent) principal, and is closed to agent credentials',async()=>{
  const ok=await fetch(base+'/api/native-agent/stats?range=7d&tzOffset=-540');
  expect(ok.status).toBe(200);
  expect(ok.headers.get('cache-control')).toBe('no-store');
  const body=NativeStats.parse(await ok.json());
  expect(body).toMatchObject({range:'7d',bucket:'day'});
  expect((await fetch(base+'/api/native-agent/stats')).status).toBe(200);
  expect((await fetch(base+'/api/native-agent/stats?range=forever')).status).toBe(422);
  // Agent credentials reach Control as a delegated owner; the agent's own usage view is not theirs to read.
  principal=()=>({...f.owner,delegated:true});
  expect((await fetch(base+'/api/native-agent/stats?range=24h')).status).toBe(403);
  expect(agentRoutePolicies.find(([method,url])=>method==='GET'&&url==='/api/native-agent/stats')?.[2]).toBe('deny');
 });
});
