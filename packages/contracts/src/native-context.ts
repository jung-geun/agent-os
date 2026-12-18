import {z} from 'zod';

/**
 * What the next model request of a conversation carries, part by part, for the chat's side panel (컨텍스트), with the compaction
 * setting and the workspace the agent works in (환경). Every token count is an estimate from sizes (`estimated`); when the provider
 * measured the conversation (`measured`), the parts are scaled so they add up to that count exactly.
 */

/** The automatic compaction threshold when the owner has not chosen one: a share of the model's context window. */
export const defaultCompactAt=0.45;
/** The thresholds the side panel offers (a share of the window); the setting accepts any value in [min, max]. */
export const compactAtChoices=[0.3,0.45,0.6,0.75,0.85] as const;
export const compactAtRange={min:0.3,max:0.9} as const;

export const NativeContextPartKey=z.enum(['messages','toolResults','images','summary','system','tools','memoryTools','extraTools','memory']);
export type NativeContextPartKey=z.infer<typeof NativeContextPartKey>;
const count=z.number().int().nonnegative();
export const NativeContextPart=z.object({
 key:NativeContextPartKey,label:z.string().max(60),
 /** Estimated tokens (scaled to the measured total when there is one). */
 tokens:count,
 /** `standing`: rebuilt for every request, never summarized (prompt, tools, guides). `conversation`: the transcript. */
 group:z.enum(['standing','conversation']),
 /** How many messages, blocks or tools make up the part. */
 count:count,
 /** The tools of a tool part, each with its own estimate. */
 items:z.array(z.object({name:z.string().max(120),tokens:count}).strict()).max(200).optional(),
}).strict();
export type NativeContextPart=z.infer<typeof NativeContextPart>;

export const NativeContextCompaction=z.object({
 /** The share of the window at which a conversation is compacted automatically; `auto` when it is the default. */
 threshold:z.number().min(0).max(1),auto:z.boolean(),
 thresholdTokens:count,
 /** Room above the threshold, held back so a reply always fits (window − max(threshold, used)). */
 bufferTokens:count,
 /** Room left before the threshold. used + free + buffer = window. */
 freeTokens:count,
 count:count,failed:count,
 last:z.object({at:z.string(),trigger:z.string().max(20),contextBefore:count,contextAfter:count,savedPercent:z.number(),summarizedMessages:count}).strict().nullable(),
}).strict();

/**
 * An instruction file (native-instructions.ts): `bytes` is its size on disk; the optional fields say what went into the system prompt
 * (injectedBytes 0: nothing, the limit was reached), from where (scope; `import`: an @path import of `importedFrom`) and whether it
 * was wrapped as untrusted.
 */
export const NativeContextInstructions=z.object({name:z.string().max(100),path:z.string().max(4096),bytes:count,preview:z.string().max(4100),truncated:z.boolean(),
 injectedBytes:count.optional(),scope:z.enum(['user','home','project','local','import']).optional(),trust:z.enum(['trusted','untrusted']).optional(),importedFrom:z.string().max(4096).optional()}).strict();
/** What the instruction files, the output style and the owner's standing instructions put into the prompt of the next run. */
export const NativeContextInstructionState=z.object({
 enabled:z.boolean(),bytes:count,limitBytes:count,truncated:z.boolean(),
 skipped:z.array(z.object({path:z.string().max(4096),reason:z.enum(['outside','missing','cycle','depth','protected','limit'])}).strict()).max(40),
 outputStyle:z.string().max(60),userInstructions:z.boolean(),
}).strict();
export const NativeContextWorkspace=z.object({
 host:z.string().max(255),platform:z.string().max(40),home:z.string().max(4096),root:z.string().max(4096),
 /** The git repository the workspace is in, and its checked-out branch (or short commit when detached). */
 git:z.object({root:z.string().max(4096),branch:z.string().max(255),detached:z.boolean()}).strict().nullable(),
 /** Instruction files that go into the system prompt (AGENTS.md, CLAUDE.md …, docs/instructions.md), in prompt order. */
 instructions:z.array(NativeContextInstructions).max(40),
 instructionState:NativeContextInstructionState.optional(),
}).strict();

export const NativeContextReport=z.object({
 sessionId:z.uuid().nullable(),
 estimated:z.literal(true),
 /** True when `contextTokens` is the provider's count from the conversation's newest reply; false: the sum of the estimates. */
 measured:z.boolean(),
 contextTokens:count,
 /** 0 when no model is chosen. */
 contextWindow:count,
 model:z.object({id:z.string().max(256),name:z.string().max(256).nullable()}).strict().nullable(),
 parts:z.array(NativeContextPart).max(12),
 compaction:NativeContextCompaction,
 /** Built-in tools, Agent Vault tools and tools added by other parts of AgentOS (automation), by name. */
 tools:z.object({builtin:z.array(z.string().max(120)).max(100),memory:z.array(z.string().max(120)).max(100),extra:z.array(z.string().max(120)).max(100),browser:z.boolean()}).strict(),
 workspace:NativeContextWorkspace,
}).strict();
export type NativeContextReport=z.infer<typeof NativeContextReport>;
