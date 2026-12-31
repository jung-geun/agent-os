import {realpath as realpathAsync} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AutomationService,type AutomationAgent,type AutomationOptions} from '../../apps/control/src/automation.ts';
import {publish,type AutomationBusEvent} from '../../apps/control/src/automation-events.ts';

/* The engine is driven directly (no timers, no network): a map as the store, a fake agent, notices collected in a list. */
let dir='',services:AutomationService[]=[];
const memoryStore=()=>{const map=new Map<string,string>();return {map,get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const bus=(event:string,data:Record<string,unknown>={},extra:Partial<AutomationBusEvent>={}):AutomationBusEvent=>({event,data,at:new Date().toISOString(),...extra});

function fakeAgent(){
 const calls={sessions:[] as string[],messages:[] as {sessionId:string;message:string}[],models:[] as string[]};
 const agent:AutomationAgent={
  createSession:async({title})=>{const id='00000000-0000-4000-8000-'+String(calls.sessions.length+1).padStart(12,'0');calls.sessions.push(title);return {id};},
  getSession:async()=>({}),
  submit:async(sessionId,{message})=>{calls.messages.push({sessionId,message});return {runId:'run-'+calls.messages.length};},
  completion:async()=>({state:'succeeded',finalText:'done',errorMessage:null}),
  setSessionModel:async(_id,{connectionId,model})=>{calls.models.push(model);return {connectionId,model,parentSessionId:null};},
 };
 return {agent,calls};
}
async function make(extra:Partial<AutomationOptions>={},store=memoryStore()){
 const notices:{text:string;channelId?:string|undefined}[]=[];
 const service=new AutomationService({store,liveRoot:dir,timers:false,notify:async(text,target)=>{notices.push({text,channelId:target?.channelId});},...extra});
 services.push(service);
 await service.start();
 // Built-ins are not under test in most cases: they are removed (the marker keeps them from coming back).
 for(const item of service.list().items.filter(entry=>entry.builtin))await service.remove(item.id);
 return {service,notices,store};
}
const noticeHook=(name:string,event:string,filter?:unknown[],extra:Record<string,unknown>={})=>({name,trigger:{type:'event',event,...filter?{filter}:{}},action:{type:'notify',message:name+': {{event.state}}'},...extra});

beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'automation-engine-'));services=[];});
afterEach(async()=>{for(const service of services)await service.close();await rm(dir,{recursive:true,force:true});});

