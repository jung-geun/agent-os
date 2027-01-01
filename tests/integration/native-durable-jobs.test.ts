import {commandHostPressure,localRunnerScan} from '../../apps/control/src/exec-admission.ts';
import {spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {access,cp,mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {appendEvent,Database} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeMemory} from '../../apps/control/src/native-memory.ts';
import {DurableJobs,jobLimits,type DurableHost,type JobRow} from '../../apps/control/src/native-durable-jobs.ts';
import {jobRunnerAvailable,processLookup,runnerAlive,stopRunner} from '../../apps/control/src/native-job-process.ts';
import {DetachedJobs} from '../../apps/control/src/native-detached-jobs.ts';
import {createServer} from 'node:http';
import {fakeHosts} from './durable-jobs-hosts.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';

// Background jobs that outlive Control (native-durable-jobs.ts): a restart, an update, a crash or a reboot of the computer.
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const exists=(path:string)=>access(path).then(()=>true,()=>false);
const until=async<T>(check:()=>Promise<T|undefined|false>|T|undefined|false,what:string,ms=30_000):Promise<T>=>{
 for(const end=Date.now()+ms;Date.now()<end;await sleep(50)){const value=await check();if(value)return value;}
 throw new Error('timed out waiting for '+what);
};
const timing={sweepMs:200,pollMs:100,startingMs:500};
const rustRunner=resolve(process.env.AGENTOS_TEST_JOB_BINARY??'.build/job-runner/job-runner');

describe('durable background jobs',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[],children:ChildProcess[]=[],groups:number[]=[];
 // Durability tests exercise actual runners, groups, slots and probe locks. Host load belongs to unrelated shared CI jobs.
 beforeEach(async()=>{vi.spyOn(commandHostPressure,'read').mockResolvedValue(false);vi.spyOn(localRunnerScan,'read').mockResolvedValue(''); // other checkouts test on the same computer
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60_000);
 afterEach(async()=>{
  for(const child of children.splice(0))child.kill('SIGKILL');
  for(const service of services.splice(0))await service.close();
  for(const row of await rows())if(typeof row.spec.pid==='number')groups.push(row.spec.pid);
  for(const pid of groups.splice(0))try{process.kill(-pid,'SIGKILL');}catch{}
  await f?.close();vi.restoreAllMocks();
 },60_000);

 const rows=async():Promise<JobRow[]>=>(await f.db.sql`SELECT * FROM native_background_jobs ORDER BY started_at`).map(row=>({id:String(row.id),jobId:String(row.job_id),state:String(row.state),result:row.result===null?null:String(row.result),args:JSON.parse(String(row.args)),spec:JSON.parse(String(row.spec)),history:JSON.parse(String(row.history)),reruns:Number(row.reruns),recovered:Number(row.recovered)===1,owner:row.owner===null?null:String(row.owner),deliveredAt:row.delivered_at===null?null:String(row.delivered_at),label:String(row.label)} as unknown as JobRow));
 const only=async()=>{const all=await rows();expect(all).toHaveLength(1);return all[0]!;};
 const text=(name:string)=>readFile(join(workspace,name),'utf8').catch(()=>'');
 const lines=async(name:string)=>(await text(name)).split('\n').filter(Boolean).length;
 const json=(value:unknown)=>typeof value==='string'?value:JSON.stringify(value);
 /** Every message about the job that reached the conversation: a run of its own, or a note put into a working run. */
 const notices=async(sessionId:string,jobId:string)=>[
  ...(await f.db.sql`SELECT prompt FROM native_runs WHERE session_id=${sessionId} AND role='main'`).map(row=>String(row.prompt)),
  ...(await f.db.sql`SELECT payload FROM native_events WHERE session_id=${sessionId} AND type='run.steered'`).map(row=>json(row.payload)),
 ].filter(value=>value.includes(jobId)&&value.includes('백그라운드'));
 const events=async(service:NativeAgentService,sessionId:string)=>(await service.detail(sessionId)).events.filter(event=>event.type==='run.job').map(event=>event.payload);
 /** A Control after the one that is gone: its model answers every message at once. */
 async function control(model=scriptedModel((request):Turn=>({text:'seen '+(userTexts(request).at(-1)??'').slice(0,80)})),memory?:NativeMemory,options:Partial<ConstructorParameters<typeof NativeAgentService>[1]>={}){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,projectWakeMs:60,durableJobs:timing,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},...memory?{memory}:{},...options});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 /** The command as a script of the work folder: loops, groups and $(…) cannot be read by the shell check, which would ask on a card first (delete-guard). */
 async function scripted(body:string){
  const name='job-'+randomUUID().slice(0,8)+'.sh';
  await writeFile(join(workspace,name),'#!/bin/sh\n'+body+'\n',{mode:0o755});
  return './'+name;
 }
 /** A Control in a process of its own (durable-jobs-child.ts), once it said `ready`. */
 async function separate(mode:'exec'|'wait'|'recover',command='',extra?:Record<string,unknown>,env=process.env){
  const child=spawn(process.execPath,['--import','tsx',join(import.meta.dirname,'durable-jobs-child.ts'),f.config.databasePath,f.config.privateDir,f.config.home,workspace,mode,command,...extra?[JSON.stringify(extra)]:[]],{env,stdio:['ignore','pipe','pipe']});
  children.push(child);
  let out='',errors='';child.stdout!.on('data',data=>{out+=data;});child.stderr!.on('data',data=>{errors+=data;});
  const ready=mode==='recover'?'"recovering"':'"working"';
  await until(()=>{if(child.exitCode!==null)throw new Error('child ended: '+errors);return out.includes(ready);},'the separate Control',60_000);
  const sessionId=mode==='recover'?'':(JSON.parse(out.split('\n')[0]!) as {sessionId:string}).sessionId;
  return {child,sessionId,kill:async()=>{const gone=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await gone;}};
 }
 /** What a reboot does to the job: its whole process group is gone. */
 async function reboot(){
  const row=await only(),pid=row.spec.pid!;
  process.kill(-pid,'SIGKILL');
  await until(()=>{try{process.kill(-pid,0);return false;}catch{return true;}},'the process group to end');
 }
 const jobFolder=()=>join(f.config.privateDir,'native-jobs');
 /** The first job's saved output, once it holds `marker`. */
 const savedBy=(marker:string)=>until(async()=>{const row=(await rows())[0];const saved=row?await readFile(join(row.spec.dir!,'output.txt'),'utf8').catch(()=>''):'';return saved.includes(marker)?saved:undefined;},'the saved output');

 it('jobs wait does not hold a heavy slot: a short foreground command bypasses pressure and a waiting job starts on relief',async()=>{
  const {localCommands}=await import('../../apps/control/src/exec-observation.ts');
  const queued=await scripted('echo once >> queued.log; echo finished-on-relief');
  let pressure=true,waiting=false,read='';const sensor=vi.mocked(commandHostPressure.read).mockImplementation(async()=>pressure);
  try{
   const model=scriptedModel((request):Turn=>{
    const results=toolResults(request),short=userTexts(request).some(text=>text.includes('short conversation'));
    if(short)return results.length?{text:'ready'}:{tools:[{name:'exec',args:{command:'echo quick >> short.log'}}]};
    if(!results.length)return {tools:[{name:'exec',args:{command:queued,background:true,timeoutMs:1000}}]};
    const id=/j-[a-z0-9]+/.exec(results[0]!.text)?.[0];
    if(id&&!results.some(r=>r.name==='jobs')){waiting=true;return {tools:[{name:'jobs',args:{action:'wait',id}}]};}
    read=results.at(-1)?.text??'';return {text:'done'};
   });
   const service=await control(model),first=await service.createSession({});
   const accepted=await service.submit(first.id,{message:'queued conversation',idempotencyKey:randomUUID()});
   await until(async()=>waiting&&(await localCommands()).commands.some(c=>c.sessionId===first.id&&c.state.includes('pressure')),'agent waiting, with visible pressure');
   const second=await service.createSession({});await service.submit(second.id,{message:'short conversation',idempotencyKey:randomUUID()});
   await until(()=>lines('short.log'),'short command while blocked');expect(await lines('queued.log')).toBe(0);
   pressure=false;await service.completion(accepted.runId,AbortSignal.timeout(15000));expect(read).toContain('finished-on-relief');expect(await lines('queued.log')).toBe(1);
  }finally{sensor.mockRestore();}
 },60000);

 it('SIGKILL while waiting: restores only unstarted work, does not spend the timeout or opt into retries',async()=>{
  const {default:lockfile}=await import('proper-lockfile');
  const unlock=await lockfile.lock(f.config.privateDir,{lockfilePath:join(f.config.privateDir,'.heavy-command-probe.lock')});
  let sessionId:string;
  try{
   const first=await separate('exec',await scripted('echo started >> once.log'),{timeoutMs:3000});sessionId=first.sessionId;
   await until(async()=>(await rows())[0]?.spec.queued,'the durable admission marker');
   await first.kill();const service=await control();await service.recoverJobs();
   await until(async()=>(await only()).recovered,'the successor to claim the waiting job');
   // Longer than the command's own limit, which must also cover the start of a container on a busy computer.
   await sleep(3300);expect(await lines('once.log')).toBe(0);expect((await only()).spec.pid).toBeUndefined();
  }finally{await unlock();}
  await until(async()=>(await only()).state==='succeeded','first execution after the probe is freed');
  const row=await only();expect(row).toMatchObject({reruns:0,history:[],recovered:true});expect(row.spec.queued).toBeUndefined();
  await until(async()=>(await notices(sessionId,row.jobId)).length,'the result');expect(await lines('once.log')).toBe(1);
 },90_000);

 it.skipIf(!jobRunnerAvailable(rustRunner)).each(['node','rust'])('adopts a %s job from a different runner generation',async(kind)=>{
  const from=kind==='node'?'node':rustRunner,to=kind==='node'?rustRunner:'node';
  const first=await separate('exec',await scripted('echo once >> mixed.log; while [ ! -f continue ]; do sleep 0.05; done; echo mixed-handoff'),undefined,{...process.env,AGENTOS_TEST_JOB_RUNNER:from});
  await until(()=>lines('mixed.log'),'the predecessor command');
  const before=await only();
  // `separate` executes the same Control-side protocol in both modes; only its launcher changes.
  await first.kill();
  expect(await runnerAlive(before.spec.pid!,before.spec.token!)).toBe(true);
  vi.stubEnv('AGENTOS_TEST_JOB_RUNNER',to);
  try{
   const successor=await control();await successor.recoverJobs();
   await until(async()=>{const row=await only();return row.recovered&&row.state==='running';},'the successor lease');
   await writeFile(join(workspace,'continue'),'');
   await until(async()=>(await notices(first.sessionId,before.jobId)).length,'the mixed-runner notice');
   const row=await only();expect(row).toMatchObject({state:'succeeded',reruns:0,spec:{pid:before.spec.pid}});
   expect(row.result).toContain('mixed-handoff');expect(await lines('mixed.log')).toBe(1);
  }finally{vi.unstubAllEnvs();}
 },60_000);

 it('SIGKILL of Control: a command that survived is watched again and its result is delivered once, without running it twice',async()=>{
  const first=await separate('exec',await scripted('echo ran >> ran.log; for i in 1 2 3 4 5 6; do echo tick $i; sleep 0.5; done; echo the-end-marker'));
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const before=await only();
  expect(before).toMatchObject({state:'running'});
  expect(alive(before.spec.pid!)).toBe(true);
  const service=await control();
  await service.recoverJobs();
  await until(async()=>(await notices(first.sessionId,before.jobId)).length,'the notice');
  const row=await only();
  expect(row).toMatchObject({state:'succeeded',recovered:true,reruns:0});
  expect(row.result).toContain('the-end-marker');
  expect(row.result).toContain('tick 1');
  expect(row.result).toContain('exit code 0; recovered after a restart');
  expect(await lines('ran.log')).toBe(1);
  expect((await events(service,first.sessionId)).at(-1)).toMatchObject({state:'succeeded',recovered:true,jobId:before.jobId});
  await until(async()=>(await only()).deliveredAt,'the delivery mark');
  // Another restart says nothing more.
  await service.close();
  const again=await control();await again.recoverJobs();
  await sleep(1500);
  expect(await notices(first.sessionId,before.jobId)).toHaveLength(1);
  expect(await readdir(jobFolder()).catch(()=>[])).toEqual([]);
 },90_000);

 it('a command that ended while no Control ran is delivered from what its runner recorded',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 1; echo finished-alone; exit 3');
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const pid=(await only()).spec.pid!;
  await until(()=>!alive(pid),'the runner to end');
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  await until(async()=>(await notices(first.sessionId,jobId)).length,'the notice');
  expect(await only()).toMatchObject({state:'failed',recovered:true});
  expect((await only()).result).toContain('finished-alone');
  expect((await only()).result).toContain('exit code 3');
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('reboot: a command whose process is gone is reported as interrupted once, with the output kept, and is not run again',async()=>{
  const first=await separate('exec','echo ran >> ran.log; echo half-way-there; sleep 40');
  await until(async()=>{const row=(await rows())[0];return !!row&&(await readFile(join(row.spec.dir!,'output.txt'),'utf8').catch(()=>'')).includes('half-way-there');},'the saved output');
  await first.kill();await reboot();
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  const [notice]=await until(async()=>{const all=await notices(first.sessionId,jobId);return all.length?all:undefined;},'the notice');
  expect(notice).toContain('중단');
  expect(notice).toContain('half-way-there');
  const row=await only();
  expect(row).toMatchObject({state:'interrupted',reruns:0});
  expect(row.result).toContain('half-way-there');
  expect((await events(service,first.sessionId)).at(-1)).toMatchObject({state:'failed',interrupted:true,recovered:true});
  await service.close();
  const again=await control();await again.recoverJobs();
  await sleep(1500);
  expect(await notices(first.sessionId,jobId)).toHaveLength(1);
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('tarsus-test: does not replay lost state-changing commands even if marked onRestart',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 40',{onRestart:'rerun'});
  await until(()=>lines('ran.log'),'the command');
  await first.kill();await reboot();
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  await until(async()=>(await notices(first.sessionId,jobId)).length,'the notice');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('tarsus-test: a lost read-only job shares the existing durable retry budget',async()=>{
  const run=vi.fn(async()=>({content:[{type:'text' as const,text:'read-only'}],details:null}));
  const jobs=new DurableJobs(bare({prepare:async()=>run}),{sweepMs:3_600_000});
  const spec={exact:true,role:'main',parentId:null,root:workspace};
  await put('r:allowed',{onRestart:'rerun',requester:'{"kind":"owner"}',spec});
  await put('r:exhausted',{onRestart:'rerun',requester:'{"kind":"owner"}',spec});
  await f.db.sql`UPDATE native_background_jobs SET reruns=${jobLimits.reruns} WHERE id='r:exhausted'`;
  try{
   await jobs.recover();
   await until(async()=>await column('r:allowed','state')==='succeeded','the recheck');
   expect(run).toHaveBeenCalledTimes(1);
   expect(await column('r:allowed','reruns')).toBe(1);
   expect(await column('r:exhausted','state')).toBe('interrupted');
   expect(await column('r:exhausted','reruns')).toBe(jobLimits.reruns);
  }finally{await jobs.close();}
 },60_000);

 it('tarsus-test: a lost read-only command cannot bypass the current permission mode',async()=>{
  await put('r:manual',{onRestart:'rerun',requester:'{"kind":"owner"}',spec:{exact:true,role:'main',parentId:null,root:workspace}});
  const [row]=await f.db.sql`SELECT session_id FROM native_background_jobs WHERE id='r:manual'`;
  const service=await control(),sessionId=String(row!.session_id);
  await service.setSessionPermissionMode(sessionId,{mode:'manual'});await service.recoverJobs();
  const jobId=(await only()).jobId;
  const [notice]=await until(async()=>{const all=await notices(sessionId,jobId);return all.length?all:undefined;},'the notice');
  expect(notice).toContain('권한 모드');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
 },90_000);

 it('a reused pid is neither adopted nor signalled',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 40');
  await until(()=>lines('ran.log'),'the command');
  await first.kill();await reboot();
  const other=spawn('sleep',['40'],{detached:true,stdio:'ignore'});children.push(other);
  const row=await only();
  await f.db.sql`UPDATE native_background_jobs SET spec=${JSON.stringify({...row.spec,pid:other.pid})} WHERE id=${row.id}`;
  expect(await runnerAlive(other.pid!,row.spec.token!)).toBe(false);
  expect(await stopRunner(other.pid!,row.spec.token!)).toBe(false);
  const service=await control();await service.recoverJobs();
  await until(async()=>(await notices(first.sessionId,row.jobId)).length,'the notice');
  expect(await only()).toMatchObject({state:'interrupted'});
  // Stopping the conversation's work must leave the stranger alone too.
  await service.cancelWorkers(first.sessionId);
  await sleep(300);
  expect(alive(other.pid!)).toBe(true);
 },90_000);

 it('two Controls at once: one takes the job, and the conversation hears of it once',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 3; echo only-once');
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const one=await control(),two=await control();
  await Promise.all([one.recoverJobs(),two.recoverJobs()]);
  const jobId=(await only()).jobId;
  await until(async()=>(await notices(first.sessionId,jobId)).length,'the notice');
  await sleep(1500);
  expect(await notices(first.sessionId,jobId)).toHaveLength(1);
  const taken=(await f.db.sql`SELECT payload FROM native_events WHERE session_id=${first.sessionId} AND type='run.job'`).map(row=>json(row.payload)).filter(payload=>payload.includes('"recovered":true'));
  // One line when it was taken over, one when it ended.
  expect(taken).toHaveLength(2);
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('a job is held through its lease: only one of two owners takes it, and not while the other lives',async()=>{
  const host={db:f.db,dir:join(f.config.privateDir,'native-jobs'),active:()=>true,onError:(error:unknown)=>{throw error;}} as unknown as DurableHost;
  const a=new DurableJobs(host,{leaseMs:60_000}),b=new DurableJobs(host,{leaseMs:60_000});
  const session=(await(await control()).createSession({})).id;
  await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,state,owner,lease_until,started_at) VALUES('r:j-1','j-1',${randomUUID()},${session},${session},'exec','c','l','{}','running','999999:dead','2000-01-01T00:00:00.000Z',${new Date().toISOString()})`;
  const row={id:'r:j-1',owner:'999999:dead',leaseUntil:'2000-01-01T00:00:00.000Z'};
  const taken=await Promise.all([a.take(row),b.take(row)]);
  expect(taken.filter(Boolean)).toHaveLength(1);
  // What each would now read: held by a living owner with a valid lease, so a pass leaves it.
  const [now]=await f.db.sql`SELECT owner,lease_until FROM native_background_jobs WHERE id='r:j-1'`;
  expect(String(now!.owner)).toBe(taken[0]?a.instance:b.instance);
  expect(Date.parse(String(now!.lease_until))).toBeGreaterThan(Date.now());
  await a.close();await b.close();
 },60_000);

 /** A service whose model starts `command` in the background; `working`: its run is still working when the restart comes. */
 async function running(command:string,working:boolean,args:Record<string,unknown>={}){
  let calls=0;
  const model=scriptedModel((_request):Turn=>{
   const call=calls++;
   if(call===0)return {tools:[{name:'exec',args:{command,background:true,...args}}]};
   return working&&call===1?{hold:new Promise<void>(()=>undefined),text:'x'}:{text:'started'};
  });
  const service=await control(model),session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'go',idempotencyKey:randomUUID()});
  await until(()=>lines('ran.log'),'the command');
  if(working)await until(()=>calls>=2,'the held request');
  else await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  return {service,sessionId:session.id};
 }
 const slow='echo ran >> ran.log; sleep 3; echo after-the-restart';

 for(const [name,kind,working] of [['agentos restart with the run working','restart',true],['agentos restart with the job detached','restart',false],['a generation handover (update) with the run working','release',true],['an update with the job detached','release',false]] as const){
  it(name+': the command goes on and its result is delivered once',async()=>{
   const {service,sessionId}=await running(slow,working);
   const pid=await until(async()=>(await only()).spec.pid,'its process');
   await service.drainForRestart({upgradeId:randomUUID(),kind},{graceMs:300,settleMs:5000});
   expect(alive(pid)).toBe(true);
   expect(await only()).toMatchObject({state:'running',owner:null});
   await service.close();
   const next=await control();
   await next.resumeAfterRestart('restart');
   const jobId=(await only()).jobId;
   await until(async()=>(await only()).deliveredAt,'the delivery');
   await sleep(1500);
   expect(await notices(sessionId,jobId)).toHaveLength(1);
   expect(await only()).toMatchObject({state:'succeeded',recovered:true});
   expect((await only()).result).toContain('after-the-restart');
   expect(await lines('ran.log')).toBe(1);
  },90_000);
 }

 it('Control closing (SIGTERM) leaves a background command running for the next one',async()=>{
  const {service,sessionId}=await running(slow,true);
  const pid=await until(async()=>(await only()).spec.pid,'its process');
  await service.close();
  expect(alive(pid)).toBe(true);
  const next=await control();await next.recoverJobs();
  const jobId=(await only()).jobId;
  await until(async()=>(await notices(sessionId,jobId)).length,'the notice');
  expect(await only()).toMatchObject({state:'succeeded'});
 },90_000);

 it('a restart with --no-resume and a stop by the owner end the command',async()=>{
  const {service}=await running('echo ran >> ran.log; sleep 40',false);
  const pid=await until(async()=>(await only()).spec.pid,'its process');
  await service.drainForRestart({upgradeId:randomUUID(),kind:'restart'},{graceMs:300,settleMs:5000,resume:false});
  await until(()=>!alive(pid),'the command to stop');
  expect(await only()).toMatchObject({state:'cancelled'});
 },90_000);

 it('the owner stopping a conversation ends a job taken over after a restart',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 40');
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const pid=(await only()).spec.pid!;
  const service=await control();await service.recoverJobs();
  await until(async()=>(await only()).recovered,'the takeover');
  const {localCommands}=await import('../../apps/control/src/exec-observation.ts');
  await until(async()=>(await localCommands()).commands.find(c=>c.sessionId===first.sessionId&&c.jobId&&Number(c.rssBytes)>0),'verified recovered group metrics');
  await service.cancelWorkers(first.sessionId);
  await until(()=>!alive(pid),'the command to stop');
  await until(async()=>!(await localCommands()).commands.some(c=>c.sessionId===first.sessionId),'the observed command to clear');
  expect(await only()).toMatchObject({state:'cancelled'});
  expect(await notices(first.sessionId,(await only()).jobId)).toHaveLength(0);
 },90_000);

 // Secret names and values are put together here, so no secret-shaped literal is in this file.
 const secretName=['PASS','WORD'].join(''),fakeValue=['fake','value','for','this','test','7788'].join('-');
 const record=async()=>JSON.stringify(await f.db.sql`SELECT args,spec,label,result FROM native_background_jobs`);

 it('a value written in the command is kept out of the record and the saved output',async()=>{
  const {service}=await running('echo ran >> ran.log; export '+secretName+'='+fakeValue+'; echo "shown $'+secretName+' end"; sleep 3',false);
  const saved=await savedBy('shown ');
  expect(saved).not.toContain(fakeValue);
  await until(async()=>(await only()).state==='succeeded','the end');
  expect(await record()).not.toContain(fakeValue);
  await service.close();
 },90_000);

 it('a secret the model only knows by its placeholder is kept out of the record and the saved output',async()=>{
  let calls=0;
  const model=scriptedModel((request):Turn=>{
   if(calls++)return {text:'started'};
   const placeholder=/[^ =]{1,3}secret:[a-z0-9-]+:[0-9]+[^ ]/.exec(userTexts(request).join(' '))?.[0];
   return {tools:[{name:'exec',args:{command:'echo ran >> ran.log; echo "got '+placeholder+' end"; sleep 3',background:true}}]};
  });
  const service=await control(model),session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'use this: '+secretName+'='+fakeValue,idempotencyKey:randomUUID()});
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  const saved=await savedBy('got ');
  expect(saved).toContain('secret:');
  expect(saved).not.toContain(fakeValue);
  await until(async()=>(await only()).state==='succeeded','the end');
  expect((await only()).result).not.toContain(fakeValue);
  expect(await record()).not.toContain(fakeValue);
 },90_000);

 it('runs a read-only tool again after a restart and delivers it once',async()=>{
  let hang=true;
  const memory:NativeMemory={status:()=>({state:'ready',detail:'test'}),remember:async()=>({}),record:async()=>undefined,
   search:async()=>{if(hang)await new Promise(()=>undefined);return [{title:'found-after-restart',content:'body',kind:'knowledge',date:null}];}};
  let calls=0;
  const model=scriptedModel(():Turn=>{const call=calls++;return call===0?{tools:[{name:'memory_search',args:{query:'deploy notes',background:true}}]}:{hold:new Promise<void>(()=>undefined),text:'x'};});
  const service=await control(model,memory),session=await service.createSession({});
  await service.submit(session.id,{message:'go',idempotencyKey:randomUUID()});
  await until(()=>calls>=2,'the held request');
  await service.drainForRestart({upgradeId:randomUUID(),kind:'restart'},{graceMs:300,settleMs:5000});
  await service.close();
  hang=false;
  const next=await control(undefined,memory);
  await next.resumeAfterRestart('restart');
  const jobId=(await only()).jobId;
  await until(async()=>(await only()).deliveredAt,'the delivery');
  await sleep(1000);
  expect(await notices(session.id,jobId)).toHaveLength(1);
  expect(await only()).toMatchObject({state:'succeeded',reruns:1});
  expect((await only()).result).toContain('found-after-restart');
 },90_000);

 it('waits again for the sub-agent a background wait_agent was waiting for',async()=>{
  const first=await separate('wait');
  await until(async()=>(await rows()).length,'the recorded wait');
  await first.kill();
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  await until(async()=>(await only()).deliveredAt,'the delivery');
  await sleep(1000);
  expect(await notices(first.sessionId,jobId)).toHaveLength(1);
  expect(await only()).toMatchObject({state:'succeeded',reruns:1});
  expect((await only()).result).toContain('interrupted');
 },90_000);

 it('a long output: the notice keeps its last lines',async()=>{
  const first=await separate('exec',await scripted('echo ran >> ran.log; for i in $(seq 1 600); do echo filler line number $i; done; echo LAST-LINE-BEFORE-REBOOT; sleep 40'));
  await savedBy('LAST-LINE-BEFORE-REBOOT');
  await first.kill();await reboot();
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  const [notice]=await until(async()=>{const all=await notices(first.sessionId,jobId);return all.length?all:undefined;},'the notice');
  expect(notice).toContain('중단');
  expect(notice).toContain('LAST-LINE-BEFORE-REBOOT');
 },90_000);

 it('after a restart the woken run lists the job as recovered and reads its result with jobs wait',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 2; echo read-me-with-jobs');
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const jobId=(await only()).jobId,read:string[]=[];
  const service=await control(scriptedModel((request):Turn=>{
   if(!(userTexts(request).at(-1)??'').includes(jobId))return {text:'idle'};
   const results=toolResults(request).filter(result=>result.name==='jobs');
   if(!results.length)return {tools:[{name:'jobs',args:{action:'list'}},{name:'jobs',args:{action:'wait',id:jobId}}]};
   read.push(...results.map(result=>result.text));
   return {text:'done'};
  }));
  await service.recoverJobs();
  await until(()=>read.length,'the jobs calls');
  expect(read[0]).toContain('[recovered after restart]');
  expect(read[1]).toContain('read-me-with-jobs');
 },90_000);

 it('a surviving command of a manager is not stopped while the channel lists are not loaded yet',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 3; echo survived-the-check');
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  await f.db.sql`UPDATE native_background_jobs SET requester=${JSON.stringify({kind:'discord',userId:'123456789012',manager:true})}`;
  const service=await control();
  service.chatRoster=()=>({isAllowed:()=>false,isManager:()=>false});
  await service.recoverJobs();
  await until(async()=>(await only()).state!=='running','the end');
  expect(await only()).toMatchObject({state:'succeeded'});
  expect((await only()).result).toContain('survived-the-check');
 },90_000);

 it('stopping detached work from another Control leaves the job of a run that still works alone',async()=>{
  const other=await control();
  const {sessionId}=await running('echo ran >> ran.log; sleep 40',true);
  const pid=await until(async()=>(await only()).spec.pid,'its process');
  await other.cancelWorkers(sessionId,true);
  await sleep(500);
  expect(alive(pid)).toBe(true);
  expect(await only()).toMatchObject({state:'running'});
 },90_000);

 it('a Control that no longer owns a job leaves its recorded result for the new owner',async()=>{
  await running('echo ran >> ran.log; sleep 2; echo for-the-new-owner',true);
  const pid=await until(async()=>(await only()).spec.pid,'its process');
  // Taken over (a Mac that slept past the lease during a handover).
  await f.db.sql`UPDATE native_background_jobs SET owner=${process.ppid+':other'},lease_until=${new Date(Date.now()+600_000).toISOString()}`;
  await until(()=>!alive(pid),'the command to end');
  await sleep(1000);
  const dir=(await only()).spec.dir!;
  expect(await readFile(join(dir,'output.txt'),'utf8')).toContain('for-the-new-owner');
  expect(await exists(join(dir,'exit.json'))).toBe(true);
  expect(await only()).toMatchObject({state:'running'});
 },90_000);

 it('a command that needed a confirmation card is not run again on that old approval',async()=>{
  let calls=0;
  const model=scriptedModel(():Turn=>calls++?{text:'started'}:{tools:[{name:'exec',args:{command:'echo ran >> ran.log; sleep 40',background:true,onRestart:'rerun'}}]});
  const service=await control(model),session=await service.createSession({});
  await service.setSessionPermissionMode(session.id,{mode:'manual'});
  const accepted=await service.submit(session.id,{message:'go',idempotencyKey:randomUUID()});
  const card=await until(async()=>(await service.detail(session.id)).events.find(event=>event.type==='run.question'&&event.payload.state==='asked'),'the card');
  await service.submit(session.id,{message:'질문: '+(card.payload.ask as {question:string}).question+'\n답변: 한 번 허용',idempotencyKey:randomUUID()});
  await until(()=>lines('ran.log'),'the command');
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  await service.drainForRestart({upgradeId:randomUUID(),kind:'restart'},{graceMs:300,settleMs:5000});
  await reboot();await service.close();
  const next=await control();
  await next.setSessionPermissionMode(session.id,{mode:'full',duration:'8h'});
  await next.resumeAfterRestart('restart');
  await until(async()=>(await only()).deliveredAt,'the delivery');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect((await only()).result).toContain('확인 카드');
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 /** A background exec (onRestart "rerun") whose command holds a placeholder for `fakeValue`, lost to a reboot during a restart. */
 async function lostWithSecret(){
  let calls=0;
  const once=await scripted('if [ $(grep -c ran ran.log) = 1 ]; then sleep 40; fi');
  const model=scriptedModel((request):Turn=>{
   if(calls++)return {text:'started'};
   const placeholder=/[^ =]{1,3}secret:[a-z0-9-]+:[0-9]+[^ ]/.exec(userTexts(request).join(' '))?.[0];
   return {tools:[{name:'exec',args:{command:'echo ran >> ran.log; printf %s "'+placeholder+'" | wc -c; '+once,background:true,onRestart:'rerun'}}]};
  });
  const service=await control(model),session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'use this: '+secretName+'='+fakeValue,idempotencyKey:randomUUID()});
  await until(()=>lines('ran.log'),'the command');
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  await service.drainForRestart({upgradeId:randomUUID(),kind:'restart'},{graceMs:300,settleMs:5000});
  await reboot();await service.close();
 }
 const audits=async()=>(await f.db.sql`SELECT payload FROM events WHERE type='native_agent.exec' ORDER BY seq`).map(row=>json(row.payload));

 it('tarsus-test: refuses a state-changing replay, keeps its secret out of the job record and adds no audit line',async()=>{
  await lostWithSecret();
  const before=await audits();
  const next=await control();await next.resumeAfterRestart('restart');
  await until(async()=>(await only()).deliveredAt,'the delivery');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect(await lines('ran.log')).toBe(1);
  expect(await record()).not.toContain(fakeValue);
  // Recovery adds no audit line at all. The first run's own line is written by exec itself, before any recovery.
  expect(await audits()).toEqual(before);
 },90_000);

 it('does not run a command with a hidden value again once the values cannot be put back',async()=>{
  await lostWithSecret();
  await f.store.set('native-llm-redaction.json',JSON.stringify({enabled:false}));
  const next=await control();await next.resumeAfterRestart('restart');
  await until(async()=>(await only()).deliveredAt,'the delivery');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('a re-run of wait_agent that is cancelled lets the sub-agent report by itself again',async()=>{
  const service=await control(scriptedModel(():Turn=>({hold:new Promise<void>(()=>undefined),text:'x'})));
  const busy=await service.createSession({}),session=await service.createSession({});
  const awaited=await service.submit(busy.id,{message:'stay busy',idempotencyKey:randomUUID()});
  await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,requester,spec,state,started_at) VALUES('r:j-9','j-9',${awaited.runId},${session.id},${session.id},'wait_agent','c','wait',${JSON.stringify({runId:awaited.runId})},${JSON.stringify({kind:'owner'})},${JSON.stringify({exact:true,role:'main',parentId:null})},'running',${new Date().toISOString()})`;
  await service.recoverJobs();
  const internal=service as unknown as {jobWaits:Set<string>;detachedJobs:{open():{job:unknown}[];cancel(job:unknown):boolean}};
  await until(()=>internal.jobWaits.has(awaited.runId),'the wait');
  internal.detachedJobs.cancel(internal.detachedJobs.open()[0]!.job);
  await until(()=>!internal.jobWaits.has(awaited.runId),'the sub-agent to be let go',5000);
 },90_000);

 it('a run that finishes during the drain was told of its finished job: nothing is announced again',async()=>{
  let calls=0,release=()=>{};
  const held=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(():Turn=>{
   const call=calls++;
   if(call===0)return {tools:[{name:'exec',args:{command:'echo ran >> ran.log; echo quick',background:true}}]};
   // Not before the job has ended: how long it waits for admission depends on the commands before it.
   if(call===1)return {hold:until(async()=>(await rows())[0]?.state==='succeeded','the job to end').then(()=>undefined),tools:[{name:'exec',args:{command:'sleep 1'}}]};
   return {hold:held,text:'all done'};
  });
  const service=await control(model),session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'go',idempotencyKey:randomUUID()});
  await until(()=>calls>=3,'the last request');
  const drained=service.drainForRestart({upgradeId:randomUUID(),kind:'release'},{graceMs:20_000,settleMs:5000});
  await sleep(200);release();
  await drained;
  expect((await service.completion(accepted.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  await service.close();
  const next=await control();await next.resumeAfterRestart('restart');
  await sleep(1500);
  expect((await only()).deliveredAt).toBeTruthy();
  expect(await notices(session.id,(await only()).jobId)).toHaveLength(0);
 },90_000);

 it('a result sent just before Control died is not sent again',async()=>{
  const service=await control(),session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'hello',idempotencyKey:'project-workers:already-sent'});
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,requester,spec,state,result,delivery_key,started_at) VALUES('r:j-8','j-8',${accepted.runId},${session.id},${session.id},'exec','c','sent already','{}',${JSON.stringify({kind:'owner'})},${JSON.stringify({exact:true,role:'main',parentId:null})},'succeeded','out','project-workers:already-sent',${new Date().toISOString()})`;
  await service.recoverJobs();
  await until(async()=>(await only()).deliveredAt,'the delivery mark');
  await sleep(500);
  expect(await notices(session.id,'j-8')).toHaveLength(0);
 },60_000);

 it('after the computer slept, a Control lets the owner renew its lease before taking a job over',async()=>{
  const host={db:f.db,dir:join(f.config.privateDir,'native-jobs'),active:()=>true,conversationOpen:async()=>false,onError:(error:unknown)=>{throw error;}} as unknown as DurableHost;
  const other=new DurableJobs(host,{sweepMs:3_600_000});
  const session=(await(await control()).createSession({})).id;
  await other.recover();
  const real=Date.now.bind(Date),clock=vi.spyOn(Date,'now').mockImplementation(()=>real()+3_600_000);
  try{
   // Another living Control's job: its lease ran out while both slept.
   await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,state,owner,lease_until,started_at) VALUES('r:j-7','j-7',${randomUUID()},${session},${session},'exec','c','l','{}','running',${process.ppid+':sleeper'},${new Date(real()).toISOString()},${new Date(real()).toISOString()})`;
   await other.sweep();
   expect((await only()).owner).toBe(process.ppid+':sleeper');
   // It did not renew it: it is gone.
   await other.sweep();
   expect((await only()).owner).toBe(other.instance);
  }finally{clock.mockRestore();await other.close();}
 },60_000);

 it('a recovered job can be read with jobs wait while new jobs are not detached from runs',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 2; echo read-me-anyway');
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  await f.store.set('native-detached-children.json','off');
  const jobId=(await only()).jobId,read:string[]=[];
  const service=await control(scriptedModel((request):Turn=>{
   if(!(userTexts(request).at(-1)??'').includes(jobId))return {text:'idle'};
   const results=toolResults(request).filter(result=>result.name==='jobs');
   if(!results.length)return {tools:[{name:'jobs',args:{action:'wait',id:jobId}}]};
   read.push(...results.map(result=>result.text));
   return {text:'done'};
  }));
  await service.recoverJobs();
  await until(()=>read.length,'the jobs call');
  expect(read[0]).toContain('read-me-anyway');
 },90_000);

 it('a job of a run that keeps nothing (a guest’s) is shown to no run through the jobs tool',()=>{
  const jobs=new DetachedJobs(()=>undefined);
  const job={id:'j-6',tool:'exec',toolCallId:'c',label:'l',state:'running',startedAt:Date.now(),delivered:false,recovered:true,controller:new AbortController(),done:Promise.resolve()} as const;
  jobs.adopt({...job},{conversationId:'c',sessionId:'c',parentRunId:'r',requester:null},{cancel:()=>undefined,release:()=>undefined});
  expect(jobs.visible('c',null)).toEqual([]);
 });

 it('a command that writes a lot after Control died is not blocked and goes on to its end',async()=>{
  const first=await separate('exec',await scripted('echo ran >> ran.log; sleep 1; for i in $(seq 1 60000); do echo noisy output line number $i; done; echo ran-to-the-end >> ran.log; echo the-last-line'));
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  await until(async()=>await lines('ran.log')===2,'the end of the command',40_000);
  const service=await control();await service.recoverJobs();
  await until(async()=>(await only()).state!=='running','the end');
  expect(await only()).toMatchObject({state:'succeeded'});
  expect((await only()).result).toContain('the-last-line');
 },90_000);

 it('the time limit of a command also ends it while no Control runs',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 40',{timeoutMs:3000});
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const pid=(await only()).spec.pid!;
  await until(()=>!alive(pid),'the time limit',20_000);
  const service=await control();await service.recoverJobs();
  await until(async()=>(await only()).state!=='running','the end');
  expect(await only()).toMatchObject({state:'failed'});
  expect((await only()).result).toContain('timed out after 3000 ms');
 },90_000);

 it('a takeover that fails is tried again, not left with this Control for ever',async()=>{
  let looks=0;const errors:unknown[]=[];
  const host={db:f.db,dir:join(f.config.privateDir,'native-jobs'),active:()=>true,conversationOpen:async()=>{if(!looks++)throw new Error('database is locked');return false;},onError:(error:unknown)=>{errors.push(error);}} as unknown as DurableHost;
  const session=(await(await control()).createSession({})).id,jobs=new DurableJobs(host,{sweepMs:3_600_000});
  await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,state,started_at) VALUES('r:j-5','j-5',${randomUUID()},${session},${session},'exec','c','l','{}','running',${new Date(Date.now()-60_000).toISOString()})`;
  try{
   await jobs.recover();
   expect(errors).toHaveLength(1);
   expect(await only()).toMatchObject({owner:null,state:'running'});
   await jobs.sweep();
   expect(await only()).toMatchObject({state:'cancelled'});
  }finally{await jobs.close();}
 },60_000);

 it('a foreground command handed to the background by the time budget survives a SIGKILL like any job',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 16; echo handed-off-end',{background:false});
  const row=await only();
  await first.kill();
  expect(alive(row.spec.pid!)).toBe(true);
  const service=await control();await service.recoverJobs();
  await until(async()=>(await notices(first.sessionId,row.jobId)).length,'the notice',60_000);
  expect(await only()).toMatchObject({state:'succeeded',recovered:true});
  expect((await only()).result).toContain('handed-off-end');
  expect(await lines('ran.log')).toBe(1);
 },120_000);

 it('a foreground command handed to the background by a message goes on across a restart',async()=>{
  let calls=0;
  const model=scriptedModel(():Turn=>{const call=calls++;return call===0?{tools:[{name:'exec',args:{command:'echo ran >> ran.log; sleep 4; echo moved-by-a-message'}}]}:{hold:new Promise<void>(()=>undefined),text:'x'};});
  const service=await control(model),session=await service.createSession({});
  await service.submit(session.id,{message:'go',idempotencyKey:randomUUID()});
  await until(()=>lines('ran.log'),'the command');
  await service.submit(session.id,{message:'and another thing',idempotencyKey:randomUUID()});
  await until(()=>calls>=2,'the handoff');
  const pid=await until(async()=>(await only()).spec.pid,'its process');
  await service.drainForRestart({upgradeId:randomUUID(),kind:'restart'},{graceMs:300,settleMs:5000});
  expect(alive(pid)).toBe(true);
  await service.close();
  const next=await control();await next.resumeAfterRestart('restart');
  await until(async()=>(await only()).deliveredAt,'the delivery');
  expect(await only()).toMatchObject({state:'succeeded',recovered:true});
  expect((await only()).result).toContain('moved-by-a-message');
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('a command on a development computer survives a SIGKILL of Control and is delivered once',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 3; echo from-the-other-computer',{host:'box'});
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const service=await control();service.devHosts=fakeHosts(workspace);await service.recoverJobs();
  const jobId=(await only()).jobId;
  await until(async()=>(await only()).deliveredAt,'the delivery');
  expect(await notices(first.sessionId,jobId)).toHaveLength(1);
  expect(await only()).toMatchObject({state:'succeeded',spec:{host:'box'}});
  expect((await only()).result).toContain('from-the-other-computer');
 },90_000);

 it('a lost command on a development computer is never run again, also when it asked to be',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 40',{host:'box',onRestart:'rerun'});
  await until(()=>lines('ran.log'),'the command');
  await first.kill();await reboot();
  const service=await control();service.devHosts=fakeHosts(workspace);await service.recoverJobs();
  await until(async()=>(await only()).deliveredAt,'the delivery');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('fetches a page again that a SIGKILL cut off',async()=>{
  let requests=0;
  // The first request is never answered.
  const server=createServer((_request,response)=>{if(requests++)response.writeHead(200,{'content-type':'text/plain'}).end('page-after-restart');});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/page';
  try{
   const session=(await(await control()).createSession({})).id;
   await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,requester,spec,state,owner,lease_until,started_at) VALUES('r:j-4','j-4',${randomUUID()},${session},${session},'web_fetch','c','page',${JSON.stringify({url})},${JSON.stringify({kind:'owner'})},${JSON.stringify({exact:true,role:'main',parentId:null})},'running','999999:killed',${new Date(Date.now()+60_000).toISOString()},${new Date().toISOString()})`;
   // The request of the Control that was killed.
   const lost=fetch(url,{signal:AbortSignal.timeout(500)}).catch(()=>undefined);await lost;
   const service=await control(undefined,undefined,{webGuard:{allowAddress:()=>true}});await service.recoverJobs();
   await until(async()=>(await only()).deliveredAt,'the delivery');
   expect(await only()).toMatchObject({state:'succeeded',reruns:1});
   expect((await only()).result).toContain('page-after-restart');
  }finally{server.closeAllConnections();server.close();}
 },90_000);

 it('the kept output of an interrupted job is masked again with what is secret now',async()=>{
  const reported:string[]=[],dir=join(f.config.privateDir,'native-jobs','kept');
  await mkdir(dir,{recursive:true});await writeFile(join(dir,'output.txt'),'seen later-learned-value here\n');
  const host={db:f.db,dir:join(f.config.privateDir,'native-jobs'),active:()=>true,conversationOpen:async()=>true,allowed:()=>true,journal:async()=>undefined,
   mask:async()=>({text:(value:string)=>value.split('later-learned-value').join('<hidden>'),pairs:()=>[]}),
   report:async(_job:unknown,row:JobRow,note:string)=>{reported.push(note,row.result??'');},onError:(error:unknown)=>{throw error;}} as unknown as DurableHost;
  const session=(await(await control()).createSession({})).id,jobs=new DurableJobs(host,{sweepMs:3_600_000});
  await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,spec,state,started_at) VALUES('r:j-3','j-3',${randomUUID()},${session},${session},'exec','c','l','{}',${JSON.stringify({exact:true,role:'main',parentId:null,dir})},'running',${new Date(Date.now()-60_000).toISOString()})`;
  try{
   await jobs.recover();
   expect(reported.join()).toContain('seen <hidden> here');
   expect(reported.join()).not.toContain('later-learned-value');
  }finally{await jobs.close();}
 },60_000);

 it('a guest’s or member’s job (no requester kept) is stopped, not adopted or run again',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 40',{onRestart:'rerun'});
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  await f.db.sql`UPDATE native_background_jobs SET requester=NULL`;
  const pid=(await only()).spec.pid!;
  const service=await control();await service.recoverJobs();
  await until(async()=>(await only()).state!=='running','the end');
  await until(()=>!alive(pid),'the command to stop');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('an orderly shutdown, which signals every process, is an interruption and not a failed command',async()=>{
  const first=await separate('exec','echo ran >> ran.log; echo half-way-there; sleep 40');
  await savedBy('half-way-there');
  await first.kill();
  const pid=(await only()).spec.pid!;
  // What launchd and systemd do at a shutdown: every process gets SIGTERM, the runner with its command.
  process.kill(-pid,'SIGTERM');
  await until(()=>!alive(pid),'the runner to end');
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  const [notice]=await until(async()=>{const all=await notices(first.sessionId,jobId);return all.length?all:undefined;},'the notice');
  expect(notice).toContain('중단');
  expect(notice).toContain('half-way-there');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('tarsus-test: orderly shutdown does not replay a state-changing command',async()=>{
  const first=await separate('exec',await scripted('echo ran >> ran.log; if [ $(grep -c ran ran.log) = 1 ]; then sleep 40; fi; echo second-time'),{onRestart:'rerun'});
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const pid=(await only()).spec.pid!;
  process.kill(-pid,'SIGTERM');
  await until(()=>!alive(pid),'the runner to end');
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  await until(async()=>(await notices(first.sessionId,jobId)).length,'the notice');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect((await only()).result).toContain('재시작으로 중단');
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('does not run an opted-in command again beside a part of it that ignored the signal',async()=>{
  // Exercise the runner's local process group, not a container that recovery removes before retrying.
  const first=await separate('exec',await scripted("echo ran >> ran.log; (trap '' TERM; echo ready > survivor.ready; exec sleep 30 >/dev/null 2>&1) & sleep 40"),{onRestart:'rerun'},{...process.env,AGENTOS_EXEC_SANDBOX:'os'});
  await until(()=>lines('survivor.ready'),'the signal-ignoring child');
  // The native runner can produce the shell marker before Control's async SQL write.
  const row=await until(async()=>{const row=await only();return row.spec.pid?row:undefined;},'the recorded runner identity');
  await first.kill();
  const pid=row.spec.pid!;
  expect(row.spec.remove).toBeUndefined();
  process.kill(-pid,'SIGTERM');
  await until(()=>!alive(pid),'the runner to end');
  expect(alive(-pid)).toBe(true);
  const service=await control();await service.recoverJobs();
  const jobId=(await only()).jobId;
  const [notice]=await until(async()=>{const all=await notices(first.sessionId,jobId);return all.length?all:undefined;},'the notice');
  expect(notice).toContain('남아');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 // At a shutdown Control is signalled too, but closes its other services before the agent: the command is dead by then.
 for(const working of [false,true])it('a command a shutdown reaches before Control has closed is interrupted, not failed ('+(working?'its run working':'job detached')+')',async()=>{
  const {service,sessionId}=await running('echo ran >> ran.log; echo half-way-there; sleep 40',working);
  await savedBy('half-way-there');
  const row=await only(),pid=row.spec.pid!;
  service.prepareExit();
  process.kill(-pid,'SIGTERM');
  await until(()=>!alive(pid),'the runner to end');
  await sleep(500);
  expect(await only()).toMatchObject({state:'running'});
  await service.close();
  const next=await control();await next.recoverJobs();
  await until(async()=>(await notices(sessionId,row.jobId)).length,'the notice');
  expect(await only()).toMatchObject({state:'interrupted',reruns:0});
  expect((await only()).result).toContain('half-way-there');
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 /** A record no Control holds, and a host that has only what the test needs, for DurableJobs on its own. */
 async function put(id:string,values:{state?:string;owner?:string|null;spec?:Record<string,unknown>;onRestart?:string;requester?:string}={}){
  const session=(await(await control()).createSession({})).id;
  await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,requester,spec,on_restart,state,owner,lease_until,started_at)
   VALUES(${id},'j-9',${randomUUID()},${session},${session},'exec','c','l','{"command":"true"}',${values.requester??null},${JSON.stringify(values.spec??{exact:true,role:'main',parentId:null})},${values.onRestart??'report'},${values.state??'running'},${values.owner??null},${values.owner?new Date(Date.now()+60_000).toISOString():null},${new Date(Date.now()-60_000).toISOString()})`;
 }
 const bare=(host:Partial<DurableHost>):DurableHost=>({db:f.db,dir:join(f.config.privateDir,'native-jobs'),active:()=>true,conversationOpen:async()=>true,allowed:()=>true,told:async()=>false,
  mask:async()=>({text:(value:string)=>value,pairs:()=>[]}),journal:async()=>undefined,audit:async()=>undefined,running:()=>undefined,report:async()=>undefined,onError:(error:unknown)=>{throw error;},...host} as unknown as DurableHost);
 const column=async(id:string,name:'state'|'owner'|'lease_until'|'delivered_at'|'reruns')=>(await f.db.sql`SELECT * FROM native_background_jobs WHERE id=${id}`)[0]![name];

 it('keeps its leases while taking another job over takes long',async()=>{
  let release=()=>{};const slow=new Promise<void>(resolve=>{release=resolve;});
  // A development computer that does not answer, a locked database: the pass hangs on one record.
  const jobs=new DurableJobs(bare({conversationOpen:async()=>{await slow;return false;}}),{sweepMs:50,leaseMs:400});
  await put('r:held',{owner:jobs.instance});
  await put('r:slow');
  const pass=jobs.recover();
  try{
   await sleep(1200);
   expect(Date.parse(String(await column('r:held','lease_until')))).toBeGreaterThan(Date.now());
  }finally{release();await pass;await jobs.close();}
 },60_000);

 it('does not send a result again when sending it failed after it got there',async()=>{
  const sent:string[]=[];
  const jobs=new DurableJobs(bare({told:async(_conversation,key)=>sent.includes(key),
   report:async(_job,_row,_note,delivery)=>{await delivery.claim();await delivery.keyed('first-key-'+sent.length);sent.push('first-key-'+sent.length);throw new Error('failed after the message was recorded');},onError:()=>undefined}),{sweepMs:3_600_000});
  await put('r:sent',{state:'succeeded'});
  try{
   await jobs.recover();await jobs.sweep();
   expect(sent).toHaveLength(1);
   expect(await column('r:sent','delivered_at')).not.toBeNull();
  }finally{await jobs.close();}
 },60_000);

 it('the output of the run before, journalled when a job runs again, is masked with what is secret now',async()=>{
  const dir=join(f.config.privateDir,'native-jobs','old'),journalled:string[]=[];
  await mkdir(dir,{recursive:true});await writeFile(join(dir,'output.txt'),'seen later-learned-value here\n');
  const jobs=new DurableJobs(bare({mask:async()=>({text:(value:string)=>value.split('later-learned-value').join('<hidden>'),pairs:()=>[]}),
   journal:async(_job,_row,summary)=>{journalled.push(summary);},prepare:async()=>async()=>({content:[{type:'text',text:'ran again'}],details:null})}),{sweepMs:3_600_000});
  await put('r:again',{onRestart:'rerun',requester:'{"kind":"owner"}',spec:{exact:true,role:'main',parentId:null,root:workspace,dir}});
  try{
   await jobs.recover();
   await until(async()=>await column('r:again','state')==='succeeded','the second run');
   expect(journalled.join()).toContain('seen <hidden> here');
   expect(journalled.join()).not.toContain('later-learned-value');
  }finally{await jobs.close();}
 },60_000);

 it('removes a sandbox container left behind before running its command again',async()=>{
  const marker=join(workspace,'removed'),seen:boolean[]=[];
  const jobs=new DurableJobs(bare({prepare:async()=>async()=>{seen.push(await exists(marker));return {content:[{type:'text',text:'ran again'}],details:null};}}),{sweepMs:3_600_000});
  // What exec keeps for a command in a container: the container lives on when only the local processes are gone.
  await put('r:box',{onRestart:'rerun',requester:'{"kind":"owner"}',spec:{exact:true,role:'main',parentId:null,root:workspace,remove:{file:'/bin/sh',args:['-c','echo removed > "$1"','sh',marker],env:{}}}});
  try{
   await jobs.recover();
   await until(async()=>await column('r:box','state')==='succeeded','the second run');
   expect(seen).toEqual([true]);
  }finally{await jobs.close();}
 },60_000);

 it('a process that cannot be looked up is not taken for gone: nothing is reported or run again until it can',async()=>{
  const first=await separate('exec','echo ran >> ran.log; sleep 4; echo still-the-same',{onRestart:'rerun'});
  await until(()=>lines('ran.log'),'the command');
  await first.kill();
  const jobId=(await only()).jobId,lookup=processLookup.argument;
  // pgrep timed out on a busy computer, or could not be started.
  processLookup.argument=async()=>null;
  const service=await control();
  try{
   await service.recoverJobs();
   await sleep(1000);
   expect(await only()).toMatchObject({state:'running',reruns:0});
   expect(await notices(first.sessionId,jobId)).toHaveLength(0);
  }finally{processLookup.argument=lookup;}
  await until(async()=>(await notices(first.sessionId,jobId)).length,'the notice');
  expect(await only()).toMatchObject({state:'succeeded',reruns:0});
  expect((await only()).result).toContain('still-the-same');
  expect(await lines('ran.log')).toBe(1);
 },90_000);

 it('the previous release still starts on a database with the job table',async()=>{
  // Its migrations are all but the new one, and it applies only its own files.
  const old=await mkdtemp(join(tmpdir(),'aos-old-migrations-'));
  try{
   const all=join(import.meta.dirname,'../../packages/db/migrations');
   await cp(all,old,{recursive:true});await rm(join(old,'0066_native_background_jobs.sql'));
   const db=new Database(f.config.databasePath);
   await db.migrate(old);
   expect((await db.sql`SELECT count(*) AS n FROM native_background_jobs`)[0]).toBeDefined();
   await db.close();
  }finally{await rm(old,{recursive:true,force:true});}
  expect(await exists(join(import.meta.dirname,'../../packages/db/migrations/0066_native_background_jobs.sql'))).toBe(true);
 },60_000);
});
