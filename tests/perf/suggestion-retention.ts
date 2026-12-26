/** Long-uptime proxy: thousands of distinct completed console conversations, no network or owner data.
 * Run on both checkouts with node --expose-gc --import tsx. Heap sampling is opt-in to this fixture only. */
import {Session} from 'node:inspector/promises';
import {NextInputService,type NextInputHost} from '../../apps/control/src/next-input.ts';
const n=Number(process.argv[2]??5000);if(!Number.isInteger(n)||n<1||n>50000||!global.gc)throw Error('use --expose-gc and 1–50000 sessions');
let clock=0,calls=0;
const agent:NextInputHost={get options():NextInputHost['options']{throw Error('unexpected model access');},status:async()=>({config:{}}),detail:async()=>({session:{channel:'console',parentSessionId:null},runs:[{role:'main',parentRunId:null,state:'succeeded',prompt:'fixture',finalText:'done'}],lastSeq:1})};
const service=new NextInputService({agent,store:{get:async()=>undefined,set:async()=>{}},now:()=>clock,light:async()=>({text:JSON.stringify({items:[{text:'check '+(++calls),kind:'verify'}]}),model:'fixture',problem:null})});
const inspector=new Session();inspector.connect();try{
 await inspector.post('HeapProfiler.startSampling',{samplingInterval:4096});global.gc();const before=process.memoryUsage();
 for(let i=0;i<n;i++){clock+=61000;await service.suggestNextInputs('fixture-'+i);}
 global.gc();const after=process.memoryUsage(),{profile}=await inspector.post('HeapProfiler.stopSampling');
 // Structural counts, in the fixture only. Do not expose keys or introspection through an owner/agent API.
 const nodes=[profile.head];let liveSampledBytes=0;for(const node of nodes){liveSampledBytes+=node.selfSize;nodes.push(...node.children);}
 const retained=service as unknown as {cache:Map<unknown,unknown>;lastCall:Map<unknown,unknown>};
 console.log(JSON.stringify({sessions:n,modelCalls:calls,cachedResults:retained.cache.size,cooldowns:retained.lastCall.size,retainedHeapKiB:(after.heapUsed-before.heapUsed)/1024,liveSampledBytes}));
}finally{inspector.disconnect();}
