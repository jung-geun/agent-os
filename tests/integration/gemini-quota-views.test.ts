import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import Fastify,{type FastifyInstance} from 'fastify';
import {z} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeSideAnswer,NativeUsages,NativeUsageWindow} from '@agent-os/contracts/native-agent';
import {NativeStatusbar,NativeStatusbarQuota,quotaSummary} from '@agent-os/contracts/native-statusbar';
import {antigravityUsageDue,antigravityWindows,type AntigravityUsage} from '@agent-os/contracts/antigravity-gemini';
import {connectionFamilyId,providerKey} from '@agent-os/contracts/model-catalog';
import {accountWindows,quotaText} from '@agent-os/contracts/native-run-status';
import {ownWindows,quotaReading,windowLeft,windowView,withoutStored} from '@agent-os/contracts/stored-quota';
import {connectionFamilies} from '../../apps/web/src/model-connection-families.ts';
import {UsagesView} from '../../apps/web/src/agent-chat-usages.tsx';
import {AgentPanel} from '../../apps/web/src/statusbar-agent-panels.tsx';
import {storedQuotaLine,usageOverview,usagesText,type OverviewConnection} from '../../apps/control/src/native-model-overview.ts';
import {collectFamilies} from '../../apps/control/src/metrics-export.ts';
import {fallbackChain} from '../../apps/control/src/native-failover.ts';
import {accountWeights,candidatesOf} from '../../apps/control/src/native-account-balancer.ts';
import {rankAccounts} from '../../apps/control/src/native-model-router.ts';
import {defaultSubagentModels,pickChildModel} from '../../apps/control/src/native-subagent-models.ts';
import {ComposerStatusReader,type CliComposerSource} from '../../apps/control/src/cli-composer-routes.ts';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel} from './native-model.ts';
import {statusbarFixture} from './statusbar-fixtures.ts';

/*
 * The Gemini API key and the Antigravity CLI (`agy`) in /usages, the menu bar and everything that reads the same overview: one group,
 * the CLI's Gemini windows from its stored reading, named as the other accounts name theirs, its Claude·GPT group never as a quota of
 * this account, plain words for an old or failed reading, a new one in the background, and nothing of it in the choice of a model.
 */
const now=Date.now(),minute=60_000,hour=60*minute;
const iso=(ms:number)=>new Date(ms).toISOString();
const G='11111111-1111-4111-8111-111111111111',Y='22222222-2222-4222-8222-222222222222',A='33333333-3333-4333-8333-333333333333',B='44444444-4444-4444-8444-444444444444';
const lines=(gemini7=98.2,gemini5=99.9,other7=100,other5=100)=>[
 `Gemini Models › Weekly Limit Remaining (weekly): ${gemini7}% 남음 · 초기화 ${iso(now+76*hour)}`,`Gemini Models › Five Hour Limit Remaining (5h): ${gemini5}% 남음 · 초기화 ${iso(now+4*hour)}`,
 `Claude and GPT models › Weekly Limit Remaining (weekly): ${other7}% 남음`,`Claude and GPT models › Five Hour Limit Remaining (5h): ${other5}% 남음`];
const reading=(extra:Partial<AntigravityUsage>={}):AntigravityUsage=>({available:true,lines:lines(),checkedAt:iso(now-4*minute),...extra});
const failure=(reason:string):AntigravityUsage=>reading({available:false,lines:[],reason});
const gemini=[{id:'gemini-3.5-pro',name:'Gemini 3.5 Pro'},{id:'gemini-3.5-flash',name:'Gemini 3.5 Flash'}];
const api:OverviewConnection={id:G,providerId:'google',label:'Gemini API 키',methodId:'api-key',status:'configured',models:gemini};
const agy=(antigravityUsage?:AntigravityUsage):OverviewConnection=>({id:Y,providerId:'antigravity-cli',label:'Gemini (Antigravity CLI)',methodId:'cli-login',status:'configured',models:gemini,plan:{name:'Antigravity 구독 (CLI)',known:true},...antigravityUsage?{antigravityUsage}:{}});
const claude=(id:string,label:string,used:number):OverviewConnection=>({id,providerId:'anthropic',label,methodId:'import-oauth',status:'configured',models:[{id:'claude-opus-5-5',name:'Claude Opus 5.5'},{id:'claude-haiku-5-5',name:'Claude Haiku 5.5'}],plan:{name:'Claude Max',detail:'20x',known:true},
 account:{state:'ok',usage:{checkedAt:iso(now-minute),fiveHour:{usedPercent:used,resetsAt:Math.round((now+2*hour)/1000)},sevenDay:{usedPercent:used,resetsAt:Math.round((now+50*hour)/1000)}}}} as OverviewConnection);
