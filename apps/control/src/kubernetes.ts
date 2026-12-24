import {randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {KubeAction,KubeConfirm,KubeLogs,KubeName,KubeNamespace,KubeScope,KubeWorkload,type KubeSnapshot} from '@agent-os/contracts/kubernetes';
import {z} from 'zod';
import {redactSecretPatterns} from './secret-patterns.ts';
import {discoverKubernetesContexts,kubectl,type KubectlOptions,type KubectlResult} from './kubernetes-contexts.ts';
import type {MetricFamily} from './metrics-export.ts';

const MAX_ROWS=500, MAX_PROPOSALS=64, TTL=5*60_000;
const unavailable=()=>new AppError('kubernetes_unavailable','Kubernetes did not complete the request. Check the context, connectivity and RBAC.',503);
const changed=()=>new AppError('kubernetes_target_changed','Kubernetes target changed. Refresh and request a new confirmation.',409);
const invalid=()=>new AppError('invalid_input','Invalid Kubernetes request.',422);
function parse<T>(schema:z.ZodType<T>,value:unknown):T{const parsed=schema.safeParse(value);if(!parsed.success)throw invalid();return parsed.data;}
const workloadTypes=KubeWorkload.options;
const paths:Record<KubeAction['kind'],string>={deployment:'/apis/apps/v1/namespaces/{ns}/deployments',statefulset:'/apis/apps/v1/namespaces/{ns}/statefulsets',daemonset:'/apis/apps/v1/namespaces/{ns}/daemonsets',job:'/apis/batch/v1/namespaces/{ns}/jobs',cronjob:'/apis/batch/v1/namespaces/{ns}/cronjobs',pod:'/api/v1/namespaces/{ns}/pods'};
const yes=(s:string|undefined,choices:readonly string[],fallback='Unknown')=>s&&choices.includes(s)?s:fallback;
const number=(s:string|undefined)=>s&&/^\d{1,10}$/.test(s)?Number(s):null;
const date=(s:string|undefined)=>s&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(s)?s:'';
const named=(s:string|undefined):s is string=>KubeName.safeParse(s).success;
const field=(value:string)=>`{{${value}}}`;
const columns=(...fields:string[])=>fields.join('{{"\\t"}}')+'{{"\\n"}}';
const list=(...fields:string[])=>'{{range .items}}'+columns(...fields)+'{{end}}';
const meta=field('.metadata.name');
const condition=(type:string)=>`{{range .status.conditions}}{{if eq .type "${type}"}}{{.status}}{{end}}{{end}}`;
const uidSchema=/^[a-zA-Z0-9-]{1,128}$/;
const versionSchema=/^\d{1,40}$/;

function rows<T>(result:KubectlResult,project:(cols:string[])=>T|null,separator=/\t/):{state:'ready'|'unavailable';items:T[];truncated:boolean}{
 if(result.state!=='ready')return {state:'unavailable',items:[],truncated:false};
 const lines=result.stdout.split(/\r?\n/).filter(Boolean),items:T[]=[];
 for(const line of lines.slice(0,MAX_ROWS)){const value=project(line.split(separator));if(value!==null)items.push(value);}
 return {state:'ready',items,truncated:lines.length>MAX_ROWS};
}
const workloadFields:Record<KubeAction['kind'],[string,string,string]>={
 deployment:[condition('Available'),field('.spec.replicas'),field('.status.readyReplicas')],
 statefulset:[field('.status.updateRevision'),field('.spec.replicas'),field('.status.readyReplicas')],
 daemonset:[field('.status.numberUnavailable'),field('.status.desiredNumberScheduled'),field('.status.numberReady')],
 job:[condition('Complete'),field('.spec.completions'),field('.status.succeeded')],
 cronjob:[field('.spec.suspend'),'', ''],
 pod:[field('.status.phase'),'{{range .status.containerStatuses}}{{with .state.waiting}}{{.reason}} {{end}}{{end}}',''],
};
const waitingReasons=['ContainerCreating','PodInitializing','CrashLoopBackOff','ImagePullBackOff','ErrImagePull','CreateContainerConfigError','CreateContainerError','InvalidImageName','RunContainerError'];
/**
 * Pod logs are application text for the owner's screen only (never for agents). Masking is pattern based: known token formats,
 * PEM blocks, `password=…` style assignments and long encoded strings. A short secret printed without a label cannot be detected.
 */
export function redactLog(text:string):string{
 return redactSecretPatterns(text,'[가림]').text
  .replace(/-----BEGIN[\s\S]*?(?:-----END[^\n]*-----|$)/g,'[가림]')
  .replace(/((?:authorization|token|passwd|password|secret|api[-_]?key|client-key-data|client-certificate-data|certificate-authority-data)["']?[ \t]*[:=][ \t]*)(?:(?:bearer|basic)[ \t]+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,'$1[가림]')
  .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g,'[가림]')
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'');
}
const normalReasons=['Scheduled','FailedScheduling','Pulling','Pulled','Failed','Created','Started','Killing','BackOff','Unhealthy','FailedMount','FailedAttachVolume','SuccessfulCreate','SuccessfulDelete','ScalingReplicaSet','NodeReady','NodeNotReady','Evicted','Completed'];
function quantity(value:string|undefined,units:Record<string,number>):number|null{
 const hit=value?.match(/^(\d{1,16}(?:\.\d{1,9})?)([a-zA-Z]*)$/);if(!hit||!Object.hasOwn(units,hit[2]!))return null;
 const result=Number(hit[1])*units[hit[2]!]!;return result<=Number.MAX_SAFE_INTEGER?result:null;
}
const cpuUnits={'':1000,n:1e-6,u:1e-3,m:1};
const memoryUnits={'':1,k:1e3,M:1e6,G:1e9,T:1e12,Ki:1024,Mi:1024**2,Gi:1024**3,Ti:1024**4};
/** `top node` prints NAME CPU CPU% MEMORY MEMORY%; `top pod` prints NAME CPU MEMORY. */
const nodeSample=([name,cpu,,mem]:string[])=>sample(name,cpu,mem);
const podSample=([name,cpu,mem]:string[])=>sample(name,cpu,mem);
function sample(name:string|undefined,cpu:string|undefined,mem:string|undefined){
 const cpuMillicores=quantity(cpu,cpuUnits),memoryBytes=quantity(mem,memoryUnits);
 return named(name)&&cpuMillicores!==null&&memoryBytes!==null?{name,cpuMillicores,memoryBytes}:null;
}

type Proposal={id:string;input:KubeAction;source:'owner'|'agent';expiresAt:number};
export class KubernetesService {
 private active=0;
 private proposals=new Map<string,{public:Proposal;uid:string;version:string}>();
 private latestNodes=new Map<string,{time:number;items:KubeSnapshot['nodeUsage']['items']}>();
 constructor(private readonly options:KubectlOptions={}){}
 private async slot<T>(run:()=>Promise<T>):Promise<T>{
  if(this.active>=48)throw new AppError('kubernetes_busy','Kubernetes is busy. Try again shortly.',429);
  this.active++;try{return await run();}finally{this.active--;}
 }
 contexts(){return this.slot(()=>discoverKubernetesContexts(this.options));}
 private async context(name:string){const result=await this.contexts();if(result.state!=='ready')throw unavailable();if(!result.contexts.includes(name))throw new AppError('not_found','Kubernetes context is not configured.',404);}
 private run(context:string,args:string[],namespace?:string,stdin?:string){
  return this.slot(()=>kubectl([`--context=${context}`,'--request-timeout=5s',...namespace?[`--namespace=${namespace}`]:[],...args],this.options,stdin));
 }
 async snapshot(value:unknown,{observe=false}={}):Promise<KubeSnapshot>{
  const {context,namespace}=parse(KubeScope,value);await this.context(context);
  const ns=namespace??'default';
  const get=(resource:string,template:string,scoped=false)=>this.run(context,['get',resource,'-o',`go-template=${template}`],scoped?ns:undefined);
  const [nodes,namespaces,events,nodeUsage,podUsage,...workloads]=await Promise.all([
   get('nodes',list(meta,condition('Ready'))),get('namespaces',list(meta,field('.status.phase'))),
   get('events',list(meta,field('.type'),field('.reason'),field('.count'),field('.lastTimestamp')),true),
   this.run(context,['top','node','--no-headers']),this.run(context,['top','pod','--no-headers'],ns),
   ...workloadTypes.map(kind=>get(kind,list(meta,...workloadFields[kind]),true)),
  ]);
  const items=workloads.map((result,index)=>{
   const kind=workloadTypes[index]!;
   return rows(result,([name,state,d,r])=>{
    if(!named(name))return null;
    const desired=number(d),ready=number(r)??(desired===null?null:0);
    const waiting=kind==='pod'?d?.split(' ').find(reason=>waitingReasons.includes(reason)):undefined;
    const status=kind==='pod'?waiting??yes(state,['Pending','Running','Succeeded','Failed','Unknown']):kind==='cronjob'?state==='true'?'Suspended':'Scheduled':kind==='job'?state==='True'?'Complete':'Incomplete':desired!==null&&ready===desired?'Ready':'Not ready';
    return {name,kind,status,desired,ready};
   });
  });
  const nodeMetrics=rows(nodeUsage,nodeSample,/\s+/);
  if(observe){
   if(nodeMetrics.state==='ready'&&nodeMetrics.items.length){if(this.latestNodes.size>=8&&!this.latestNodes.has(context))this.latestNodes.delete(this.latestNodes.keys().next().value!);this.latestNodes.set(context,{time:Date.now(),items:nodeMetrics.items});}
   else this.latestNodes.delete(context);
  }
  return {context,namespace:ns,
   nodes:rows(nodes,([name,ready])=>named(name)?{name,status:ready==='True'?'Ready':ready==='False'?'Not ready':'Unknown'}:null),
   namespaces:rows(namespaces,([name,status])=>KubeNamespace.safeParse(name).success?{name:name!,status:yes(status,['Active','Terminating'])}:null),
   events:rows(events,([name,type,reason,count,time])=>named(name)?{name,type:type==='Normal'||type==='Warning'?type:'Unknown',reason:yes(reason,normalReasons,'Other'),count:number(count)??1,time:date(time)}:null),
   workloads:{state:items.every(v=>v.state==='unavailable')?'unavailable':'ready',truncated:items.some(v=>v.truncated)||items.reduce((n,v)=>n+v.items.length,0)>MAX_ROWS,items:items.flatMap(v=>v.items).slice(0,MAX_ROWS)},
   nodeUsage:nodeMetrics,podUsage:rows(podUsage,podSample,/\s+/),
  };
 }
 async logs(value:unknown){
  const {context,namespace,pod,container}=parse(KubeLogs,value);await this.context(context);
  const result=await this.run(context,['logs',`pod/${pod}`,'--tail=100','--limit-bytes=32768',...container?[`--container=${container}`]:[]],namespace);
  if(result.state!=='ready')throw unavailable();
  const text=redactLog(result.stdout).slice(-32768);
  return {lines:text.split('\n').filter(Boolean).length,text,redacted:true as const};
 }
 private async identity(input:KubeAction){
  const result=await this.run(input.context,['get',`${input.kind}/${input.name}`,'-o',`go-template=${columns(field('.metadata.uid'),field('.metadata.resourceVersion'))}`],input.namespace);
  if(result.state!=='ready')throw unavailable();
  const [uid,version]=result.stdout.trim().split('\t');
  if(!uid||!version||!uidSchema.test(uid)||!versionSchema.test(version))throw unavailable();
  return {uid,version};
 }
 listProposals(){for(const [id,item] of this.proposals)if(item.public.expiresAt<=Date.now())this.proposals.delete(id);return [...this.proposals.values()].map(item=>item.public);}
 async propose(value:unknown,source:Proposal['source']){
  const input=parse(KubeAction,value);await this.context(input.context);const identity=await this.identity(input);
  if(this.listProposals().length>=MAX_PROPOSALS)throw new AppError('kubernetes_busy','Too many pending Kubernetes proposals. Try again after they expire.',429);
  const proposal={id:randomUUID(),input,source,expiresAt:Date.now()+TTL};this.proposals.set(proposal.id,{public:proposal,...identity});return proposal;
 }
 async apply(value:unknown){
  const {id,confirmName}=parse(KubeConfirm,value),item=this.proposals.get(id);
  if(!item||item.public.expiresAt<=Date.now()||item.public.input.name!==confirmName)throw changed();
  this.proposals.delete(id); // one attempt, including an uncertain result; never replay a write
  const {input}=item.public;await this.context(input.context);const {uid,version}=await this.identity(input);
  if(uid!==item.uid||version!==item.version)throw changed();
  let result:KubectlResult;
  if(input.action==='delete'){
   const path=paths[input.kind].replace('{ns}',input.namespace)+'/'+input.name;
   result=await this.run(input.context,['delete',`--raw=${path}`,'-f','-'],input.namespace,JSON.stringify({apiVersion:'v1',kind:'DeleteOptions',preconditions:{uid,resourceVersion:version},propagationPolicy:'Background'}));
  }else{
   const spec=input.action==='scale'?{replicas:input.replicas}:{template:{metadata:{annotations:{'kubectl.kubernetes.io/restartedAt':new Date().toISOString()}}}};
   result=await this.run(input.context,['patch',`${input.kind}/${input.name}`,'--type=merge','-p',JSON.stringify({metadata:{uid,resourceVersion:version},spec}),'-o','name'],input.namespace);
  }
  if(result.state!=='ready')throw new AppError('kubernetes_write_uncertain','Kubernetes did not confirm the change. Refresh the target before retrying.',409);
  return {applied:true as const};
 }
 /** Export only fresh, owner-observed node samples. Scraping never contacts a cluster or retains arbitrary object metadata. */
 async metrics():Promise<MetricFamily[]>{
  const samples=[...this.latestNodes].flatMap(([context,{time,items}])=>Date.now()-time>60_000?[]:items.map(item=>({context,...item})));
  if(!samples.length)return [];
  return [
   {name:'agentos_kubernetes_node_cpu_cores',help:'Kubernetes node CPU usage from the last owner observation.',type:'gauge',samples:samples.map(v=>({labels:{context:v.context,node:v.name},value:v.cpuMillicores/1000}))},
   {name:'agentos_kubernetes_node_memory_bytes',help:'Kubernetes node memory usage from the last owner observation.',type:'gauge',samples:samples.map(v=>({labels:{context:v.context,node:v.name},value:v.memoryBytes}))},
  ];
 }
}