describe('hooks',()=>{
 it('run only when the filter matches, and fill the templates from the event',async()=>{
  const {service,notices}=await make();
  await service.create(noticeHook('failed-runs','run.finished',[{field:'state',op:'eq',value:'failed'}]));
  await service.handleEvent(bus('run.finished',{state:'succeeded'}));
  await service.handleEvent(bus('run.finished',{state:'failed'}));
  await service.idle();
  expect(notices.map(item=>item.text)).toEqual(['failed-runs: failed']);
  expect(service.list().items[0]!.last?.status).toBe('ok');
 });
 it('isolates and taints a run started from Git provider data',async()=>{
  const {agent}=fakeAgent();const submit=agent.submit=vi.fn(agent.submit);
  const {service}=await make({agent});
  await service.create({name:'git CI',trigger:{type:'event',event:'git.remote.ci'},action:{type:'agent',prompt:'Check {{event.result}}',sessionMode:'dedicated'}});
  await service.handleEvent(bus('git.remote.ci',{result:'failure'},{untrusted:true}));await service.idle();
  expect(submit).toHaveBeenCalledWith(expect.any(String),expect.objectContaining({queueMode:'followUp',message:expect.stringContaining('Check failure')}),
   expect.objectContaining({kind:'automation',untrusted:true}),true);
 });
 it('numeric filters, cooldown and forSec (monitor events) apply',async()=>{
  let now=Date.parse('2025-01-01T00:00:00Z');
  const {service,notices}=await make({now:()=>new Date(now)});
  await service.create({name:'mem',trigger:{type:'event',event:'monitor.memory',filter:[{field:'percent',op:'gt',value:90}],forSec:120,cooldownSec:600},action:{type:'notify',message:'high {{event.percent}}'}});
  const sample=(percent:number)=>service.handleEvent(bus('monitor.memory',{percent}));
  await sample(95);now+=60_000;await sample(95);await service.idle();expect(notices).toHaveLength(0);
  now+=60_000;await sample(95);await service.idle();expect(notices.map(item=>item.text)).toEqual(['high 95']);
  now+=60_000;await sample(96);await service.idle();expect(notices).toHaveLength(1); // cooldown
  now+=60_000;await sample(50);now+=60_000;await sample(95);await service.idle();expect(notices).toHaveLength(1); // the streak restarted
  now+=700_000;await sample(95);await sample(95);await service.idle();expect(notices.length).toBe(2);
 });
 it('arrive through the bus (publish) and disabled hooks stay quiet',async()=>{
  const {service,notices}=await make();
  const item=await service.create(noticeHook('on-session','session.created'));
  await service.update(item.id,{enabled:false});
  publish('session.created',{sessionId:'s',state:'x'});await sleep(20);await service.idle();expect(notices).toHaveLength(0);
  await service.update(item.id,{enabled:true});
  publish('session.created',{sessionId:'s',state:'x'});await sleep(20);await service.idle();expect(notices).toHaveLength(1);
 });
 it('never trigger the automation whose own run caused the event, and chains stop at depth 2',async()=>{
  const {agent}=fakeAgent();
  const {service,notices}=await make({agent});
  const a=await service.create({name:'A',trigger:{type:'event',event:'run.finished'},action:{type:'agent',prompt:'check',sessionMode:'dedicated'}});
  const b=await service.create(noticeHook('B','run.finished'));
  // Run of A: its own event does not trigger A but B (depth 2).
  await service.handleEvent(bus('run.finished',{state:'x'},{origin:{automationId:a.id,depth:1}}));await service.idle();
  expect(service.historyOf(a.id).items).toHaveLength(0);
  expect(service.historyOf(b.id).items.map(item=>item.depth)).toEqual([2]);
  // An event caused by a depth-2 run would start depth 3: refused and noted.
  await service.handleEvent(bus('run.finished',{state:'x'},{origin:{automationId:b.id,depth:2}}));await service.idle();
  const skipped=service.historyOf(a.id).items;
  expect(skipped).toHaveLength(1);expect(skipped[0]).toMatchObject({status:'skipped',detail:'error'});
  expect(notices).toHaveLength(1);
 });
 it('tag the events of a run an automation started (by session id) so it cannot re-trigger itself',async()=>{
  const {agent,calls}=fakeAgent();
  const {service}=await make({agent});
  const a=await service.create({name:'loop',trigger:{type:'event',event:'run.finished'},action:{type:'agent',prompt:'go',sessionMode:'dedicated'}});
  await service.handleEvent(bus('run.finished',{sessionId:'outside'}));await service.idle();
  expect(calls.messages).toHaveLength(1);
  const session=calls.messages[0]!.sessionId;
  await service.handleEvent(bus('run.finished',{sessionId:session,runId:'run-1'}));await service.idle();
  expect(calls.messages).toHaveLength(1);
  expect(service.historyOf(a.id).items).toHaveLength(1);
 });
 it('allow 30 runs per automation per hour; the next one is recorded as skipped',async()=>{
  const {service}=await make();
  const item=await service.create(noticeHook('busy','session.created'));
  for(let index=0;index<32;index++){await service.handleEvent(bus('session.created',{state:'x'}));await service.idle();}
  const items=service.historyOf(item.id).items;
  expect(items.filter(entry=>entry.status==='ok')).toHaveLength(30);
  const limited=items.filter(entry=>entry.status==='skipped');
  expect(limited).toHaveLength(1); // noted once per hour
  expect(limited[0]).toMatchObject({detail:'rate_limited'});
 });
});

