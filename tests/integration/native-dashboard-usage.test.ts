import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {Database} from '@agent-os/db';
import {DashboardUsage} from '@agent-os/contracts/native-dashboard';
import {collectUsagePage,NativeDashboardUsage} from '../../apps/control/src/native-dashboard-usage.ts';
import {NativeDashboardService} from '../../apps/control/src/native-dashboard.ts';

const now=Date.parse('2026-12-20T09:00:00.000Z'),at=(offset=-1000)=>new Date(now+offset).toISOString();
let db:Database,dir:string,path:string;
beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'dash-'));path=join(dir,'data.sqlite');db=new Database(path);await db.migrate();
 db.raw.prepare("INSERT INTO native_sessions(id,title,channel,created_at) VALUES('session','활성 대화','console',?)").run(at(-100_000));
 db.raw.prepare("INSERT INTO native_runs(id,session_id,role,state,prompt,prompt_hash,created_at,started_at) VALUES('run','session','main','running','work',?,?,?)").run('x'.repeat(64),at(-100_000),at(-100_000));
});
afterEach(async()=>{await db.close();await rm(dir,{recursive:true,force:true});});
const event=(type:string,payload:unknown,when=at())=>db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES('session','run',${type},${db.sql.json(payload as never)},${when})`;
const model=(provider:string,turn:number,durationMs:number,stopReason='stop')=>({provider,model:provider+'-m',name:provider+' 모델',effort:'high',connectionLabel:'owner account',turn,durationMs,stopReason,tokens:{input:10,cacheRead:5,output:2,total:17}});
const read=async(period='24h',filters:Record<string,string>={})=>DashboardUsage.parse(await new NativeDashboardUsage(db,()=>now).read({period,...filters}));

it('counts a retry and failover exactly once, not final-message copies, tools or unrelated delta events',async()=>{
 const bad={turns:1,totalTokens:17,reply:model('first',1,20,'error'),errorCode:'provider_overloaded'};
 const second={turns:2,totalTokens:34,reply:model('second',2,120),estimatedCost:0.001};
 await event('run.usage',bad);await event('run.usage',bad);await event('message.final',{reply:bad.reply});
 await event('run.failover',{model:'second-m'});await event('run.usage',second);
 await event('run.aux_reply',{purpose:'title',requestId:'a',reply:{...model('second',0,11),turn:undefined}});
 await event('run.aux_reply',{purpose:'title',requestId:'a',reply:{...model('second',0,11),turn:undefined}});
 await event('tool.result',{toolCallId:'tool-1',name:'exec',durationMs:8,permissionRefused:true});
 await event('tool.result',{toolCallId:'tool-1',name:'exec',durationMs:8,permissionRefused:true});
 await event('tool.result',{toolCallId:'tool-2',name:'exec',durationMs:16,exitCode:2});
 const data=await read();
 expect(data.total).toMatchObject({requests:3,success:2,failure:1,input:30,cached:15,output:6,tokens:51,averageMs:50,p95Ms:120,cost:0.001,reasons:[{reason:'provider_overloaded',count:1}]});
 expect(data.providers.map(({key,requests})=>[key,requests])).toEqual([['second',2],['first',1]]);
 expect(data.tools).toMatchObject([{key:'exec',requests:2,failure:2,refused:1,averageMs:12}]);
 expect((await read('24h',{provider:'first'})).total).toMatchObject({requests:1,success:0,cost:null});
 expect((await read('24h',{tool:'exec'})).total.requests).toBe(3);
 expect((await read('24h',{tool:'missing'})).total.requests).toBe(0);
 expect((await read('24h',{provider:'missing'})).toolTotal.requests).toBe(0);
 const active=(await new NativeDashboardService({db,now:()=>now}).read({page:0})).running.sessions[0];
 expect(active?.activity).toMatchObject({model:'second 모델',effort:'high',account:'owner account',turns:2,tokens:34,otherModels:1});
});

it('uses owner-local hours for the last 24 hours and days for longer trends, including tool calls',async()=>{
 await event('run.usage',{turns:1,totalTokens:17,reply:model('first',1,20)},at(-35*60_000));
 await event('run.usage',{turns:2,totalTokens:34,reply:model('first',2,10)},at(-25*60_000));
 await event('tool.result',{name:'exec',toolCallId:'tool-1'},at(-35*60_000));
 await event('tool.result',{name:'read_file',toolCallId:'tool-2'},at(-25*60_000));
 const opts={tzOffset:'-330',tool:'exec'};
 expect((await read('24h',opts)).trend.slice(-2)).toEqual([
  {date:'2026-12-20T13:00',requests:1,toolCalls:1},{date:'2026-12-20T14:00',requests:1,toolCalls:0},
 ]);
 expect((await read('7d',opts)).trend.at(-1)).toEqual({date:'2026-12-20',requests:2,toolCalls:1});
});

it('counts the 24 hours up to now across midnight, not the calendar day, and reads the old name as the same',async()=>{
 const day=86_400_000;
 await event('run.usage',{turns:1,totalTokens:17,reply:model('first',1,20)},at(-day-61_000));
 await event('run.usage',{turns:2,totalTokens:34,reply:model('first',2,20)},at(-day+1000));
 await event('run.usage',{turns:3,totalTokens:51,reply:model('first',3,20)},at(-12*3_600_000));
 await event('run.usage',{turns:4,totalTokens:68,reply:model('first',4,20)});
 // 09:00 UTC is 18:00 in Seoul: a calendar day would have lost the first counted request.
 for(const period of ['24h','today'])for(const filter of [{},{provider:'first'}]){
  const data=await read(period,{tzOffset:'-540',...filter} as Record<string,string>);
  expect(data).toMatchObject({period:'24h',since:at(-day),total:{requests:3}});
  expect(data.trend).toHaveLength(25);
  expect(data.trend[0]).toEqual({date:'2026-12-19T18:00',requests:1,toolCalls:0});
  expect(data.trend.at(-1)?.date).toBe('2026-12-20T18:00');
  expect(data.trend.reduce((sum,point)=>sum+point.requests,0)).toBe(3);
 }
});

it('shows effective effort during a switch and keeps tokens across attempt resets',async()=>{
 const activity=async()=> (await new NativeDashboardService({db,now:()=>now}).read({page:0})).running.sessions[0]?.activity;
 await event('run.started',{model:'first-m',modelName:'첫 모델',effort:'high',connectionLabel:'first account'});
 await event('run.usage',{turns:1,totalTokens:17,reply:model('first',1,20)});
 await event('tool.start',{name:'exec'});await event('tool.start',{name:'exec'});
 await event('run.model_changed',{state:'applied',to:{model:'second-m',name:'두 번째 모델',connectionLabel:'second account'}});
 await event('run.failover',{change:'account',model:'second-m',to:{connectionLabel:'second account'}});
 expect(await activity()).toMatchObject({model:'두 번째 모델',effort:'high',account:'second account',turns:1,tokens:17,tools:['exec'],otherModels:1});
 await event('run.started',{model:'second-m',modelName:'두 번째 모델',effort:'high',connectionLabel:'second account'});
 await event('run.usage',{turns:1,totalTokens:17,reply:model('second',2,15)});
 await event('run.model_changed',{state:'applied',to:{model:'third-m',name:'세 번째 모델'},effort:{from:'high',to:null}});
 expect(await activity()).toMatchObject({model:'세 번째 모델',effort:null,account:null,turns:2,tokens:34,otherModels:2});
});

it('resumes collection after a restart between pages, including writes from an older generation',async()=>{
 // One read collects one bounded page, not the entire backlog.
 db.raw.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<400)
  INSERT INTO native_events(session_id,run_id,type,payload) SELECT 'session','run','message.delta','{}' FROM n`);
 // Older than 24 hours, within 7 days.
 await event('run.usage',{turns:1,totalTokens:100},at(-100_400_000));
 await event('run.usage',{turns:2,totalTokens:150},at(-100_000_000));
 await event('run.usage',{turns:2,totalTokens:150},at(-100_000_000));
 await event('run.usage',{turns:0,totalTokens:0});
 expect((await read('7d')).backfilling).toBe(true);
 expect(await collectUsagePage(db,1)).toBe(true);
 await db.close();db=new Database(path);
 const other=new Database(path);
 try{
  await other.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at)
    VALUES('session','run','run.usage',${other.sql.json({turns:3,totalTokens:167,reply:model('new',3,10)})},${at()})`;
  await collectUsagePage(other,1);await collectUsagePage(db,1);await collectUsagePage(other,1);
  expect(await collectUsagePage(db,1)).toBe(false);
  expect((await read('7d')).models).toMatchObject([{key:'',label:'모델 기록 없음',requests:2,tokens:150},{label:'new 모델',requests:1,tokens:17}]);
  expect(await read()).toMatchObject({backfilling:false,total:{requests:1,tokens:17}});
 }finally{await other.close();}
});

it('does not count provisional CLI progress before the final reply, even across collection pages',async()=>{
 const partial={turns:1,totalTokens:17,provisional:true,reply:model('cli',1,20)};
 await event('run.usage',partial);
 await event('run.usage',{turns:1,totalTokens:17,provisional:true});
 expect(await read()).toMatchObject({total:{requests:0,tokens:0}});
 const final=model('cli',1,30);final.tokens={input:100,cacheRead:50,output:10,total:160};
 await event('run.usage',{turns:1,totalTokens:160,reply:final});
 await event('run.usage',{turns:1,totalTokens:160,reply:final});
 expect(await read()).toMatchObject({total:{requests:1,input:100,cached:50,output:10,tokens:160},models:[{label:'cli 모델',requests:1,tokens:160}]});
});

it('counts only actual inserts when two collectors overlap, a page rolls back, or collection repeats',async()=>{
 const when=at(-60_000);
 const priced={turns:1,reply:model('one',1,20),estimatedCost:0.002};
 await event('run.usage',priced,when);
 await event('run.usage',priced,when);
 await event('run.usage',{turns:2,reply:model('one',2,20)},when);
 await db.tx(async()=>{await collectUsagePage(db,1);throw new Error('crash before commit');}).catch(error=>{
  expect(error.message).toBe('crash before commit');
 });
 expect(db.raw.prepare('SELECT cursor FROM native_dashboard_backfill').get()?.cursor).toBe(0);
 expect(db.raw.prepare('SELECT count(*) AS n FROM native_dashboard_measurements').get()?.n).toBe(0);
 expect(db.raw.prepare('SELECT count(*) AS n FROM native_dashboard_usage_minutes').get()?.n).toBe(0);
 const other=new Database(path,{diagnostics:()=>{}});
 try{
  await Promise.all([collectUsagePage(db,1),collectUsagePage(other,1)]);
  await Promise.all([collectUsagePage(other,1),collectUsagePage(db,1)]);
  await collectUsagePage(db);
  expect(await collectUsagePage(other)).toBe(false);
  expect(await collectUsagePage(db)).toBe(false);
  expect(db.raw.prepare('SELECT n,cost FROM native_dashboard_usage_minutes').all()).toEqual([{n:2,cost:0.002}]);
  expect(await read()).toMatchObject({backfilling:false,total:{requests:2,tokens:34,cost:0.002}});
 }finally{await other.close();}
});

it('catches up on read after a batched writer commits and after the journal tail is reused',async()=>{
 const older=new Database(path,{diagnostics:()=>{}});
 try{
  await older.tx(async sql=>{
   for(let turn=1;turn<=2;turn++)await sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at)
    VALUES('session','run','run.usage',${sql.json({turns:turn,reply:model('one',turn,20)})},${at()})`;
   // Neither row is visible through a different connection before the batch commits.
   expect(await read()).toMatchObject({backfilling:false,total:{requests:0}});
  });
  expect(await read()).toMatchObject({backfilling:false,total:{requests:2,tokens:34}});
  await older.sql`DELETE FROM native_events WHERE seq>=2`;
  await event('tool.result',{name:'exec'},at(-500));
  expect(db.raw.prepare('SELECT max(seq) AS n FROM native_events').get()?.n).toBe(2);
  expect(await read()).toMatchObject({backfilling:false,total:{requests:2},toolTotal:{requests:1}});
 }finally{await older.close();}
});

