import {it,expect} from 'vitest';
import {QueuedWake} from '../../apps/control/src/queued-wake.ts';
it('coalesces pending starts without swallowing a wake during the scan',async()=>{
 const q=new QueuedWake(),runs:(()=>Promise<void>)[]=[];let n=0;
 const wake=()=>q.request(run=>runs.push(run),async()=>{if(n++===0){wake();wake();}});
 for(let i=0;i<60;i++)wake();expect(runs.length).toBe(1);await runs.shift()!();expect(runs.length).toBe(1);await runs.shift()!();expect(n).toBe(2);
});