describe('agent and skill actions',()=>{
 it('a dedicated automation keeps its one conversation when its record is lost or the history file has an entry it cannot read',async()=>{
  // Production: dedicated automations (OpenClaw 서울 청년주택 공고 모니터, arXiv …) opened a new conversation on every run.
  const {agent,calls}=fakeAgent();
  const store=memoryStore();
  const {service}=await make({agent},store);
  const item=await service.create({name:'monitor',trigger:{type:'event',event:'session.created'},action:{type:'agent',prompt:'check'}});
  await service.runNow(item.id);await service.idle();
  const first=service.historyOf(item.id).items[0]!.sessionId!;
  // 1. The engine's record is gone (history file reset): the agent's journal still knows the conversation.
  store.map.delete('automation-history.json');
  const journal=new Map([[item.id,first]]);
  const again=new AutomationService({store,liveRoot:dir,timers:false,agent:{...agent,automationSession:async id=>journal.get(id)??null}});services.push(again);await again.start();
  await again.runNow(item.id);await again.idle();
  expect(again.historyOf(item.id).items[0]!.sessionId).toBe(first);
  expect(calls.sessions).toHaveLength(1);
  // 2. One history entry this version cannot read (a newer version's, then rolled back) no longer wipes the conversation map.
  const saved=JSON.parse(store.map.get('automation-history.json')!) as {history:Record<string,unknown[]>;sessions:Record<string,string>};
  saved.history[item.id]!.push({id:'bad',status:'from-the-future'});
  store.map.set('automation-history.json',JSON.stringify(saved));
  const third=new AutomationService({store,liveRoot:dir,timers:false,agent});services.push(third);await third.start();
  // The unreadable entry is dropped, the readable one stays.
  expect(third.historyOf(item.id).items.map(entry=>entry.id)).not.toContain('bad');
  expect(third.historyOf(item.id).items).toHaveLength(1);
  await third.runNow(item.id);await third.idle();
  expect(third.historyOf(item.id).items[0]!.sessionId).toBe(first);
  expect(calls.sessions).toHaveLength(1);
 });
 it('tarsus-quiet: automation notify does not announce an explicitly quiet run',async()=>{
  const {agent}=fakeAgent();
  agent.completion=async()=>({state:'succeeded',finalText:'',quiet:true,errorMessage:null});
  const {service,notices}=await make({agent});
  const item=await service.create({name:'tarsus-quiet',trigger:{type:'event',event:'session.created'},action:{type:'agent',prompt:'check'},notify:{when:'always',target:'dm'}});
  await service.runNow(item.id);await service.idle();
  expect(service.historyOf(item.id).items[0]).toMatchObject({status:'ok'});
  expect(notices).toEqual([]);
 });
 it('use a dedicated conversation, a new one per run, or a fixed one; skills get the skill prompt',async()=>{
  const {agent,calls}=fakeAgent();
  const {service}=await make({agent});
  const fixedId='11111111-1111-4111-8111-111111111111';
  const dedicated=await service.create({name:'d',trigger:{type:'event',event:'session.created'},action:{type:'agent',prompt:'hello {{event.title}}'}});
  const fresh=await service.create({name:'n',trigger:{type:'event',event:'session.created'},action:{type:'agent',prompt:'x',sessionMode:'new'}});
  const fixed=await service.create({name:'f',trigger:{type:'event',event:'session.created'},action:{type:'agent',prompt:'x',sessionMode:'fixed',sessionId:fixedId}});
  const skill=await service.create({name:'s',trigger:{type:'event',event:'session.created'},action:{type:'skill',skill:'pdf',task:'summarise the report',sessionMode:'new',connectionId:'22222222-2222-4222-8222-222222222222',model:'m1'}});
  for(let index=0;index<2;index++){await service.handleEvent(bus('session.created',{title:'T'+index}));await service.idle();}
  const sessionsOf=(id:string)=>service.historyOf(id).items.map(entry=>entry.sessionId);
  expect(new Set(sessionsOf(dedicated.id)).size).toBe(1);
  expect(new Set(sessionsOf(fresh.id)).size).toBe(2);
  expect(sessionsOf(fixed.id)).toEqual([fixedId,fixedId]);
  expect(calls.messages.some(message=>message.message.includes('hello T0'))).toBe(true);
  expect(calls.messages.some(message=>message.message.includes('Use the skill pdf to summarise the report'))).toBe(true);
  expect(calls.models).toEqual(['m1','m1']);
  expect(service.historyOf(skill.id).items[0]).toMatchObject({status:'ok',excerpt:'done'});
 });
 it.each(['rejects','missing','unconfirmed','stale','fixed'] as const)('fails a scheduled explicit model without submitting when binding is %s',async(mode)=>{
  const {agent,calls}=fakeAgent();
  let now=Date.parse('2025-01-01T00:00:30Z');
  let lightLookups=0;
  agent.lightSessionModel=async()=>{lightLookups++;return null;};
  if(mode==='rejects')agent.setSessionModel=async()=>{throw new Error('selected model removed');};
  if(mode==='missing')delete agent.setSessionModel;
  if(mode==='unconfirmed')agent.setSessionModel=async()=>({connectionId:null,model:null,parentSessionId:null});
  const {service}=await make({agent,now:()=>new Date(now),timezone:'UTC'});
  const item=await service.create({name:'scheduled check',trigger:{type:'cron',expr:'*/10 * * * *',timezone:'UTC',missed:'skip'},action:{
   type:'agent',prompt:'check',connectionId:'22222222-2222-4222-8222-222222222222',model:'m1',
   ...mode==='fixed'?{sessionMode:'fixed',sessionId:'11111111-1111-4111-8111-111111111111'}:{sessionMode:'dedicated'},
  }});
  const tick=async(at:string)=>{now=Date.parse(at);await service.tick();await service.tick();await service.idle();};
  await tick('2025-01-01T00:10:05Z');
  if(mode==='stale'){
   expect(service.get(item.id).last).toMatchObject({reason:'cron',status:'ok'});
   expect(calls.messages).toHaveLength(1);
   await tick('2025-01-01T00:20:05Z');
   expect(calls.models).toEqual(['m1']);
  }
  expect(service.get(item.id).last).toMatchObject({reason:'cron',status:'failed',detail:'error'});
  expect(service.historyOf(item.id).items).toHaveLength(mode==='stale'?2:1);
  expect(calls.messages).toHaveLength(mode==='stale'?1:0);
  expect(calls.sessions).toHaveLength(mode==='missing'||mode==='fixed'?0:1);
  expect(lightLookups).toBe(0);
 });

 it('does not submit or replay an exhausted explicit subscription on duplicate ticks',async()=>{
  const {agent,calls}=fakeAgent();
  let now=Date.parse('2025-01-01T00:00:30Z');
  agent.automationQuotaSnapshot=async()=>({status:'configured',methodId:'import-oauth',account:{usage:{checkedAt:new Date(now).toISOString(),fiveHour:{usedPercent:100,resetsAt:Date.parse('2025-01-01T01:00:00Z')/1000}}}});
  const {service}=await make({agent,now:()=>new Date(now),timezone:'UTC'});
  const item=await service.create({name:'quota',trigger:{type:'cron',expr:'*/10 * * * *',timezone:'UTC',missed:'skip'},action:{type:'agent',prompt:'check',connectionId:'22222222-2222-4222-8222-222222222222',model:'m1',sessionMode:'new'}});
  now=Date.parse('2025-01-01T00:10:05Z');
  await Promise.all([service.tick(),service.tick()]);await service.idle();
  expect(calls.messages).toHaveLength(0);expect(calls.sessions).toHaveLength(0);
  expect(service.historyOf(item.id).items).toHaveLength(1);
  expect(service.historyOf(item.id).items[0]).toMatchObject({status:'failed',detail:'error',excerpt:expect.stringContaining('2025-01-01T01:00:00.000Z')});
 });

 it('record a failed agent run as failed with a detail',async()=>{
  const {agent}=fakeAgent();
  agent.completion=async()=>({state:'failed',finalText:null,errorMessage:'model error'});
  const {service}=await make({agent});
  const item=await service.create({name:'a',trigger:{type:'event',event:'session.created'},action:{type:'agent',prompt:'x'}});
  await service.runNow(item.id);await service.idle();
  expect(service.get(item.id).last).toMatchObject({status:'failed',detail:'error',excerpt:'model error'});
 });
});

