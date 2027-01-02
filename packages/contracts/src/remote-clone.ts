import {z} from 'zod';
import {NativeRole} from './native-agent.ts';

/*
 * `agentos remote` (docs/remote.md): what one installation tells another over SSH, and what a clone carries. Shared by Control
 * (apps/control/src/remote-clone*.ts) and the CLI (scripts/agentos-cli/remote*.ts). Every shape is an allow-list: a kind, a column or a
 * field that is not named here is refused, so nothing is copied because it happened to be there.
 */

/** Raised when the request or the sealed stream changes shape; both sides must speak the same one. */
export const remoteProtocol=1;
/** The first bytes `agentos remote-serve` prints: what a login shell printed before it is skipped. */
export const remoteMark='AOSREMOTE1 ';
export const remoteLimits={
 /** The sealed stream, and the JSON in it. */
 bytes:96*1024*1024,
 /** A request on stdin and an inventory on stdout. */
 request:256*1024,inventory:8*1024*1024,
 credentials:200,sessions:500,
} as const;

export const remoteCredentialKinds=['model','git','mcp','channel'] as const;
export const RemoteCredentialKind=z.enum(remoteCredentialKinds);
export type RemoteCredentialKind=z.infer<typeof RemoteCredentialKind>;
export const remoteCredentialLabels:Record<RemoteCredentialKind,string>={model:'모델 연결',git:'Git 소스',mcp:'MCP 서버',channel:'메신저'};
export const remoteChannels=['discord','telegram','slack','googlechat'] as const;
export const RemoteChannel=z.enum(remoteChannels);
export type RemoteChannel=z.infer<typeof RemoteChannel>;
export const remoteChannelLabels:Record<RemoteChannel,string>={discord:'Discord',telegram:'Telegram',slack:'Slack',googlechat:'Google Chat'};

/** `model:<uuid>`, `git:<source id>`, `mcp:<uuid>`, `channel:<name>`. */
export const RemoteCredentialId=z.string().max(80).regex(/^(?:model:[0-9a-f-]{36}|git:[a-z0-9][a-z0-9-]{0,39}|mcp:[0-9a-f-]{36}|channel:[a-z]{1,20})$/);
export const credentialKindOf=(id:string)=>id.slice(0,id.indexOf(':')) as RemoteCredentialKind;
export const remoteReferences=['env','file','keychain','op'] as const;

