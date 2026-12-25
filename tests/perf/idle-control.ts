/** Disposable native service + held model streams. Self CPU/RSS, not Docker Desktop or full production Control. Linux process count only. */
import {readdirSync,readFileSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {loadavg} from 'node:os';
import {integrationFixture} from '../integration/fixtures.ts';
import {scriptedModel,connectionId,nativeSpec} from '../integration/native-model.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentLimitsFile} from '../../apps/control/src/native-limits.ts';
const n=Number(process.argv[2]);if(![0,8,16].includes(n)||process.env.AGENT_OS_TEST_HOME)throw Error('use 0, 8 or 16 and a fresh temporary home');
function treeSize(pid:number):number{const children=new Set<number>();for(const tid of readdirSync(`/proc/${pid}/task`))try{for(const id of readFileSync(`/proc/${pid}/task/${tid}/children`,'utf8').trim().split(/\s+/).map(Number))if(id)children.add(id);}catch{}let count=1;for(const id of children)try{count+=treeSize(id);}catch{}return count;}
const f=await integrationFixture(),workspace=join(f.root,'ws');await mkdir(workspace);
await f.store.set(agentLimitsFile,JSON.stringify({concurrentMainRuns:32,perAccount:32}));
const hold=Promise.withResolvers<void>(),model=scriptedModel(()=>({hold:hold.promise,text:'done'}));
const generation=process.argv.includes('--generation')?{id:'perf-generation',alive:async()=>new Set(['perf-generation']),activeId:async()=>'perf-generation',isActive:()=>true,draining:()=>false,forwardCancel:async()=>null,forwardSteer:async()=>null}:undefined;
// Count actual cursor queries in the sample window (no hooks in production or raw data logged).
let tailPolls=0;const proto=Object.getPrototypeOf(f.db.raw.prepare('SELECT 1'));
for(const op of ['get','all']){const original=proto[op];proto[op]=function(this:{sourceSQL:string},...args:unknown[]){if(/coalesce\(max\(seq\),0\) AS value FROM native_events/i.test(this.sourceSQL))tailPolls++;return original.apply(this,args);};}
const service=new NativeAgentService(f.db,{generation,home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],models:model.api,environment:{kind:'vm',evidence:['fixture']},store:f.store,audit:async()=>{}});
try{
 await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
 for(let i=0;i<n;i++){const session=await service.createSession({});await service.submit(session.id,{message:'work',idempotencyKey:'bench-'+i});}
 const until=Date.now()+30000;while(model.requests.length<n&&Date.now()<until)await pause(100);
 if(model.requests.length!==n||service.liveRunCount()!==n)throw Error('did not reach '+n+' live main runs');
 await pause(2500);global.gc?.();tailPolls=0;const before=process.memoryUsage(),at=performance.now(),cpu=process.cpuUsage();await pause(10000);
 const delta=process.cpuUsage(cpu),elapsed=performance.now()-at,after=process.memoryUsage();
 console.log(JSON.stringify({runs:n,generation:!!generation,tailPolls,elapsedMs:elapsed,selfCpuPct:(delta.user+delta.system)/(elapsed*10),rssMiB:after.rss/2**20,heapUsedMiB:after.heapUsed/2**20,heapChangeMiB:(after.heapUsed-before.heapUsed)/2**20,processes:process.platform==='linux'?treeSize(process.pid):null,load:loadavg()}));
}finally{hold.resolve();await service.close();await f.close();}
