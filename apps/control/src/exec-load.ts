import {availableParallelism,setPriority} from 'node:os';
import {effectiveMemoryBytes} from './machine-profile.ts';

/*
 * Commands of agents on this computer give way to AgentOS itself, the messengers and what the owner does (owner, 2026-12-25: one
 * agent's test suite took more than three cores of an 8 GB Mac mini for 13 minutes and everything else became slow).
 */
/** Nice value of an agent's command and all it starts: it gets the whole computer when nobody else wants it. */
export const execNiceness=10;

/** Workers one command should use here: at most half the cores, and one per 3 GB of memory. */
export function execWorkers(cores=availableParallelism(),memoryBytes=effectiveMemoryBytes()){
 return Math.max(1,Math.min(Math.floor(cores/2),Math.floor(memoryBytes/(3*1024**3))));
}
/** Defaults the usual test and build tools read; a command that names its own number keeps it. */
export function execLoadEnv(workers=execWorkers()):Record<string,string>{
 const count=String(workers);
 return {VITEST_MAX_WORKERS:count,PYTEST_XDIST_AUTO_NUM_WORKERS:count,CARGO_BUILD_JOBS:count,CMAKE_BUILD_PARALLEL_LEVEL:count};
}
/** Lowers a started command; what it starts later inherits it. Never fails the command. */
export function lowerPriority(pid:number|undefined){
 if(pid!==undefined)try{setPriority(pid,execNiceness);}catch{/* already over, or not allowed here */}
}

export function heavySlots(cores=availableParallelism(),bytes=effectiveMemoryBytes(),override=process.env.AGENTOS_HEAVY_COMMAND_SLOTS){
 const n=Number(override);return Number.isInteger(n)&&n>=1&&n<=32?n:Math.max(1,Math.min(8,Math.floor(cores/4),Math.floor(bytes/(6*1024**3))));
}
