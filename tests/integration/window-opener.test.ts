import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamEvent,type ModelStreamRequest} from '@agent-os/contracts';
import {windowOpenRecorder} from '../../apps/control/src/quota-control.ts';
import {parseModelRequest} from '../../apps/control/src/model-auth-validation.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {NativeUsageStats} from '../../apps/control/src/native-stats.ts';
import {WindowOpener,nextActive,openSupport,openerFile,openerJitter,openerLimits,openerModel,openerRequest,openerStateFile,windowClaims,type OpenerModels} from '../../apps/control/src/window-opener.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec} from './native-model.ts';

/*
 * 5시간 창 미리 열기 (docs/quota-control.md). A fake provider keeps the 5-hour windows and the clock is injected: no real provider, account
 * or model is reached. The claims are the real ones, in a temporary database.
 */
const minute=60_000,hour=60*minute,day=24*hour,window=5*hour;
const spec=(id:string,provider:string,cost:number):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name:id,provider,cost:{input:cost,output:cost*5,cacheRead:0,cacheWrite:0}});
const claude=[spec('claude-opus-5-5','anthropic',5),spec('claude-haiku-5-5','anthropic',1),spec('claude-sonnet-5-5','anthropic',3)];
const gpt=[spec('gpt-6.2-sol','openai',2),{...spec('gpt-6-luna','openai',0.1),reasoning:true}];
const uuid=(n:number)=>`${String(n).repeat(8)}-1111-4111-8111-111111111111`;

interface Account {
 id:string;label:string;provider:'anthropic'|'openai'|'antigravity-cli';methodId:string;status:string;state?:string;
 /** When the running 5-hour window started (ms), null when none runs. */start:number|null;
 /** Weekly use in % and its reset (ms). */week:number;weekReset:number;
 /** `none`: the plan reports no 5-hour window. `slides`: a request does not pin the window. */rule?:'none'|'slides';
 readError?:AppError;reading?:NonNullable<RouterConnection['account']>['usage'];
}
type Reply='ok'|{code:string;message:string};

let f:IntegrationFixture;
beforeAll(async()=>{f=await integrationFixture();},60_000);
afterAll(async()=>{await f?.close();},60_000);

