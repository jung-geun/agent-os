import {createHash,randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import type {NativeModelUsage} from '@agent-os/contracts/native-stats';
import {NativeStatusbar,formatActiveTime,formatElapsed,quotaSummary,statusbarChannel} from '@agent-os/contracts/native-statusbar';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {NativeStatusbarService,localDayStart,unionMs} from '../../apps/control/src/native-statusbar.ts';
import {NativeUsageStats} from '../../apps/control/src/native-stats.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {scriptedModel} from './native-model.ts';

const minute=60_000,hour=60*minute,day=24*hour;
// 2026-03-10 12:00 UTC = 21:00 in Korea (tzOffset -540): local midnight was 2026-03-09 15:00 UTC.
const now=Date.parse('2026-03-10T12:00:00.000Z'),kst=-540,midnight=Date.parse('2026-03-09T15:00:00.000Z');
const iso=(at:number)=>new Date(at).toISOString();

describe('status bar helpers',()=>{
 it('finds the local midnight and the union of overlapping runs',()=>{
  expect(localDayStart(now,kst)).toBe(midnight);
  expect(localDayStart(now,0)).toBe(Date.parse('2026-03-10T00:00:00.000Z'));
  expect(localDayStart(Date.parse('2026-03-10T01:00:00.000Z'),300)).toBe(Date.parse('2026-03-09T05:00:00.000Z'));
  // Overlaps count once, gaps not at all, and everything is clipped to the window.
  expect(unionMs([[0,10],[5,20],[30,40]],0,100)).toBe(30);
  expect(unionMs([[-50,10],[95,200]],0,100)).toBe(15);
  expect(unionMs([[10,5],[Number.NaN,20]],0,100)).toBe(0);
 });
 it('names channels, elapsed and active time',()=>{
  expect(statusbarChannel('console',null)).toBe('web');
  expect(statusbarChannel('discord','channel:1')).toBe('discord');
  expect(statusbarChannel('discord','telegram:42')).toBe('telegram');
  expect(statusbarChannel('discord','slack:T1:C1')).toBe('slack');
  expect([formatElapsed(40_000),formatElapsed(12*minute),formatElapsed(65*minute),formatElapsed(26*hour)]).toEqual(['40초','12분','1시간 5분','1일 2시간']);
  expect([formatActiveTime(0),formatActiveTime(84*minute)]).toEqual(['0:00','1:24']);
 });
});

describe('quota summary',()=>{
 const at=(minutes:number)=>Math.round((now+minutes*minute)/1000);
 const usages=(providers:NativeUsages['providers']):NativeUsages=>({checkedAt:iso(now),providers});
 const account=(id:string,label:string,windows:{label:string;used:number;reset:number|null}[],extra:Partial<NativeUsages['providers'][number]['accounts'][number]>={})=>({
  connectionId:id,label,plan:null,state:'ok' as const,checkedAt:iso(now-5*minute),preferred:false,cooling:false,
  windows:windows.map(window=>({key:window.label,label:window.label,usedPercent:window.used,resetsAt:window.reset})),...extra});

 it('picks the tightest 5-hour, 7-day and overall window over every provider and account',()=>{
  const summary=quotaSummary(usages([
   {key:'anthropic',name:'Claude',state:'warn',accounts:[
    account('a1','work',[{label:'5h',used:85,reset:at(90)},{label:'7d',used:40,reset:at(3000)},{label:'7d Opus',used:95,reset:at(3000)}]),
    account('a2','home',[{label:'5h',used:30,reset:at(200)},{label:'7d',used:70,reset:at(5000)}],{preferred:true}),
   ]},
   {key:'openai-codex',name:'Codex',state:'ok',accounts:[account('c1','pro',[{label:'5h',used:85,reset:at(240)},{label:'7d',used:10,reset:at(9000)}])]},
  ]),now);
  // 5h: 15% left on two accounts; the tie goes to the one that resets later (it stays tight longer).
  expect(summary.fiveHour).toMatchObject({provider:'openai-codex',account:'pro',label:'5h',remaining:15});
  expect(summary.sevenDay).toMatchObject({provider:'anthropic',account:'home',label:'7d',remaining:30});
  expect(summary.tightest).toMatchObject({account:'work',label:'7d Opus',remaining:5});
  expect(summary).toMatchObject({tone:'warn',accounts:3,checkedAt:iso(now-5*minute),pending:false});
 });
 it('treats a passed reset as whole, a refused account as spent, and says when nothing is known',()=>{
  const passed=quotaSummary(usages([{key:'anthropic',name:'Claude',state:'exhausted',accounts:[account('a1','work',[{label:'5h',used:100,reset:at(-1)},{label:'7d',used:50,reset:null}])]}]),now);
  expect(passed.fiveHour?.remaining).toBe(100);
  expect(passed.tightest).toMatchObject({label:'7d',remaining:50});
  expect(passed.tone).toBe('ok');
  const refused=quotaSummary(usages([{key:'anthropic',name:'Claude',state:'exhausted',accounts:[account('a1','work',[],{state:'exhausted'})]}]),now);
  expect(refused).toMatchObject({tone:'bad',tightest:{label:'거부됨',remaining:0},fiveHour:null});
  // Only model-family windows: they stand in for the span.
  expect(quotaSummary(usages([{key:'x',name:'X',state:'ok',accounts:[account('x1','one',[{label:'5h Pro',used:60,reset:at(10)}])]}]),now).fiveHour).toMatchObject({label:'5h Pro',remaining:40});
  expect(quotaSummary(usages([{key:'g',name:'Gemini',state:'unknown',accounts:[account('g1','g',[],{state:'unknown',checkedAt:null})]}]),now)).toMatchObject({tone:'unknown',tightest:null,checkedAt:null});
  expect(quotaSummary(usages([]),now).tone).toBe('none');
  expect(quotaSummary(null,now)).toMatchObject({tone:'none',usages:null});
  expect(quotaSummary(usages([{key:'a',name:'A',state:'ok',accounts:[account('a','a',[{label:'5h',used:99,reset:at(30)}])]}]),now).tone).toBe('bad');
 });
});

describe('status bar over seeded runs',()=>{
 let f:IntegrationFixture,clock:number;
 beforeEach(async()=>{f=await integrationFixture();clock=now;},60000);
 afterEach(async()=>{await f.close();},60000);
 const session=async(input:{title?:string;channel?:'console'|'discord';ref?:string;parent?:string;model?:string}={})=>{
  const id=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref,parent_session_id,model) VALUES(${id},${input.title??'대화'},${input.channel??'console'},${input.ref??null},${input.parent??null},${input.model??null})`;
  return id;
 };
 const run=async(sessionId:string,input:{role?:'main'|'coding'|'task';parent?:string;state:string;created:number;started?:number|null;finished?:number|null;turns?:number;model?:string;prompt?:string})=>{
  const id=randomUUID(),prompt=input.prompt??'요청 '+id;
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,model,turns,created_at,started_at,finished_at)
   VALUES(${id},${sessionId},${input.parent??null},${input.role??'main'},${prompt},${createHash('sha256').update(prompt).digest('hex')},${input.state},${input.model??null},${input.turns??1},${iso(input.created)},${input.started===undefined?iso(input.created):input.started===null?null:iso(input.started)},${input.finished==null?null:iso(input.finished)})`;
  return id;
 };
 const usage=async(owner:{sessionId:string;runId:string},at:number,tokens:{input:number;output:number;cacheRead?:number;cacheWrite?:number},cost=0.01)=>{
  const payload:NativeModelUsage={source:'main',connectionId:'acct',provider:'anthropic',model:'claude-sonnet-4-5',input:tokens.input,output:tokens.output,cacheRead:tokens.cacheRead??0,cacheWrite:tokens.cacheWrite??0,cost,costSource:'catalog',stopReason:'stop'};
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${owner.sessionId},${owner.runId},'model.usage',${f.db.sql.json(payload)},${iso(at)})`;
 };
 const service=(usages:()=>Promise<NativeUsages|undefined>=async()=>undefined,extra:Partial<ConstructorParameters<typeof NativeStatusbarService>[0]>={})=>{
  const stats=new NativeUsageStats(f.db,{connections:async()=>({items:[]}),retentionMs:30*day,now:()=>clock});
  return new NativeStatusbarService({db:f.db,stats:query=>stats.stats(query),usages,now:()=>clock,...extra});
 };

 it('counts working conversations and sub-agents, longest first, with channel, model, waiting messages and tier',async()=>{
  const web=await session({title:'릴리스 준비',model:'claude-opus-4-1'});
  const webRun=await run(web,{state:'running',created:now-47*minute,started:now-46*minute,model:'claude-opus-4-1'});
  await run(web,{state:'queued',created:now-2*minute,started:null});
  const telegram=await session({title:'텔레그램 질문',channel:'discord',ref:'telegram:42'});
  await run(telegram,{state:'running',created:now-6*minute,model:'gpt-5.1-codex'});
  // A conversation that only waits its turn (nothing running in it yet).
  const waiting=await session({title:'대기 중인 대화'});
  await run(waiting,{state:'queued',created:now-minute,started:null,prompt:'첫 줄 요청\n둘째 줄'});
  // Child agents: one running (its tier comes from its run.started), one queued; a finished one is not listed.
  const sub=await session({title:'느린 테스트 찾기',parent:web});
  const childRun=await run(sub,{role:'task',parent:webRun,state:'running',created:now-21*minute,model:'claude-sonnet-4-5'});
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${sub},${childRun},'run.started',${f.db.sql.json({model:'claude-haiku-4-5',tier:'light'})},${iso(now-21*minute)})`;
  const sub2=await session({title:'코딩 작업',parent:web});
  await run(sub2,{role:'coding',parent:webRun,state:'queued',created:now-minute,started:null});
  await run(await session({title:'끝난 하위',parent:web}),{role:'task',parent:webRun,state:'succeeded',created:now-30*minute,finished:now-20*minute});

  const bar=NativeStatusbar.parse(await service().read({tzOffset:kst}));
  expect(bar.sessions.count).toBe(3);
  expect(bar.sessions.items.map(item=>[item.title,item.channel,item.state,item.model,item.waiting])).toEqual([
   ['릴리스 준비','web','running','claude-opus-4-1',1],['텔레그램 질문','telegram','running','gpt-5.1-codex',0],['대기 중인 대화','web','queued',null,0]]);
  expect(bar.sessions.items[0]).toMatchObject({sessionId:web,runId:webRun,startedAt:iso(now-46*minute)});
  expect(bar.sessions.items[2]?.startedAt).toBeNull();
  expect(bar.subagents.count).toBe(2);
  expect(bar.subagents.items.map(item=>[item.title,item.role,item.state,item.tier,item.model,item.parentSessionId])).toEqual([
   ['느린 테스트 찾기','task','running','light','claude-haiku-4-5',web],['코딩 작업','coding','queued',null,null,web]]);
 });

 it('counts today\'s main runs and their active time once over overlaps, from local midnight',async()=>{
  const a=await session(),b=await session(),c=await session();
  // Started yesterday, finished 30 minutes after midnight: 30 minutes today, not a run of today.
  await run(a,{state:'succeeded',created:midnight-2*hour,finished:midnight+30*minute});
  // Two runs today overlapping by 10 minutes: 20 + 20 - 10 = 30 minutes.
  await run(a,{state:'succeeded',created:midnight+2*hour,finished:midnight+2*hour+20*minute});
  await run(b,{state:'failed',created:midnight+2*hour+10*minute,finished:midnight+2*hour+30*minute});
  // Running for the last 15 minutes.
  await run(c,{state:'running',created:now-15*minute});
  // A command (/usages) is a main run without a model turn: not work.
  await run(c,{state:'succeeded',created:midnight+4*hour,finished:midnight+4*hour,turns:0});
  // Yesterday only, and a child agent (not counted as the agent's own time).
  const parentRun=await run(b,{state:'succeeded',created:midnight-5*hour,finished:midnight-4*hour});
  await run(await session({parent:a}),{role:'task',parent:parentRun,state:'succeeded',created:midnight+6*hour,finished:midnight+7*hour});
  const bar=await service().read({tzOffset:kst});
  expect(bar.activity).toEqual({since:iso(midnight),runs:3,activeMs:(30+30+15)*minute});
  expect(bar.sessions.count).toBe(1);
 });

 it('sums tokens of the last hour, today and the last 7 days from the usage records, with an hourly series',async()=>{
  const main=await session(),owner={sessionId:main,runId:await run(main,{state:'succeeded',created:now-8*day,finished:now-8*day+minute})};
  await usage(owner,now-10*minute,{input:100,output:50,cacheRead:1000,cacheWrite:10},0.02);
  await usage(owner,now-90*minute,{input:200,output:20},0.03);
  // Today before 21:00 KST but more than an hour ago, and yesterday (local) but within 24 hours: in 7 days only.
  await usage(owner,midnight+hour,{input:1,output:1});
  await usage(owner,midnight-hour,{input:5000,output:0},0.5);
  await usage(owner,now-5*day,{input:7,output:7});
  await usage(owner,now-9*day,{input:999_999,output:0});
  const bar=await service().read({tzOffset:kst});
  expect(bar.tokens.hour).toEqual({requests:1,input:100,output:50,cacheRead:1000,cacheWrite:10,cost:0.02});
  expect(bar.tokens.day).toMatchObject({requests:3,input:301,output:71,cacheRead:1000,cacheWrite:10});
  expect(bar.tokens.day.cost).toBeCloseTo(0.06,10);
  expect(bar.tokens.week).toMatchObject({requests:5,input:5308,output:78});
  expect(bar.tokens.hourly).toHaveLength(24);
  expect(bar.tokens.hourly.at(-1)).toEqual({start:'2026-03-10T12:00:00.000Z',tokens:0});
  expect(bar.tokens.hourly.find(bucket=>bucket.start==='2026-03-10T11:00:00.000Z')?.tokens).toBe(1160);
  expect(bar.tokens.hourly.reduce((sum,bucket)=>sum+bucket.tokens,0)).toBe(1160+220+2+5000);
  expect(bar.tokens.error).toBeNull();
 });

 it('projects the same token periods using just the journal high-water query during an idle refresh',async()=>{
  const sid=await session(),owner={sessionId:sid,runId:await run(sid,{state:'succeeded',created:now-9*day})};
  for(const at of [now,now-hour,midnight-1,midnight,now-7*day,now-7*day-1,now+1])await usage(owner,at,{input:12,output:34,cacheRead:5,cacheWrite:6},0.25);
  const stats=new NativeUsageStats(f.db,{connections:async()=>({items:[]}),retentionMs:30*day,now:()=>clock});
  for(const offset of [kst,330,-345]){
   const {error,...want}=(await service().read({tzOffset:offset})).tokens;expect(error).toBeNull();
   expect(await stats.statusbarTokens(clock,offset,localDayStart(clock,offset))).toEqual(want);
  }
  const proto=Object.getPrototypeOf(f.db.raw.prepare('SELECT 1')),executed:string[]=[];
  const restore:(()=>void)[]=[];
  try{
   for(const op of ['get','all','run','iterate']){
    const old=proto[op];proto[op]=function(...args:unknown[]){executed.push(this.sourceSQL);return old.apply(this,args);};
    restore.push(()=>{proto[op]=old;});
   }
   await stats.statusbarTokens(clock+60_000,kst,midnight);
  }finally{for(const reset of restore)reset();}
  expect(executed).toHaveLength(1);expect(executed[0]).toMatch(/max\(seq\).*native_events/i);
 });

 it('caches each part, reads the quota overview at most once a minute and never waits on it after the first answer',async()=>{
  let reads=0,release:(()=>void)|undefined;
  const reading:NativeUsages={checkedAt:iso(now),providers:[{key:'anthropic',name:'Claude',state:'ok',accounts:[{connectionId:'a',label:'work',plan:null,state:'ok',checkedAt:iso(now),preferred:true,cooling:false,windows:[{key:'5h',label:'5h',usedPercent:70,resetsAt:Math.round((now+hour)/1000)}]}]}]};
  const usages=async()=>{reads++;if(reads===2)await new Promise<void>(resolve=>{release=resolve;});return reading;};
  const bar=service(usages);
  const first=await bar.read({tzOffset:kst});
  expect(first.quota).toMatchObject({tone:'ok',pending:false,fiveHour:{remaining:30}});
  await bar.read({tzOffset:kst});
  expect(reads).toBe(1);
  // A minute later the overview is read again in the background; the answer does not wait and keeps the last reading.
  clock+=61_000;
  const second=await bar.read({tzOffset:kst});
  expect(reads).toBe(2);
  expect(second.quota.fiveHour?.remaining).toBe(30);
  release?.();
  // The window reset meanwhile: what is left is worked out at every answer.
  clock=now+hour+minute;
  expect((await bar.read({tzOffset:kst})).quota.fiveHour?.remaining).toBe(100);
  // A slow first reading: the first answer gives up waiting and says "확인 중".
  const slow=service(()=>new Promise(()=>{}),{quotaWaitMs:20});
  expect((await slow.read({tzOffset:kst})).quota).toMatchObject({pending:true,tone:'unknown'});
  // A failing overview keeps the error beside the last reading.
  let fail=false;
  const flaky=service(async()=>{if(fail)throw Error('provider down');return reading;},{quotaCacheMs:0});
  await flaky.read({});fail=true;await flaky.read({});
  await new Promise(resolve=>setTimeout(resolve,5));
  expect((await flaky.read({})).quota).toMatchObject({error:'provider down',fiveHour:{label:'5h'}});
 });

 it('caches the run list for a few seconds and the stats aggregation per time zone',async()=>{
  let statsCalls=0;
  const real=new NativeUsageStats(f.db,{connections:async()=>({items:[]}),retentionMs:30*day,now:()=>clock});
  const bar=service(async()=>undefined,{stats:query=>{statsCalls++;return real.stats(query);}});
  await bar.read({tzOffset:kst});await bar.read({tzOffset:kst});
  expect(statsCalls).toBe(3);
  await bar.read({tzOffset:0});
  expect(statsCalls).toBe(6);
  const s=await session();await run(s,{state:'running',created:now-minute});
  expect((await bar.read({tzOffset:kst})).sessions.count).toBe(0);
  clock+=6_000;
  expect((await bar.read({tzOffset:kst})).sessions.count).toBe(1);
  // A failing stats read is reported in the tokens part, not as a failed answer.
  const broken=service(async()=>undefined,{stats:async()=>{throw Error('journal locked');}});
  expect((await broken.read({})).tokens).toMatchObject({error:'journal locked',hour:{requests:0}});
 });
});

