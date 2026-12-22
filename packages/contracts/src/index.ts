import {AntigravityEffortAliases} from './antigravity-gemini.ts';
import { z } from 'zod';
import { AppError } from './errors.ts';
import {OntologyEvidenceRef,OntologyPublication,OntologyVocabularyPublication} from './ontology.ts';
export * from './ontology.ts';
export const uuid = z.uuid();
export const Harness = z.enum(['pi','claude','codex']);
export const Retention = z.enum(['persistent','ephemeral']);
export const RunState = z.enum(['queued','provisioning','running','waiting_child','waiting_approval','cancelling','succeeded','failed','cancelled','interrupted']);
export type RunState = z.infer<typeof RunState>;
export const terminalStates: readonly RunState[] = ['succeeded','failed','cancelled','interrupted'];
export const Lifecycle = z.enum(['active','draining','deleting','archived']);
export const ErrorCode = z.enum(['unauthorized','forbidden','not_found','invalid_input','idempotency_conflict','revision_conflict','cyclic_wait','capacity_exceeded','agent_draining','session_closed','stale_execution_epoch','resume_state_missing','provider_not_configured','model_unavailable','budget_exceeded','runtime_unavailable','runtime_identity_mismatch','runtime_qualification_failed','memory_unavailable','embedding_unavailable','vault_unavailable','vault_write_unsupported','host_permission_required','channel_configuration_conflict','operation_uncertain','service_unavailable']);
export { AppError } from './errors.ts';
export const ErrorBody = z.object({error:z.object({code:z.string(),message:z.string(),retryable:z.boolean(),details:z.unknown().optional()})});
// Historical knowledge-operation snapshots can retain channel principals after native routing cutover.
export type Principal = {id:string;kind:'owner'|'agent'|'oauth'|'channel';delegated?:true;agentId?:string;runId?:string;sessionId?:string;leaseEpoch?:number;grantId?:string;clientId?:string;permissions:string[];prefixes:string[]};
export const Limits = z.object({maxTurns:z.number().int().min(1).max(1000).default(40),maxTokens:z.number().int().positive().max(2000000).default(100000),timeoutMs:z.number().int().positive().max(86400000).default(1800000)});
export type Limits = z.infer<typeof Limits>;
export const ResourceBinding = z.object({id:uuid,hash:z.string().regex(/^[a-f0-9]{64}$/)});
export const ModelEndpoint = z.object({bindingId:uuid,provider:z.string().min(1),baseUrl:z.url(),model:z.object({id:z.string().min(1),name:z.string().optional(),contextWindow:z.number().int().positive(),maxTokens:z.number().int().positive(),reasoning:z.boolean().default(false)})}).strict();
export const ModelAuthMode = z.enum(['api_key','subscription','connection']);
export const ModelSpec = z.object({id:z.string().min(1),name:z.string().min(1),api:z.string().min(1),provider:z.string().min(1),contextWindow:z.number().int().positive(),maxTokens:z.number().int().positive(),reasoning:z.boolean(),input:z.array(z.enum(['text','image'])),cost:z.object({input:z.number().nonnegative(),output:z.number().nonnegative(),cacheRead:z.number().nonnegative(),cacheWrite:z.number().nonnegative()}),
 /** Reasoning effort levels the model supports (native-agent `supportedEfforts`) and its own default level, when its metadata names one. */
 efforts:z.array(z.enum(['off','minimal','low','medium','high','xhigh'])).max(6).optional(),defaultEffort:z.enum(['off','minimal','low','medium','high','xhigh']).optional(),
 /** Exact effort-specific IDs advertised by agy; omitted for other transports. */
 antigravityEffortAliases:AntigravityEffortAliases.optional()}).strict();