/** One installation: accounts at a fake provider, a private store, the shared database and a clock. */
function world({from=Date.parse('2026-12-24T01:00:00Z'),timeZone='UTC'}:{from?:number;timeZone?:string}={}){
 const clock={now:from},files=new Map<string,string>(),accounts:Account[]=[],told:string[]=[],errors:unknown[]=[];
 const requests:{id:string;model:string;request:ModelStreamRequest;at:number}[]=[],reads:{id:string;withoutRequest:boolean;at:number}[]=[],recorded:{connectionId:string;model:string}[]=[];
 let replies:Reply[]=[],beforeReply:(()=>Promise<void>|void)|undefined;
 const running=(account:Account)=>account.start!==null&&clock.now<account.start+window;
 const measure=(account:Account)=>{
  const idle=account.provider==='openai'?{usedPercent:0,resetsAt:Math.floor((clock.now+window)/1000)}:{usedPercent:0};
  account.reading={checkedAt:new Date(clock.now).toISOString(),...account.rule==='none'?{}:{fiveHour:running(account)?{usedPercent:account.provider==='openai'?0:3,resetsAt:Math.floor((account.start!+window)/1000)}:idle},
   sevenDay:{usedPercent:clock.now<account.weekReset?account.week:0,resetsAt:Math.floor((clock.now<account.weekReset?account.weekReset:account.weekReset+7*day)/1000)}};
 };
 const models:OpenerModels={
  connections:async()=>({items:accounts.map((account):RouterConnection=>({id:account.id,label:account.label,providerId:account.provider,methodId:account.methodId,status:account.status,models:(account.provider==='openai'?gpt:claude).map(({id,name})=>({id,name})),
   account:{state:account.state??'ok',...account.reading?{usage:account.reading}:{}}}))}),
  models:async id=>({items:accounts.find(item=>item.id===id)!.provider==='openai'?gpt:claude}),
  usage:async(id,authority,options)=>{
   await authority.assertCurrent();
   const account=accounts.find(item=>item.id===id)!;
   reads.push({id,withoutRequest:options?.withoutRequest===true,at:clock.now});
   if(account.readError)throw account.readError;
   measure(account);return {};
  },
  async *streamApproved(id,model,request,authority):AsyncIterable<ModelStreamEvent>{
   await authority.assertCurrent();
   parseModelRequest(request,8192);
   const account=accounts.find(item=>item.id===id)!,used=(account.provider==='openai'?gpt:claude).find(item=>item.id===model)!;
   requests.push({id,model,request,at:clock.now});
   await beforeReply?.();
   const reply=replies.shift()??'ok',base={role:'assistant',api:used.api,provider:used.provider,model,timestamp:clock.now};
   if(reply!=='ok'){
    yield {type:'error',reason:'error',error:{...base,content:[],stopReason:'error',errorMessage:reply.message,errorCode:reply.code,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}} as never;
    return;
   }
   if(account.rule!=='slides'&&!running(account))account.start=clock.now;
   yield {type:'done',reason:'stop',message:{...base,content:[{type:'text',text:'OK'}],stopReason:'stop',usage:{input:20,output:2,cacheRead:0,cacheWrite:0,totalTokens:22,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}} as never;
  },
 };
 const store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
 const opener=({leader=()=>true}:{leader?:()=>boolean}={})=>new WindowOpener({store,models,claims:windowClaims(f.db),timeZone,leader,now:()=>clock.now,sleep:async ms=>{clock.now+=ms;},
  record:async({connectionId,spec:used})=>{recorded.push({connectionId,model:used.id});return {input:20,output:2};},notifyOwner:async text=>{told.push(text);},onError:error=>{errors.push(error);}});
 const add=(patch:Partial<Account>={})=>{const account:Account={id:randomUUID(),label:'fake-'+(accounts.length+1)+'@example.invalid',provider:'anthropic',methodId:'oauth',status:'configured',start:null,week:20,weekReset:from+3*day,...patch};accounts.push(account);measure(account);return account;};
 /** Lets time pass in the service's own 20-second ticks. */
 const run=async(ms:number,...services:WindowOpener[])=>{const end=clock.now+ms;while(clock.now<end){clock.now=Math.min(end,clock.now+openerLimits.tickMs);for(const service of services)await service.tick();}};
 const state=()=>JSON.parse(files.get(openerStateFile)??'{"accounts":{},"history":[]}') as {accounts:Record<string,Record<string,unknown>>;history:{outcome:string;detail:string|null;input:number;model:string|null;resetsAt:string|null}[]};
 const view=async(service:WindowOpener,account:Account)=>(await service.views((await models.connections()).items as RouterConnection[])).views.get(account.id)!;
 return {clock,files,store,models,accounts,requests,reads,recorded,told,errors,add,opener,run,state,view,outcomes:()=>state().history.map(item=>item.outcome).reverse(),reply:(...next:Reply[])=>{replies=next;},during:(work:()=>Promise<void>|void)=>{beforeReply=work;}};
}

describe('5시간 창 미리 열기: 보내는 때와 내용',()=>{
 it('is off for every account until the owner switches it on: nothing is read or sent',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),service=w.opener();
  await w.run(12*hour,service);
  expect([w.requests,w.reads,w.files.size]).toEqual([[],[],0]);
  expect(await w.view(service,account)).toMatchObject({support:'documented',enabled:false,paused:null,nextAt:null});
 });

 it('sends one minimal request right after the known reset, sees the new window, and does it once per window',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),service=w.opener(),reset=account.start!+window;
  await service.setEnabled(account.id,true);
  expect(await w.view(service,account)).toMatchObject({enabled:true,waiting:null,nextAt:expect.stringMatching(/^2026-12-24T02:00:[0-5]\d/)});
  await w.run(reset-w.clock.now,service);
  expect(w.requests).toEqual([]);
  await w.run(2*minute,service);
  expect(w.requests).toHaveLength(1);
  const [sent]=w.requests;
  // 5–50 s after the reset plus at most one tick; the cheapest model, no tools, no history, a word of output.
  expect(sent!.at-reset).toBeGreaterThanOrEqual(5000);
  expect(sent!.at-reset).toBeLessThanOrEqual(50_000+openerLimits.tickMs);
  expect(sent!.model).toBe('claude-haiku-5-5');
  expect(sent!.request.context).toMatchObject({tools:[],messages:[{role:'user',content:'ping'}]});
  expect((sent!.request.context as {messages:unknown[]}).messages).toHaveLength(1);
  expect(sent!.request.options).toEqual({maxTokens:16});
  // Every quota reading is one that cannot itself start a window.
  expect(w.reads.length).toBeGreaterThanOrEqual(2);
  expect(w.reads.every(read=>read.withoutRequest)).toBe(true);
  expect(w.state().history[0]).toMatchObject({outcome:'opened',model:'claude-haiku-5-5',input:20,output:2,resetsAt:new Date(Math.floor((account.start!+window)/1000)*1000).toISOString()});
  expect(w.recorded).toEqual([{connectionId:account.id,model:'claude-haiku-5-5'}]);
  // Nothing more until this window resets, then one again.
  await w.run(account.start!+window-w.clock.now-minute,service);
  expect(w.requests).toHaveLength(1);
  await w.run(3*minute,service);
  expect(w.requests).toHaveLength(2);
  expect(w.errors).toEqual([]);
 });

 it('sends nothing when another request already started the new window',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),service=w.opener(),reset=account.start!+window;
  await service.setEnabled(account.id,true);
  await w.run(reset-w.clock.now,service);
  account.start=w.clock.now+1000;
  await w.run(4*hour,service);
  expect([w.requests,w.outcomes()]).toEqual([[],['already']]);
  // The next reset is that window's.
  expect((await w.view(service,account)).nextAt).toMatch(/^2026-12-24T07:00:/);
 });

 it('waits for the active hours, over midnight too',async()=>{
  const w=world({from:Date.parse('2026-12-24T12:00:00Z'),timeZone:'Asia/Seoul'}),account=w.add({start:Date.parse('2026-12-24T11:00:00Z')}),service=w.opener();
  await service.setActiveHours({from:'07:30',to:'23:00'});
  await service.setEnabled(account.id,true);
  // The window resets at 01:00 in Seoul: nothing until 07:30.
  await w.run(Date.parse('2026-12-24T22:29:00Z')-w.clock.now,service);
  expect(w.requests).toEqual([]);
  expect(await w.view(service,account)).toMatchObject({nextAt:'2026-12-24T22:30:00.000Z',waiting:expect.stringContaining('사용 시간대 밖')});
  await w.run(3*minute,service);
  expect(w.requests).toHaveLength(1);
  const at=(text:string)=>Date.parse('2026-12-24T'+text+':00Z'),night={from:'22:00',to:'06:00'};
  expect(nextActive(night,at('23:00'),'UTC')).toBe(at('23:00'));
  expect(nextActive(night,at('05:59'),'UTC')).toBe(at('05:59'));
  expect(nextActive(night,at('06:00'),'UTC')).toBe(at('22:00'));
  expect(nextActive(null,at('03:00'),'UTC')).toBe(at('03:00'));
  await expect(service.setActiveHours({from:'07:00',to:'07:00'})).rejects.toThrow();
 });

 it('waits for the weekly reset without reading or sending while the weekly window is spent',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z'),week:100,weekReset:Date.parse('2026-12-25T00:00:00Z')}),service=w.opener();
  await service.setEnabled(account.id,true);
  await w.run(Date.parse('2026-12-24T23:59:00Z')-w.clock.now,service);
  expect([w.requests,w.reads,w.outcomes()]).toEqual([[],[],['weekly']]);
  expect((await w.view(service,account)).waiting).toContain('주간 한도');
  await w.run(5*minute,service);
  expect(w.requests).toHaveLength(1);
  expect(w.outcomes()).toEqual(['weekly','opened']);
 });
});