describe('command actions',()=>{
 it('pass event data only through the environment: a malicious value is never executed',async()=>{
  const {service}=await make();
  const evil='$(touch '+join(dir,'pwned')+')';
  const item=await service.create({name:'cmd',trigger:{type:'event',event:'discord.message'},action:{type:'command',command:'printf %s "$AGENTOS_EVENT" > '+join(dir,'event.json')+'; printf %s "$MSG" > '+join(dir,'msg.txt')+'; env | grep -c "^SECRET_" > '+join(dir,'secrets.txt')+' || true',cwd:dir,timeoutSec:20,env:{MSG:'{{event.message}}'}}});
  process.env.SECRET_TOKEN='leak';
  try{await service.handleEvent(bus('discord.message',{message:evil,channelId:'1'}));await service.idle();}finally{delete process.env.SECRET_TOKEN;}
  expect(service.get(item.id).last).toMatchObject({status:'ok'});
  expect(existsSync(join(dir,'pwned'))).toBe(false);
  expect(JSON.parse(await readFile(join(dir,'event.json'),'utf8')).data.message).toBe(evil);
  expect(await readFile(join(dir,'msg.txt'),'utf8')).toBe(evil);
  expect((await readFile(join(dir,'secrets.txt'),'utf8')).trim()).toBe('0');
 });
 it('a missing working folder is reported as such; a built-in runs in the live root, not the folder it was saved with',async()=>{
  // Production 0.1.27: the built-in 예약 백업 kept the release folder of the AgentOS that created it; once that folder was gone the
  // command failed with Node's misleading "spawn /bin/bash ENOENT".
  const store=memoryStore();
  const first=new AutomationService({store,liveRoot:join(dir,'release-old'),timers:false});services.push(first);await first.start();
  const backup=first.list().items.find(entry=>entry.builtin==='backup')!;
  expect(backup.action).toMatchObject({type:'command',cwd:join(dir,'release-old')});
  await first.close();
  const live=join(dir,'release-new');await mkdir(join(live,'scripts'),{recursive:true});
  const second=new AutomationService({store,liveRoot:live,timers:false});services.push(second);await second.start();
  const saved=second.get(backup.id);
  await second.update(saved.id,{action:{...saved.action,command:'pwd > '+join(dir,'builtin-cwd.txt')} as never});
  await second.runNow(saved.id);await second.idle();
  expect(second.get(saved.id).last).toMatchObject({status:'ok'});
  expect((await readFile(join(dir,'builtin-cwd.txt'),'utf8')).trim()).toBe(await realpathAsync(live));
  const {service}=await make();
  const lost=await service.create({name:'lost',trigger:{type:'event',event:'session.created'},action:{type:'command',command:'true',cwd:join(dir,'no-such-folder'),timeoutSec:5}});
  await service.runNow(lost.id);await service.idle();
  expect(service.get(lost.id).last).toMatchObject({status:'failed',detail:'error'});
  expect(service.get(lost.id).last!.excerpt).toContain('작업 폴더가 없습니다');
  expect(service.get(lost.id).last!.excerpt).not.toContain('ENOENT');
 });
 it('stop at the timeout (also children) and report exit codes',async()=>{
  const {service}=await make();
  const slow=await service.create({name:'slow',trigger:{type:'event',event:'session.created'},action:{type:'command',command:'sleep 30 & wait',timeoutSec:1}});
  const bad=await service.create({name:'bad',trigger:{type:'event',event:'session.created'},action:{type:'command',command:'echo oops; exit 3',timeoutSec:5}});
  const started=Date.now();
  await service.runNow(slow.id);await service.runNow(bad.id);await service.idle();
  expect(Date.now()-started).toBeLessThan(10_000);
  expect(service.get(slow.id).last).toMatchObject({status:'failed',detail:'timeout'});
  expect(service.get(bad.id).last).toMatchObject({status:'failed',detail:'exit_code',exitCode:3});
  expect(service.get(bad.id).last!.excerpt).toContain('oops');
 });
 it('post a notice per the notify setting',async()=>{
  const {service,notices}=await make();
  const item=await service.create({name:'n',trigger:{type:'event',event:'session.created'},action:{type:'command',command:'exit 1',timeoutSec:5},notify:{when:'failure',target:'origin'}});
  await service.handleEvent(bus('session.created',{}));await service.idle();
  expect(notices).toHaveLength(1);expect(notices[0]!.text).toContain('실패');
  await service.update(item.id,{notify:{when:'success',target:'dm'}});
  await service.runNow(item.id);await service.idle();
  expect(notices).toHaveLength(1);
  await service.update(item.id,{notify:null});expect(service.get(item.id).notify).toBeUndefined();
 });
 it('post to the origin channel of a discord.message event',async()=>{
  const {service,notices}=await make();
  await service.create({name:'d',trigger:{type:'event',event:'discord.message'},action:{type:'command',command:'true',timeoutSec:5},notify:{when:'always',target:'origin'}});
  await service.handleEvent(bus('discord.message',{channelId:'chan-9',message:'hi'}));await service.idle();
  expect(notices[0]).toMatchObject({channelId:'chan-9'});
 });
});

