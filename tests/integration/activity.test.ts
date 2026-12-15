import type {AgentTool} from '@earendil-works/pi-agent-core';
import Fastify from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {ActivityStatus,ActivitySummary,defaultActivitySettings} from '@agent-os/contracts/personal-activity';
import {ActivityService,ActivitySpans,activitySettingRows,csvCell,dayRange,excludedApp,excludedDomain,excludedTitle,focusBlocks,hostOf,readActivitySettings,summarizeSpans,weekRange,type ActivitySpan} from '../../apps/control/src/activity.ts';
import {MacActivityProbe,createActivityProbe,parseBrowserTab,parseFrontAsn,parseHidIdle,parseLsappinfo,type ActivityProbe,type BrowserTabResult,type FrontApp,type WindowTitleResult} from '../../apps/control/src/activity-probe.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {activityRoutes,registerActivityRoutes} from '../../apps/control/src/activity-routes.ts';
import {activityTool,installActivity} from '../../apps/control/src/activity-tool.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * Personal activity tracking (activity*.ts). No real activity is read: every test uses FakeProbe or MacActivityProbe over a fake
 * command runner that answers with recorded lsappinfo / ioreg output.
 */

class FakeProbe implements ActivityProbe {
 platform='darwin';supported=true;
 calls:string[]=[];
 front:FrontApp|null={name:'Code',bundleId:'com.microsoft.VSCode',pid:100};
 idle:number|null=0;
 title:WindowTitleResult={title:'main.ts — agentos',permission:'granted'};
 tab:BrowserTabResult={url:'https://github.com/owner/repo',private:false,permission:'granted'};
 async frontApp(){this.calls.push('front');return this.front;}
 async idleSeconds(){this.calls.push('idle');return this.idle;}
 async windowTitle(pid:number){this.calls.push('title:'+pid);return this.title;}
 async browserTab(bundleId:string){this.calls.push('tab:'+bundleId);return this.tab;}
}
const t0=new Date(2026,11,14,9,0,0).getTime();
const sec=1000,min=60*sec;
const run=(requester:unknown={kind:'owner'},role:'main'|'task'='main',taintedBy?:unknown):NativeRunContext=>({runId:'r1',sessionId:'s1',role,authority:()=>({requester:requester as never,taintedBy:taintedBy as never}),afterRun:()=>{}});
const fakeAuth=(owner:Principal)=>{
 const pick=async(headers:Headers)=>headers.get('x-test-agent')?{...owner,delegated:true}:owner;
 return {ownerPrincipal:pick,requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-csrf')!=='ok')throw new AppError('forbidden','csrf',403);return pick(headers);}} as unknown as AuthService;
};
const span=(start:number,end:number,extra:Partial<ActivitySpan>={}):ActivitySpan=>({id:0,start,end,idle:false,app:'Code',bundleId:'com.microsoft.VSCode',title:null,domain:null,...extra});

describe('macOS probe parsing (recorded command output)',()=>{
 const info='"Google Chrome" ASN:0x0-0x1eb1eb: (in front)\n    bundleID="com.google.Chrome"\n    bundle path="/Applications/Google Chrome.app"\n    executable path=[ NULL ]\n    pid = 4242 !cgsConnection type="Foreground"\n';
 it('reads lsappinfo, ioreg and the browser answer',()=>{
  expect(parseFrontAsn('ASN:0x0-0x1001:\n')).toBe('ASN:0x0-0x1001:');
  expect(parseFrontAsn('')).toBeNull();
  expect(parseLsappinfo(info)).toEqual({name:'Google Chrome',bundleId:'com.google.Chrome',pid:4242});
  expect(parseLsappinfo('"loginwindow" ASN:0x0-0x1001: (in front)\n    bundleID=[ NULL ]\n    pid = 616 !cgsConnection')).toEqual({name:'loginwindow',bundleId:null,pid:616});
  expect(parseLsappinfo('[ NULL ]  [ NULL ]\n')).toBeNull();
  expect(parseHidIdle('  |   "HIDIdleTime" = 2556110319162125\n')).toBe(2556110);
  expect(parseHidIdle('nothing')).toBeNull();
  expect(parseBrowserTab('normal\nhttps://example.com/a\n')).toEqual({url:'https://example.com/a',private:false});
  expect(parseBrowserTab('incognito\nhttps://example.com/a')).toEqual({url:'https://example.com/a',private:true});
  expect(parseBrowserTab('')).toEqual({url:null,private:null});
 });
 it('runs only fixed programs with fixed arguments',async()=>{
  const calls:string[][]=[];
  const probe=new MacActivityProbe(async(file,args)=>{
   calls.push([file,...args]);
   if(args[0]==='front')return 'ASN:0x0-0x1eb1eb:\n';
   if(args[0]==='info')return info;
   if(file.endsWith('ioreg'))return '"HIDIdleTime" = 5000000000';
   if(args.includes('JavaScript'))return '{"status":"needs_accessibility"}';
   throw Object.assign(new Error('execution error: Not authorized to send Apple events to Google Chrome. (-1743)'),{stderr:''});
  });
  expect(await probe.frontApp()).toEqual({name:'Google Chrome',bundleId:'com.google.Chrome',pid:4242});
  expect(await probe.idleSeconds()).toBe(5);
  expect(await probe.windowTitle(4242)).toEqual({title:null,permission:'needed'});
  expect(await probe.browserTab('com.google.Chrome')).toEqual({url:null,private:null,permission:'needed'});
  expect(await probe.browserTab('com.apple.Safari')).toEqual({url:null,private:null,permission:'unknown'});
  expect(calls.map(call=>call[0])).toEqual(['/usr/bin/lsappinfo','/usr/bin/lsappinfo','/usr/sbin/ioreg','/usr/bin/osascript','/usr/bin/osascript']);
  expect(calls[1]).toEqual(['/usr/bin/lsappinfo','info','-only','name','-only','bundleid','-only','pid','ASN:0x0-0x1eb1eb:']);
  expect(calls[3]!.at(-1)).toBe('4242');
  expect(calls[4]![2]).toContain('tell application id "com.google.Chrome"');
  const linux=createActivityProbe('linux',undefined,{});
  expect(linux.supported).toBe(false);
  expect(await linux.frontApp()).toBeNull();
  expect(createActivityProbe('win32')).toMatchObject({platform:'win32',supported:false});
 });
});

describe('exclusions and aggregation',()=>{
 it('matches apps, domains and titles',()=>{
  const apps=defaultActivitySettings.exclude.apps;
  expect(excludedApp(apps,{name:'1Password 8',bundleId:'com.1password.1password'})).toBe(true);
  expect(excludedApp(apps,{name:'Bitwarden',bundleId:null})).toBe(true);
  expect(excludedApp(apps,{name:'Code',bundleId:'com.microsoft.VSCode'})).toBe(false);
  const domains=defaultActivitySettings.exclude.domains;
  expect(excludedDomain(domains,'obank.kbstar.com')).toBe(true);
  expect(excludedDomain(domains,'mybank.example')).toBe(true);
  expect(excludedDomain(domains,'github.com')).toBe(false);
  expect(excludedTitle(defaultActivitySettings.exclude.titles,'Reset your Password - Site')).toBe(true);
  expect(excludedTitle(['secret'],'My SECRET plan')).toBe(true);
  expect(hostOf('https://www.GitHub.com/a?b')).toBe('github.com');
  expect(hostOf('chrome://settings')).toBeNull();
  expect(hostOf('not a url')).toBeNull();
 });
 it('sums apps, domains, hours and focus blocks; idle breaks focus',()=>{
  const day=dayRange('2026-12-14',t0);
  const nine=new Date(2026,11,14,9).getTime();
  const spans=[
   span(nine,nine+20*min),
   span(nine+20*min,nine+30*min,{app:'Google Chrome',bundleId:'com.google.Chrome',domain:'github.com',title:'PR'}),
   span(nine+30*min,nine+35*min,{idle:true,app:null,bundleId:null}),
   span(nine+35*min,nine+45*min),
   span(day.from-10*min,day.from+5*min),
  ];
  const result=summarizeSpans(spans,day.from,day.to,{focusMinMs:25*min,gapMs:min,timeline:true});
  expect(result.activeMs).toBe(45*min);
  expect(result.idleMs).toBe(5*min);
  expect(result.apps).toEqual([{key:'com.microsoft.VSCode',label:'Code',ms:35*min},{key:'com.google.Chrome',label:'Google Chrome',ms:10*min}]);
  expect(result.domains).toEqual([{key:'github.com',label:'github.com',ms:10*min}]);
  expect(result.titles).toEqual([{key:'com.google.Chrome\u0000PR',label:'PR',ms:10*min,app:'Google Chrome'}]);
  expect(result.focus).toEqual({totalMs:30*min,longestMs:30*min,blocks:[{start:nine,end:nine+30*min}]});
  expect(result.hours).toHaveLength(24);
  expect(result.hours[9]).toBe(40*min);expect(result.hours[0]).toBe(5*min);
  expect(result.timeline[0]!.start).toBe(day.from);
  expect(focusBlocks([span(0,20*min),span(21*min,30*min)],25*min,2*min)).toEqual([{start:0,end:30*min}]);
  expect(focusBlocks([span(0,20*min),span(30*min,40*min)],25*min,2*min)).toEqual([]);
  const week=weekRange('2026-12-17',t0);
  expect(week.days.map(item=>item.date)).toEqual(['2026-12-14','2026-12-15','2026-12-16','2026-12-17','2026-12-18','2026-12-19','2026-12-20']);
  expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
  expect(csvCell('plain')).toBe('plain');
 });
});

describe('activity collector and storage',()=>{
 let f:IntegrationFixture,probe:FakeProbe,service:ActivityService,spans:ActivitySpans,now:number,audits:string[],journal:{slug:string;title:string;content:string}[];
 beforeEach(async()=>{
  f=await integrationFixture();probe=new FakeProbe();spans=new ActivitySpans(f.db.sql);now=t0;audits=[];journal=[];
  service=new ActivityService({spans,store:f.store,probe,clock:()=>now,audit:async type=>{audits.push(type);},journal:async entry=>{journal.push(entry);},program:'/usr/local/bin/node'});
 },60_000);
 afterEach(async()=>{service.close();await f.close();},60_000);
 const enable=(collect:Partial<typeof defaultActivitySettings.collect>,extra:Record<string,unknown>={})=>service.updateSettings({enabled:true,collect,...extra});
 const at=async(offset:number)=>{now=t0+offset;return service.tick(now);};

 it('reads and records nothing while off (the default)',async()=>{
  expect(await readActivitySettings(f.store)).toEqual(defaultActivitySettings);
  expect(await at(0)).toEqual({recorded:false,reason:'off'});
  await service.updateSettings({enabled:true});
  expect(await at(20*sec)).toEqual({recorded:false,reason:'off'});
  await service.updateSettings({enabled:false,collect:{apps:true,idle:true,windowTitles:true,browserDomains:true}});
  expect(await at(40*sec)).toEqual({recorded:false,reason:'off'});
  expect(probe.calls).toEqual([]);
  expect((await spans.stats()).spans).toBe(0);
  const status=ActivityStatus.parse(await service.status());
  expect(status.collector).toMatchObject({state:'off',supported:true,lastSampleAt:null});
 });

 it('reads only the kinds the owner switched on',async()=>{
  await enable({apps:true});
  await at(0);
  expect(probe.calls).toEqual(['front']);
  expect((await spans.all())[0]).toMatchObject({app:'Code',bundleId:'com.microsoft.VSCode',title:null,domain:null,idle:false});
  probe.calls=[];await enable({windowTitles:true});await at(20*sec);
  expect(probe.calls).toEqual(['front','title:100']);
  probe.calls=[];probe.front={name:'Google Chrome',bundleId:'com.google.Chrome',pid:200};probe.title={title:'Pull request · owner/repo',permission:'granted'};
  await at(40*sec);
  // Without the domain item the browser's mode is unknown: no title for a browser window.
  expect(probe.calls).toEqual(['front','title:200']);
  expect((await spans.all()).at(-1)).toMatchObject({app:'Google Chrome',title:null,domain:null});
  probe.calls=[];await enable({browserDomains:true});await at(60*sec);
  expect(probe.calls).toEqual(['front','tab:com.google.Chrome','title:200']);
  expect((await spans.all()).at(-1)).toMatchObject({app:'Google Chrome',title:'Pull request · owner/repo',domain:'github.com'});
  probe.calls=[];await enable({idle:true,apps:false,windowTitles:false,browserDomains:false});await at(80*sec);
  expect(probe.calls).toEqual(['idle']);
  expect((await spans.all()).at(-1)).toMatchObject({app:null,idle:false});
  const status=await service.status();
  expect(status.collector.accessibility).toBe('not_required');
  expect(status.collector.automation).toEqual({});
 });

 it('applies the exclusion lists and private browsing',async()=>{
  await enable({apps:true,windowTitles:true,browserDomains:true});
  probe.front={name:'1Password',bundleId:'com.1password.1password',pid:5};
  expect(await at(0)).toEqual({recorded:false,reason:'excluded_app'});
  expect(probe.calls).toEqual(['front']);
  probe.front={name:'Google Chrome',bundleId:'com.google.Chrome',pid:6};
  probe.tab={url:'https://obank.kbstar.com/login',private:false,permission:'granted'};probe.title={title:'KB국민은행',permission:'granted'};
  expect((await at(20*sec)).span).toMatchObject({app:'Google Chrome',domain:null,title:null});
  probe.tab={url:'https://news.example.com/a',private:true,permission:'granted'};probe.title={title:'Secret news',permission:'granted'};
  expect((await at(40*sec)).span).toMatchObject({app:'Google Chrome',domain:null,title:null});
  probe.tab={url:'https://docs.example.com/',private:false,permission:'granted'};probe.title={title:'Change password — Docs',permission:'granted'};
  expect((await at(60*sec)).span).toMatchObject({domain:'docs.example.com',title:null});
  probe.front={name:'Safari',bundleId:'com.apple.Safari',pid:7};probe.title={title:'Some page',permission:'granted'};
  expect((await at(80*sec)).span).toMatchObject({app:'Safari',title:null,domain:null});
  expect(probe.calls.filter(call=>call.startsWith('tab:com.apple.Safari'))).toEqual([]);
  probe.front={name:'Firefox',bundleId:'org.mozilla.firefox',pid:8};probe.title={title:'Page — Mozilla Firefox Private Browsing',permission:'granted'};
  expect((await at(100*sec)).span).toMatchObject({title:null});
  probe.title={title:'Page — Mozilla Firefox',permission:'granted'};
  expect((await at(120*sec)).span).toMatchObject({title:'Page — Mozilla Firefox'});
  await service.updateSettings({excludePrivateBrowsing:false,exclude:{titles:['*plan*']}});
  probe.front={name:'Safari',bundleId:'com.apple.Safari',pid:7};probe.title={title:'Some page',permission:'granted'};
  expect((await at(140*sec)).span).toMatchObject({title:'Some page'});
  probe.title={title:'Secret PLAN',permission:'granted'};
  expect((await at(160*sec)).span).toMatchObject({title:null});
  probe.front={name:'Google Chrome',bundleId:'com.google.Chrome',pid:6};probe.tab={url:null,private:null,permission:'needed'};
  await at(180*sec);
  expect((await service.status()).collector.automation).toEqual({'com.google.Chrome':'needed'});
  // A refusal is not asked again for a while.
  probe.calls=[];await at(200*sec);
  expect(probe.calls).toEqual(['front','title:6']);
 });

 it('merges samples into spans, cuts active time back at idle and starts anew after sleep',async()=>{
  await enable({apps:true,idle:true});
  for(const offset of [0,20,40])await at(offset*sec);
  let all=await spans.all();
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({start:t0-20*sec,end:t0+40*sec,app:'Code'});
  probe.front={name:'Terminal',bundleId:'com.apple.Terminal',pid:9};
  await at(60*sec);await at(80*sec);
  all=await spans.all();
  expect(all).toHaveLength(2);
  expect(all[1]).toMatchObject({start:t0+40*sec,end:t0+80*sec,app:'Terminal'});
  // 125 s without input at t0+200s (threshold 120 s): Terminal was last used at t0+75s, so its span ends there and idle starts.
  await at(100*sec);await at(120*sec);await at(140*sec);await at(160*sec);await at(180*sec);
  probe.idle=125;await at(200*sec);
  all=await spans.all();
  expect(all.at(-2)).toMatchObject({app:'Terminal',start:t0+40*sec,end:t0+75*sec});
  expect(all.at(-1)).toMatchObject({idle:true,app:null,start:t0+75*sec,end:t0+200*sec});
  probe.idle=145;await at(220*sec);
  expect(await spans.all()).toHaveLength(all.length);
  // Locked screen counts as idle.
  probe.idle=1;probe.front={name:'loginwindow',bundleId:'com.apple.loginwindow',pid:616};await at(240*sec);
  expect((await spans.all()).at(-1)).toMatchObject({idle:true,end:t0+240*sec});
  // Back after a 10-minute sleep: a new span covering one interval.
  probe.front={name:'Code',bundleId:'com.microsoft.VSCode',pid:100};
  await at(840*sec);
  expect((await spans.all()).at(-1)).toMatchObject({app:'Code',idle:false,start:t0+820*sec,end:t0+840*sec});
  // Without idle collection a locked screen records nothing.
  await enable({idle:false});probe.front={name:'loginwindow',bundleId:'com.apple.loginwindow',pid:616};
  expect(await at(860*sec)).toEqual({recorded:false,reason:'locked'});
 });

 it('summarises a day and a week, keeps the retention period, exports and deletes',async()=>{
  await enable({apps:true,idle:true,browserDomains:true,windowTitles:true});
  for(let i=0;i<=92;i++)await at(i*20*sec);
  const day=ActivitySummary.parse(await service.summary({range:'day'}));
  expect(day.activeMs).toBe(31*min);
  expect(day.apps[0]).toMatchObject({label:'Code',ms:31*min});
  expect(day.focus.totalMs).toBe(31*min);
  expect(day.titles[0]).toMatchObject({label:'main.ts — agentos'});
  expect(day.timeline).toHaveLength(1);
  const week=ActivitySummary.parse(await service.summary({range:'week',date:'2026-12-16'}));
  expect(week.days).toHaveLength(7);
  expect(week.days[0]).toMatchObject({date:'2026-12-14',activeMs:31*min});
  expect(week.timeline).toEqual([]);

  // Retention: a span 40 days old goes, a 10-day-old one stays (default 30 days), then 7 days removes it too.
  await spans.insert({start:t0-40*24*60*min,end:t0-40*24*60*min+min,idle:false,app:'Old',bundleId:null,title:null,domain:null});
  await spans.insert({start:t0-10*24*60*min,end:t0-10*24*60*min+min,idle:false,app:'Recent',bundleId:null,title:'=cmd|calc',domain:null});
  await service.maintain(now);
  expect((await spans.all()).map(item=>item.app)).toEqual(['Recent','Code']);
  const csv=await service.export('csv');
  expect(csv.body.startsWith('\ufeffstart,end,duration_sec,idle,app,bundle_id,title,domain\r\n')).toBe(true);
  expect(csv.body).toContain('"\'=cmd|calc"');
  expect(csv.count).toBe(2);
  const json=JSON.parse((await service.export('json')).body) as {count:number;spans:{app:string;title:string|null}[]};
  expect(json.count).toBe(2);
  expect(json.spans[1]).toMatchObject({app:'Code',title:'main.ts — agentos'});
  await service.updateSettings({retentionDays:7});
  expect((await spans.all()).map(item=>item.app)).toEqual(['Code']);
  expect(await service.clear()).toEqual({deleted:1});
  expect((await spans.stats()).spans).toBe(0);
  expect(audits).toEqual(expect.arrayContaining(['activity.settings_changed','activity.exported','activity.cleared']));
 });

 it('journals yesterday once when the owner switched it on, and runs a focus timer',async()=>{
  await enable({apps:true});
  for(let i=0;i<=3;i++)await at(i*20*sec);
  now=t0+24*60*min;
  await service.maintain(now);
  expect(journal).toEqual([]);
  await service.updateSettings({vaultJournal:true});
  await service.maintain(now);await service.maintain(now+min);
  expect(journal).toHaveLength(1);
  expect(journal[0]).toMatchObject({slug:'activity-2026-12-14',title:'활동 요약 2026-12-14'});
  expect(journal[0]!.content).toContain('Code');
  expect(journal[0]!.content).not.toContain('main.ts');

  const started=await service.startFocus({minutes:25,label:'리뷰'},now);
  expect(started.current).toMatchObject({plannedMinutes:25,label:'리뷰',endsAt:now+25*min});
  await expect(service.startFocus({minutes:1},now)).rejects.toBeInstanceOf(ZodError);
  const done=await service.focusState(now+26*min);
  expect(done.current).toBeNull();
  expect(done.recent[0]).toMatchObject({completed:true,label:'리뷰'});
  await service.startFocus({minutes:50},now+30*min);
  const stopped=await service.stopFocus(now+40*min);
  expect(stopped.recent[0]).toMatchObject({completed:false,endedAt:now+40*min});
 });

 it('gives agents a summary only, and only when allowed',async()=>{
  await enable({apps:true,windowTitles:true,browserDomains:true});
  probe.front={name:'Google Chrome',bundleId:'com.google.Chrome',pid:6};
  for(let i=0;i<=3;i++)await at(i*20*sec);
  const tool=activityTool(service,run());
  await expect(tool.execute('1',{period:'today'} as never)).rejects.toMatchObject({status:403,message:expect.stringContaining('activity.agentAccess')});
  await service.updateSettings({agentAccess:'summary'});
  const result=await tool.execute('1',{period:'today'} as never);
  const text=(result.content[0] as {text:string}).text;
  expect(text).toContain('Google Chrome');
  expect(text).toContain('github.com');
  expect(text).not.toContain('main.ts');
  expect(text).toMatch(/사용 1분/);
  expect(((await tool.execute('1',{period:'yesterday'} as never)).content[0] as {text:string}).text).toContain('활동 기록이 없습니다');
  await expect(activityTool(service,run({kind:'discord',userId:'9',manager:false})).execute('1',{} as never)).rejects.toMatchObject({status:403});
  await expect(activityTool(service,run({kind:'automation',id:'a'})).execute('1',{} as never)).rejects.toMatchObject({status:403});
  await expect(activityTool(service,run({kind:'owner'},'main',{kind:'discord',userId:'9',manager:false})).execute('1',{} as never)).rejects.toMatchObject({status:403});
  await expect(activityTool(service,run({kind:'owner'},'task')).execute('1',{} as never)).rejects.toMatchObject({status:403});
  expect(((await activityTool(service,run({kind:'telegram',userId:'5',manager:true})).execute('1',{period:'week'} as never)).content[0] as {text:string}).text).toContain('이번 주');

  const agent:{runTools:(run:NativeRunContext)=>AgentTool[]}={runTools:()=>[]};
  installActivity(agent,service);
  expect(agent.runTools(run()).map(item=>item.name)).toEqual(['activity']);
  expect(agent.runTools(run({kind:'owner'},'task'))).toEqual([]);
  await service.updateSettings({agentAccess:'off'});
  expect(agent.runTools(run())).toEqual([]);

  // agentos_settings rows: owner-only keys over the same file.
  const rows=activitySettingRows(f.store);
  expect(rows.map(row=>[row.key,row.who])).toEqual([['activity.agentAccess','owner'],['activity.vaultJournal','owner']]);
  expect(()=>rows[0]!.parse('all')).toThrow();
  await rows[0]!.write(rows[0]!.parse('summary'));
  expect(await rows[0]!.read()).toBe('summary');
  expect((await service.settings()).collect.apps).toBe(true);
 });

 it('serves owner-only routes and refuses agents',async()=>{
  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:'invalid'}});
   return reply.code(500).send({error:{code:'internal',message:String(error)}});
  });
  registerActivityRoutes(app,{activity:service,auth:fakeAuth(f.owner)});
  await app.ready();
  // agent-route-policy.ts gets these as 'deny' (the parent adds them; agent-route-coverage.test.ts fails until then). Never allowed.
  for(const [method,url] of activityRoutes)expect(['deny',undefined],method+' '+url).toContain(agentRoutePolicy(method,url));
  const agent={'x-test-agent':'1','x-csrf':'ok'};
  for(const [method,url] of activityRoutes){
   const response=await app.inject({method,url,headers:agent,...method==='POST'?{payload:{minutes:25}}:method==='PUT'?{payload:{enabled:true}}:{}});
   expect(response.statusCode,method+' '+url).toBe(403);
  }
  expect((await app.inject({method:'PUT',url:'/api/activity/settings',payload:{enabled:true}})).statusCode).toBe(403);
  const status=await app.inject({method:'GET',url:'/api/activity/status'});
  expect(status.statusCode).toBe(200);
  expect(status.headers['cache-control']).toBe('no-store');
  expect(ActivityStatus.parse(status.json()).settings.enabled).toBe(false);
  const changed=await app.inject({method:'PUT',url:'/api/activity/settings',headers:{'x-csrf':'ok'},payload:{enabled:true,collect:{apps:true}}});
  expect(changed.json()).toMatchObject({settings:{enabled:true,collect:{apps:true,idle:false}},collector:{state:'running'}});
  expect((await app.inject({method:'PUT',url:'/api/activity/settings',headers:{'x-csrf':'ok'},payload:{retentionDays:0}})).statusCode).toBe(422);
  expect((await app.inject({method:'PUT',url:'/api/activity/settings',headers:{'x-csrf':'ok'},payload:{unknown:true}})).statusCode).toBe(422);
  await service.tick(t0);
  expect(ActivitySummary.parse((await app.inject({method:'GET',url:'/api/activity/summary?range=day&date=2026-12-14'})).json()).apps[0]).toMatchObject({label:'Code'});
  expect((await app.inject({method:'GET',url:'/api/activity/summary?date=bad'})).statusCode).toBe(422);
  const csv=await app.inject({method:'GET',url:'/api/activity/export?format=csv'});
  expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="agentos-activity-\d{4}-\d{2}-\d{2}\.csv"$/);
  expect(csv.body).toContain('Code');
  expect((await app.inject({method:'POST',url:'/api/activity/focus',headers:{'x-csrf':'ok'},payload:{minutes:25}})).json()).toMatchObject({current:{plannedMinutes:25}});
  expect((await app.inject({method:'DELETE',url:'/api/activity/focus',headers:{'x-csrf':'ok'}})).json()).toMatchObject({current:null});
  expect((await app.inject({method:'DELETE',url:'/api/activity/data'})).statusCode).toBe(403);
  expect((await app.inject({method:'DELETE',url:'/api/activity/data',headers:{'x-csrf':'ok'}})).json()).toEqual({deleted:1});
  await app.close();
 });
});