const overview=(usage?:AntigravityUsage,rest:OverviewConnection[]=[],options:Parameters<typeof usageOverview>[1]={})=>NativeUsages.parse(usageOverview([...rest,api,agy(usage)],{now,...options}));
const cli=(usages:NativeUsages)=>usages.providers.flatMap(provider=>provider.accounts).find(account=>account.connectionId===Y)!;
const plain=(html:string)=>html.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
const chat=(usages:NativeUsages)=>plain(renderToStaticMarkup(createElement(UsagesView,{usages,nowMs:now})));
const popover=(usages:NativeUsages)=>{
 const data={...statusbarFixture(now),quota:quotaSummary(usages,now)};
 return renderToStaticMarkup(createElement(QueryClientProvider,{client:new QueryClient()},createElement(AgentPanel,{item:'quota',titleId:'t',view:{data,error:null,authorized:true,fetching:false},now,actions:{monitor:()=>{},app:()=>{},chat:()=>{}}})));
};

/** NativeUsages as v0.1.50 and older parse it: strict, without `stored`. A frozen copy, so a later change there cannot hide a break here. */
const OldUsages=z.object({checkedAt:z.string(),providers:z.array(z.object({key:z.string().max(200),name:z.string().max(200),state:z.enum(['ok','warn','exhausted','unknown']),accounts:z.array(z.object({
 connectionId:z.string().max(100),label:z.string().max(200),plan:z.string().max(100).nullable(),state:z.enum(['ok','warn','exhausted','unknown']),checkedAt:z.string().nullable(),
 windows:z.array(z.object({key:z.string().max(40),label:z.string().max(40),usedPercent:z.number().min(0).max(100),resetsAt:z.number().nullable(),windowSeconds:z.number().positive().nullable().optional()}).strict()).max(12),
 preferred:z.boolean(),cooling:z.boolean(),weight:z.number().min(0).optional(),share:z.number().min(0).max(100).optional(),manualWeight:z.number().min(0).max(10).optional(),
 tier:z.enum(['subscription','api']).optional(),connectionKind:z.enum(['api','local','subscription','other']).optional(),why:z.string().max(200).optional(),issue:z.string().max(400).optional(),
}).strict()).max(50)}).strict()).max(50),balancer:z.enum(['weighted','priority']).optional()}).strict();
const OldStatusbar=NativeStatusbar.extend({quota:NativeStatusbarQuota.extend({usages:OldUsages.nullable()}).strict()}).strict();
const OldSideAnswer=NativeSideAnswer.extend({usages:OldUsages.optional()}).strict();

describe('one Gemini group',()=>{
 it('uses the rule of the AI 프로바이더 screen: the API key first, then the CLI, also when the CLI is the default',()=>{
  const usages=overview(reading(),[claude(A,'Claude',30)]);
  expect(usages.providers.map(provider=>[provider.key,provider.name])).toEqual([['anthropic','Claude'],['google','Gemini · 계정 2개'],['openai','OpenAI']]);
  expect(usages.providers[1]!.accounts.map(account=>account.label)).toEqual(['Gemini API 키','Gemini (Antigravity CLI)']);
  const screen=connectionFamilies([],[{id:A,providerId:'anthropic',status:'configured'},{id:G,providerId:'google',status:'configured'},{id:Y,providerId:'antigravity-cli',status:'configured'}]);
  expect(screen).toHaveLength(2);
  for(const family of screen)expect(usages.providers.find(provider=>provider.key===family.id)?.accounts.map(account=>account.connectionId)).toEqual(family.connections.map(item=>item.id));
  expect(connectionFamilyId('antigravity-cli')).toBe(connectionFamilyId('google'));
  expect(overview(reading(),[claude(A,'Claude',30)],{first:'antigravity-cli'}).providers[0]!.key).toBe('google');
  // Alone, the CLI is still "Gemini", as on the provider screen.
  expect(usageOverview([agy(reading())],{now}).providers.map(provider=>[provider.key,provider.name])).toEqual([['google','Gemini'],['anthropic','Claude'],['openai','OpenAI']]);
 });
 it('asks the balancer about the API accounts only, and gives an account that shares runs with nobody no share',()=>{
  const asked:string[]=[],list=[claude(A,'a',10),claude(B,'b',60),api,agy(reading())];
  const usages=usageOverview(list,{now,balance:requested=>{asked.push(requested.connectionId);return {mode:'weighted',accounts:accountWeights(candidatesOf(list,requested),{now})};}});
  expect(asked.sort()).toEqual([G,A].sort());
  for(const account of usages.providers.find(provider=>provider.key==='google')!.accounts){expect(account.share).toBeUndefined();expect(account.preferred).toBe(false);}
  expect(usages.providers.find(provider=>provider.key==='anthropic')!.accounts.every(account=>typeof account.share==='number')).toBe(true);
 });
});