describe('5시간 창 미리 열기: 대상 계정',()=>{
 it('is offered for Claude sign-ins, as unconfirmed for ChatGPT, and never for keys, setup-tokens or the Antigravity CLI',async()=>{
  const w=world(),service=w.opener();
  const signIn=w.add(),chatgpt=w.add({provider:'openai'}),refused=[w.add({methodId:'api-key'}),w.add({provider:'openai',methodId:'openai-api-key'}),w.add({methodId:'setup-token'}),w.add({provider:'antigravity-cli',methodId:'cli'})];
  const list=(await w.models.connections()).items as RouterConnection[],support=(account:Account)=>openSupport(list.find(item=>item.id===account.id)!);
  expect([support(signIn).support,support(chatgpt).support]).toEqual(['documented','observed']);
  expect(refused.map(account=>support(account).support)).toEqual(['unsupported','unsupported','unsupported','unsupported']);
  expect(support(refused[3]!).note).toContain('도구');
  for(const account of refused)await expect(service.setEnabled(account.id,true)).rejects.toMatchObject({code:'invalid_input'});
  // Not even when the file says so (edited by hand, or an account that became a key).
  w.files.set(openerFile,JSON.stringify({accounts:Object.fromEntries(refused.map(account=>[account.id,{enabledAt:'2026-12-24T00:00:00Z',by:'file'}])),activeHours:null}));
  await w.run(6*hour,service);
  expect([w.requests,w.reads]).toEqual([[],[]]);
  expect((await w.view(service,refused[0]!)).enabled).toBe(false);
  await expect(service.setEnabled(uuid(9),true)).rejects.toMatchObject({code:'not_found'});
 });

 it('ChatGPT: "0% · 다섯 시간 뒤 초기화" is read twice; a moving time means no window, a fixed one means it runs',async()=>{
  const w=world(),idle=w.add({provider:'openai'}),service=w.opener();
  await service.setEnabled(idle.id,true);
  await w.run(5*minute,service);
  expect(w.requests.map(item=>[item.id,item.model])).toEqual([[idle.id,'gpt-6-luna']]);
  expect(w.outcomes()).toEqual(['opened']);
  await w.run(10*minute,service);
  expect(w.state().accounts[idle.id]).toMatchObject({unconfirmed:0});
  expect(w.state().accounts[idle.id]!.verify).toBeUndefined();

  const other=world(),running=other.add({provider:'openai',start:other.clock.now-30_000}),second=other.opener();
  await second.setEnabled(running.id,true);
  await other.run(10*minute,second);
  expect([other.requests,other.outcomes()]).toEqual([[],['already']]);
 });

 it('sends nothing on a plan without a 5-hour window',async()=>{
  const w=world(),pro=w.add({provider:'openai',rule:'none'}),service=w.opener();
  await service.setEnabled(pro.id,true);
  await w.run(26*hour,service);
  expect(w.requests).toEqual([]);
  expect((await w.view(service,pro)).waiting).toContain('5시간 창을 알려 주지 않아');
  expect(w.reads.length).toBeLessThanOrEqual(7);
 });

 it('stops after two openings in a row that did not start a window',async()=>{
  const w=world(),account=w.add({provider:'openai',rule:'slides'}),service=w.opener();
  await service.setEnabled(account.id,true);
  await w.run(30*hour,service);
  expect(w.requests).toHaveLength(2);
  expect(w.requests[1]!.at-w.requests[0]!.at).toBeGreaterThanOrEqual(window);
  expect(await w.view(service,account)).toMatchObject({enabled:true,paused:{code:'not_confirmed'},nextAt:null});
  expect(w.told).toHaveLength(1);
 });
});

