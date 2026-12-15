import {z} from 'zod';

export const DockerHostId=z.string().regex(/^[a-f0-9]{64}$/);
const bytes=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const port=z.number().int().min(1).max(65535);
export const DockerHostStats=z.object({cpuPercent:z.number().nonnegative().nullable(),memoryBytes:bytes.nullable(),memoryLimitBytes:bytes.nullable(),pids:bytes.nullable()});
export const DockerHostPort=z.object({hostIp:z.string().nullable(),hostPort:port.nullable(),containerPort:port,protocol:z.string()});
export const DockerHostContainer=z.object({id:DockerHostId,name:z.string(),image:z.string(),state:z.string(),status:z.string(),health:z.string().nullable(),project:z.string().nullable(),service:z.string().nullable(),createdAt:z.number(),startedAt:z.string().nullable(),ports:z.array(DockerHostPort),stats:DockerHostStats.nullable(),protectedReason:z.string().nullable()});
export type DockerHostContainer=z.infer<typeof DockerHostContainer>;
export const DockerHostInspect=DockerHostContainer.extend({mounts:z.array(z.object({type:z.string(),source:z.string(),destination:z.string(),readOnly:z.boolean()})),restartPolicy:z.string(),networkNames:z.array(z.string())});
export type DockerHostInspect=z.infer<typeof DockerHostInspect>;
export const DockerHostImage=z.object({id:z.string().regex(/^sha256:[a-f0-9]{64}$/),tags:z.array(z.string()),digests:z.array(z.string()),createdAt:z.number().nullable(),sizeBytes:bytes.nullable(),containerNames:z.array(z.string())});
export type DockerHostImage=z.infer<typeof DockerHostImage>;
export const DockerHostNetworkId=z.string().regex(/^(?:[a-f0-9]{64}|[a-z0-9]{25})$/);
export const DockerHostNetwork=z.object({id:DockerHostNetworkId,name:z.string(),driver:z.string(),scope:z.string(),internal:z.boolean(),ipv6:z.boolean(),subnets:z.array(z.string()),containerNames:z.array(z.string())});
export type DockerHostNetwork=z.infer<typeof DockerHostNetwork>;
export const DockerHostVolume=z.object({name:z.string(),driver:z.string(),scope:z.string(),createdAt:z.string().nullable(),sizeBytes:bytes.nullable(),containerNames:z.array(z.string())});
export type DockerHostVolume=z.infer<typeof DockerHostVolume>;
/** Null means inventory unavailable, never an empty successful sample. */
export const DockerHostResources=z.object({images:z.array(DockerHostImage).nullable(),networks:z.array(DockerHostNetwork).nullable(),volumes:z.array(DockerHostVolume).nullable()});
export type DockerHostResources=z.infer<typeof DockerHostResources>;
/** `isDefault` marks the AgentOS local engine shared with the tenant proxy; every other endpoint is owner-console only. */
export const DockerEndpointKind=z.enum(['local','unix','context','tcp','ssh']);
export type DockerEndpointKind=z.infer<typeof DockerEndpointKind>;
export const DockerEndpointId=z.union([z.literal('local'),z.uuid()]);
export const DockerEndpointRef=z.object({id:DockerEndpointId,name:z.string(),kind:DockerEndpointKind,isDefault:z.boolean()});
export type DockerEndpointRef=z.infer<typeof DockerEndpointRef>;
/** `not-local` means the selected engine is not the AgentOS local engine, so no Mac capacity is inferred from it. */
export const DockerHostDisk=z.object({freeBytes:bytes.nullable(),vmBytes:bytes.nullable(),hostBytes:bytes.nullable(),reserveBytes:bytes,ready:z.boolean(),availability:z.enum(['measured','unavailable','not-local'])});
export const DockerHostOverview=z.object({endpoint:DockerEndpointRef,context:z.string().nullable(),version:z.string(),os:z.string(),architecture:z.string(),cpus:bytes,memoryBytes:bytes,disk:DockerHostDisk,sampledAt:z.number(),containers:z.array(DockerHostContainer),resources:DockerHostResources});
export type DockerHostOverview=z.infer<typeof DockerHostOverview>;
export const DockerHostActionInput=z.object({endpointId:DockerEndpointId,action:z.enum(['start','stop','restart']),confirmName:z.string().min(1).max(255),expectedStartedAt:z.string().max(128).nullable()}).strict();
export type DockerHostActionInput=z.infer<typeof DockerHostActionInput>;
export const DockerHostActionResult=z.object({id:DockerHostId,action:z.enum(['start','stop','restart']),state:z.string(),startedAt:z.string().nullable(),outcome:z.enum(['applied','uncertain'])});
export type DockerHostActionResult=z.infer<typeof DockerHostActionResult>;
export const DockerHostLogs=z.object({id:DockerHostId,name:z.string(),logs:z.string(),truncated:z.boolean()});
export type DockerHostLogs=z.infer<typeof DockerHostLogs>;

