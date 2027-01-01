import {z} from 'zod';

/**
 * GET /api/native-agent/sessions/:id/activity: what an open conversation runs or waits for right now (apps/control session-activity.ts),
 * for the chat's 진행 상황 panel. Display only and read from what already exists: runs, background jobs, monitors, task graphs, terminals
 * and open cards. Not strict: a field a newer Control adds must not break an open page during an update.
 */
export const NativeActivityKind=z.enum(['card','run','agent','job','monitor','graph','terminal']);
export type NativeActivityKind=z.infer<typeof NativeActivityKind>;
export const nativeActivityLabels:Record<NativeActivityKind,string>={card:'확인',run:'실행',agent:'하위 에이전트',job:'명령',monitor:'감시',graph:'작업 그래프',terminal:'터미널'};
export const NativeActivityItem=z.object({
 kind:NativeActivityKind,id:z.string().max(200),
 /** One line, secrets masked. */
 label:z.string().max(300),
 state:z.enum(['running','waiting']),startedAt:z.string().nullable(),
 /** Why it does not go on by itself (a slot, an answer, another task); null while it works. */
 waitsFor:z.string().max(300).nullable(),
 /** What it does now: the tool of a run, the progress of a graph. */
 step:z.string().max(300).nullable(),
 /** The end of a command's output so far, masked. */
 output:z.string().max(2000).nullable(),
 /** The run (and background job of it) this is, for the existing stop routes; null where they do not apply. */
 runId:z.string().nullable(),jobId:z.string().nullable(),
 /** The sub-session of a sub-agent. */
 sessionId:z.string().nullable(),
 /** The development computer a command runs on; null: this one. */
 host:z.string().max(200).nullable(),
 /** Whether 중지 works here (another generation may hold the job). */
 stoppable:z.boolean(),
 /** When a monitor ends by itself. */
 until:z.string().nullable(),
 /** The command that attaches a terminal. */
 attach:z.string().max(400).nullable(),
});
export type NativeActivityItem=z.infer<typeof NativeActivityItem>;
export const NativeSessionActivity=z.object({at:z.string(),items:z.array(NativeActivityItem).max(120)});
export type NativeSessionActivity=z.infer<typeof NativeSessionActivity>;

const waits:readonly RegExp[]=[
 // A shared machine's queue: "다른 작업이 끝나기를 기다립니다", "빈 자리를 기다리는 중", "차례 대기 중".
 /(?:자리|차례|순서|슬롯|작업이 끝나기|잠금).{0,30}(?:기다|대기)/u,
 /\bwaiting (?:for|on|to acquire)\b.{0,80}\b(?:slot|lock|turn|queue|runner|worker|permit|capacity|another (?:job|process|build)|other (?:jobs?|process(?:es)?))\b/i,
 /\b(?:queued|blocked)\b.{0,40}\b(?:behind|slot|lock|position)\b/i,
];
/**
 * What a command's own output says it waits for (a development computer's job slot, a lock): its last line only, so it is gone as soon as
 * the command prints anything else. Null when the last line says nothing of the kind.
 */
export function waitInOutput(output:string|null|undefined):string|null{
 const line=output?.split('\n').map(part=>part.trim()).filter(Boolean).at(-1);
 if(!line||line.length>400)return null;
 return waits.some(pattern=>pattern.test(line))?line.slice(0,300):null;
}