describe('5시간 창 미리 열기: 실패와 멈춤',()=>{
 it('tries a window at most three times with growing waits, then leaves it',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),service=w.opener();
  await service.setEnabled(account.id,true);
  w.reply(...Array.from({length:3},()=>({code:'provider_overloaded',message:'overloaded_error (529): overloaded'})));
  await w.run(account.start!+window-w.clock.now+4*hour,service);
  expect(w.requests).toHaveLength(3);
  const gaps=w.requests.slice(1).map((item,index)=>item.at-w.requests[index]!.at);
  expect(gaps[0]).toBeGreaterThanOrEqual(2*minute);expect(gaps[0]).toBeLessThan(4*minute);
  expect(gaps[1]).toBeGreaterThanOrEqual(10*minute);expect(gaps[1]).toBeLessThan(12*minute);
  expect(w.outcomes()).toEqual(['retrying','retrying','failed']);
  expect(w.recorded).toHaveLength(3);
  // The next window is five hours after giving up; nobody is alarmed about a passing outage.
  await w.run(90*minute,service);
  expect(w.requests).toHaveLength(4);
  expect([w.outcomes().at(-1),w.told]).toEqual(['opened',[]]);
 });

 it('counts failed quota readings against the same three tries and sends nothing blindly',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),service=w.opener();
  await service.setEnabled(account.id,true);
  await w.run(account.start!+window-w.clock.now,service);
  account.readError=new AppError('provider_timeout','fake timeout',504);
  await w.run(4*hour,service);
  expect([w.requests,w.reads.length,w.outcomes()]).toEqual([[],3,['retrying','retrying','failed']]);
  // One failed reading, then a failed request: the third try is the last one.
  const mixed=world(),second=mixed.add({start:Date.parse('2026-12-23T21:00:00Z')}),other=mixed.opener();
  await other.setEnabled(second.id,true);
  await mixed.run(second.start!+window-mixed.clock.now,other);
  second.readError=new AppError('provider_timeout','fake timeout',504);
  await mixed.run(minute,other);
  delete second.readError;
  mixed.reply({code:'provider_timeout',message:'timeout'},{code:'provider_timeout',message:'timeout'},{code:'provider_timeout',message:'timeout'});
  await mixed.run(4*hour,other);
  expect([mixed.requests.length,mixed.outcomes()]).toEqual([2,['retrying','retrying','failed']]);
 });

 it('stops on a refused sign-in or a refusal, tells the owner once, and goes on only when switched on again',async()=>{
  for(const [reply,code] of [[{code:'auth_failed',message:'authentication_error (401): fake'},'auth'],[{code:'provider_invalid_request',message:'invalid_request_error (400): fake policy refusal'},'refused']] as const){
   const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),service=w.opener();
   await service.setEnabled(account.id,true);
   w.reply(reply);
   await w.run(20*hour,service);
   expect(w.requests).toHaveLength(1);
   expect(await w.view(service,account)).toMatchObject({enabled:true,paused:{code},nextAt:null});
   expect(w.told).toHaveLength(1);
   expect(w.told[0]).toContain('fake-1@example.invalid');
   await service.setEnabled(account.id,true);
   await w.run(2*minute,service);
   expect(w.requests).toHaveLength(2);
   expect(await w.view(service,account)).toMatchObject({paused:null,last:{outcome:'opened'}});
  }
  // A connection that is only being signed in again right now is no refusal.
  const again=world(),busy=again.add(),patient=again.opener();
  await patient.setEnabled(busy.id,true);
  busy.readError=new AppError('provider_not_configured','fake: reconnecting',409);
  await again.run(minute,patient);
  delete busy.readError;
  await again.run(5*minute,patient);
  expect([again.outcomes(),again.told]).toEqual([['retrying','opened'],[]]);
  // The reading alone can say it.
  const w=world(),account=w.add({start:null}),service=w.opener();
  await service.setEnabled(account.id,true);
  account.readError=new AppError('provider_reauthentication_required','fake: sign in again',401);
  await w.run(hour,service);
  expect([w.requests,w.reads.length,w.outcomes()]).toEqual([[],1,['paused']]);
 });

 it('skips the window on a quota error and does nothing while signed out',async()=>{
  const w=world(),account=w.add(),service=w.opener();
  await service.setEnabled(account.id,true);
  w.reply({code:'rate_limited',message:'rate_limit_error (429): usage limit reached'});
  await w.run(4*hour,service);
  expect([w.requests.length,w.outcomes()]).toEqual([1,['failed']]);
  account.status='disconnected';
  await w.run(10*hour,service);
  expect(w.requests).toHaveLength(1);
  expect((await w.view(service,account)).waiting).toContain('로그인하면');
 });

 it('a request that worked is the only one of its window even when the window cannot be seen',async()=>{
  const w=world(),account=w.add({rule:'slides',start:null}),service=w.opener();
  await service.setEnabled(account.id,true);
  await w.run(4*hour,service);
  expect([w.requests.length,w.outcomes()]).toEqual([1,['unconfirmed']]);
 });

 it('switching off while the quota is read stops it before anything is sent',async()=>{
  const w=world(),account=w.add(),service=w.opener(),usage=w.models.usage;
  await service.setEnabled(account.id,true);
  w.models.usage=async(id,authority,options)=>{const answer=await usage(id,authority,options);await service.setEnabled(account.id,false);return answer;};
  await w.run(hour,service);
  expect(w.requests).toEqual([]);
  expect(await w.view(service,account)).toMatchObject({enabled:false});
 });
});

