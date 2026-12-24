import {mkdir,mkdtemp,readFile,rm,stat,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {UpdateProgressView,downloadPercent,downloadText,updatePlan,type UpdateActivity,type UpdateStageName} from '@agent-os/contracts/update-progress';
import {readBytes,type FetchReply} from '../../apps/control/src/package-registry.ts';
import {UpdateProgressRecorder,cachedProgressView,publicUpdateText,readProgressFile,updateProgressView} from '../../apps/control/src/update-progress.ts';
import {indicatorOf,unconfirmed,updateBusy} from '../../apps/web/src/update-watch.ts';
import {reloadForVersion,resetVersionReload,versionReloadKey} from '../../apps/web/src/web-version.ts';
import type {ChunkRecoveryDeps} from '../../apps/web/src/stale-chunk.ts';

/*
 * The progress of `agentos update`: the record the updater writes (update-progress.ts), the view the console reads — also when the
 * updater is of an older version and writes none, went away, or left an older generation finishing — and what the menu bar says of it.
 */
let home='';
const file=(name:string,value:unknown)=>writeFile(join(home,'update',name),typeof value==='string'?value:JSON.stringify(value));
const iso=(ms:number)=>new Date(ms).toISOString();
beforeEach(async()=>{home=await mkdtemp(join(tmpdir(),'aos-progress-'));await mkdir(join(home,'update'),{recursive:true});await mkdir(join(home,'private'),{recursive:true});});
afterEach(async()=>{await rm(home,{recursive:true,force:true});});
const start={kind:'apply',trigger:'terminal',from:'1.0.0',to:'1.1.0'} as const;
/** A process that has ended: its pid holds no lock. */
const deadPid=999_999;
function database(rows:{id:string;version:string;state:string;heartbeat:number;drain?:number;ended?:number;runs?:number}[]){
 const db=new DatabaseSync(join(home,'private','agent-os.db'));
 db.exec('CREATE TABLE IF NOT EXISTS control_generations(id text,version text,state text,heartbeat_at text,drain_started_at text,ended_at text,started_at text);CREATE TABLE IF NOT EXISTS native_runs(owner_generation text,state text);DELETE FROM control_generations;DELETE FROM native_runs;');
 for(const row of rows){
  db.prepare('INSERT INTO control_generations VALUES(?,?,?,?,?,?,?)').run(row.id,row.version,row.state,iso(row.heartbeat),row.drain?iso(row.drain):null,row.ended?iso(row.ended):null,iso(row.drain??0));
  for(let n=0;n<(row.runs??0);n++)db.prepare("INSERT INTO native_runs VALUES(?,'running')").run(row.id);
 }
 db.close();
}

describe('the record',()=>{
 it('goes through the stages in order, marks what was passed over, and is private to the owner',async()=>{
  const told:string[]=[];
  const progress=await UpdateProgressRecorder.begin(home,start,{onChange:(value,change)=>{if(change==='stage')told.push(value.stages.findLast(stage=>stage.state==='active')!.name);}});
  progress.stage('check');progress.plan('zero_downtime');progress.stage('install');progress.stage('install');
  await progress.handOver();
  expect((await readProgressFile(home))!.stages.map(stage=>stage.name+':'+stage.state)).toEqual(['check:done','download:skipped','verify:skipped','install:active','self_check:pending','start:pending','health:pending','switch:pending','drain:pending']);
  expect((await stat(join(home,'update','progress.json'))).mode&0o777).toBe(0o600);
  // Seen from outside, a short stage may be missed: it was gone through all the same, and never backwards.
  progress.stage('self_check');progress.stage('start');progress.advance('switch');progress.advance('health');
  expect(progress.file.stages.slice(5).map(stage=>stage.state)).toEqual(['done','done','active','pending']);
  expect(told).toEqual(['check','install','self_check','start','health','switch']);
  await progress.finish('succeeded');await progress.finish('failed','too late');
  expect(await readProgressFile(home)).toMatchObject({state:'succeeded',reason:null,stages:expect.arrayContaining([expect.objectContaining({name:'drain',state:'skipped'})])});
 });
 it('has a percentage only when the size is known and holds',async()=>{
  const progress=await UpdateProgressRecorder.begin(home,start);
  progress.stage('download');progress.download(60,240);
  expect(downloadPercent(progress.file.download)).toBe(25);
  progress.download(300,240);expect(downloadPercent(progress.file.download)).toBeNull();
  progress.download(5*1048576,null);expect(downloadPercent(progress.file.download)).toBeNull();expect(downloadText(progress.file.download!)).toBe('5.0 MB 받음');
  await progress.discard();expect(await readProgressFile(home)).toBeNull();
 });
 it('reads the size from the response, never from a compressed one or a guess',async()=>{
  const reply=(headers:Record<string,string>,body=true):FetchReply=>{const response=new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(4));controller.enqueue(new Uint8Array(6));controller.close();}}));
   return {ok:true,status:200,json:async()=>null,arrayBuffer:()=>response.arrayBuffer(),headers:{get:name=>headers[name]??null},...body?{body:response.body as never}:{}};};
  const follow=async(response:FetchReply,size?:number)=>{const seen:(string)[]=[];const bytes=await readBytes(response,(received,total)=>seen.push(received+'/'+total),size);expect(bytes).toHaveLength(10);return seen;};
  expect(await follow(reply({'content-length':'10'}))).toEqual(['0/10','4/10','10/10']);
  expect(await follow(reply({}))).toEqual(['0/null','4/null','10/null']);
  expect(await follow(reply({}),10)).toEqual(['0/10','4/10','10/10']);
  expect(await follow(reply({'content-length':'7','content-encoding':'gzip'}))).toEqual(['0/null','4/null','10/null']);
  expect(await follow(reply({'content-length':'7'}))).toEqual(['0/7','4/7','10/null']);
  expect(await follow(reply({'content-length':'10'},false))).toEqual([]);
 });
});

