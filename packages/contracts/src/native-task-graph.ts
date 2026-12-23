import {z} from 'zod';

/*
 * Task graphs of a conversation as the console reads them (GET /api/native-agent/sessions/:id/task-graphs; apps/control
 * native-task-graph.ts runs them, docs/task-graphs.md). Not strict: a field a newer Control adds must not break an open page.
 */
export const taskGraphStates=['running','succeeded','failed','cancelled'] as const;
export const taskGraphNodeStates=['pending','running','succeeded','failed','blocked','cancelled'] as const;
export type TaskGraphState=typeof taskGraphStates[number];
export type TaskGraphNodeState=typeof taskGraphNodeStates[number];

export const NativeTaskGraphNode=z.object({
 id:z.string().max(128),title:z.string().max(200),role:z.enum(['coding','task']),state:z.enum(taskGraphNodeStates),
 dependsOn:z.array(z.string().max(128)).max(100),
 /** How often it was started (a retry of a failed one counts). */
 attempt:z.number().int().nonnegative(),
 /** The sub-agent that works or worked on it: its run and its own conversation. */
 runId:z.string().nullable(),sessionId:z.string().nullable(),
 startedAt:z.string().nullable(),finishedAt:z.string().nullable(),
 error:z.string().max(1000).nullable(),
 /** Why a task that could start does not (a limit, plan mode, a confirmation card). */
 waiting:z.string().max(1000).nullable(),
});
export type NativeTaskGraphNode=z.infer<typeof NativeTaskGraphNode>;
export const NativeTaskGraph=z.object({
 id:z.uuid(),title:z.string().max(200),state:z.enum(taskGraphStates),concurrency:z.number().int().positive(),
 /** Set while it only waits for the owner. */
 stuck:z.string().max(1000).nullable(),
 createdAt:z.string(),finishedAt:z.string().nullable(),nodes:z.array(NativeTaskGraphNode).max(100),
});
export type NativeTaskGraph=z.infer<typeof NativeTaskGraph>;
export const NativeTaskGraphList=z.object({items:z.array(NativeTaskGraph).max(20)});
export type NativeTaskGraphList=z.infer<typeof NativeTaskGraphList>;

export const taskGraphNodeWord:Readonly<Record<TaskGraphNodeState,string>>={pending:'대기',running:'작업 중',succeeded:'완료',failed:'실패',blocked:'막힘',cancelled:'취소됨'};
export const taskGraphWord:Readonly<Record<TaskGraphState,string>>={running:'진행 중',succeeded:'완료',failed:'일부 실패',cancelled:'취소됨'};

/** "완료 2/5 · 작업 중 b, c · 대기 d · 실패 a": one line for lists that show a graph as one item. */
export function taskGraphLine(nodes:readonly Pick<NativeTaskGraphNode,'id'|'state'>[],max=400):string{
 const of=(state:TaskGraphNodeState)=>nodes.filter(node=>node.state===state).map(node=>node.id);
 const parts=['완료 '+of('succeeded').length+'/'+nodes.length,...(['running','pending','failed','blocked','cancelled'] as const).flatMap(state=>{
  const ids=of(state);return ids.length?[taskGraphNodeWord[state]+' '+ids.slice(0,6).join(', ')+(ids.length>6?' 외 '+(ids.length-6)+'개':'')]:[];
 })];
 const text=parts.join(' · ');
 return text.length>max?text.slice(0,max-1)+'…':text;
}