it('excludes fork copies even if the fork is unlinked before collection, but counts new work on it',async()=>{
 await event('run.usage',{turns:1,reply:model('one',1,20)});
 db.raw.prepare(`INSERT INTO native_sessions(id,title,channel,created_at,forked_from_session_id)
  VALUES('fork','Fork','console',?,'session')`).run(at(-800));
 db.raw.exec(`INSERT INTO native_runs(id,session_id,role,state,prompt,prompt_hash,created_at,started_at)
  SELECT 'copy','fork',role,state,prompt,prompt_hash,created_at,started_at FROM native_runs WHERE id='run';
  INSERT INTO native_events(session_id,run_id,type,payload,created_at)
  SELECT 'fork','copy',type,payload,created_at FROM native_events WHERE run_id='run';
  INSERT INTO native_runs(id,session_id,role,state,prompt,prompt_hash,created_at)
  SELECT 'fork-run',id,'main','running','new work',printf('%064d',0),created_at FROM native_sessions WHERE id='fork';
  UPDATE native_sessions SET forked_from_session_id=NULL WHERE id='fork';`);
 await db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at)
  VALUES('fork','fork-run','run.usage',${db.sql.json({reply:model('one',1,30)})},${at(-500)})`;
 expect(await read()).toMatchObject({backfilling:false,total:{requests:2,tokens:34,averageMs:25}});
});

it('keeps separate legacy turns after retry without inferring a model',async()=>{
 await event('run.usage',{turns:1,totalTokens:13});
 await event('run.retry',{model:'not-attributed'});
 await event('run.started',{model:'not-attributed'});
 await event('run.usage',{turns:1,totalTokens:7});
 await event('run.failover',{change:'account'});
 await event('run.usage',{turns:2,totalTokens:20});
 await event('run.usage',{turns:2,totalTokens:20});
 expect((await read()).models).toMatchObject([{label:'모델 기록 없음',requests:3,tokens:33}]);
});

it('pages active conversations without paging the channel counts',async()=>{
 db.raw.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<22)
  INSERT INTO native_sessions(id,title,channel) SELECT 'session-'||x,'대화 '||x,'console' FROM n;
  INSERT INTO native_runs(id,session_id,role,state,prompt,prompt_hash)
  SELECT 'run-'||id,id,'main','queued','work',printf('%064d',0) FROM native_sessions WHERE id LIKE 'session-%';`);
 const svc=new NativeDashboardService({db,now:()=>now});
 const first=await svc.read({page:0}),second=await svc.read({page:1});
 expect(first.running.sessions).toHaveLength(20);expect(first.running.hasMore).toBe(true);
 expect(second.running.sessions).toHaveLength(3);expect(second.running.hasMore).toBe(false);
 expect(new Set([...first.running.sessions,...second.running.sessions].map(item=>item.sessionId)).size).toBe(23);
 expect(second.running.sessions.map(item=>item.activity?.waitingFor)).toEqual(['빈 실행 슬롯','빈 실행 슬롯','빈 실행 슬롯']);
 expect(first.channels.web.active).toBe(23);expect(second.channels.web.active).toBe(23);
});

