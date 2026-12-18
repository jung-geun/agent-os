import {z} from 'zod';

/*
 * Project TODOs (migration 0046, apps/control/src/project-todos.ts): a board shared by every conversation of one project — its
 * orchestrator and their sub-agents — so one agent can propose work that another claims and finishes, and the owner can read, add,
 * close or reassign items. Apart from it, a run's own todo list (`todo_write`) is the "session TODO", unchanged.
 * Items are numbered within their project (#1, #2, …): the handle the agents' `project_todo` tool and the CLI use.
 * States: open → claimed (someone took it) → in_progress → done, with blocked (waiting on something) and cancelled on the way.
 */
export const projectTodoLimits={
 /** Items not done or cancelled per project: past it, new items are refused until some are closed. */
 openMax:500,titleMax:200,detailMax:4000,resultMax:4000,commentMax:2000,
 /** Items one list returns (newest change first) and history entries one detail returns. */
 listMax:200,historyMax:100,
} as const;
export const ProjectTodoState=z.enum(['open','claimed','in_progress','blocked','done','cancelled']);
export type ProjectTodoState=z.infer<typeof ProjectTodoState>;
/** States in which an item still needs work (counted against openMax). */
export const projectTodoOpenStates:readonly ProjectTodoState[]=['open','claimed','in_progress','blocked'];
export const ProjectTodoPriority=z.enum(['low','normal','high']);
export type ProjectTodoPriority=z.infer<typeof ProjectTodoPriority>;
export const projectTodoStateLabels:Record<ProjectTodoState,string>={open:'열림',claimed:'맡음',in_progress:'진행 중',blocked:'막힘',done:'완료',cancelled:'취소'};
export const projectTodoPriorityLabels:Record<ProjectTodoPriority,string>={low:'낮음',normal:'보통',high:'높음'};

/**
 * Who proposed, holds or changed an item: the project's orchestrator (its own conversation), one of the project's agents (a
 * sub-agent's conversation), or the owner (web or CLI). `label` is what people read (the agent's task title).
 */
export const ProjectTodoActor=z.object({
 kind:z.enum(['orchestrator','agent','owner']),
 sessionId:z.uuid().nullable().default(null),
 runId:z.uuid().nullable().default(null),
 label:z.string().max(200),
});
export type ProjectTodoActor=z.infer<typeof ProjectTodoActor>;

export const ProjectTodo=z.object({
 id:z.uuid(),projectId:z.uuid(),number:z.number().int().positive(),
 title:z.string(),detail:z.string(),state:ProjectTodoState,priority:ProjectTodoPriority,
 proposedBy:ProjectTodoActor,assignee:ProjectTodoActor.nullable(),
 /** What the one who finished it reported (done), or why it was cancelled. */
 result:z.string().nullable(),
 createdAt:z.string(),updatedAt:z.string(),claimedAt:z.string().nullable(),closedAt:z.string().nullable(),
});
export type ProjectTodo=z.infer<typeof ProjectTodo>;
export const ProjectTodoAction=z.enum(['added','claimed','released','assigned','updated','state','done','cancelled','reopened','comment']);
export const ProjectTodoEvent=z.object({
 id:z.uuid(),todoId:z.uuid(),actor:ProjectTodoActor,action:ProjectTodoAction,
 fromState:ProjectTodoState.nullable(),toState:ProjectTodoState.nullable(),note:z.string().nullable(),at:z.string(),
});
export type ProjectTodoEvent=z.infer<typeof ProjectTodoEvent>;
const counts=z.object({open:z.number().int(),claimed:z.number().int(),in_progress:z.number().int(),blocked:z.number().int(),done:z.number().int(),cancelled:z.number().int()});
export const ProjectTodoProjectRef=z.object({id:z.uuid(),slug:z.string(),name:z.string(),state:z.string(),sessionId:z.uuid()});
/** A project's board: the items the filter asked for and how many there are in each state. */
export const ProjectTodoList=z.object({project:ProjectTodoProjectRef,items:z.array(ProjectTodo),counts,openMax:z.number().int()});
export type ProjectTodoList=z.infer<typeof ProjectTodoList>;
/** The board of the project a conversation belongs to (the chat's side panel); project null: not a project's conversation. */
export const ProjectTodoForSession=z.object({project:ProjectTodoProjectRef.nullable(),items:z.array(ProjectTodo),counts:counts.nullable()});
export type ProjectTodoForSession=z.infer<typeof ProjectTodoForSession>;
export const ProjectTodoDetail=z.object({todo:ProjectTodo,history:z.array(ProjectTodoEvent)});
export type ProjectTodoDetail=z.infer<typeof ProjectTodoDetail>;
/** Which items a list returns: still to do (default), everything, finished ones, or one state. */
export const ProjectTodoFilter=z.enum(['open','all','closed','claimed','in_progress','blocked','done','cancelled']);
export type ProjectTodoFilter=z.infer<typeof ProjectTodoFilter>;

const title=z.string().trim().min(1).max(projectTodoLimits.titleMax);
const detail=z.string().max(projectTodoLimits.detailMax);
/** The owner adds an item (web POST /api/projects/:id/todos, CLI). */
export const ProjectTodoCreate=z.object({title,detail:detail.optional(),priority:ProjectTodoPriority.optional()}).strict();
export type ProjectTodoCreate=z.infer<typeof ProjectTodoCreate>;
/**
 * The owner changes an item (web POST /api/projects/:id/todos/:todo, CLI): its text, priority, state (done and cancelled close it,
 * open reopens it unassigned), whom it is assigned to (`none`, `orchestrator`, `owner`, or a conversation of the project), the result,
 * or a comment. Fields left out stay.
 */
export const ProjectTodoChange=z.object({
 title:title.optional(),detail:detail.optional(),priority:ProjectTodoPriority.optional(),state:ProjectTodoState.optional(),
 assignee:z.union([z.enum(['none','orchestrator','owner']),z.uuid()]).optional(),
 result:z.string().trim().min(1).max(projectTodoLimits.resultMax).optional(),
 comment:z.string().trim().min(1).max(projectTodoLimits.commentMax).optional(),
}).strict();
export type ProjectTodoChange=z.infer<typeof ProjectTodoChange>;

/**
 * The agents' `project_todo` tool (an optional tool of a project's conversations and their sub-agents). Flat fields, like the other
 * tools: `id` is the item number (#12).
 */
export const ProjectTodoToolInput=z.object({
 action:z.enum(['list','show','add','claim','update','done','comment']),
 id:z.union([z.number().int().positive(),z.string().trim().regex(/^#?\d{1,9}$/)]).optional().describe('item number (12 or "#12")'),
 title:title.optional(),
 detail:detail.optional(),
 priority:ProjectTodoPriority.optional(),
 state:z.enum(['in_progress','blocked','open','cancelled']).optional().describe('update: open releases it'),
 text:z.string().trim().min(1).max(projectTodoLimits.resultMax).optional().describe('done: result; comment; blocked/cancelled: why'),
 filter:z.enum(['open','mine','all','closed']).optional(),
}).strict();
export type ProjectTodoToolInput=z.infer<typeof ProjectTodoToolInput>;