describe('the windows of the stored reading',()=>{
 it('names the Gemini windows as the other accounts name theirs, and marks the group AgentOS never uses',()=>{
  expect(antigravityWindows(reading()).map(window=>[window.key,window.label,window.usedPercent,window.resetsAt===null,window.windowSeconds])).toEqual([
   ['agy-2','5h',0.1,false,18_000],['agy-1','7d',1.8,false,604_800],['agy-other-4','Claude·GPT 5h',0,true,18_000],['agy-other-3','Claude·GPT 7d',0,true,604_800]]);
  const labels=(...names:string[])=>antigravityWindows(reading({lines:names.map(name=>name+': 50% 남음')})).map(window=>window.label);
  expect(['Gemini › Standard (5h)','Gemini › weekly','Gemini models › Pro (5h)','GPT models › Daily Limit (1d)','Other plan › Monthly Limit','한도','Gemini models › Gemini Weekly Limit (weekly)'].flatMap(name=>labels(name)))
   .toEqual(['5h','7d','5h Pro','GPT 1d','30d Other plan','한도','7d']);
  // Beside Gemini windows any other group is not this account's, and keeps its name in front.
  expect(labels('Other plan › Monthly Limit','Gemini › weekly')).toEqual(['7d','Other plan 30d']);
  // Two windows that would read the same stay apart, and every label and key fits the schema of old clients.
  const twice=antigravityWindows(reading({lines:['Gemini › Standard (5h): 10% 남음','Gemini models › limit (5h): 20% 남음','plan: Pro','x'.repeat(100)+' (weekly): 5% 남음']}));
  expect(twice.slice(0,2).map(window=>window.label)).toEqual(['5h','5h #2']);
  expect(new Set(twice.map(window=>window.key)).size).toBe(3);
  for(const window of twice)expect(NativeUsageWindow.safeParse(window).success).toBe(true);
 });
 it('shows them with a bar and the reset time in the popover, the chat and the text, the other group at most as a line',()=>{
  const usages=overview(reading()),account=cli(usages);
  expect(account).toMatchObject({state:'ok',stored:{problem:null},connectionKind:'subscription'});
  expect(ownWindows(account).map(window=>[window.label,windowView(account,window,now)])).toEqual([['5h',{left:100,value:'100%',reset:'4h 뒤 초기화'}],['7d',{left:98,value:'98%',reset:'3d 4h 뒤 초기화'}]]);
  for(const text of [plain(popover(usages)),chat(usages),usagesText(usages,now)]){
   for(const value of ['Gemini · 계정 2개','5h','7d','98%','3d 4h 뒤 초기화','4h 뒤 초기화'])expect(text).toContain(value);
   expect(text).not.toMatch(/Gemini (5h|7d)|Remaining/);
  }
  const html=popover(usages);
  expect(html.match(/role="meter"/g)).toHaveLength(6);expect(html).not.toContain('data-unknown');expect(html).not.toContain('Claude·GPT');
  expect(usages.providers.find(provider=>provider.key==='google')?.sharedQuota).toBeUndefined();
  const shared=usages.providers.filter(provider=>provider.sharedQuota);
  expect(shared.map(provider=>[provider.key,provider.accounts.length])).toEqual([['anthropic',0],['openai',0]]);
  expect(shared[0]!.sharedQuota).toEqual(shared[1]!.sharedQuota);
  for(const text of [html,chat(usages),usagesText(usages,now)])expect(text).toContain('Antigravity 공유 한도');
  expect(usagesText(usages,now).match(/Antigravity 공유 한도/g)).toHaveLength(2);
  expect(storedQuotaLine(agy(reading()),now)).toBe('구독 한도: 5h 100% 남음 (4h 뒤 초기화) · 7d 98% 남음 (3d 4h 뒤 초기화) · 4분 전에 읽음.');
  expect(storedQuotaLine(agy(),now)).toBe('구독 한도: 아직 한도를 읽지 않았습니다.');
 });
 it('is neither full nor low because of the group AgentOS never uses, and says so when the CLI gives only that one',()=>{
  const spent=overview(reading({lines:lines(98.2,99.9,0,0)}));
  expect(cli(spent).state).toBe('ok');
  expect(quotaSummary(spent,now)).toMatchObject({tone:'ok',tightest:{label:'7d',remaining:98}});
  const only=overview(reading({lines:lines().slice(2)}));
  expect(cli(only)).toMatchObject({state:'unknown',stored:{problem:'CLI가 Gemini의 남은 한도를 퍼센트로 알려 주지 않았습니다'}});
  expect(popover(only).match(/role="meter"/g)).toHaveLength(4);
  expect(quotaSummary(only,now)).toMatchObject({tone:'unknown',tightest:null});
 });
 it('keeps the API key account on its own usage, without a quota',()=>{
  const usages=overview(reading()),key=usages.providers[0]!.accounts[0]!;
  expect(key).toMatchObject({label:'Gemini API 키',connectionKind:'api',windows:[],state:'unknown',checkedAt:null});
  expect(key.stored).toBeUndefined();
  const row=popover(usages).split('<li>').find(part=>part.includes('>Gemini API 키<'))!;
  expect(row).toContain('최근 24시간');expect(row).not.toContain('role="meter"');
 });
 it('says an old reading is old, and never shows it as current, empty or full',()=>{
  const usages=overview(reading({checkedAt:iso(now-3*hour)})),account=cli(usages);
  expect(account.state).toBe('unknown');
  expect(quotaReading(account,now)).toEqual({state:'stale',text:'오래된 기록 (3시간 전) · 자동으로 다시 읽습니다'});
  expect(account.windows.map(window=>windowLeft(account,window,now))).toEqual([null,null]);
  expect(popover(usages)).not.toContain('role="meter"');
  for(const text of [plain(popover(usages)),chat(usages),usagesText(usages,now)]){expect(text).toContain('오래된 기록 (3시간 전)');expect(text).toContain('이전 98%');expect(text).not.toContain('Claude·GPT');expect(text).not.toMatch(/(?<!이전 )\b(0|100)%/);}
  // The same answer turns old while a page keeps it; a time that cannot be read, or lies ahead, is not trusted either.
  const kept=cli(overview(reading()));
  expect(quotaReading(kept,now+2*hour).state).toBe('stale');
  for(const checkedAt of ['nonsense',iso(now+hour)])expect(quotaReading({...kept,checkedAt},now).state).toBe('stale');
 });
 it('does not take a window whose reset has passed as whole again',()=>{
  const usages=overview(reading({checkedAt:iso(now-30*minute),lines:[`Gemini › a (5h): 3% 남음 · 초기화 ${iso(now-minute)}`,lines()[0]!]})),account=cli(usages);
  expect(windowView(account,account.windows[0]!,now)).toEqual({left:null,value:'알 수 없음',reset:'초기화됨 · 곧 다시 읽습니다'});
  expect(quotaSummary(usages,now)).toMatchObject({fiveHour:null,sevenDay:{remaining:98},tightest:{remaining:98}});
  expect(windowView({checkedAt:iso(now)},{key:'5h',label:'5h',usedPercent:97,resetsAt:now/1000+10},now)).toEqual({left:3,value:'3%',reset:'곧 초기화'});
  // A provider AgentOS reads itself keeps its rule: a passed reset is whole.
  expect(windowLeft({checkedAt:iso(now)},{key:'5h',label:'5h',usedPercent:97,resetsAt:Math.round((now-minute)/1000)},now)).toBe(100);
 });
 it('says why a reading failed, and that none was made',()=>{
  const failed=overview(failure('agy usage 가 제때 답하지 않았습니다'));
  for(const text of [popover(failed),chat(failed),usagesText(failed,now)])expect(text).toContain('한도를 읽지 못했습니다 (4분 전): agy usage 가 제때 답하지 않았습니다');
  expect(popover(failed)).not.toContain('role="meter"');
  expect(quotaSummary(failed,now)).toMatchObject({tone:'unknown',tightest:null});
  expect(chat(overview(reading({lines:['plan: Pro']})))).toContain('퍼센트로 알려 주지 않았습니다');
  expect(plain(popover(overview()))).toContain('아직 한도를 읽지 않았습니다.');
 });
});

