import {it,expect} from 'vitest';
import {planLargeOutput} from '../../apps/control/src/output-offload.ts';
import {planOutput} from '../../apps/control/src/output-plan.ts';
it('queues large compactions independently and returns exactly the inline plan',async()=>{
 const texts=['x'.repeat(200000),'error: \x1b[32mhello\x1b[0m\n'.repeat(9000),'different\n'.repeat(20000)];
 const plans=await Promise.all(texts.map((raw,i)=>planLargeOutput(raw,2048,i%2===0)));
 expect(plans).toEqual(texts.map((raw,i)=>planOutput(raw,2048,i%2===0)));
});