describe('webhook actions',()=>{
 it('post the JSON body and treat HTTP errors as failures',async()=>{
  const requests:{url:string;body:any}[]=[];let status=200;
  const fetcher=(async(url:string,init:{body:string})=>{requests.push({url,body:JSON.parse(init.body)});return new Response('ok-body',{status});}) as unknown as typeof fetch;
  const {service}=await make({fetch:fetcher});
  const item=await service.create({name:'hook',trigger:{type:'event',event:'session.created'},action:{type:'webhook',url:'http://127.0.0.1:9/x'}});
  await service.handleEvent(bus('session.created',{sessionId:'s'}));await service.idle();
  expect(requests[0]!.body).toMatchObject({automation:{id:item.id,name:'hook'},event:{type:'session.created',data:{sessionId:'s'}},reason:'event'});
  expect(service.get(item.id).last).toMatchObject({status:'ok'});
  status=500;await service.runNow(item.id);await service.idle();
  expect(service.get(item.id).last).toMatchObject({status:'failed',detail:'error'});
 });
});

describe('journal and overlap',()=>{
 it('keeps at most 200 runs per automation and persists them',async()=>{
  const store=memoryStore();
  const {service}=await make({},store);
  const item=await service.create(noticeHook('many','session.created'));
  for(let index=0;index<205;index++){await service.runNow(item.id);await service.idle();}
  expect(service.historyOf(item.id).items).toHaveLength(200);
  const saved=JSON.parse(store.map.get('automation-history.json')!);
  expect(saved.history[item.id]).toHaveLength(200);
  await service.close();
  const again=new AutomationService({store,liveRoot:dir,timers:false});services.push(again);await again.start();
  expect(again.historyOf(item.id).items).toHaveLength(200);
 });
 it('skips a run while the previous one is going (skip) and runs it afterwards (queue)',async()=>{
  const {service}=await make();
  const skip=await service.create({name:'skip',trigger:{type:'event',event:'session.created'},action:{type:'command',command:'sleep 0.4',timeoutSec:5}});
  await service.runNow(skip.id);const second=await service.runNow(skip.id);
  expect(second.entry).toMatchObject({status:'skipped',detail:'overlap'});
  await service.idle();
  const queue=await service.create({name:'queue',overlap:'queue',trigger:{type:'event',event:'session.created'},action:{type:'command',command:'sleep 0.2',timeoutSec:5}});
  await service.runNow(queue.id);await service.runNow(queue.id);await service.idle();
  expect(service.historyOf(queue.id).items.map(entry=>entry.status)).toEqual(['ok','ok']);
 });
 it('runs at most 4 automations at once',async()=>{
  const {service}=await make();
  const log=join(dir,'conc.log');
  const items=[];
  for(let index=0;index<6;index++)items.push(await service.create({name:'c'+index,trigger:{type:'event',event:'session.created'},action:{type:'command',command:'echo start >> '+log+'; sleep 0.8; echo end >> '+log,timeoutSec:10}}));
  for(const item of items)await service.runNow(item.id);
  await sleep(400);
  const lines=(await readFile(log,'utf8')).trim().split('\n');
  expect(lines.filter(line=>line==='start').length).toBe(4);
  await service.idle();
  expect((await readFile(log,'utf8')).trim().split('\n').filter(line=>line==='end')).toHaveLength(6);
 });
});

