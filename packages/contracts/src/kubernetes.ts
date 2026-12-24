import {z} from 'zod';

export const KubeContext=z.string().min(1).max(512).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);
export const KubeName=z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
export const KubeNamespace=KubeName.max(63).regex(/^[a-z0-9-]+$/);
export const KubeWorkload=z.enum(['deployment','statefulset','daemonset','job','cronjob','pod']);
export const KubeScope=z.object({context:KubeContext,namespace:KubeNamespace.optional()}).strict();
export const KubeLogs=KubeScope.extend({namespace:KubeNamespace,pod:KubeName,container:KubeName.optional()});
const target=KubeLogs.omit({pod:true,container:true}).extend({name:KubeName});
export const KubeAction=z.discriminatedUnion('action',[
 target.extend({action:z.literal('restart'),kind:z.enum(['deployment','statefulset','daemonset'])}),
 target.extend({action:z.literal('scale'),kind:z.enum(['deployment','statefulset']),replicas:z.number().int().min(0).max(10000)}),
 target.extend({action:z.literal('delete'),kind:KubeWorkload}),
]);
export type KubeAction=z.infer<typeof KubeAction>;
export const KubeConfirm=z.object({id:z.uuid(),confirmName:KubeName}).strict();
export const KubeProposal=z.object({id:z.uuid(),input:KubeAction,source:z.enum(['owner','agent']),expiresAt:z.number()});
export const KubeContexts=z.object({state:z.enum(['ready','missing','error']),contexts:z.array(KubeContext)});
const row=z.object({name:KubeName,status:z.string()});
const usage=z.object({name:KubeName,cpuMillicores:z.number(),memoryBytes:z.number()});
const section=<T extends z.ZodType>(schema:T)=>z.object({state:z.enum(['ready','unavailable']),items:z.array(schema),truncated:z.boolean()});
export const KubeSnapshot=z.object({
 context:KubeContext,namespace:KubeNamespace.optional(),
 nodes:section(row),namespaces:section(row),
 workloads:section(row.extend({kind:KubeWorkload,desired:z.number().nullable(),ready:z.number().nullable()})),
 events:section(z.object({name:KubeName,type:z.enum(['Normal','Warning','Unknown']),reason:z.string(),count:z.number(),time:z.string()})),
 nodeUsage:section(usage),podUsage:section(usage),
});
export type KubeSnapshot=z.infer<typeof KubeSnapshot>;
export const KubeLogText=z.object({lines:z.number(),text:z.string(),redacted:z.literal(true)});