// External engine registry. Secrets (TLS material or its file paths) are write-only inputs.
export const DockerEndpointName=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/).refine(value=>value!=='local','The name local is reserved');
const DockerContextName=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
export const DockerEndpointHost=z.string().max(253).regex(/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|[0-9a-fA-F:]{2,45})$/);
export const DockerSshAuth=z.enum(['host-user','agentos-key']);
export type DockerSshAuth=z.infer<typeof DockerSshAuth>;
export const DockerTlsMaterial=z.discriminatedUnion('source',[z.object({source:z.literal('pem'),pem:z.string().min(1).max(65536)}).strict(),z.object({source:z.literal('path'),path:z.string().min(1).max(4096)}).strict()]);
export type DockerTlsMaterial=z.infer<typeof DockerTlsMaterial>;
export const DockerEndpointInput=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('unix'),name:DockerEndpointName,socketPath:z.string().min(1).max(4096)}).strict(),
 z.object({kind:z.literal('context'),name:DockerEndpointName,context:DockerContextName}).strict(),
 z.object({kind:z.literal('tcp'),name:DockerEndpointName,host:DockerEndpointHost,port,tls:z.object({ca:DockerTlsMaterial,cert:DockerTlsMaterial,key:DockerTlsMaterial}).strict().nullable(),allowPlaintextLoopback:z.boolean().default(false)}).strict(),
 // Either a registered SSH server (pinned host key, optional AgentOS identity) or, legacy, the host user's own ssh config and known_hosts.
 z.object({kind:z.literal('ssh'),name:DockerEndpointName,sshHostId:z.uuid().optional(),auth:DockerSshAuth.default('host-user'),user:z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/).nullable().default(null),host:DockerEndpointHost.optional(),port:port.nullable().default(null)}).strict()
  .refine(value=>value.sshHostId?value.host===undefined&&value.user===null&&value.port===null:value.host!==undefined&&value.auth==='host-user',{message:'Choose a registered SSH server, or a legacy host using the host user\'s SSH configuration'}),
]);
export type DockerEndpointInput=z.input<typeof DockerEndpointInput>;
export const DockerEndpointSummary=DockerEndpointRef.extend({target:z.string(),tls:z.boolean().nullable(),selected:z.boolean(),createdAt:z.string().nullable(),sshHostId:z.uuid().nullable().default(null),auth:DockerSshAuth.nullable().default(null)});
export type DockerEndpointSummary=z.infer<typeof DockerEndpointSummary>;
export const DockerEndpointList=z.object({selectedId:DockerEndpointId,endpoints:z.array(DockerEndpointSummary)});
export type DockerEndpointList=z.infer<typeof DockerEndpointList>;
/** Ordered diagnostics so the owner sees WHERE a connection fails: SSH session, remote docker CLI/daemon, then the Engine API itself. */
export const DockerEndpointStage=z.object({id:z.enum(['ssh','docker','api']),state:z.enum(['ok','failed','skipped']),detail:z.string()});
export type DockerEndpointStage=z.infer<typeof DockerEndpointStage>;
export const DockerEndpointTestResult=z.object({id:DockerEndpointId,ok:z.boolean(),version:z.string().nullable(),apiVersion:z.string().nullable(),os:z.string().nullable(),architecture:z.string().nullable(),error:z.string().nullable(),testedAt:z.number(),stages:z.array(DockerEndpointStage).default([])});
export type DockerEndpointTestResult=z.infer<typeof DockerEndpointTestResult>;

