import {z} from 'zod';

export const TaskStatus=z.enum(['planned','in_progress','waiting_on_owner','waiting_on_work','blocked','interrupted','done','dropped','deferred','removed']);
export const taskStatusLabels:Record<z.infer<typeof TaskStatus>,string>={planned:'계획됨',in_progress:'진행 중',waiting_on_owner:'소유자 응답 대기',waiting_on_work:'작업 대기',blocked:'막힘',interrupted:'중단됨',done:'완료',dropped:'제외됨(이전 기록)',deferred:'미룸',removed:'제거됨'};
export const TaskFilters=z.object({status:TaskStatus.or(z.enum(['open','all'])).default('open'),q:z.string().trim().max(200).default('')});
export const TaskPageQuery=TaskFilters.extend({limit:z.coerce.number().int().min(1).max(100).default(40),offset:z.coerce.number().int().min(0).max(1_000_000).default(0)});
export type TaskFilters=z.infer<typeof TaskFilters>;
export const PipelineTask=z.object({
 id:z.string(),kind:z.enum(['request','todo','child']),title:z.string(),origin:z.string(),conversation:z.string(),project:z.string().nullable(),projectId:z.string().nullable(),
 status:TaskStatus,updatedAt:z.string(),reason:z.string().nullable(),nextStep:z.string().nullable(),
 sessionId:z.uuid(),rootSessionId:z.uuid(),runId:z.uuid(),originRunId:z.uuid(),branch:z.string().nullable(),canContinue:z.boolean(),ledgerId:z.string().nullable().optional(),
});
export type PipelineTask=z.infer<typeof PipelineTask>;
export const PipelinePage=z.object({items:z.array(PipelineTask),nextOffset:z.number().int().nullable()});
export type PipelinePage=z.infer<typeof PipelinePage>;
export const PipelineContinue=z.object({id:z.string().min(1).max(512),runId:z.uuid(),idempotencyKey:z.uuid()}).strict();
export function taskQuery(filters:TaskFilters,offset=0){return new URLSearchParams({...filters,offset:String(offset)}).toString();}
export function taskConversationLink(item:Pick<PipelineTask,'rootSessionId'>){return '/task-console?session='+encodeURIComponent(item.rootSessionId);}
