import {expect,it} from 'vitest';
import {LongExecHistory} from '../../apps/control/src/exec-duration.ts';
it('uses measured time from launch, never the name or time spent queued; expires or forgets fast repeats',()=>{
 let now=0;const cache=new LongExecHistory(()=>now,2,10,60),probe=(cmd='whatever',cwd='a')=>cache.probe('host','root',cwd,cmd);
 const pending=probe();now=500;expect(pending.knownLong).toBe(false);let end=pending.started();now+=9;end();expect(probe().knownLong).toBe(false);
 end=probe().started();now+=10;end();expect(probe().knownLong).toBe(true);expect(probe('whatever','b').knownLong).toBe(false);
 probe().started()();expect(probe().knownLong).toBe(false);
 for(const cmd of ['a','b','c']){end=probe(cmd).started();now+=11;end();}
 expect(probe('a').knownLong).toBe(false);expect(probe('b').knownLong).toBe(true);now+=61;expect(probe('c').knownLong).toBe(false);
});