// Identity-bound prune. Never derived from the engine's untargeted /prune endpoints.
export const DockerPruneScope=z.enum(['system','containers','images','networks','volumes','build-cache']);
export type DockerPruneScope=z.infer<typeof DockerPruneScope>;
export const DockerPruneOptions=z.object({scope:DockerPruneScope,includeVolumes:z.boolean().default(false),allImages:z.boolean().default(false),includeBuildCache:z.boolean().default(false)}).strict();
export type DockerPruneOptions=z.infer<typeof DockerPruneOptions>;
export const DockerPruneKind=z.enum(['container','network','volume','image','build-cache']);
export type DockerPruneKind=z.infer<typeof DockerPruneKind>;
export const DockerPruneCandidate=z.object({kind:DockerPruneKind,id:z.string().min(1).max(256),name:z.string(),identity:z.string().max(256),sizeBytes:bytes.nullable(),reason:z.string(),warning:z.string().nullable(),foreign:z.boolean(),defaultSelected:z.boolean(),dependsOn:z.array(z.string())});
export type DockerPruneCandidate=z.infer<typeof DockerPruneCandidate>;
export const DockerPruneExcluded=z.object({kind:DockerPruneKind,id:z.string(),name:z.string(),reason:z.string()});
export type DockerPruneExcluded=z.infer<typeof DockerPruneExcluded>;
export const DockerPrunePreview=z.object({digest:z.string().regex(/^[a-f0-9]{64}$/),endpoint:DockerEndpointRef,options:DockerPruneOptions,sampledAt:z.number(),expiresAt:z.number(),candidates:z.array(DockerPruneCandidate),excluded:z.array(DockerPruneExcluded),reclaimableBytes:bytes,unknownSizeCount:bytes,sizeReport:z.enum(['complete','partial','unavailable']),warnings:z.array(z.string())});
export type DockerPrunePreview=z.infer<typeof DockerPrunePreview>;
export const DockerPruneSelection=z.object({kind:DockerPruneKind,id:z.string().min(1).max(256),identity:z.string().max(256)}).strict();
export const DockerPruneApplyInput=z.object({digest:z.string().regex(/^[a-f0-9]{64}$/),endpointId:DockerEndpointId,items:z.array(DockerPruneSelection).min(1).max(4096),confirmation:z.string().max(512)}).strict();
export type DockerPruneApplyInput=z.infer<typeof DockerPruneApplyInput>;
export const DockerPruneItemResult=z.object({kind:DockerPruneKind,id:z.string(),name:z.string(),outcome:z.enum(['applied','skipped','uncertain']),reason:z.string().nullable(),estimatedBytes:bytes.nullable()});
export type DockerPruneItemResult=z.infer<typeof DockerPruneItemResult>;
export const DockerPruneApplyResult=z.object({digest:z.string(),endpoint:DockerEndpointRef,results:z.array(DockerPruneItemResult),auditRecorded:z.boolean()});
export type DockerPruneApplyResult=z.infer<typeof DockerPruneApplyResult>;
/** The exact phrase the owner types; binds the engine name, the selected item count and, separately, the volume count. */
export const dockerPruneConfirmation=(endpointName:string,count:number,volumes=0)=>`prune ${endpointName} ${count}`+(volumes?` volumes ${volumes}`:'');
