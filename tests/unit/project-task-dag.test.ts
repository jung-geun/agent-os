import {strict as assert} from 'node:assert';
import {test} from 'vitest';
import {planTaskDag,validateTaskDag} from '../../packages/contracts/src/project-task-dag.ts';

const graph={concurrency:2,nodes:[
 {id:'join',dependsOn:['left','right']},{id:'left',dependsOn:['root']},
 {id:'right',dependsOn:['root']},{id:'root',dependsOn:[]},{id:'other',dependsOn:[]},
]};

test('dependency order, parallel slots and deterministic declaration order',()=>{
 const initial={join:'pending',left:'pending',right:'pending',root:'pending',other:'pending'} as const;
 assert.deepEqual(planTaskDag(graph,initial),{ready:['root','other'],blocked:[]});
 assert.deepEqual(planTaskDag(graph,{...initial,root:'succeeded',other:'running'}),{ready:['left'],blocked:[]});
 assert.deepEqual(planTaskDag(graph,{...initial,root:'succeeded',other:'succeeded'}),{ready:['left','right'],blocked:[]});
 assert.deepEqual(planTaskDag(graph,{...initial,root:'succeeded',other:'succeeded',left:'succeeded',right:'succeeded'}),{ready:['join'],blocked:[]});
 assert.deepEqual(initial,{join:'pending',left:'pending',right:'pending',root:'pending',other:'pending'});
});

test('failure and prior blocked status propagate transitively but not to independent work',()=>{
 const snapshot={join:'pending',left:'pending',right:'pending',root:'failed',other:'pending'} as const;
 assert.deepEqual(planTaskDag(graph,snapshot),{ready:['other'],blocked:['join','left','right']});
 assert.deepEqual(planTaskDag(graph,{...snapshot,root:'succeeded',left:'blocked'}),{ready:['right','other'],blocked:['join']});
});

test('rejects malformed graphs, references and cycles',()=>{
 for(const invalid of [
  null,{}, {nodes:[],concurrency:0},{nodes:[],concurrency:1.5},
  {nodes:[{id:'',dependsOn:[]}],concurrency:1},
  {nodes:[{id:'x',dependsOn:[]},{id:'x',dependsOn:[]}],concurrency:1},
  {nodes:[{id:'x',dependsOn:['missing']}],concurrency:1},
  {nodes:[{id:'x',dependsOn:['x']}],concurrency:1},
  {nodes:[{id:'x',dependsOn:['y']},{id:'y',dependsOn:['x']}],concurrency:1},
  {nodes:[{id:'x',dependsOn:[]},{id:'y',dependsOn:['x','x']}],concurrency:1},
 ])assert.throws(()=>validateTaskDag(invalid));
 validateTaskDag({nodes:[],concurrency:1});
});

test('rejects invalid snapshots and overcommitted running work',()=>{
 const valid={join:'pending',left:'pending',right:'pending',root:'pending',other:'pending'} as const;
 assert.throws(()=>planTaskDag(graph,{...valid,extra:'pending'}));
 assert.throws(()=>planTaskDag(graph,{...valid,root:'oops'} as never));
 assert.throws(()=>planTaskDag(graph,{root:'pending'}));
 assert.throws(()=>planTaskDag(graph,{...valid,root:'running',other:'running',left:'running'}));
 assert.deepEqual(planTaskDag(graph,{...valid,root:'running',other:'running'}),{ready:[],blocked:[]});
});

test('propagates through a long reverse-declared chain without mutating inputs',()=>{
 const count=10000;
 const nodes=Array.from({length:count},(_,i)=>({id:`n${count-1-i}`,dependsOn:count-1-i===0?[]:[`n${count-2-i}`]}));
 const chain={nodes,concurrency:1};
 const snapshot=Object.fromEntries(nodes.map(node=>[node.id,node.id==='n0'?'failed':'pending'])) as Record<string,'failed'|'pending'>;
 const before=JSON.stringify({chain,snapshot});
 const plan=planTaskDag(chain,snapshot);
 assert.equal(plan.blocked.length,count-1);
 assert.equal(plan.blocked[0],`n${count-1}`);
 assert.deepEqual(plan.ready,[]);
 assert.equal(JSON.stringify({chain,snapshot}),before);
});

test('accepts IDs that are object prototype property names with own snapshot entries',()=>{
 const graph={concurrency:1,nodes:[{id:'constructor',dependsOn:[]},{id:'toString',dependsOn:['constructor']}]};
 assert.deepEqual(planTaskDag(graph,{constructor:'succeeded',toString:'pending'} as never),{ready:['toString'],blocked:[]});
 assert.throws(()=>planTaskDag(graph,{toString:'pending'} as never),/missing or invalid status/);
});
