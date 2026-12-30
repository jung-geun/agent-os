import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {NativeSideAnswer} from '@agent-os/contracts/native-agent';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {findModel,pickTierModel,quotaFailure,raisedEffort,rankAccounts,tierOf,versionOf,type RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',C='33333333-3333-4333-8333-333333333333';
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,reasoning:true});
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5'),spec('claude-sonnet-5','Claude Sonnet 5'),spec('claude-sonnet-5-5','Claude Sonnet 5.5'),spec('claude-opus-5-5','Claude Opus 5.5'),spec('claude-fable-5-1','Claude Fable 5.1')];
// Relative to the real clock: the service reads quota against Date.now(), so a fixed date makes resets look past.
const now=Date.now();
const inDays=(days:number)=>Math.round(now/1000+days*86400);
const connection=(id:string,label:string,extra:Partial<RouterConnection>={}):RouterConnection=>({id,label,providerId:'anthropic',status:'configured',models:claude.map(({id,name})=>({id,name})),...extra});
const usage=(sevenDayResetDays:number,sevenDayUsed=10,fiveHourUsed=10,checkedAgoMs=0)=>({account:{state:'ok',usage:{checkedAt:new Date(now-checkedAgoMs).toISOString(),fiveHour:{usedPercent:fiveHourUsed,resetsAt:inDays(0.1)},sevenDay:{usedPercent:sevenDayUsed,resetsAt:inDays(sevenDayResetDays)}}}});

describe('model router',()=>{
 it('knows the tiers and versions of both providers',()=>{
  // The tier table (model-tiers.ts, 2026-12-18): Sol is OpenAI's everyday (standard) model; since 2026-12-19 Fable and Astra are frontier.
  expect(['claude-haiku-5-5','gpt-6-luna','claude-sonnet-5-5','gpt-5.6-terra','claude-opus-5-5','gpt-6.1-sol','claude-fable-5-1','gpt-6.3-astra'].map(id=>tierOf({id}))).toEqual(['light','light','standard','standard','heavy','standard','frontier','frontier']);
  expect(versionOf('claude-opus-4-20250514')).toEqual([4]);
  expect(versionOf('gpt-6.1-sol')).toEqual([6,1]);
  const own=connection(A,'A');
  expect(pickTierModel([own],own,'standard')?.model).toBe('claude-sonnet-5-5');
  expect(pickTierModel([own],own,'light')?.model).toBe('claude-haiku-5-5');
  expect(findModel([own],own,'opus')?.model).toBe('claude-opus-5-5');
  // Another provider's models are never picked for a Claude conversation.
  const codex:RouterConnection={id:C,providerId:'openai-codex',status:'configured',models:[{id:'gpt-6-luna'},{id:'gpt-6-terra'},{id:'gpt-6.1-sol'}]};
  expect(pickTierModel([own,codex],codex,'standard')?.model).toBe('gpt-6.1-sol');
  expect(pickTierModel([own,codex],codex,'heavy')).toBeNull();
  expect(pickTierModel([own,codex],own,'heavy')?.connectionId).toBe(A);
 });

 it('sends a run to the account whose quota period ends soonest, and skips spent or cooling accounts',()=>{
  const requested={connectionId:A,model:'claude-opus-5-5'};
  const accounts=[connection(A,'A',usage(5)),connection(B,'B',usage(1)),connection(C,'C',usage(3))];
  expect(rankAccounts(accounts,requested,{now}).map(item=>item.label)).toEqual(['B','C','A']);
  // B is out of its 7-day quota: it goes last until its window resets.
  const spent=[connection(A,'A',usage(5)),connection(B,'B',usage(1,99)),connection(C,'C',usage(3))];
  expect(rankAccounts(spent,requested,{now}).map(item=>item.label)).toEqual(['C','A','B']);
  expect(rankAccounts(accounts,requested,{now,cooling:new Map([[B,now+60_000]])}).map(item=>item.label)).toEqual(['C','A','B']);
  // Unknown quota sorts after known ones; another provider and a connection without the model are not candidates.
  const mixed=[connection(A,'A'),connection(B,'B',usage(6)),{...connection(C,'C'),providerId:'openai-codex'}];
  expect(rankAccounts(mixed,requested,{now}).map(item=>item.label)).toEqual(['B','A']);
  expect(quotaFailure('429 Too Many Requests')).toBe(true);
  expect(quotaFailure('rate_limit_error: This request would exceed your account\'s rate limit')).toBe(true);
  expect(quotaFailure('TypeError: x is undefined')).toBe(false);
  expect([raisedEffort('off'),raisedEffort('medium'),raisedEffort('high'),raisedEffort('xhigh')]).toEqual(['high','high','xhigh',null]);
 });
});

