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
/** `protectedReason` (AgentOS/OpenShell/tenant/default objects) locks removal and update in the owner console; null = manageable. */
export const DockerHostImage=z.object({id:z.string().regex(/^sha256:[a-f0-9]{64}$/),tags:z.array(z.string()),digests:z.array(z.string()),createdAt:z.number().nullable(),sizeBytes:bytes.nullable(),containerNames:z.array(z.string()),protectedReason:z.string().nullable().default(null)});
export type DockerHostImage=z.infer<typeof DockerHostImage>;
export const DockerHostNetworkId=z.string().regex(/^(?:[a-f0-9]{64}|[a-z0-9]{25})$/);
export const DockerHostNetwork=z.object({id:DockerHostNetworkId,name:z.string(),driver:z.string(),scope:z.string(),internal:z.boolean(),ipv6:z.boolean(),subnets:z.array(z.string()),containerNames:z.array(z.string()),protectedReason:z.string().nullable().default(null)});
export type DockerHostNetwork=z.infer<typeof DockerHostNetwork>;
export const DockerHostVolume=z.object({name:z.string(),driver:z.string(),scope:z.string(),createdAt:z.string().nullable(),sizeBytes:bytes.nullable(),containerNames:z.array(z.string()),protectedReason:z.string().nullable().default(null)});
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
export const DockerHostAction=z.enum(['start','stop','restart','pause','unpause','kill']);
export type DockerHostAction=z.infer<typeof DockerHostAction>;
export const DockerHostActionInput=z.object({endpointId:DockerEndpointId,action:DockerHostAction,confirmName:z.string().min(1).max(255),expectedStartedAt:z.string().max(128).nullable()}).strict();
export type DockerHostActionInput=z.infer<typeof DockerHostActionInput>;
export const DockerHostActionResult=z.object({id:DockerHostId,action:DockerHostAction,state:z.string(),startedAt:z.string().nullable(),outcome:z.enum(['applied','uncertain'])});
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