export const AgentProfile = z.object({harness:Harness,model:z.string().min(1).nullable(),provider:z.string().min(1),authMode:ModelAuthMode.default('api_key'),modelConnectionId:uuid.optional(),modelSpec:ModelSpec.optional(),modelEndpoint:ModelEndpoint.optional(),systemPrompt:z.string().max(100000),imageDigest:z.string().regex(/^(?:sha256:[a-f0-9]{64}|[^\s]+@sha256:[a-f0-9]{64})$/),tools:z.array(ResourceBinding).default([]),skills:z.array(ResourceBinding).default([]),prompts:z.array(ResourceBinding).default([]),permissions:z.array(z.string()).default([]),delegateTargets:z.array(uuid).default([]),delegablePermissions:z.array(z.string()).default([]),networkPolicy:z.record(z.string(),z.unknown()).default({}),limits:Limits.default({maxTurns:40,maxTokens:100000,timeoutMs:1800000})}).strict();
export type AgentProfile = z.infer<typeof AgentProfile>;
/** Historical native profiles remain readable, but are never reinterpreted as Pi state. */
export function assertPiExecution(profile:{harness:string;authMode?:string}):void{
 if(profile.harness!=='pi')throw new AppError('model_unavailable','Native Claude/Codex subagent execution is retired. Keep this agent and its transcripts for history; create a new Pi subagent with an approved Pi template and a central provider connection. Native sessions cannot be resumed as Pi.',422);
 if(profile.authMode==='subscription')throw new AppError('provider_not_configured','Pi uses centrally authenticated provider connections for subscriptions. Select authMode connection and a supported central connection; no API billing fallback is performed.',422);
}
export const ContentHash = z.string().regex(/^[a-f0-9]{64}$/);
/** Internal creation shape for spawn paths only: the owner no longer creates sub-agents, and every template version is hash-pinned. */
export const AgentCreate = z.object({name:z.string().trim().min(1).max(100),templateId:uuid,templateHash:ContentHash,retention:Retention.default('persistent'),model:z.string().optional(),provider:z.string().optional(),authMode:ModelAuthMode.optional(),modelConnectionId:uuid.optional()}).strict();
export const SessionCreate = z.object({profileVersion:z.number().int().positive().optional()}).strict();
export const RunSubmit = z.object({prompt:z.string().min(1).max(200000),idempotencyKey:z.string().min(1).max(200),retryOf:uuid.optional()}).strict();
export const RunCancel = z.object({cascade:z.boolean().default(true)}).strict();
export const AgentAction = z.object({action:z.enum(['start','stop','archive','promote'])}).strict();
export const RunInput = z.object({runId:uuid,sessionId:uuid,prompt:z.string(),profileVersion:z.number().int().positive(),checkpoint:z.unknown().optional(),nativeSessionId:z.string().optional(),limits:Limits});
export type RunInput = z.infer<typeof RunInput>;
export type ToolDescriptor = {id:string;description:string;inputSchema:Record<string,unknown>;location:'sandbox'|'host'|'remote';requiredPermissions:string[]};
export type ModelStreamRequest = {context:unknown;options:{maxTokens?:number;temperature?:number;reasoning?:string;sessionId?:string;serviceTier?:'priority';cacheRetention?:'short'|'long'}};
export type ModelStreamEvent = {type:string;[key:string]:unknown};
export type RunContext = {cwd:string;stateDir:string;profile:AgentProfile;tools:ToolDescriptor[];credentialRef:string;credentialEnv:Record<string,string>;mcpUrl:string;mcpToken:string;signal:AbortSignal;invokeTool:(name:string,args:unknown)=>Promise<unknown>;streamModel?:(request:ModelStreamRequest,signal?:AbortSignal)=>AsyncIterable<ModelStreamEvent>};
export const AgentEvent = z.object({type:z.enum(['message.delta','message.final','tool.start','tool.result','run.state','usage','native.session','artifact','native.helper','diagnostic']),payload:z.record(z.string(),z.unknown()),timestamp:z.string().datetime().optional()});
export type AgentEvent = z.infer<typeof AgentEvent>;
export interface HarnessDriver {run(input:RunInput,context:RunContext):AsyncIterable<AgentEvent>;cancel(runId:string):Promise<void>}
export const RunnerFrame = z.object({protocol:z.literal(1),sandboxId:z.string(),generation:z.number().int().positive(),runId:uuid,leaseEpoch:z.number().int().nonnegative(),sourceSeq:z.number().int().nonnegative(),type:z.enum(['run.start','run.cancel','run.inspect','run.adopt','event','event.ack','tool.request','tool.result','model.request','model.event','model.cancel']),payload:z.record(z.string(),z.unknown())});
export type RunnerFrame = z.infer<typeof RunnerFrame>;
export const Pagination = z.object({cursor:z.string().optional(),limit:z.coerce.number().int().min(1).max(100).default(30)});
export const TerminalCreate = z.object({ownerRunId:uuid.optional(),cols:z.number().int().min(10).max(500).default(100),rows:z.number().int().min(2).max(200).default(30)}).strict();
export const HostInvoke = z.object({tool_id:z.string().min(1),input:z.record(z.string(),z.unknown()),idempotency_key:z.string().min(1).max(200)}).strict();
export const ApprovalResolve = z.object({decision:z.enum(['once','scope','deny'])}).strict();
export const SourceRef = z.discriminatedUnion('kind',[z.object({kind:z.literal('knowledge'),id:z.string(),revision:z.string()}),z.object({kind:z.literal('url'),url:z.url()}),z.object({kind:z.literal('run'),run_id:uuid}),z.object({kind:z.literal('artifact'),artifact_id:uuid,sha256:z.string().regex(/^[a-f0-9]{64}$/)}),z.object({kind:z.literal('memory'),memory_id:z.string()}),OntologyEvidenceRef]);
export type SourceRef = z.infer<typeof SourceRef>;
export const KnowledgeName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const KnowledgeReplacement = z.discriminatedUnion('kind',[z.object({kind:z.literal('knowledge'),title:z.string().min(1).max(500),type:KnowledgeName,body:z.string().max(1000000),source_refs:z.array(SourceRef).optional(),ontology:OntologyPublication.optional(),ontology_vocabulary:OntologyVocabularyPublication.optional()}),z.object({kind:z.literal('relation'),source_id:z.string(),relation:KnowledgeName,target_id:z.string(),evidence:z.string().max(100000),source_refs:z.array(SourceRef).optional(),ontology:OntologyPublication.optional()})]);
export const KnowledgeRecord = z.object({title:z.string().min(1).max(500),type:KnowledgeName,body:z.string().max(1000000),source_refs:z.array(SourceRef).optional(),ontology:OntologyPublication.optional(),ontology_vocabulary:OntologyVocabularyPublication.optional(),idempotency_key:z.string().min(1).max(200)}).strict();
export const KnowledgeRevise = z.object({record_id:z.string(),expected_revision:z.string().regex(/^[a-f0-9]{64}$/),replacement:KnowledgeReplacement,idempotency_key:z.string().min(1).max(200)}).strict();
export const KnowledgeLink = z.object({source_id:z.string(),relation:KnowledgeName,target_id:z.string(),evidence:z.string().max(100000),source_refs:z.array(SourceRef).optional(),ontology:OntologyPublication.optional(),idempotency_key:z.string().min(1).max(200)}).strict();
export const KnowledgeSearch = z.object({query:z.string().min(1).max(4000),mode:z.enum(['hybrid','keyword','semantic']).default('hybrid'),limit:z.number().int().min(1).max(100).default(20)}).strict();
export const KnowledgeNeighbors = z.object({id:z.string(),relation:KnowledgeName.optional(),direction:z.enum(['out','in','both']).default('out'),depth:z.number().int().min(1).max(4).default(1),limit:z.number().int().min(1).max(100).default(20)}).strict();
export const MemoryAdd = z.object({text:z.string().min(1).max(100000),idempotency_key:z.string().min(1).max(200)}).strict();
export const MemorySearch = z.object({query:z.string().min(1).max(4000),limit:z.number().int().min(1).max(20).default(20)}).strict();
export const MemoryUpdate = z.object({memory_id:z.string(),expected_revision:z.string().regex(/^[a-f0-9]{64}$/),text:z.string().min(1).max(100000),idempotency_key:z.string().min(1).max(200)}).strict();
export const MemoryDelete = MemoryUpdate.omit({text:true});
export const MemoryLocalWrite = z.object({path:z.string().regex(/^(MEMORY|[0-9]{4}-[0-9]{2}-[0-9]{2})\.md$/),expected_revision:z.string().nullable(),content:z.string().max(1000000)}).strict();
export const InternalTools = {
 agent_spawn:z.object({template_id:uuid,template_hash:ContentHash,task:z.string().min(1),context_refs:z.array(z.string()).optional(),idempotency_key:z.string().min(1)}).strict(),
 agent_send:z.object({session_id:uuid,message:z.string().min(1),idempotency_key:z.string().min(1)}).strict(),
 agent_wait:z.object({run_id:uuid,timeout_ms:z.number().int().min(1).max(60000).default(30000)}).strict(),
 agent_status:z.object({agent_id:uuid.optional(),session_id:uuid.optional(),run_id:uuid.optional()}).strict(),
 agent_cancel:z.object({run_id:uuid,cascade:z.boolean().default(true)}).strict(),agent_close:z.object({session_id:uuid}).strict()
};
const SpawnTask = z.string().min(1).max(12000), SpawnKey = z.string().min(1).max(200);
export const SubagentBundleName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64);
/** Main-agent (non-Pi) sub-agent lifecycle. Children are always ephemeral, pinned to one template version, and only visible to their creator. */
export const SubagentControl = z.discriminatedUnion('action',[
 z.object({action:z.literal('list')}).strict(),
 /** model_connection_id+model select a central provider connection only for templates that do not pin their own model; pinned templates refuse them. */
 z.object({action:z.literal('spawn'),template_id:uuid,template_hash:ContentHash,task:SpawnTask,idempotency_key:SpawnKey,model_connection_id:uuid.optional(),model:z.string().min(1).max(256).optional()}).strict(),
 z.object({action:z.literal('relaunch'),bundle_id:uuid,bundle_hash:ContentHash,task:SpawnTask,idempotency_key:SpawnKey}).strict(),
 z.object({action:z.literal('status'),agent_id:uuid.optional(),run_id:uuid.optional()}).strict(),
 z.object({action:z.literal('wait'),run_id:uuid,timeout_ms:z.number().int().min(1).max(60000).default(30000)}).strict(),
 z.object({action:z.literal('cancel'),run_id:uuid,cascade:z.boolean().default(true)}).strict(),
 z.object({action:z.literal('close'),session_id:uuid}).strict(),
 z.object({action:z.literal('bundle'),agent_id:uuid,name:SubagentBundleName,description:z.string().trim().min(1).max(4000).optional(),expected_hash:ContentHash.nullable()}).strict(),
]);
export type SubagentControl = z.infer<typeof SubagentControl>;
export * from './vz-sandbox.ts';