describe('when the stored reading is due',()=>{
 it('is after ten minutes, without a reading, or once a Gemini window was reset since',()=>{
  const due=(usage?:AntigravityUsage)=>antigravityUsageDue(usage,now),reset=(ago:number,name='Gemini')=>[`${name} › a (5h): 3% 남음 · 초기화 ${iso(now-ago)}`];
  expect([due(),due(reading()),due(reading({checkedAt:iso(now-11*minute)})),due(failure('x')),due({...failure('x'),checkedAt:iso(now-11*minute)}),due(reading({checkedAt:'nonsense'})),due(reading({checkedAt:iso(now+hour)}))]).toEqual([true,false,true,false,true,true,true]);
  // Read four minutes ago: a reset one minute ago says nothing about now; one that had already passed then would only repeat itself.
  expect([due(reading({lines:reset(minute)})),due(reading({lines:reset(5*minute)})),due(reading({lines:[...lines(),...reset(minute,'Claude and GPT')]}))]).toEqual([true,false,true]);
 });
});

describe('the summary of the menu bar',()=>{
 it('counts the CLI windows with a known value for the tightest place, 5h, 7d and the colour',()=>{
  const low=overview(reading({lines:lines(1.5,12,0,0)}),[claude(A,'Claude',30)]);
  expect(quotaSummary(low,now)).toMatchObject({tone:'bad',fiveHour:{label:'5h',remaining:12,connectionId:Y,providerName:'Gemini · 계정 2개'},sevenDay:{label:'7d',remaining:2,connectionId:Y},tightest:{label:'7d',remaining:2}});
  expect(popover(low)).toContain('Gemini · 계정 2개 · Gemini (Antigravity CLI) · 7d · 3d 4h');
  expect(quotaSummary(overview(reading(),[claude(A,'Claude',30)]),now)).toMatchObject({tone:'ok',fiveHour:{connectionId:A,remaining:70},sevenDay:{connectionId:A,remaining:70},tightest:{connectionId:A}});
 });
 it('leaves out old, failed and unread readings, and the age of the CLI reading from the checked time',()=>{
  const {usages:_usages,accounts:_accounts,...expected}=quotaSummary(usageOverview([claude(A,'Claude',30),api],{now}),now);
  for(const usage of [reading({lines:lines(1,1,1,1),checkedAt:iso(now-2*hour)}),failure('x'),undefined]){
   const {usages:_shown,accounts,...summary}=quotaSummary(overview(usage,[claude(A,'Claude',30)]),now);
   expect(summary).toEqual(expected);expect(accounts).toBe(3);
  }
  expect(quotaSummary(overview(reading({checkedAt:iso(now-50*minute)}),[claude(A,'Claude',30)]),now).checkedAt).toBe(iso(now-minute));
 });
 it('still keeps one model\'s window apart from the account\'s own',()=>{
  const usages:NativeUsages={checkedAt:iso(now),providers:[{key:'anthropic',name:'Claude',state:'ok',accounts:[{connectionId:A,label:'a',plan:null,state:'ok',checkedAt:iso(now),preferred:false,cooling:false,windows:[{key:'a',label:'7d',usedPercent:40,resetsAt:null},{key:'b',label:'7d Opus',usedPercent:90,resetsAt:null}]}]}]};
  expect(quotaSummary(usages,now)).toMatchObject({sevenDay:{label:'7d',remaining:60},tightest:{label:'7d Opus',remaining:10}});
 });
 it('shows a run on the CLI its Gemini windows only, and none from an old reading',()=>{
  const [week,five,otherWeek,otherFive]=lines(98.2,60,1,1);
  expect(quotaText(accountWindows(overview(reading({lines:[otherWeek!,otherFive!,week!,five!]})),Y,now),now)).toMatch(/^5h 60% 남음 \(리셋 \d\d:\d\d\) · 주간 98%$/);
  expect(quotaText(accountWindows(overview(reading({checkedAt:iso(now-2*hour)})),Y,now),now)).toBe('');
 });
 it('exports no metric of a window whose value is not known',async()=>{
  const ratios=async(usage:AntigravityUsage)=>(await collectFamilies({runs:async()=>[],tools:async()=>[],usage:async()=>[],quota:async()=>overview(usage),system:async()=>null},'1',now)).find(family=>family.name==='agentos_quota_used_ratio')!.samples;
  expect((await ratios(reading())).map(sample=>sample.labels.window)).toEqual(['5h','7d']);
  expect(await ratios(reading({checkedAt:iso(now-2*hour)}))).toHaveLength(0);
 });
});

