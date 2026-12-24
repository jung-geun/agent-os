import {z} from 'zod';

const id=z.uuid();
const cursor=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const BoardKind=z.enum(['finding','request','objection','decision','blocker','verification']);
export const BoardOutcome=z.enum(['confirmed','refuted','not_checked']);
export type BoardOutcome=z.infer<typeof BoardOutcome>;
export const BoardEvidence=z.object({toolCallId:z.string().min(1).max(120).optional(),path:z.string().trim().min(1).max(320).optional(),commandResult:z.string().trim().min(1).max(540).optional(),time:z.iso.datetime({offset:true}).optional()}).strict()
 .refine(item=>!!(item.path||item.commandResult||item.time||item.toolCallId),'Specify a path, command result or time.');
const VerificationTarget=z.object({worker:id,runId:id,verifier:id,outcome:BoardOutcome.nullable()}).strict();
export const BoardContent=z.object({kind:BoardKind,verification:VerificationTarget.optional(),recipients:z.array(id).max(8),summary:z.string().trim().min(1).max(560),evidence:z.array(BoardEvidence).max(2),confidence:z.enum(['low','medium','high']),reference:cursor.positive().optional()}).strict();
export const BoardInput=z.object({
 action:z.enum(['post','read','request_verification','answer']),graphId:id.optional(),since:cursor.optional(),wait:z.boolean().optional(),independent:z.boolean().optional(),
 kind:BoardKind.optional(),recipients:z.array(id).max(8).optional(),summary:BoardContent.shape.summary.optional(),evidence:BoardContent.shape.evidence.optional(),confidence:BoardContent.shape.confidence.optional(),reference:BoardContent.shape.reference,
 worker:id.optional(),verifier:id.optional(),outcome:BoardOutcome.optional(),
}).strict();
export type BoardInput=z.infer<typeof BoardInput>;
export const BoardMessage=BoardContent.extend({seq:cursor,sender:id,at:z.number(),role:z.enum(['owner','manager'])});
export type BoardMessage=z.infer<typeof BoardMessage>;
export const BoardSnapshot=z.object({
 id,graphId:id.nullable(),independent:z.boolean(),stopped:z.boolean(),createdAt:z.number(),cursor,
 workers:z.array(z.object({sessionId:id,title:z.string(),state:z.string(),runId:id})),messages:z.array(BoardMessage),
 verifications:z.array(z.object({request:cursor,worker:id,runId:id,workState:z.string(),verifier:id,outcome:BoardOutcome.nullable(),answer:cursor.nullable()})),
 measurements:z.object({elapsedMs:z.number(),tokens:z.number(),messages:z.number(),wakeUps:z.number(),verification:z.object({requested:z.number(),confirmed:z.number(),refuted:z.number(),notChecked:z.number()})}),
});
export type BoardSnapshot=z.infer<typeof BoardSnapshot>;
export const BoardList=z.object({items:z.array(BoardSnapshot)});
export type BoardList=z.infer<typeof BoardList>;
