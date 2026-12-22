/** Standalone planning data only: node IDs have no execution or tool semantics. */
export type TaskDagNode = {id:string; dependsOn:readonly string[]};
export type TaskDag = {nodes:readonly TaskDagNode[]; concurrency:number};
export type TaskDagStatus = 'pending'|'running'|'succeeded'|'failed'|'blocked';
export type TaskDagSnapshot = Readonly<Record<string,TaskDagStatus>>;
export type TaskDagPlan = {ready:string[]; blocked:string[]};

const idPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const statuses=new Set<TaskDagStatus>(['pending','running','succeeded','failed','blocked']);

/** Reject malformed graphs, duplicate edges/IDs, missing references, and cycles. */
export function validateTaskDag(value:unknown): asserts value is TaskDag {
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('DAG must be an object');
 const graph=value as Record<string,unknown>;
 if(!Number.isSafeInteger(graph.concurrency)||(graph.concurrency as number)<1)throw new Error('concurrency must be a positive safe integer');
 if(!Array.isArray(graph.nodes))throw new Error('nodes must be an array');
 const nodes=new Map<string,readonly string[]>();
 for(const item of graph.nodes){
  if(!item||typeof item!=='object'||Array.isArray(item))throw new Error('node must be an object');
  const node=item as Record<string,unknown>;
  if(typeof node.id!=='string'||!idPattern.test(node.id))throw new Error('invalid node ID');
  if(nodes.has(node.id))throw new Error(`duplicate node ID: ${node.id}`);
  if(!Array.isArray(node.dependsOn)||node.dependsOn.some((id:unknown)=>typeof id!=='string'||!idPattern.test(id)))throw new Error(`invalid dependencies: ${node.id}`);
  if(new Set(node.dependsOn).size!==node.dependsOn.length)throw new Error(`duplicate dependency: ${node.id}`);
  nodes.set(node.id,node.dependsOn as string[]);
 }
 for(const [id,deps] of nodes)for(const dep of deps)if(!nodes.has(dep))throw new Error(`unknown dependency ${dep} for ${id}`);
 // Iterative Kahn traversal avoids recursion limits even for a long chain.
 const remaining=new Map<string,number>();
 const dependents=new Map<string,string[]>();
 for(const [id,deps] of nodes){
  remaining.set(id,deps.length);
  for(const dep of deps){const next=dependents.get(dep)??[];next.push(id);dependents.set(dep,next);}
 }
 const queue=[...nodes.keys()].filter(id=>remaining.get(id)===0);
 for(let i=0;i<queue.length;i++)for(const id of dependents.get(queue[i]!)??[]){
  const count=remaining.get(id)!-1;remaining.set(id,count);if(count===0)queue.push(id);
 }
 if(queue.length!==nodes.size)throw new Error('DAG contains a cycle');
}

/**
 * Derive a deterministic next batch without changing the graph or snapshot.
 * Snapshot must contain exactly one status per node. Running nodes occupy slots;
 * failed/blocked ancestors transitively block pending descendants. Report blocked
 * nodes in declaration order. Only succeeded dependencies allow a node to run.
 * The caller owns status transitions and must persist/apply the returned plan.
 */
export function planTaskDag(graph:TaskDag,snapshot:TaskDagSnapshot):TaskDagPlan {
 validateTaskDag(graph);
 if(!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot))throw new Error('snapshot must be an object');
 const ids=new Set(graph.nodes.map(node=>node.id));
 for(const id of Object.keys(snapshot))if(!ids.has(id))throw new Error(`unknown snapshot node: ${id}`);
 for(const id of ids)if(!Object.hasOwn(snapshot,id)||!statuses.has(snapshot[id]!))throw new Error(`missing or invalid status: ${id}`);
 const running=graph.nodes.filter(node=>snapshot[node.id]==='running').length;
 if(running>graph.concurrency)throw new Error('running nodes exceed concurrency');
 // Walk outgoing edges once, including across reverse declaration order. Only
 // pending nodes can become blocked; running/finished nodes are not rewritten.
 const dependents=new Map<string,string[]>();
 for(const node of graph.nodes)for(const dep of node.dependsOn){
  const children=dependents.get(dep)??[];children.push(node.id);dependents.set(dep,children);
 }
 const queue=graph.nodes.filter(node=>snapshot[node.id]==='failed'||snapshot[node.id]==='blocked').map(node=>node.id);
 const blocked=new Set(queue);
 for(let i=0;i<queue.length;i++)for(const id of dependents.get(queue[i]!)??[]){
  if(snapshot[id]==='pending'&&!blocked.has(id)){blocked.add(id);queue.push(id);}
 }
 const ready=graph.nodes.filter(node=>snapshot[node.id]==='pending'&&!blocked.has(node.id)&&node.dependsOn.every(dep=>snapshot[dep]==='succeeded'))
  .slice(0,graph.concurrency-running).map(node=>node.id);
 return {ready,blocked:graph.nodes.filter(node=>snapshot[node.id]==='pending'&&blocked.has(node.id)).map(node=>node.id)};
}