describe('a client from before this change',()=>{
 it('refuses the new field, so it gets the old shape with known windows only',()=>{
  for(const usage of [reading(),reading({checkedAt:iso(now-2*hour)}),failure('x'),undefined]){
   const usages=overview(usage,[claude(A,'Claude',30)]);
   expect(OldUsages.safeParse(usages).success).toBe(false);
   expect(OldUsages.safeParse(withoutStored(usages,now)).error).toBeUndefined();
  }
  expect(cli(withoutStored(overview(reading()),now)).windows.map(window=>window.label)).toEqual(['5h','7d']);
  expect(cli(withoutStored(overview(reading({checkedAt:iso(now-2*hour)})),now))).toMatchObject({state:'unknown',windows:[]});
 });
});

describe('routing',()=>{
 it('is the same whatever the stored reading says: accounts, weights, child models and failover',()=>{
  const decide=(usage:AntigravityUsage|undefined)=>{
   const list=[claude(A,'a',10),claude(B,'b',60),api,agy(usage)];
   const choices=[{connectionId:A,model:'claude-opus-5-5'},{connectionId:Y,model:'gemini-3.5-pro'},{connectionId:G,model:'gemini-3.5-pro'}];
   return {
    ranked:choices.map(choice=>rankAccounts(list,choice,{now}).map(item=>item.id)),
    candidates:choices.map(choice=>candidatesOf(list,choice).map(item=>item.id)),
    weights:choices.map(choice=>accountWeights(candidatesOf(list,choice),{now}).map(row=>[row.connectionId,row.weight,row.share])),
    chains:choices.map(choice=>fallbackChain(list,choice)),
    children:(['light','standard','heavy','frontier'] as const).map(tier=>pickChildModel(list,{tier,setting:defaultSubagentModels,open:()=>true,load:new Map(),rotation:new Map()})?.binding??null),
   };
  };
  const base=decide(undefined);
  for(const usage of [reading(),reading({lines:lines(0,0,0,0)}),reading({checkedAt:iso(now-30*hour)}),failure('x')])expect(decide(usage)).toEqual(base);
  // The CLI is not an account of the Gemini API, nor the other way round, and nothing automatic lands on it.
  expect(base.candidates).toEqual([[A,B],[Y],[G]]);
  expect(base.chains[0]!.some(item=>item.connectionId===Y)).toBe(false);
  expect(base.children.some(item=>item?.connectionId===A||item?.connectionId===B)).toBe(true);
  expect(base.children.some(item=>item?.connectionId===Y)).toBe(false);
  expect(providerKey(agy())).not.toBe(providerKey(api));
 });
});

