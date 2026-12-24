import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {KubeAction,KubeName,KubeNamespace,KubeContext} from '@agent-os/contracts/kubernetes';
import type {NativeRunContext} from './native-requester.ts';
import type {KubernetesService} from './kubernetes.ts';

/*
 * The optional tool `kubernetes`: owner runs read cluster state and may propose a change. It cannot apply one (only the owner routes
 * can), and it has no log or Secret action.
 */
export const KubernetesToolInput=z.object({
 action:z.enum(['contexts','status','propose']),
 context:KubeContext.optional(),namespace:KubeNamespace.optional(),
 change:z.enum(['restart','scale','delete']).optional(),
 kind:z.string().max(20).optional(),name:KubeName.optional(),replicas:z.number().int().min(0).max(10000).optional(),
}).strict();
export const kubernetesDescription='Kubernetes (incl. k3s) through kubectl. contexts; status {context, namespace?}: nodes, namespaces, workloads/pods, events, usage (with metrics-server); propose {context, namespace, change: restart|scale|delete, kind, name, replicas?}: only records a proposal that the owner confirms in the Kubernetes screen (Docker app) or with `agentos kube confirm` (expires in 5 minutes). No logs or Secrets here.';

/** Docker's rule: the owner alone. A run steered by anyone else, or with no known owner requester, is refused. */
export function mayUseKubernetes(run:NativeRunContext):boolean{
 const role=run.runRole?.();
 if(typeof role==='string')return role==='owner';
 const {requester,taintedBy}=run.authority();
 return requester?.kind==='owner'&&!taintedBy;
}

const text=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],details:null});
export function kubernetesTool(kubernetes:KubernetesService,run:NativeRunContext):AgentTool{
 return {
  name:'kubernetes',label:'kubernetes',executionMode:'parallel',replay:'never',
  description:kubernetesDescription,
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(KubernetesToolInput,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();
   const input=KubernetesToolInput.parse(args??{});
   if(!mayUseKubernetes(run))throw new AppError('forbidden','Kubernetes는 소유자가 요청한 실행에서만 쓸 수 있습니다.',403);
   if(input.action==='contexts')return text(await kubernetes.contexts());
   if(input.action==='status')return text(await kubernetes.snapshot({context:input.context,namespace:input.namespace}));
   const change=KubeAction.safeParse({action:input.change,context:input.context,namespace:input.namespace,kind:input.kind,name:input.name,...typeof input.replicas==='number'?{replicas:input.replicas}:{}});
   if(!change.success)throw new AppError('invalid_input','propose needs context, namespace, change, a matching kind, name (and replicas for scale).',422);
   const proposal=await kubernetes.propose(change.data,'agent');
   return text({applied:false,proposal,next:'The owner must confirm this in the Kubernetes screen or with `agentos kube confirm '+proposal.id+'`.'});
  },
 };
}

interface KubernetesHost {runTools:(run:NativeRunContext)=>AgentTool[]}
export function installKubernetesTool(host:KubernetesHost,kubernetes:KubernetesService){
 const tools=host.runTools;
 host.runTools=run=>[...tools(run),kubernetesTool(kubernetes,run)];
}
