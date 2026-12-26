/** Summarize *windowed* profiles, not the CPU.* CLI profiles which include import and setup. */
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const [dir,cell]=process.argv.slice(2);
const read=suffix=>JSON.parse(readFileSync(join(dir,cell+'.'+suffix),'utf8'));
const cpu=read('cpuprofile'),heap=read('heapprofile');
function feature({functionName:f,url:u},caller){
 if(f==='(garbage collector)')return 'GC';
 if(/node:inspector|node:internal\/inspector/.test(u))return 'inspector';
 // Built-in exec has no URL; a RegExp exec is not a database transaction.
 if(f==='exec'&&!u&&/packages\/db\/.*sqlite\.ts/.test(caller?.url??''))return 'SQLite/facade';
 if(/^(all|get|run|prepare)$/.test(f)&&!u||/packages\/db\//.test(u))return 'SQLite/facade';
 if(/redact|native-safety|mask-secret/.test(u))return 'redaction';
 if(/discord|slack|chat-core|chat-live/.test(u))return 'messengers';
 if(/metrics|native-stats/.test(u))return 'metrics';
 if(/native-agent-routes|native-dashboard/.test(u))return 'web/dashboard';
 if(/native-agent\.ts/.test(u))return 'native agent';
 if(/zod|contracts\//.test(u))return 'validation';
 if(/pi-agent|pi-ai|model-stream|model-auth/.test(u))return 'model protocol';
 if(/tests\//.test(u))return 'fixture';
 if(/apps\/control\//.test(u))return 'other Control';
 if(/node_modules/.test(u))return 'other dependency';
 return 'V8/Node';
}
const nodes=new Map(cpu.nodes.map(n=>[n.id,n])),parent=new Map();for(const n of cpu.nodes)for(const child of n.children??[])parent.set(child,n.id);
const category=id=>feature(nodes.get(id).callFrame,nodes.get(parent.get(id))?.callFrame);
const rows=new Map(),row=k=>{if(!rows.has(k))rows.set(k,{self:0,inclusive:0,alloc:0,selfUs:0,inclusiveUs:0});return rows.get(k);};
let total=0,totalUs=0;
for(const [i,id] of cpu.samples.entries()){
 const leaf=nodes.get(id).callFrame;if(leaf.functionName==='(idle)')continue;
 const us=cpu.timeDeltas[i];total++;totalUs+=us;
 const r=row(category(id));r.self++;r.selfUs+=us;
 const seen=new Set();for(let at=id;at;at=parent.get(at)){const f=nodes.get(at).callFrame;if(f.functionName!=='(root)')seen.add(category(at));}
 for(const k of seen){const r=row(k);r.inclusive++;r.inclusiveUs+=us;}
}
function visit(n,caller){row(feature(n.callFrame,caller)).alloc+=n.selfSize;for(const child of n.children)visit(child,n.callFrame);}visit(heap.head);
const features=[...rows].sort((a,b)=>b[1].self-a[1].self);
if(process.argv.includes('--json')){
 console.log(JSON.stringify({nonIdle:total,samples:cpu.samples.length,nonIdleUs:totalUs,features:Object.fromEntries(features)}));process.exit(0);
}
console.log(`non-idle samples ${total}/${cpu.samples.length}; self%, inclusive% (overlap), sampled allocation MiB, sampled self/inclusive ms`);
for(const [k,r] of features)console.log(k,...[r.self/total*100,r.inclusive/total*100,r.alloc/2**20,r.selfUs/1000,r.inclusiveUs/1000].map(v=>v.toFixed(1)));
const hits=new Map();for(const id of cpu.samples){const f=nodes.get(id).callFrame,key=(f.url.split('/').at(-1)??'')+':'+f.functionName;hits.set(key,(hits.get(key)??0)+1);}
console.log('top leaves',JSON.stringify([...hits].sort((a,b)=>b[1]-a[1]).slice(0,18)));