describe('built-in automations',()=>{
 it('are created once and not recreated after the owner deletes one',async()=>{
  const store=memoryStore();
  const first=new AutomationService({store,liveRoot:dir,timers:false});services.push(first);await first.start();
  const items=first.list().items;
  expect(items.map(item=>item.builtin).sort()).toEqual(['backup','dev-sync','disk-check','memory-high','red-team']);
  expect(items.find(item=>item.builtin==='red-team')).toMatchObject({enabled:false,trigger:{type:'cron',expr:'0 9 * * 1',missed:'skip'},action:{type:'command',command:'node_modules/.bin/tsx scripts/agentos.ts red-team',cwd:dir},notify:{when:'failure',target:'dm'}});
  expect(items.find(item=>item.builtin==='backup')).toMatchObject({enabled:false,createdBy:'builtin',trigger:{type:'cron',expr:'0 3 * * *'},action:{type:'command',command:'node_modules/.bin/tsx scripts/backup-schedule.ts'}});
  const sync=items.find(item=>item.builtin==='dev-sync')!,disk=items.find(item=>item.builtin==='disk-check')!,memory=items.find(item=>item.builtin==='memory-high')!;
  expect(sync).toMatchObject({enabled:true,createdBy:'builtin',trigger:{type:'event',event:'upgrade.succeeded'},notify:{when:'failure'},action:{type:'command',command:'bash scripts/sync-dev-branch.sh "$AGENTOS_LIVE_ROOT"',cwd:dir,timeoutSec:600,env:{AGENTOS_LIVE_ROOT:dir}}});
  expect(disk).toMatchObject({enabled:false,trigger:{type:'cron',expr:'0 9 * * *',timezone:'Asia/Seoul'},action:{type:'command',command:'df -h /'}});
  expect(memory).toMatchObject({enabled:false,trigger:{type:'event',event:'monitor.memory',forSec:300,filter:[{field:'percent',op:'gt',value:90}]}});
  await first.remove(sync.id);await first.close();
  const second=new AutomationService({store,liveRoot:dir,timers:false});services.push(second);await second.start();
  expect(second.list().items.map(item=>item.builtin).sort()).toEqual(['backup','disk-check','memory-high','red-team']);
 });
 it('dev-sync runs the sync script in the live root with the event headline as commit message',async()=>{
  await mkdir(join(dir,'scripts'));
  await writeFile(join(dir,'scripts','sync-dev-branch.sh'),'#!/usr/bin/env bash\nprintf "%s\\n%s\\n%s" "$1" "$AGENTOS_SYNC_MESSAGE" "$AGENTOS_LIVE_ROOT" > "$1/sync-out.txt"\n');
  await chmod(join(dir,'scripts','sync-dev-branch.sh'),0o755);
  const service=new AutomationService({store:memoryStore(),liveRoot:dir,timers:false});services.push(service);await service.start();
  const sync=service.list().items.find(item=>item.builtin==='dev-sync')!;
  await service.handleEvent(bus('upgrade.succeeded',{upgradeId:'abcd1234-0000',kind:'upgrade',headline:'AgentOS 업그레이드 abcd1234: 첫 줄 요약'}));await service.idle();
  expect(service.get(sync.id).last).toMatchObject({status:'ok'});
  expect((await readFile(join(dir,'sync-out.txt'),'utf8')).split('\n')).toEqual([dir,'AgentOS 업그레이드 abcd1234: 첫 줄 요약',dir]);
 });
});

