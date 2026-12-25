/** Compare foreground loop stalls while compacting large outputs. No FS writes or real commands. */
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {loadavg} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {compactOutput} from '../../apps/control/src/native-tool-output.ts';
const raw=Array.from({length:25000},(_,i)=>`${i.toString(36)}: line ${i} ${'long-tool-result '.repeat(4)}`).join('\n');
const loop=monitorEventLoopDelay({resolution:5});loop.enable();await pause(20);const begin=performance.now();
for(let i=0;i<8;i++){const value=await compactOutput(raw,{limitBytes:16384});if(!value.cut)throw Error('expected cut');await pause(5);}
await pause(20);loop.disable();console.log(JSON.stringify({bytes:Buffer.byteLength(raw),count:8,totalMs:performance.now()-begin,loopMaxMs:loop.max/1e6,load:loadavg()}));