describe('5시간 창 미리 열기: 재시작과 두 Control 세대',()=>{
 it('two generations that both believe they lead still send one request per window',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),old=w.opener(),next=w.opener();
  await old.setEnabled(account.id,true);
  await w.run(account.start!+window-w.clock.now,old,next);
  w.clock.now+=minute;
  await Promise.all([old.tick(),next.tick()]);
  await w.run(20*minute,old,next);
  expect(w.requests).toHaveLength(1);
 });

 it('only the leader works, and the work moves with the lease',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')});
  let leader='old';
  const old=w.opener({leader:()=>leader==='old'}),next=w.opener({leader:()=>leader==='new'});
  await old.setEnabled(account.id,true);
  await w.run(account.start!+window-w.clock.now+2*minute,next);
  expect([w.requests,w.reads]).toEqual([[],[]]);
  // The lease moves while the old generation's request is out: it writes nothing more, and the new one reads the quota first.
  w.during(()=>{leader='new';});
  await old.tick();
  expect(w.requests).toHaveLength(1);
  await w.run(30*minute,old,next);
  expect([w.requests.length,w.outcomes()]).toEqual([1,['already']]);
 });

 it('a restart keeps the plan, and an attempt that died is not repeated blindly',async()=>{
  const w=world(),account=w.add({start:Date.parse('2026-12-23T21:00:00Z')}),first=w.opener();
  await first.setEnabled(account.id,true);
  await w.run(hour,first);first.close();
  const second=w.opener();
  // A claim left by a process that died before the provider got anything.
  const key='r'+Math.round((account.start!+window)/minute),claims=windowClaims(f.db),due=account.start!+window+openerJitter(account.id,key);
  expect(await claims.take(account.id,key,1,new Date(due).toISOString())).toBe(true);
  expect(await claims.take(account.id,key,1,new Date(due).toISOString())).toBe(false);
  await w.run(account.start!+window-w.clock.now+3*minute,second);
  expect(w.requests).toEqual([]);
  await w.run(5*minute,second);
  expect(w.requests).toHaveLength(1);
  expect(await claims.read(account.id,key)).toMatchObject({attempt:2,state:'done'});
  // After a restart in the new window nothing is sent again.
  const third=w.opener();
  await w.run(4*hour,third);
  expect(w.requests).toHaveLength(1);
  // Old claims go after two weeks.
  await claims.prune(new Date(w.clock.now+day).toISOString());
  expect(await claims.read(account.id,key)).toBeNull();
 });
});