/** One credential as it is listed: never a value, never a part of one. */
export const RemoteCredentialItem=z.object({
 id:RemoteCredentialId,kind:RemoteCredentialKind,label:z.string().max(300),detail:z.string().max(400),
 /** The sign-in renews itself with a refresh token that changes: using it in two places can sign one of them out. */
 rotating:z.boolean(),
 /** The value lives outside AgentOS: only the reference is copied. */
 references:z.array(z.enum(remoteReferences)).max(4),
 /** Why it cannot be cloned; null when it can. */
 refused:z.string().max(300).nullable(),
 notes:z.array(z.string().max(300)).max(5),
}).strict();
export type RemoteCredentialItem=z.infer<typeof RemoteCredentialItem>;
export const RemoteSessionItem=z.object({id:z.uuid(),title:z.string().max(300),updatedAt:z.string().max(40),runs:z.number().int().nonnegative(),active:z.boolean(),archived:z.boolean()}).strict();
export type RemoteSessionItem=z.infer<typeof RemoteSessionItem>;
/** The applied database migrations: conversations are copied between equal schemas only. */
export const RemoteSchema=z.object({latest:z.string().max(200),count:z.number().int().nonnegative(),digest:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
export type RemoteSchema=z.infer<typeof RemoteSchema>;
export const RemoteInstallId=z.string().regex(/^i-[0-9a-f]{32}$/);
/** What Control answers; `remote-serve` adds the release it runs from. */
export const RemoteInventory=z.object({protocol:z.number().int().positive(),install:RemoteInstallId,schema:RemoteSchema,credentials:z.array(RemoteCredentialItem).max(1000),sessions:z.array(RemoteSessionItem).max(remoteLimits.sessions),moreSessions:z.number().int().nonnegative()}).strict();
export type RemoteInventory=z.infer<typeof RemoteInventory>;
export const RemoteReport=RemoteInventory.extend({version:z.string().max(60)}).strict();
export type RemoteReport=z.infer<typeof RemoteReport>;

const Key=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** The request a clone starts with. `publicKey` is the receiver's one-time X25519 key; the private half never leaves its memory. */
export const RemoteCloneRequest=z.object({protocol:z.number().int().positive(),publicKey:Key,nonce:Key,credentials:z.array(RemoteCredentialId).max(remoteLimits.credentials),sessions:z.array(z.uuid()).max(remoteLimits.sessions)}).strict()
 .refine(value=>value.credentials.length+value.sessions.length>0,'nothing selected').refine(value=>new Set(value.credentials).size===value.credentials.length&&new Set(value.sessions).size===value.sessions.length,'selected twice');
export type RemoteCloneRequest=z.infer<typeof RemoteCloneRequest>;
/** The status line of `remote-serve` before its payload. */
export const RemoteServeStatus=z.discriminatedUnion('ok',[z.object({ok:z.literal(true)}).strict(),z.object({ok:z.literal(false),code:z.string().max(80),message:z.string().max(1000)}).strict()]);
export type RemoteServeStatus=z.infer<typeof RemoteServeStatus>;

// ---- what a sealed stream holds ------------------------------------------------------------------------------------------------
const Stamp=z.string().min(10).max(40);
const Payload=z.record(z.string(),z.unknown());
/** The stored shapes are validated again by the service that owns them (providers, git-sources, mcp-servers, the channels). */
export const RemoteCredentialPayload=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('model'),id:RemoteCredentialId,connection:Payload}).strict(),
 z.object({kind:z.literal('git'),id:RemoteCredentialId,source:Payload}).strict(),
 z.object({kind:z.literal('mcp'),id:RemoteCredentialId,server:Payload,oauth:Payload.nullable()}).strict(),
 z.object({kind:z.literal('channel'),id:RemoteCredentialId,channel:RemoteChannel,secrets:z.record(z.string().max(40),z.string().min(1).max(20_000))}).strict(),
]);
export type RemoteCredentialPayload=z.infer<typeof RemoteCredentialPayload>;
export const RemoteRun=z.object({
 id:z.uuid(),sessionId:z.uuid(),parentRunId:z.uuid().nullable(),role:NativeRole,prompt:z.string(),promptHash:z.string().regex(/^[0-9a-f]{64}$/),
 state:z.enum(['succeeded','failed','cancelled','interrupted']),finalText:z.string().nullable(),errorCode:z.string().nullable(),errorMessage:z.string().nullable(),model:z.string().nullable(),
 createdAt:Stamp,startedAt:Stamp.nullable(),finishedAt:Stamp.nullable(),
}).strict();
export type RemoteRun=z.infer<typeof RemoteRun>;
export const RemoteSessionPayload=z.object({
 id:z.uuid(),
 /** The conversation first, then its sub-sessions, parents before children. */
 sessions:z.array(z.object({id:z.uuid(),parentId:z.uuid().nullable(),title:z.string().min(1).max(200),titleManual:z.boolean(),createdAt:Stamp,executionHost:z.string().max(300).nullable(),executionHostFingerprint:z.string().max(300).nullable(),transcript:z.array(Payload)}).strict()).min(1).max(5000),
 runs:z.array(RemoteRun).max(50_000),
 events:z.array(z.object({sessionId:z.uuid(),runId:z.uuid(),type:z.string().max(60),payload:Payload,at:Stamp}).strict()),
 /** Files the agent changed on the other computer: their names only, so a rewind can say why it does not touch them. */
 checkpoints:z.array(z.object({sessionId:z.uuid(),runId:z.uuid(),path:z.string().min(1).max(4096),at:Stamp}).strict()),
 attachments:z.array(z.object({id:z.uuid(),runId:z.uuid(),name:z.string().min(1).max(200),mimeType:z.string().max(100),/** base64; null: the file is gone there. */data:z.string().nullable()}).strict()),
 attachmentRoot:z.string().max(4096),
 /** Messages a rewind had hidden there; they stay there. */
 hidden:z.number().int().nonnegative(),
}).strict();
export type RemoteSessionPayload=z.infer<typeof RemoteSessionPayload>;
export const RemoteBundle=z.object({protocol:z.literal(remoteProtocol),install:RemoteInstallId,schema:RemoteSchema,credentials:z.array(RemoteCredentialPayload).max(remoteLimits.credentials),sessions:z.array(RemoteSessionPayload).max(remoteLimits.sessions)}).strict();
export type RemoteBundle=z.infer<typeof RemoteBundle>;

export const RemoteImport=z.object({remote:z.string().min(1).max(64),again:z.boolean(),bundle:RemoteBundle}).strict();
export const RemoteImportItem=z.object({id:z.string().max(80),label:z.string().max(300),outcome:z.enum(['created','skipped','failed']),localId:z.string().max(80).nullable(),notes:z.array(z.string().max(400)).max(30)}).strict();
export type RemoteImportItem=z.infer<typeof RemoteImportItem>;
export const RemoteImportResult=z.object({items:z.array(RemoteImportItem)}).strict();
export type RemoteImportResult=z.infer<typeof RemoteImportResult>;
/** Conversations of an installation that are here already. */
export const RemoteKnownRequest=z.object({install:RemoteInstallId,sessions:z.array(z.uuid()).max(remoteLimits.sessions)}).strict();
export const RemoteKnown=z.object({install:RemoteInstallId,schema:RemoteSchema,sessions:z.record(z.string(),z.string())}).strict();

/** Which side has the older schema, in words for the owner; null when they are equal. */
export function schemaProblem(local:RemoteSchema,remote:RemoteSchema):string|null{
 if(local.digest===remote.digest)return null;
 const side=local.latest===remote.latest?'두 컴퓨터를 같은 버전으로':local.latest<remote.latest?'이 컴퓨터의 AgentOS를':'원격 서버의 AgentOS를';
 return '데이터베이스 구조가 서로 달라 대화를 복제하지 않습니다. '+side+' 업데이트한 뒤 다시 하세요 (이 컴퓨터 '+local.latest.slice(0,4)+' · 원격 '+remote.latest.slice(0,4)+').';
}