describe('the view',()=>{
 it('running: the stages, and why nothing else can be chosen',async()=>{
  const progress=await UpdateProgressRecorder.begin(home,{...start,trigger:'automatic'});
  progress.stage('download');progress.download(54*1048576,120*1048576);await progress.handOver();
  const view=UpdateProgressView.parse(await updateProgressView(home,{running:'1.0.0'}));
  expect(view).toMatchObject({running:'1.0.0',drain:null,update:{state:'running',detailed:true,trigger:'automatic',from:'1.0.0',to:'1.1.0'}});
  expect(view.blocked).toBe('1.1.0 설치가 진행 중입니다(다운로드 45% (54 / 120 MB)). 끝난 뒤에 고를 수 있습니다.');
  expect(view.update).not.toHaveProperty('pid');
 });
 it('an updater that went away is told as interrupted, not as running for ever; one that still holds the lock is running',async()=>{
  const progress=await UpdateProgressRecorder.begin(home,start);progress.stage('health');await progress.handOver();
  const later=()=>Date.now()+60_000;
  expect((await updateProgressView(home,{now:later})).update).toMatchObject({state:'interrupted',stages:expect.arrayContaining([expect.objectContaining({name:'health',state:'failed'})])});
  await file('update.lock',String(process.pid));
  expect((await updateProgressView(home,{now:later})).update).toMatchObject({state:'running'});
  await file('update.lock',String(deadPid));
  const view=await updateProgressView(home,{now:later});expect(view.update?.state).toBe('interrupted');expect(view.blocked).toBeNull();
  // Its result may be in state.json all the same (the last write of the record was lost).
  await file('state.json',{current:'1.1.0',last:{at:iso(Date.now()+5_000),from:'1.0.0',to:'1.1.0',outcome:'succeeded',error:null}});
  expect((await updateProgressView(home,{now:later})).update).toMatchObject({state:'succeeded',to:'1.1.0'});
 });
 it('an older release updates and writes no progress: running without stages, then its result; a short check is not an update',async()=>{
  await file('update.lock',String(process.pid));
  expect(await updateProgressView(home)).toMatchObject({update:null,blocked:null});
  const old=new Date(Date.now()-20_000);await utimes(join(home,'update','update.lock'),old,old);
  await file('state.json',{current:'1.0.0',last:{at:iso(Date.now()-86_400_000),from:'0.9.0',to:'1.0.0',outcome:'succeeded',error:null}});
  let view=await updateProgressView(home,{running:'1.0.0'});
  expect(view.update).toMatchObject({state:'running',detailed:false,stages:[],to:null,trigger:null,download:null});expect(view.blocked).toContain('진행 중');
  // Which version it goes to is known when the screen or the watcher started it. An older record is not taken for its progress.
  await file('check.json',{at:iso(Date.now()-21_000),applying:'1.1.0'});
  await file('progress.json',{format:1,id:'older-one',pid:deadPid,kind:'apply',trigger:'terminal',from:'0.8.0',to:'0.9.0',state:'running',stages:[],startedAt:iso(0),updatedAt:iso(0)});
  view=await updateProgressView(home);expect(view.update).toMatchObject({to:'1.1.0',trigger:'automatic',detailed:false});
  await file('operation.json',{kind:'rollback',version:'0.9.0',startedAt:iso(Date.now()-21_000)});
  expect((await updateProgressView(home)).update).toMatchObject({kind:'rollback',to:'0.9.0',trigger:'screen'});
  await rm(join(home,'update','update.lock'));await rm(join(home,'update','operation.json'));
  await file('state.json',{current:'1.1.0',last:{at:iso(Date.now()),from:'1.0.0',to:'1.1.0',outcome:'rolled_back',error:'서비스 시작 실패: '+home+'/releases/1.1.0'}});
  expect((await updateProgressView(home)).update).toMatchObject({state:'rolled_back',detailed:false,to:'1.1.0',reason:'서비스 시작 실패: <홈>/releases/1.1.0'});
 });
 it('chosen on the screen a moment ago: running before the updater wrote anything; broken files count as nothing known',async()=>{
  await file('operation.json',{kind:'apply',version:'1.1.0',startedAt:iso(Date.now()-2_000)});
  expect((await updateProgressView(home)).update).toMatchObject({state:'running',to:'1.1.0',trigger:'screen',detailed:false});
  await file('operation.json','{');await file('progress.json','{"format":7}');await file('state.json','[');await file('check.json','null');
  expect(await updateProgressView(home)).toMatchObject({update:null,drain:null,blocked:null});
 });
 it('the older generation finishing its runs: how many are left, then done; no other switch until then',async()=>{
  const now=Date.now();
  const progress=await UpdateProgressRecorder.begin(home,start,{now:()=>now-60_000});
  progress.plan('zero_downtime');progress.stage('switch');await progress.finish('succeeded',null,{draining:true});
  database([{id:'a',version:'1.0.0',state:'draining',heartbeat:now,drain:now-60_000,runs:2},{id:'b',version:'1.1.0',state:'active',heartbeat:now}]);
  let view=await updateProgressView(home,{running:'1.1.0'});
  expect(view.drain).toMatchObject({version:'1.0.0',runs:2});expect(view.blocked).toContain('작업 2개를 마무리');
  expect(view.update!.stages.at(-1)).toMatchObject({name:'drain',state:'active'});
  database([{id:'a',version:'1.0.0',state:'retired',heartbeat:now-5_000,drain:now-60_000,ended:now-5_000},{id:'b',version:'1.1.0',state:'active',heartbeat:now}]);
  view=await updateProgressView(home,{running:'1.1.0'});
  expect(view).toMatchObject({drain:null,blocked:null});expect(view.update!.stages.at(-1)).toMatchObject({name:'drain',state:'done',endedAt:iso(now-5_000)});
  // A generation whose process is gone does not hold the buttons for ever.
  database([{id:'a',version:'1.0.0',state:'draining',heartbeat:now-120_000,drain:now-200_000,runs:2}]);
  expect(await updateProgressView(home)).toMatchObject({drain:null,blocked:null});
 });
 it('a day later it is history, and answers within a second share one look',async()=>{
  const progress=await UpdateProgressRecorder.begin(home,start);await progress.finish('failed','x');
  expect((await updateProgressView(home)).update?.state).toBe('failed');
  expect((await updateProgressView(home,{now:()=>Date.now()+25*3_600_000})).update).toBeNull();
  let now=Date.now();const view=cachedProgressView(home,async()=>'1.0.0',()=>now),first=view();
  expect(view()).toBe(first);now+=1_500;expect(view()).not.toBe(first);
 });
 it('cleans what leaves: no home, no user folder, no signed URL — an API path stays',()=>{
  const text=publicUpdateText('실패: '+home+'/releases/1.1.0/x · /Users/kim/Library/Application Support/AgentOS/a.db, /home/kim/.ssh/id · https://dl.test/f.tgz?X-Sig=123 · /health/ready 503',home);
  expect(text).toBe('실패: <홈>/releases/1.1.0/x · <경로>, <경로> · https://dl.test/f.tgz · /health/ready 503');
 });
});