// ---- Owner console object management: create, remove and update containers, images, volumes and networks. ----
// Every input carries the endpoint the owner looked at; the server refuses when the selected engine changed in between.
export const DockerContainerName=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/,'영문·숫자로 시작하고 영문·숫자·_.- 만 쓸 수 있습니다 (최대 128자).');
export const DockerVolumeName=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/,'영문·숫자로 시작하고 영문·숫자·_.- 만 쓸 수 있습니다.');
export const DockerNetworkName=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/,'영문·숫자로 시작하고 영문·숫자·_.- 만 쓸 수 있습니다.');
/** Parsed and normalized on the server (dockerImageReference); this bound only rejects absurd input early. */
export const DockerImageReferenceInput=z.string().min(1).max(512);
export const DockerLabelKey=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,254}$/);
const noNul=(value:string)=>!value.includes('\u0000');
export const DockerLabels=z.record(DockerLabelKey,z.string().max(4096).refine(noNul)).refine(value=>Object.keys(value).length<=64,'라벨은 64개까지입니다.');
export const DockerEnvEntry=z.string().max(32768).regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,255}=/,'환경 변수는 KEY=value 형식이어야 합니다.').refine(noNul);
const containerPath=z.string().min(1).max(4096).regex(/^\//,'컨테이너 경로는 /로 시작하는 절대 경로여야 합니다.').refine(noNul).refine(value=>!value.split('/').includes('..'),'경로에 .. 를 쓸 수 없습니다.');
export const DockerPortMapping=z.object({containerPort:port,protocol:z.enum(['tcp','udp','sctp']).default('tcp'),hostPort:port.nullable().default(null),hostIp:z.string().max(45).regex(/^[0-9a-fA-F.:]+$/).nullable().default(null)}).strict();
export type DockerPortMapping=z.input<typeof DockerPortMapping>;
export const DockerMountInput=z.discriminatedUnion('type',[
 z.object({type:z.literal('bind'),source:z.string().min(1).max(4096).regex(/^\//,'호스트 경로는 절대 경로여야 합니다.').refine(noNul).refine(value=>!value.split('/').includes('..'),'경로에 .. 를 쓸 수 없습니다.'),target:containerPath,readOnly:z.boolean().default(false)}).strict(),
 z.object({type:z.literal('volume'),source:DockerVolumeName.nullable().default(null),target:containerPath,readOnly:z.boolean().default(false)}).strict(),
 z.object({type:z.literal('tmpfs'),target:containerPath,sizeBytes:bytes.nullable().default(null)}).strict(),
]);
export type DockerMountInput=z.input<typeof DockerMountInput>;
export const DockerRestartPolicy=z.enum(['no','always','unless-stopped','on-failure']);
export const DockerContainerCreateInput=z.object({
 endpointId:DockerEndpointId,image:DockerImageReferenceInput,name:DockerContainerName.nullable().default(null),
 command:z.array(z.string().max(8192).refine(noNul)).max(128).default([]),env:z.array(DockerEnvEntry).max(256).default([]),
 ports:z.array(DockerPortMapping).max(64).default([]),mounts:z.array(DockerMountInput).max(32).default([]),network:DockerNetworkName.nullable().default(null),
 restart:DockerRestartPolicy.default('no'),maxRetries:z.number().int().min(0).max(100).default(0),
 cpus:z.number().positive().max(512).nullable().default(null),memoryBytes:bytes.min(6*1024*1024).nullable().default(null),
 labels:DockerLabels.default({}),workingDir:containerPath.nullable().default(null),tty:z.boolean().default(false),
 start:z.boolean().default(true),pullIfMissing:z.boolean().default(true),
 /** Required when dockerCreateWarnings reports a risky host bind mount or host networking. */
 acknowledgeRisks:z.boolean().default(false),
}).strict();
export type DockerContainerCreateInput=z.input<typeof DockerContainerCreateInput>;
const confirmed={endpointId:DockerEndpointId,confirmName:z.string().min(1).max(255)};
export const DockerContainerRemoveInput=z.object({...confirmed,force:z.boolean().default(false),volumes:z.boolean().default(false)}).strict();
export const DockerContainerRenameInput=z.object({...confirmed,name:DockerContainerName}).strict();
/** 갱신: pull the same reference and recreate the container with its exact configuration; the original survives any failure. */
export const DockerContainerRecreateInput=z.object({...confirmed,pull:z.boolean().default(true),recreateIfUnchanged:z.boolean().default(false)}).strict();
export const DockerImagePullInput=z.object({endpointId:DockerEndpointId,reference:DockerImageReferenceInput}).strict();
/** `reference` null removes the whole image by ID; a tag removes only that tag (the image goes when it was the last one). */
export const DockerImageRemoveInput=z.object({endpointId:DockerEndpointId,reference:DockerImageReferenceInput.nullable().default(null),force:z.boolean().default(false),confirmName:z.string().max(512).default('')}).strict();
export const DockerImageTagInput=z.object({endpointId:DockerEndpointId,target:DockerImageReferenceInput}).strict();
export const DockerVolumeDriver=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/);
export const DockerVolumeCreateInput=z.object({endpointId:DockerEndpointId,name:DockerVolumeName.nullable().default(null),driver:DockerVolumeDriver.default('local'),labels:DockerLabels.default({})}).strict();
export const DockerVolumeRemoveInput=z.object(confirmed).strict();
export const DockerNetworkDriver=z.enum(['bridge','overlay','macvlan','ipvlan']);
export const DockerNetworkCreateInput=z.object({endpointId:DockerEndpointId,name:DockerNetworkName,driver:DockerNetworkDriver.default('bridge'),subnet:z.string().max(64).nullable().default(null),gateway:z.string().max(45).nullable().default(null),internal:z.boolean().default(false),attachable:z.boolean().default(false),ipv6:z.boolean().default(false),labels:DockerLabels.default({})}).strict();
export const DockerNetworkRemoveInput=z.object(confirmed).strict();
export const DockerNetworkConnectInput=z.object({endpointId:DockerEndpointId,containerId:DockerHostId,force:z.boolean().default(false)}).strict();

export const DockerManageResult=z.object({kind:z.enum(['container','image','volume','network']),operation:z.string(),id:z.string(),name:z.string(),outcome:z.enum(['applied','uncertain']),message:z.string(),auditRecorded:z.boolean()});
export type DockerManageResult=z.infer<typeof DockerManageResult>;
export const DockerJobStep=z.object({id:z.string(),label:z.string(),state:z.enum(['pending','running','done','failed','skipped'])});
export const DockerJob=z.object({
 id:z.uuid(),kind:z.enum(['pull','create','recreate']),endpoint:DockerEndpointRef,target:z.string(),state:z.enum(['running','succeeded','failed']),
 steps:z.array(DockerJobStep),progress:z.object({percent:z.number().min(0).max(100).nullable(),detail:z.string()}).nullable(),
 message:z.string().nullable(),resultId:z.string().nullable(),warnings:z.array(z.string()),startedAt:z.number(),finishedAt:z.number().nullable(),
});
export type DockerJob=z.infer<typeof DockerJob>;
export const DockerJobList=z.object({jobs:z.array(DockerJob)});
export type DockerJobList=z.infer<typeof DockerJobList>;
/** Engine JSON for the inspector, with secret-looking environment values masked. */
export const DockerRawInspect=z.object({kind:z.enum(['container','image','volume','network']),id:z.string(),raw:z.unknown()});
export type DockerRawInspect=z.infer<typeof DockerRawInspect>;
export const DockerImageLayer=z.object({id:z.string(),createdAt:z.number().nullable(),createdBy:z.string(),sizeBytes:bytes.nullable(),comment:z.string()});
export const DockerImageDetail=DockerHostImage.extend({os:z.string(),architecture:z.string(),cmd:z.array(z.string()),entrypoint:z.array(z.string()),exposedPorts:z.array(z.string()),workingDir:z.string(),layers:z.array(DockerImageLayer).nullable(),raw:z.unknown()});
export type DockerImageDetail=z.infer<typeof DockerImageDetail>;
export const DockerVolumeDetail=DockerHostVolume.extend({mountpoint:z.string(),labels:z.record(z.string(),z.string()),options:z.record(z.string(),z.string()),raw:z.unknown()});
export type DockerVolumeDetail=z.infer<typeof DockerVolumeDetail>;
export const DockerNetworkDetail=DockerHostNetwork.extend({gateways:z.array(z.string()),attachable:z.boolean(),labels:z.record(z.string(),z.string()),containers:z.array(z.object({id:z.string(),name:z.string(),ipv4:z.string(),ipv6:z.string()})),builtin:z.boolean(),raw:z.unknown()});
export type DockerNetworkDetail=z.infer<typeof DockerNetworkDetail>;

const SENSITIVE_PATHS=['/','/etc','/var','/var/run','/run','/private','/private/etc','/private/var','/usr','/bin','/sbin','/System','/Library','/Applications','/Volumes','/Users','/home','/root','/proc','/sys','/dev','/boot'];
const normalizedPath=(value:string)=>('/'+value.split('/').filter(part=>part&&part!=='.').join('/'));
/** Risks the owner must acknowledge before a container is created (the server enforces the same list). */
export function dockerCreateWarnings(input:{mounts?:readonly DockerMountInput[];network?:string|null},homes:readonly string[]=[]):string[]{
 const warnings:string[]=[];
 for(const mount of input.mounts??[]){
  if(mount.type!=='bind')continue;const path=normalizedPath(mount.source),home=homes.map(normalizedPath);
  if(/(?:^|\/)docker\.sock$/.test(path)||/\/\.docker(?:\/|$)/.test(path))warnings.push(`${path}: Docker 소켓·설정을 넘기면 컨테이너가 호스트 Docker 전체(다른 컨테이너·AgentOS 포함)를 제어할 수 있습니다.`);
  else if(path==='/')warnings.push('/: 호스트 루트 전체를 컨테이너에 마운트합니다.');
  else if(SENSITIVE_PATHS.includes(path))warnings.push(`${path}: 호스트 시스템 디렉터리 전체를 마운트합니다.`);
  else if(home.includes(path)||/^\/(?:Users|home)\/[^/]+$/.test(path)||path==='/root')warnings.push(`${path}: 사용자 홈 디렉터리 전체를 마운트합니다.`);
  else if(/\/\.(?:ssh|aws|gnupg|kube|config\/gcloud)(?:\/|$)/.test(path))warnings.push(`${path}: 자격 증명 디렉터리를 마운트합니다.`);
  else if(/\/Library\/Application Support\/AgentOS(?:\/|$)|\/\.agent-?os(?:\/|$)/i.test(path))warnings.push(`${path}: AgentOS 상태 디렉터리(자격 증명·대화 기록 포함)를 마운트합니다.`);
  else continue;
  if(!mount.readOnly)warnings[warnings.length-1]+=' (읽기·쓰기)';
 }
 if(input.network==='host')warnings.push('host 네트워크: 컨테이너가 호스트 네트워크 스택을 그대로 씁니다.');
 return warnings;
}
