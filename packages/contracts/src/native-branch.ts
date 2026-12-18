import {z} from 'zod';

/**
 * Branches of a main conversation (apps/control/src/native-branch.ts): fork (a new conversation that copies this one up to a
 * message, model context included), rewind (hide the messages from one on, the model forgets them; optionally put back the files the
 * agent's write_file/edit_file changed since) and edit-and-resend (rewind to a message and send a corrected one in its place).
 * Messages are a conversation's main runs; their number is their place among the visible ones that are not commands.
 */

/** Where a forked conversation came from. */
export const NativeForkOrigin=z.object({sessionId:z.uuid(),runId:z.uuid().nullable(),title:z.string().max(200).nullable()}).strict();
export type NativeForkOrigin=z.infer<typeof NativeForkOrigin>;

/** Fork: up to and including the message `runId` (its reply too); without it, the whole conversation (clone). */
export const NativeForkRequest=z.object({runId:z.uuid().optional(),title:z.string().trim().min(1).max(200).optional()}).strict();
export type NativeForkRequest=z.infer<typeof NativeForkRequest>;

/**
 * Rewind to the message `runId`: it and every later message are hidden, and the model's context goes back to just before it.
 * `code` also restores the files the agent changed with write_file/edit_file in those messages; a file changed since by someone else
 * (exec, the owner, another program) is a conflict and is restored only with `force`. `dryRun` returns the plan and changes nothing.
 */
export const NativeRewindRequest=z.object({runId:z.uuid(),code:z.boolean().default(false),
 /** false with `code`: files only (Claude Code's "코드만"): the conversation and the model's context stay as they are. */
 conversation:z.boolean().default(true),
 force:z.boolean().default(false),dryRun:z.boolean().default(false)}).strict().refine(value=>value.conversation||value.code,{message:'대화나 파일 중 하나는 되돌려야 합니다.',path:['code']});
export type NativeRewindRequest=z.input<typeof NativeRewindRequest>;

/** What a rewind does (or would do) to one file. */
export const NativeRewindFile=z.object({
 path:z.string(),
 /** restore: written back; delete: the agent created it, so it is removed; unchanged: already as it was; conflict: changed since the checkpoint; skipped: never kept. */
 action:z.enum(['restore','delete','unchanged','conflict','skipped']),
 reason:z.string().max(300).optional(),
}).strict();
export type NativeRewindFile=z.infer<typeof NativeRewindFile>;

export const NativeRewindResult=z.object({
 /** false: nothing changed (dry run, or conflicts without force). */
 done:z.boolean(),
 rewindId:z.uuid().nullable(),
 /** How many messages (main runs) are hidden. */
 hidden:z.number().int().nonnegative(),
 /** The message rewound to, so the composer can offer it again. */
 prompt:z.string(),
 code:z.boolean(),
 /** Whether the conversation was (or would be) rewound; false for a files-only rewind. */
 conversation:z.boolean().default(true),
 files:z.array(NativeRewindFile),
 /** Whether code restore is possible at all (some kept checkpoint in the hidden part). */
 checkpoints:z.boolean(),
 /** The point lies before a context compaction: what came before it survives only as that summary. */
 summaryOnly:z.boolean(),
 notes:z.array(z.string().max(500)).max(10),
}).strict();
export type NativeRewindResult=z.infer<typeof NativeRewindResult>;

/** Edit-and-resend: rewind to `runId` and send `message` in its place, as a new branch; the original stays as its sibling (`< 1/2 >`). */
export const NativeEditRequest=z.object({runId:z.uuid(),message:z.string().trim().min(1).max(32000),code:z.boolean().default(false),force:z.boolean().default(false),idempotencyKey:z.string().min(1).max(200)}).strict();
export type NativeEditRequest=z.input<typeof NativeEditRequest>;
export const NativeEditResult=z.object({/** null: a repeated request (its run is returned). */rewind:NativeRewindResult.nullable(),runId:z.uuid().nullable(),state:z.string().nullable()}).strict();
export type NativeEditResult=z.infer<typeof NativeEditResult>;

/** Switches to a sibling branch set aside by rewind `rewindId`: what is shown after the branch point now is set aside in its turn. */
export const NativeBranchSwitchRequest=z.object({rewindId:z.uuid()}).strict();
export const NativeBranchSwitchResult=z.object({rewindId:z.uuid().nullable(),restored:z.number().int().nonnegative(),hidden:z.number().int().nonnegative(),note:z.string().max(500)}).strict();
export type NativeBranchSwitchResult=z.infer<typeof NativeBranchSwitchResult>;

/** One message of the tree view. */
export const NativeBranchTurn=z.object({
 runId:z.uuid(),
 /** Its number among the visible messages that are not commands (null for hidden ones and commands). */
 number:z.number().int().positive().nullable(),
 prompt:z.string().max(200),
 state:z.string(),
 hidden:z.boolean(),
 command:z.boolean(),
 /** Files the agent's write_file/edit_file changed in it that a rewind can put back. */
 files:z.number().int().nonnegative(),
 /** Conversations forked at this message. */
 forks:z.array(z.object({sessionId:z.uuid(),title:z.string()}).strict()),
 /** The rewind that hid it (hidden ones), so the folded group can be brought back. */
 rewindId:z.uuid().nullable().default(null),
 /**
  * Edit-and-resend branches at this (visible) message: every branch that grew from the same place, oldest first, `rewindId` null for
  * the one shown. `< index+1/branches.length >`; absent when there is only this one.
  */
 branches:z.array(z.object({rewindId:z.uuid().nullable(),prompt:z.string().max(200),runs:z.number().int().nonnegative()}).strict()).default([]),
}).strict();
export const NativeBranchTree=z.object({
 sessionId:z.uuid(),
 title:z.string(),
 /** The conversations this one was forked from, nearest first. */
 ancestors:z.array(NativeForkOrigin),
 turns:z.array(NativeBranchTurn),
 /** Forks of the whole conversation (clone) or of a message no longer listed. */
 otherForks:z.array(z.object({sessionId:z.uuid(),title:z.string()}).strict()),
}).strict();
export type NativeBranchTree=z.infer<typeof NativeBranchTree>;

/** `/fork [n]`, `/rewind <n> [code] [force]`: the message number, null when none or not a number. */
export function branchNumber(args:string):number|null{
 const first=args.trim().split(/\s+/)[0]??'';
 return /^\d{1,6}$/.test(first)&&Number(first)>0?Number(first):null;
}
/**
 * The options of `/rewind <n> [code|코드|all] [files|파일만] [force|확인]`: `code` (or `all`) rewinds the conversation and the files,
 * `files` only the files (the conversation stays), nothing the conversation only.
 */
export function rewindOptions(args:string):{code:boolean;conversation:boolean;force:boolean}{
 const words=args.trim().toLowerCase().split(/\s+/).slice(1);
 const filesOnly=words.some(word=>word==='files'||word==='파일만'||word==='code-only'||word==='codeonly');
 return {code:filesOnly||words.some(word=>word==='code'||word==='코드'||word==='all'||word==='둘다'),conversation:!filesOnly,force:words.some(word=>word==='force'||word==='확인'||word==='confirm')};
}