describe('upgrade events',()=>{
 const record=(state:string)=>({id:'abcd1234-aaaa-4aaa-8aaa-aaaaaaaaaaaa',state,proposer:'agent',summary:'첫 줄\n둘째 줄',createdAt:new Date().toISOString(),decidedAt:new Date().toISOString(),result:null});
 it('emits upgrade.succeeded exactly once for a record finished across a restart',async()=>{
  const store=memoryStore();
  let state='approved';
  const options={upgrades:async()=>[record(state)]};
  const first=await make(options,store);
  await first.service.create(noticeHook('after-upgrade','upgrade.succeeded'));
  await first.service.close();
  state='succeeded'; // the runner finished while Control was restarting
  const second=await make(options,store);
  await sleep(30);await second.service.idle();
  expect(second.notices.map(item=>item.text)).toEqual(['after-upgrade: succeeded']);
  await second.service.close();
  const third=await make(options,store);await sleep(30);await third.service.idle();
  expect(third.notices).toHaveLength(0);
  expect(third.service.historyOf(third.service.list().items[0]!.id).items).toHaveLength(1);
 });
 it('only records existing records at the very first poll, and carries the headline of a later change',async()=>{
  const store=memoryStore();
  const first=await make({upgrades:async()=>[record('succeeded')]},store);
  await first.service.create({name:'h',trigger:{type:'event',event:'upgrade.succeeded'},action:{type:'notify',message:'{{event.headline}}|{{event.kind}}|{{event.liveRoot}}'}});
  await first.service.pollUpgrades();await sleep(20);await first.service.idle();
  expect(first.notices).toHaveLength(0);
  store.map.set('automation-upgrade-states.json',JSON.stringify({}));
  await first.service.pollUpgrades();await sleep(20);await first.service.idle();
  expect(first.notices.map(item=>item.text)).toEqual(['AgentOS 업그레이드 abcd1234: 첫 줄|upgrade|'+dir]);
 });
});