describe('native agent routing',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 /** Two Claude accounts (A, B) on one provider; every request records which account and model served it. */
 async function make(decide:(request:ModelStreamRequest,served:{connectionId:string;model:string})=>Turn,accounts:RouterConnection[]=[connection(A,'A',usage(5)),connection(B,'B',usage(1))]){
  const served:{connectionId:string;model:string}[]=[];
  let current={connectionId:'',model:''};
  const base=scriptedModel(request=>decide(request,current),claude);
  const refreshed:string[]=[];
  const api:NativeModels={
   connections:async()=>({items:accounts}),
   models:async()=>({items:claude}),
   usage:async(id)=>{refreshed.push(id);return {};},
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current={connectionId,model:modelId};
    if(!systemPromptOf(request).startsWith('You write the title'))served.push(current);
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   },
  };
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false});
  return {service,served,refreshed,model:base};
 }
 const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');

 it('runs a conversation on the account whose quota ends soonest, keeping the chosen model',async()=>{
  const {service,served}=await make(()=>({text:'ok'}));
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'안녕',idempotencyKey:'r1'});
  expect((await service.completion(accepted.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect(served[0]).toEqual({connectionId:B,model:'claude-opus-5-5'});
  const started=(await service.detail(session.id)).events.find(event=>event.type==='run.started')!;
  expect(started.payload).toMatchObject({model:'claude-opus-5-5',connectionLabel:'B'});
 });

 it('refreshes quota readings that are missing before choosing among accounts',async()=>{
  const {service,refreshed}=await make(()=>({text:'ok'}),[connection(A,'A'),connection(B,'B')]);
  const session=await service.createSession({});
  await service.completion((await service.submit(session.id,{message:'안녕',idempotencyKey:'r2'})).runId,AbortSignal.timeout(20_000));
  expect(refreshed.sort()).toEqual([A,B].sort());
 });

 it('refreshes a stale exhausted sole account once, but not a fresh one',async()=>{
  const accounts=[connection(A,'A',usage(5,100,10,11*60_000))];
  const {service,refreshed}=await make(()=>({text:'ok'}),accounts);
  const route=(service as unknown as {route(requested:{connectionId:string;model:string}):Promise<unknown>}).route.bind(service);
  await route({connectionId:A,model:'claude-opus-5-5'});
  await route({connectionId:A,model:'claude-opus-5-5'});
  expect(refreshed).toEqual([A]);
  accounts[0]=connection(A,'A',usage(5,100));
  await route({connectionId:A,model:'claude-opus-5-5'});
  expect(refreshed).toEqual([A]);
 });

 it('gives a child the model of its tier and retries a failed child with more effort, then a stronger model',async()=>{
  const {service,served}=await make((request,current):Turn=>{
   if(isChild(request))return current.model==='claude-sonnet-5-5'?{text:'done on sonnet'}:{fail:{message:'tool loop broke',code:'internal'}};
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'가벼운 일',tier:'light'}}]};
   const id=/agent ([0-9a-f-]{36})/.exec(results.find(item=>item.name==='spawn_agent')!.text)![1]!;
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]};
   return {text:results.find(item=>item.name==='wait_agent')!.text};
  });
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'나눠서',idempotencyKey:'r3'});
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  expect(result.finalText).toContain('succeeded');
  expect(result.finalText).toContain('done on sonnet');
  // agent.modelEscalation progressive (default since 2026-12-19): light → Haiku at low; the effort rises to high, then to the model's
  // highest (xhigh), and only then the standard model (at medium), which succeeds. Six attempts at most.
  expect(served.filter(item=>item.model!=='claude-opus-5-5').map(item=>item.model)).toEqual(['claude-haiku-5-5','claude-haiku-5-5','claude-haiku-5-5','claude-sonnet-5-5']);
  const detail=await service.detail(session.id);
  const retries=detail.events.filter(event=>event.type==='run.retry').map(event=>event.payload);
  expect(retries).toMatchObject([
   {attempt:2,of:6,change:'effort',effort:'high',model:'claude-haiku-5-5',ladder:'haiku·low → effort high'},
   {attempt:3,of:6,change:'effort',effort:'xhigh',model:'claude-haiku-5-5',ladder:'haiku·low → effort high → effort xhigh'},
   {attempt:4,of:6,change:'model',effort:'medium',model:'claude-sonnet-5-5',tier:'standard',ladder:'haiku·low → effort high → effort xhigh → sonnet·medium'},
  ]);
  const child=detail.runs.find(run=>run.parentRunId===accepted.runId)!;
  expect(child.state).toBe('succeeded');
 });

 it('moves a run to another account when its account is out of quota before any turn',async()=>{
  const {service,served}=await make((_request,current)=>current.connectionId===B?{fail:{message:'429 rate_limit_error: usage limit reached',code:'rate_limited'}}:{text:'served by A'});
  const session=await service.createSession({});
  const result=await service.completion((await service.submit(session.id,{message:'안녕',idempotencyKey:'r4'})).runId,AbortSignal.timeout(20_000));
  expect(result).toMatchObject({state:'succeeded',finalText:'served by A'});
  expect(served.map(item=>item.connectionId)).toEqual([B,A]);
  const retry=(await service.detail(session.id)).events.find(event=>event.type==='run.retry')!;
  expect(retry.payload).toMatchObject({change:'account'});
 });

 it('binds a model chosen for the provider to one stored account and spreads its runs over every account of the provider',async()=>{
  const accounts=[connection(A,'Claude Team 5x · a@example.com',usage(5)),connection(B,'Claude Max 20x · b@example.com',usage(1))];
  const {service,served}=await make(()=>({text:'ok'}),accounts);
  const session=await service.createSession({});
  // One list for the provider, not one per account; the choice names the provider.
  const listed=await service.sideCommand({message:'/model',sessionId:session.id});
  expect(listed.text.match(/\*\*Claude · 계정 2개\*\*/g)).toHaveLength(1);
  expect(listed.text).not.toContain('**Claude Team 5x');
  expect(listed.choices?.map(choice=>choice.value)).toEqual(['default','anthropic/claude-opus-5-5','anthropic/claude-sonnet-5-5','anthropic/claude-haiku-5-5','anthropic/claude-fable-5-1','anthropic/claude-sonnet-5']);
  expect(listed.choices?.find(choice=>choice.current)?.value).toBe('default');
  const chosen=await service.completion((await service.submit(session.id,{message:'/model anthropic/claude-sonnet-5-5',idempotencyKey:'g1'})).runId,AbortSignal.timeout(20_000));
  expect(chosen.finalText).toContain('Claude · 계정 2개(으)로 바꿨습니다');
  // Stored with the account the conversation already used (A, the default's), run on the account whose quota ends first (B).
  expect(await service.getSession(session.id)).toMatchObject({connectionId:A,model:'claude-sonnet-5-5'});
  await service.completion((await service.submit(session.id,{message:'안녕',idempotencyKey:'g2'})).runId,AbortSignal.timeout(20_000));
  expect(served.at(-1)).toEqual({connectionId:B,model:'claude-sonnet-5-5'});
  expect((await service.sideCommand({message:'/model',sessionId:session.id})).choices?.find(choice=>choice.current)?.value).toBe('anthropic/claude-sonnet-5-5');
  // The stored account signs out: the provider still has an account with the model, so the conversation keeps working on it.
  accounts[0]={...accounts[0]!,status:'disconnected'};
  expect((await service.status(session.id)).blocker).toBeNull();
  await service.completion((await service.submit(session.id,{message:'계속',idempotencyKey:'g3'})).runId,AbortSignal.timeout(20_000));
  expect(served.at(-1)).toEqual({connectionId:B,model:'claude-sonnet-5-5'});
  // B runs out of quota and A is back: the next run goes to A without the conversation's binding changing.
  accounts[0]={...accounts[0]!,status:'configured'};accounts[1]={...accounts[1]!,...usage(1,99)};
  await service.completion((await service.submit(session.id,{message:'또',idempotencyKey:'g4'})).runId,AbortSignal.timeout(20_000));
  expect(served.at(-1)).toEqual({connectionId:A,model:'claude-sonnet-5-5'});
  expect((await service.getSession(session.id)).connectionId).toBe(A);
 });

 it('takes a model change while the conversation works, within the provider or to another one, for the next turn',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  // (The fixture serves the same model list for every connection, so the other provider offers a model id of that list.)
  const codex:RouterConnection={id:C,label:'Other',providerId:'openai-codex',status:'configured',models:[{id:'claude-opus-5-5',name:'Other Opus'}]};
  const {service}=await make(request=>userTexts(request).at(-1)==='오래'?{hold:gate,text:'done'}:{text:'ok'},[connection(A,'A',usage(5)),connection(B,'B',usage(1)),codex]);
  const session=await service.createSession({});
  const running=await service.submit(session.id,{message:'오래',idempotencyKey:'w1'});
  await new Promise(resolve=>setTimeout(resolve,150));
  const same=await service.completion((await service.submit(session.id,{message:'/model claude-haiku-5-5',idempotencyKey:'w2'})).runId,AbortSignal.timeout(20_000));
  expect(same.finalText).toContain('다음 턴부터 Haiku 5.5(으)로 바뀝니다');
  const other=await service.completion((await service.submit(session.id,{message:'/model openai-codex/claude-opus-5-5',idempotencyKey:'w3'})).runId,AbortSignal.timeout(20_000));
  expect(other.finalText).toContain('다음 턴부터 Other Opus(으)로 바뀝니다');
  expect(other.finalText).not.toContain('바꿀 수 없습니다');
  expect(await service.getSession(session.id)).toMatchObject({connectionId:C,model:'claude-opus-5-5'});
  release();
  expect((await service.completion(running.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
 });

 it('shows every provider and account with its quota at once for /usages, beside the conversation',async()=>{
  const codex:RouterConnection={id:C,label:'Codex Pro',providerId:'openai-codex',status:'configured',models:[{id:'gpt-6.1-sol',name:'GPT-6.1 Sol'}]};
  const {service,refreshed}=await make(()=>({text:'ok'}),[connection(A,'Claude Team 5x · a@example.com',usage(5,40,10,11*60_000)),connection(B,'Claude Max 20x · b@example.com',usage(1,10,10,11*60_000)),codex]);
  const session=await service.createSession({});
  const before=await service.detail(session.id);
  const answer=NativeSideAnswer.parse(await service.sideCommand({message:'/usages',sessionId:session.id}));
  expect(answer.command).toBe('usages');
  expect(answer.usages?.providers.map(provider=>provider.name)).toEqual(['Claude · 계정 2개','Codex']);
  expect(answer.usages?.providers[0]!.accounts.map(account=>[account.label,account.windows.map(window=>window.label).join(','),account.preferred])).toEqual([['a@example.com','5h,7d',false],['b@example.com','5h,7d',true]]);
  expect(answer.usages?.providers[1]!.accounts[0]).toMatchObject({label:'Codex Pro',state:'unknown',windows:[]});
  // Ranked selection (drain, the default) uses one account first: there are no shares to show.
  expect(answer.usages!.balancer).toBeUndefined();
  expect(answer.usages!.providers[0]!.accounts.map(account=>account.share)).toEqual([undefined,undefined]);
  expect(answer.text).not.toContain('· 분배');
  expect(answer.text).toContain('% 남음');
  // Readings older than ten minutes (and the missing one) were asked for again first; nothing was recorded in the conversation.
  expect(refreshed.sort()).toEqual([A,B,C].sort());
  expect((await service.detail(session.id)).lastSeq).toBe(before.lastSeq);
  // Typed as a message it still answers (as a recorded command) with the same text.
  const typed=await service.completion((await service.submit(session.id,{message:'/usages',idempotencyKey:'u1'})).runId,AbortSignal.timeout(20_000));
  expect(typed.finalText).toContain('연결된 프로바이더 사용량');
  // Weighted balancing shows each account's share of new runs: the Max 20x account with more quota left takes most of them.
  await service.balancer.update({mode:'weighted'});
  const shared=NativeSideAnswer.parse(await service.sideCommand({message:'/usages',sessionId:session.id})),[team,max]=shared.usages!.providers[0]!.accounts;
  expect(shared.usages!.balancer).toBe('weighted');
  expect(max!.share!).toBeGreaterThan(team!.share!);
  expect(team!.share!+max!.share!).toBeCloseTo(100,0);
  expect(shared.text).toMatch(/b@example\.com.*· 분배 \d+(\.\d)?%/);
  expect(shared.text).not.toContain('← 다음 실행');
 });

 it('answers side commands beside the conversation without recording them',async()=>{
  const {service,model}=await make(request=>({text:userTexts(request).at(-1)?.includes('곁가지 질문')?'곁가지 답: 파란색':'본 답변'}));
  const session=await service.createSession({});
  await service.completion((await service.submit(session.id,{message:'좋아하는 색은 파란색이야',idempotencyKey:'r5'})).runId,AbortSignal.timeout(20_000));
  // The first answer names the conversation in the background; wait for it so it is not counted below.
  for(let attempt=0;attempt<200&&!(await service.detail(session.id)).events.some(event=>event.type==='run.aux_reply'&&event.payload.purpose==='title');attempt++)await new Promise(resolve=>setTimeout(resolve,10));
  // Naming may take a second small request: its record comes later still, so the journal has to be quiet first.
  let before=await service.detail(session.id);
  for(let quiet=0,tries=0;quiet<10&&tries<200;tries++){
   await new Promise(resolve=>setTimeout(resolve,50));
   const next=await service.detail(session.id);quiet=next.lastSeq===before.lastSeq?quiet+1:0;before=next;
  }
  expect(before.events.some(event=>event.type==='session.titled')).toBe(true);
  const usage=await service.sideCommand({message:'/usage',sessionId:session.id});
  expect(usage.command).toBe('usage');
  expect(usage.text).toContain('컨텍스트');
  const btw=await service.sideCommand({message:'/btw 내가 좋아하는 색이 뭐였지?',sessionId:session.id});
  expect(btw).toEqual({command:'btw',text:'곁가지 답: 파란색'});
  // The side question saw the conversation, had no tools, and left no trace in the conversation.
  const asked=model.requests.at(-1)!;
  expect(userTexts(asked).at(-1)).toContain('좋아하는 색은 파란색이야');
  expect((asked.context as {tools?:unknown[]}).tools??[]).toEqual([]);
  const after=await service.detail(session.id);
  expect(after.runs).toHaveLength(before.runs.length);
  expect(after.events.slice(before.events.length).map(event=>event.type+':'+JSON.stringify(event.payload).slice(0,80))).toEqual([]);
  expect(after.lastSeq).toBe(before.lastSeq);
  // A setting is answered beside the conversation too (0.1.34); a command that changes the conversation itself is not a side command.
  await expect(service.sideCommand({message:'/clear',sessionId:session.id})).rejects.toMatchObject({status:422});
  await expect(service.sideCommand({message:'그냥 질문',sessionId:session.id})).rejects.toMatchObject({status:422});
 });

 it('tarsus-configures a session location only through the owner transport without recording a run',async()=>{
  const {service,served}=await make(()=>({text:'ok'}));
  let selected:string|undefined;
  service.devHosts={selected:async()=>selected,select:async(_id,alias)=>{selected=alias==='local'?undefined:alias;},check:()=>{},status:()=>'connected',
   forRun:()=>{throw new Error('No run expected');},sandbox:()=>{throw new Error('No sandbox requested');}};
  const {id}=await service.createSession({}),input={message:'/sandbox test-workstation',sessionId:id};
  await expect(service.sideCommand(input)).rejects.toMatchObject({status:422});
  await expect(service.sideCommand({message:input.message},undefined,true)).rejects.toMatchObject({status:422});
  expect(await service.sideCommand(input,undefined,true)).toMatchObject({command:'sandbox',executionLocation:'test-workstation'});
  expect(await service.sideCommand({...input,message:'/sandbox local'},undefined,true)).toMatchObject({executionLocation:'local'});
  expect((await service.detail(id)).runs).toEqual([]);
  expect(served).toEqual([]);
 });

 it('keeps where a channel conversation lives and who wrote, and shows the latest',async()=>{
  const {service}=await make(()=>({text:'ok'}));
  const first=await service.submitExternal({channel:'discord',externalRef:'4242424242',title:'t',message:'안녕',idempotencyKey:'d1',sender:'케이',origin:{kind:'guild',channelId:'4242424242',channelName:'agent',guildId:'31313131',guildName:'내 서버',userId:'123456789',userName:'케이'}});
  await service.completion(first.runId,AbortSignal.timeout(20_000));
  const listed=(await service.listSessions()).items.find(item=>item.channel==='discord')!;
  expect(listed.origin).toEqual({kind:'guild',channelId:'4242424242',channelName:'agent',guildId:'31313131',guildName:'내 서버',userId:'123456789',userName:'케이'});
  expect((await service.getSession(listed.id)).origin?.guildName).toBe('내 서버');
  expect((await service.listSessions()).items.find(item=>item.channel==='console')?.origin??null).toBeNull();
 });
});