describe('status bar route',()=>{
 let f:IntegrationFixture,app:FastifyInstance,agent:NativeAgentService,base:string,principal:()=>Principal;
 beforeEach(async()=>{
  f=await integrationFixture();
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:scriptedModel(()=>({text:'ok'})).api,store:f.store,audit:async()=>{}});
  await agent.start();
  principal=()=>f.owner;
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>principal();
  registerNativeAgentRoutes(app,{agent,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60000);
 afterEach(async()=>{await agent.close();await app.close();await f.close();},60000);

 it('answers the owner only, uncached by the browser, and is registered as owner-only',async()=>{
  const ok=await fetch(base+'/api/native-agent/statusbar?tzOffset=-540');
  expect(ok.status).toBe(200);
  expect(ok.headers.get('cache-control')).toBe('no-store');
  const body=NativeStatusbar.parse(await ok.json());
  expect(body).toMatchObject({sessions:{count:0,items:[]},subagents:{count:0},activity:{runs:0,activeMs:0},tokens:{hour:{requests:0},error:null}});
  expect(body.quota.tone).toMatch(/^(none|unknown|ok|warn|bad)$/);
  expect((await fetch(base+'/api/native-agent/statusbar?tzOffset=9999')).status).toBe(422);
  principal=()=>({...f.owner,delegated:true});
  expect((await fetch(base+'/api/native-agent/statusbar')).status).toBe(403);
  expect(agentRoutePolicies.find(([method,url])=>method==='GET'&&url==='/api/native-agent/statusbar')?.[2]).toBe('deny');
 });
});
