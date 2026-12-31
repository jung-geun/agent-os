// Run only inside a disposable Linux container with an empty /sandbox/work/state.
import {mkdir,readFile,readlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
import {RunnerDaemon} from '../../packages/runner/src/daemon.ts';
import {atomicJson,pidStart,runJournalPath} from '../../packages/runner/src/storage.ts';

const mode=process.argv[2];
if(mode!=='idle'&&mode!=='waiting')throw new Error('Expected idle or waiting');
const state='/sandbox/work/state';
await mkdir('/sandbox/work',{recursive:true});
await mkdir(state); // refuse to use existing state
const identity={agentId:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',sandboxId:'tarsus-synthetic',generation:1,credential:'synthetic-test-credential-only-00000000'};
if(mode==='waiting'){
 const runId='bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
 await atomicJson(runJournalPath(state,runId),{identity,active:{runId,state:'running',quiescent:false},events:[],tools:[],pid:process.pid,pidStart:await pidStart(process.pid),pidNamespace:await readlink('/proc/self/ns/pid'),startedAt:new Date().toISOString(),command:{input:{limits:{timeoutMs:120000}}}});
 await atomicJson(join(state,'runner','active.json'),{runId});
}
const runner=await new RunnerDaemon(identity).listen();
async function switches(){
 const status=await readFile('/proc/self/status','utf8');
 return Number(/^voluntary_ctxt_switches:\s+(\d+)$/m.exec(status)?.[1]);
}
try{
 await delay(2000);
 const startSwitches=await switches(),cpu=process.cpuUsage(),start=performance.now();
 await delay(10000);
 const usage=process.cpuUsage(cpu),elapsed=performance.now()-start;
 console.log(JSON.stringify({mode,elapsedMs:elapsed,cpuMs:(usage.user+usage.system)/1000,cpuPct:(usage.user+usage.system)/10/elapsed,mainVoluntarySwitches:(await switches())-startSwitches}));
}finally{await runner.close();}
