import {z} from 'zod';
import {NativeRunState,parseNativeCommand} from './native-agent.ts';

/**
 * Continuing a conversation or a sub-agent whose newest run ended without finishing (interrupted by a restart or crash, failed on a
 * budget or provider error, cancelled, or stopped at a checkpoint question). The continuation is a new run in the SAME session that
 * starts from the saved transcript with a note saying how the previous run ended (see apps/control/src/native-resume.ts).
 */

/** `POST /api/native-agent/sessions/:id/resume`: an optional note for the agent; the request key makes a repeated press start nothing new. */
export const NativeResumeRequest=z.object({note:z.string().trim().max(2000).optional(),expectedRunId:z.uuid().optional(),idempotencyKey:z.string().min(1).max(200).optional()}).strict();
export type NativeResumeRequest=z.infer<typeof NativeResumeRequest>;
/**
 * The continuation run. `created` is false when the same request (key) already started it. `kind` says whether a conversation
 * (`main`) or a sub-agent (`child`) continues; `attached` whether a sub-agent was attached to its parent run, which is still working.
 */
export const NativeResumeAccepted=z.object({runId:z.uuid(),sessionId:z.uuid(),state:NativeRunState,created:z.boolean(),kind:z.enum(['main','child']),attached:z.boolean(),text:z.string().max(2000)}).strict();
export type NativeResumeAccepted=z.infer<typeof NativeResumeAccepted>;

/** Run states the web offers "이어서 진행" for (a checkpoint question is answered in its own card instead). */
export const resumableStates:readonly NativeRunState[]=['failed','interrupted','cancelled'];
export const isResumable=(state:NativeRunState|null|undefined)=>state!=null&&resumableStates.includes(state);

/**
 * `/resume <arg>`: a session id (prefix of at least 4 hex digits, or a whole id) picks an earlier session of a chat channel, as it
 * always did; anything else is a note for the continuation.
 */
export const isResumeWork=(prompt:string)=>prompt!==''&&!parseNativeCommand(prompt);

export const looksLikeSessionId=(args:string)=>/^[0-9a-f]{4,8}$/i.test(args.trim())||/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.trim());