describe('what the menu bar says',()=>{
 const now=Date.now(),activity=(change:Partial<UpdateActivity>,stage:UpdateStageName|null='health'):UpdateActivity=>({id:'u1',kind:'apply',trigger:'automatic',from:'1.0.0',to:'1.1.0',mode:'restart',state:'running',detailed:true,
  stages:updatePlan('restart').map(name=>({name,state:name===stage?'active' as const:'pending' as const,startedAt:null,endedAt:null})),download:null,waiting:false,restarted:null,reason:null,startedAt:iso(now-60_000),finishedAt:null,...change});
 const view=(update:UpdateActivity|null,over:Partial<UpdateProgressView>={}):UpdateProgressView=>({format:1,now:iso(now),running:'1.0.0',update,drain:null,blocked:null,...over});
 const say=(value:UpdateProgressView|null|undefined,since:number|null=null,seen:string|null=null)=>indicatorOf({view:value,reconnectingSince:since},seen);
 it('nothing without an update, on a server that does not tell, and long after one',()=>{
  expect(say(undefined)).toBeNull();expect(say(null)).toBeNull();expect(say(view(null))).toBeNull();
  expect(say(view(activity({state:'failed',finishedAt:iso(now-3_600_000)})))).toBeNull();
 });
 it('a percentage for a measured download only',()=>{
  expect(say(view(activity({download:{received:45,total:100}},'download')))).toMatchObject({tone:'active',percent:45,label:'업데이트 45%'});
  expect(say(view(activity({download:{received:45,total:null}},'download')))).toMatchObject({percent:null,label:'업데이트 중'});
  expect(say(view(activity({download:{received:100,total:100}})))).toMatchObject({percent:null,name:'AgentOS 1.1.0 업데이트 · 헬스 확인'});
  expect(say(view(activity({})),now)).toMatchObject({label:'다시 연결 중'});
 });
 it('done only when the new version answers; a result until it was looked at',()=>{
  const done=activity({state:'succeeded',finishedAt:iso(now-5_000)});
  expect(unconfirmed(view(done))).toBe(true);expect(updateBusy(view(done))).toBe(true);
  expect(say(view(done))).toMatchObject({tone:'active',label:'버전 확인 중'});
  expect(say(view(activity({state:'succeeded',finishedAt:iso(now-90_000)})))).toMatchObject({tone:'warn',label:'재시작 필요'});
  expect(say(view(done,{running:'1.1.0'}))).toMatchObject({tone:'good',label:'1.1.0 적용됨',name:'AgentOS 1.0.0 → 1.1.0 업데이트했습니다'});
  expect(say(view(done,{running:'1.1.0'}),null,'u1')).toBeNull();
  expect(say(view(done,{running:'1.1.0',drain:{version:'1.0.0',runs:3,since:null}}))).toMatchObject({tone:'active',label:'이전 작업 3'});
  expect(say(view(activity({state:'rolled_back',finishedAt:iso(now)})))).toMatchObject({tone:'bad'});
  expect(say(view(activity({state:'deferred',finishedAt:iso(now)})))).toMatchObject({tone:'warn'});
 });
});

