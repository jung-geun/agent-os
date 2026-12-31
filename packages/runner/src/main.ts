import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {RunnerIdentity} from '@agent-os/contracts/runtime';
import {z} from 'zod';
import {RunnerDaemon} from './daemon.ts';
import {privateJson,JournalStore,errorBody,type RunJournal} from './storage.ts';
import {runWorker} from './worker.ts';
const Identity=z.object({agentId:z.uuid(),sandboxId:z.string().min(1),generation:z.number().int().positive(),credential:z.string().min(32)}).strict();
if(process.argv[2]==='--worker'){
 if(!process.argv[3])throw new Error('Worker journal path is required');
 try{await runWorker(process.argv[3]);}catch(error){const store=new JournalStore(process.argv[3],await privateJson<RunJournal>(process.argv[3]));await store.event({type:'diagnostic',payload:{error:errorBody(error)}});await store.update(j=>{j.active.state='failed';j.mcpToken='';});process.exitCode=1;}
}else{
 const stateDir='/sandbox/work/state';
 const expectedAgent=z.uuid().parse(process.env.AGENT_OS_AGENT_ID),expectedGeneration=z.coerce.number().int().positive().parse(process.env.AGENT_OS_GENERATION);
 let identity:RunnerIdentity|undefined;const deadline=Date.now()+120000;let interval=50;
 while(!identity){try{const candidate=Identity.parse(await privateJson(join(stateDir,'runner-bootstrap.json')));if(candidate.agentId!==expectedAgent||candidate.generation>expectedGeneration)throw new Error('Runner bootstrap does not match the trusted sandbox identity');if(candidate.generation===expectedGeneration)identity=candidate;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}if(!identity){if(Date.now()>=deadline)throw new Error('Timed out waiting for the trusted runner bootstrap generation');await delay(Math.min(interval,Math.max(0,deadline-Date.now())));interval=Math.min(1000,interval*2);}}
 const daemon=new RunnerDaemon(identity,'/sandbox/work',stateDir);
 await daemon.listen();
}