describe('5시간 창 미리 열기: 요청과 통계',()=>{
 it('picks the cheapest eligible model and never one the account refused',()=>{
  const connection={id:uuid(1),providerId:'anthropic',methodId:'oauth',status:'configured',models:[]} as RouterConnection;
  expect(openerModel(connection,claude,Date.now())?.id).toBe('claude-haiku-5-5');
  expect(openerModel(connection,claude.filter(item=>item.id!=='claude-haiku-5-5'),Date.now())?.id).toBe('claude-sonnet-5-5');
  expect(openerModel(connection,[],Date.now())).toBeNull();
  expect(openerRequest(claude[1]!,1)).toEqual({context:{systemPrompt:expect.any(String),messages:[{role:'user',content:'ping',timestamp:1}],tools:[]},options:{maxTokens:16}});
  // A model that cannot go without reasoning gets its lowest effort and a little room for it.
  expect(openerRequest({...gpt[1]!,efforts:['low','high']} as never,1).options).toEqual({maxTokens:256,reasoning:'low'});
 });

 it('keeps the tokens in the usage statistics under a source of their own, outside the conversation list',async()=>{
  const record=windowOpenRecorder(f.db,error=>{throw error;}),id=uuid(3),used=claude[1]!;
  const timer={startedAt:Date.now()-500,firstAt:Date.now()-100,see:()=>{}} as never;
  const message=(stopReason:string,extra={})=>({role:'assistant',content:[],api:used.api,provider:'anthropic',model:used.id,stopReason,timestamp:Date.now(),usage:{input:20,output:2,cacheRead:0,cacheWrite:0,totalTokens:22,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},...extra});
  expect(await record({connectionId:id,label:'fake',spec:used,timer,message:message('stop')})).toEqual({input:20,output:2});
  await record({connectionId:id,label:'fake',spec:used,timer,message:message('error',{errorMessage:'overloaded_error (529): overloaded'})});
  const stats=await new NativeUsageStats(f.db,{connections:async()=>({items:[{id,label:'fake',providerId:'anthropic'}]}),retentionMs:30*day}).stats({range:'24h'} as never);
  expect(stats.sources).toEqual([expect.objectContaining({key:'window-open',label:'5시간 창 미리 열기',requests:2,failed:1})]);
  const sessions=await f.db.sql`SELECT title,archived_at FROM native_sessions`;
  expect(sessions.map(row=>[row.title,row.archived_at!==null])).toEqual([['5시간 창 미리 열기 사용량 (자동 기록)',true]]);
 });
});