it('reads an indexed window with 500,000 journal events',async()=>{
 const write=performance.now();
 db.raw.prepare(`WITH RECURSIVE i(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM i WHERE n<499999)
  INSERT INTO native_events(session_id,run_id,type,payload,created_at)
  SELECT 'session','run',CASE WHEN n%40=0 THEN 'tool.result' WHEN n%40=1 THEN 'run.usage' ELSE 'message.delta' END,
   CASE WHEN n%40=0 THEN json_object('name','exec','toolCallId',n,'durationMs',n%790)
        WHEN n%40=1 THEN json_object('turns',n,'reply',json_object('provider','p','model','m','name','M','turn',n,'durationMs',n%500,'tokens',json_object('total',7))) ELSE '{}' END,?
  FROM i`).run(at());
 expect(db.raw.prepare('SELECT count(*) AS n FROM native_events').get()?.n).toBe(500000);
 const writeMs=performance.now()-write,measurements:number[]=[];
 // Measure steady-state reads, after simulating the paged background catch-up.
 const startCollection=performance.now();
 let pages=1;while(await collectUsagePage(db))pages++;
 expect(pages).toBe(1250);
 const collectionMs=performance.now()-startCollection;
 for(let i=0;i<10;i++){
  const start=performance.now(),data=await read('30d');measurements.push(performance.now()-start);
  expect(data.total).toMatchObject({requests:12500,tokens:87500});expect(data.toolTotal.requests).toBe(12500);
 }
 console.info(`Dashboard benchmark: 500000 events / 25000 measurements, load ${writeMs.toFixed(1)} ms, paged collection ${collectionMs.toFixed(1)} ms; 30d read median ${measurements.toSorted((a,b)=>a-b)[4]!.toFixed(1)} ms, max ${Math.max(...measurements).toFixed(1)} ms`);
 expect(measurements.toSorted((a,b)=>a-b)[4]).toBeLessThan(50);
},120_000); // filling the journal alone takes 17 s on an idle computer