describe('the reload for another version',()=>{
 const deps=(store=new Map<string,string>())=>{const d:ChunkRecoveryDeps&{reloads:number;store:Map<string,string>;t:number}={reloads:0,store,t:5_000_000,currentAsset:()=>null,fetchIndex:async()=>'',storage:{getItem:key=>store.get(key)??null,setItem:(key,value)=>{store.set(key,value);}},now:()=>d.t,reload:()=>{d.reloads++;}};return d;};
 beforeEach(()=>resetVersionReload());
 it('once per version, also after the page was loaded again; asks from then on',()=>{
  const d=deps();let asked=0;const ask=()=>{asked++;};
  expect(reloadForVersion('1.1.0',d,()=>false,ask)).toBe('reloading');expect(reloadForVersion('1.1.0',d,()=>false,ask)).toBe('guarded');
  expect(d.reloads).toBe(1);expect(d.store.get(versionReloadKey)).toContain('1.1.0');
  resetVersionReload();expect(reloadForVersion('1.1.0',d,()=>false,ask)).toBe('guarded');expect([d.reloads,asked]).toEqual([1,1]);
  resetVersionReload();d.t+=3_600_000;expect(reloadForVersion('1.1.0',d,()=>false,ask)).toBe('reloading');
 });
 it('asks instead while something typed is not sent',()=>{
  const d=deps();let asked=0;
  expect(reloadForVersion('1.1.0',d,()=>true,()=>{asked++;})).toBe('typing');expect([d.reloads,asked]).toEqual([0,1]);
 });
});

it('the record is one small JSON file beside the other update files',async()=>{
 const progress=await UpdateProgressRecorder.begin(home,start);await progress.finish('succeeded');
 expect(JSON.parse(await readFile(join(home,'update','progress.json'),'utf8'))).toMatchObject({format:1,state:'succeeded',pid:process.pid});
});