describe('a running Control',()=>{
 let f:IntegrationFixture,app:FastifyInstance,agent:NativeAgentService,refreshed:string[],streamed:string[],accounts:OverviewConnection[];
 beforeEach(async()=>{
  f=await integrationFixture();refreshed=[];streamed=[];accounts=[claude(A,'Claude',30),api,agy(reading())];
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const base=scriptedModel(()=>({text:'ok'}),gemini.map(model=>({...nativeSpec,...model}))).api;
  const models:NativeModels={...base,connections:async()=>({items:accounts}),usage:async id=>{refreshed.push(id);return {};},async *streamApproved(id,...rest){streamed.push(id);yield* base.streamApproved(id,...rest);}};
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models,store:f.store,audit:async()=>{}});
  await agent.start();
  app=Fastify();const owner=async()=>f.owner;
  registerNativeAgentRoutes(app,{agent,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
 },60_000);
 afterEach(async()=>{await agent.close();await app.close();await f.close();},60_000);

 it('answers views and metrics from the stored CLI reading without asking the CLI for usage',async()=>{
  for(const usage of [reading({checkedAt:iso(now-30*hour)}),undefined]){
   accounts=[claude(A,'Claude',30),api,agy(usage)];
   expect((await app.inject('/api/native-agent/statusbar?storedQuota=1')).statusCode).toBe(200);
   await agent.sideCommand({message:'/usages'});
   await agent.meteredUsages();
  }
  expect(refreshed).toContain(G);
  expect(refreshed).not.toContain(Y);
  expect(streamed).toEqual([]);
 });
 it('gives the new field only to a client that asked, on both answers',async()=>{
  const bar=async(query:string)=>(await app.inject('/api/native-agent/statusbar'+query)).json() as {quota:{usages:NativeUsages}};
  const side=async(query:string)=>(await app.inject({method:'POST',url:'/api/native-agent/side'+query,payload:{message:'/usages'}})).json() as {usages:NativeUsages};
  for(const old of ['','?background=1&tzOffset=-540']){
   const answer=await bar(old);
   expect(OldStatusbar.safeParse(answer).error).toBeUndefined();expect(cli(answer.quota.usages).windows.map(window=>window.label)).toEqual(['5h','7d']);
   expect(OldSideAnswer.safeParse(await side(old)).error).toBeUndefined();
  }
  const fresh=await bar('?background=1&storedQuota=1&tzOffset=-540');
  expect(OldStatusbar.safeParse(fresh).success).toBe(false);
  expect(cli(NativeStatusbar.parse(fresh).quota.usages!)).toMatchObject({stored:{problem:null},windows:[{label:'5h'},{label:'7d'}]});
  expect(cli(NativeSideAnswer.parse(await side('?storedQuota=1')).usages!).stored).toEqual({problem:null});
 });
 it('gives the TUI the windows of the CLI for a conversation on it, not another account of the family',async()=>{
  const read=async(usage:AntigravityUsage)=>{
   const source={agent:{status:async()=>({config:{connectionId:Y,model:'gemini-3.5-pro',effort:'low',compactAt:null}}),lastSeq:async()=>1,sideCommand:async()=>({})},models:{connections:async()=>({items:[api,{...api,id:B,label:'둘째 키'},agy(usage)]})},now:()=>now} as unknown as CliComposerSource;
   return (await new ComposerStatusReader(source).read(null)).quota;
  };
  expect(await read(reading())).toMatchObject({subscription:true,windows:[{label:'5h',usedPercent:0.1},{label:'7d',usedPercent:1.8}]});
  expect(await read(reading({checkedAt:iso(now-2*hour)}))).toBeUndefined();
 });
 it('does not wake an interactive quota refresh for the CLI',async()=>{
  const woken=async(usage?:AntigravityUsage)=>{
   const asked:string[]=[];
   const source={agent:{status:async()=>({config:{connectionId:Y,model:'gemini-3.5-pro',effort:'low',compactAt:null}}),lastSeq:async()=>1,sideCommand:async({message}:{message:string})=>{asked.push(message);return {};}},models:{connections:async()=>({items:[agy(usage)]})},now:()=>now} as unknown as CliComposerSource;
   await new ComposerStatusReader(source).read(null);await new Promise(resolve=>setImmediate(resolve));
   return asked.includes('/usages');
  };
  expect([await woken(reading()),await woken(reading({checkedAt:iso(now-11*minute)})),await woken()]).toEqual([false,false,false]);
 });
});
