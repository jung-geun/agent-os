import {ModelReply} from './native-reply.ts';
import {z} from 'zod';
import {validateTaskDag} from './project-task-dag.ts';

/*
 * "Neon plans, AgentOS executes" (docs/orchestrators.md, last section). Gemini Pro Orchestrator (Neon) runs through the owner's own
 * Antigravity CLI and only returns text, so it is asked for a plan and nothing else: a small task graph that the owner reviews on a
 * card (`/neon <목표>`) or that the main agent gets as an untrusted tool result (`neon_plan`, only while the conversation's switch is
 * on). Server: apps/control/src/neon-plans.ts. Web: apps/web/src/neon-plan.tsx. A plan is another model's words: it never grants a
 * permission and never starts anything by itself.
 */

export const neonPlanLimits={
 /** What is sent: the goal, and at most this much of the requester's own recent messages (or of the main agent's note). */
 goalChars:2000,contextChars:1800,contextMessages:4,messageChars:450,
 /** Longer messages are left out whole: they are usually pasted files, logs or expanded commands. */
 skipMessageChars:2000,
 /** What is accepted back. */
 replyChars:60_000,planChars:24_000,draftChars:8000,
 nodes:20,idChars:40,titleChars:120,taskChars:1500,checkChars:400,listItems:10,listChars:300,
 /** One attempt, and the single repair of an answer that was not a valid plan. */
 attemptTimeoutMs:120_000,repairTimeoutMs:60_000,
 /** `neon_plan` calls of one run, and plans asked for at the same time in one Control. */
 callsPerRun:2,atOnce:2,
} as const;
const limits=neonPlanLimits;

/**
 * Characters nobody sees: controls (but tab and newline), zero-width and direction marks and Unicode "tag"
 * letters. A plan is approved by reading it, so what cannot be read is taken out before it is shown, stored or run.
 */
const unseen=/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;
export const neonVisible=(text:string)=>text.replace(unseen,'');
const line=(max:number)=>z.string().transform(neonVisible).pipe(z.string().trim().min(1).max(max));
/** One step. `id` and `dependsOn` are those of TaskDagNode (project-task-dag.ts), so a DAG executor can take the nodes as they are. */
export const NeonPlanNode=z.object({
 id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).max(limits.idChars),
 title:line(limits.titleChars),task:line(limits.taskChars),
 /** spawn_agent's roles: software changes, or research and other chores. */
 role:z.enum(['coding','task']),
 dependsOn:z.array(z.string().max(limits.idChars)).max(limits.nodes-1),
 check:line(limits.checkChars),
}).strict();
export type NeonPlanNode=z.infer<typeof NeonPlanNode>;
export const NeonPlan=z.object({
 nodes:z.array(NeonPlanNode).min(1).max(limits.nodes),
 assumptions:z.array(line(limits.listChars)).max(limits.listItems),
 risks:z.array(line(limits.listChars)).max(limits.listItems),
}).strict().superRefine((plan,context)=>{
 try{validateTaskDag({nodes:plan.nodes,concurrency:1});}
 catch(error){context.addIssue({code:'custom',path:['nodes'],message:error instanceof Error?error.message:'invalid graph'});}
 if(JSON.stringify(plan).length>limits.planChars)context.addIssue({code:'custom',path:[],message:'the plan is longer than '+limits.planChars+' characters'});
});
export type NeonPlan=z.infer<typeof NeonPlan>;

/** The plan in a model's reply (a JSON object, also inside a code fence or a sentence), or why there is none. */
export function readNeonPlan(text:string):{ok:true;plan:NeonPlan}|{ok:false;problem:string}{
 if(text.length>limits.replyChars)return {ok:false,problem:'the reply is longer than '+limits.replyChars+' characters'};
 const start=text.indexOf('{'),end=text.lastIndexOf('}');
 if(start<0||end<=start)return {ok:false,problem:'the reply holds no JSON object'};
 let value:unknown;
 try{value=JSON.parse(text.slice(start,end+1));}catch{return {ok:false,problem:'the reply is not valid JSON'};}
 const parsed=NeonPlan.safeParse(value);
 if(parsed.success)return {ok:true,plan:parsed.data};
 return {ok:false,problem:parsed.error.issues.slice(0,5).map(issue=>(issue.path.join('.')||'plan')+': '+issue.message).join('; ').slice(0,600)};
}

/** The steps by when they can start: the first group depends on nothing, each later one only on groups before it. */
export function neonPlanStages(plan:Pick<NeonPlan,'nodes'>):NeonPlanNode[][]{
 const level=new Map<string,number>(),left=[...plan.nodes];
 while(left.length){
  const ready=left.filter(node=>node.dependsOn.every(id=>level.has(id)));
  if(!ready.length)break; // not possible for a validated plan
  for(const node of ready){level.set(node.id,1+Math.max(-1,...node.dependsOn.map(id=>level.get(id)!)));left.splice(left.indexOf(node),1);}
 }
 const stages:NeonPlanNode[][]=[];
 for(const node of plan.nodes)(stages[level.get(node.id)??0]??=[]).push(node);
 return stages.filter(Boolean);
}
export const neonRoleLabels:Record<NeonPlanNode['role'],string>={coding:'코딩',task:'조사·작업'};

/** The plan as plain text, in dependency order: what the executing model reads, and (through `clean`) what chat surfaces show. */
export function neonPlanText(plan:NeonPlan,clean:(text:string)=>string=text=>text):string{
 const rows:string[]=[];let number=0;
 neonPlanStages(plan).forEach((stage,index)=>{
  rows.push('단계 '+(index+1)+(stage.length>1?' (함께 진행 가능 '+stage.length+'개)':''));
  for(const node of stage)rows.push((++number)+'. '+clean(node.title)+' ['+node.id+'] · '+neonRoleLabels[node.role]+(node.dependsOn.length?' · 먼저: '+node.dependsOn.join(', '):''),'   할 일: '+clean(node.task),'   확인: '+clean(node.check));
 });
 if(plan.assumptions.length)rows.push('가정',...plan.assumptions.map(item=>'- '+clean(item)));
 if(plan.risks.length)rows.push('위험',...plan.risks.map(item=>'- '+clean(item)));
 return rows.join('\n');
}
/** The steps in the order neonPlanText numbers them (`/neon edit <번호> …`). */
export const neonPlanOrder=(plan:Pick<NeonPlan,'nodes'>):NeonPlanNode[]=>neonPlanStages(plan).flat();

/** What `/neon …` asks. A goal is anything that is not one of the short words. */
export type NeonCommand={kind:'status'|'on'|'off'|'run'|'discard'|'cancel'}|{kind:'edit';step:number;task:string}|{kind:'plan';goal:string};
export function parseNeonCommand(args:string):NeonCommand{
 const text=args.trim(),word=text.toLowerCase();
 if(!text||word==='status'||text==='상태')return {kind:'status'};
 if(word==='on'||text==='켜기')return {kind:'on'};
 if(word==='off'||text==='끄기')return {kind:'off'};
 if(word==='run'||text==='실행')return {kind:'run'};
 if(word==='discard'||text==='버리기')return {kind:'discard'};
 if(word==='cancel'||text==='취소')return {kind:'cancel'};
 const edit=/^(?:edit|수정)\s+(\d{1,2})\s+([\s\S]+)$/i.exec(text);
 if(edit)return {kind:'edit',step:Number(edit[1]),task:edit[2]!.trim()};
 return {kind:'plan',goal:text};
}

/** What leaves this computer when Neon is asked, in the words every surface shows. */
export const neonSends:readonly string[]=[
 '적은 목표 (최대 '+limits.goalChars.toLocaleString('en-US')+'자)',
 '이 대화에서 소유자·관리자가 최근에 보낸 메시지 최대 '+limits.contextMessages+'개의 앞부분 (합계 '+limits.contextChars.toLocaleString('en-US')+'자까지, 코드 블록과 긴 메시지는 제외)',
 '비밀값 모양과 알려진 비밀값은 지우고 보냅니다',
];
export const neonNeverSends='에이전트의 답·도구 결과·파일·기억(vault)·전체 대화는 보내지 않습니다.';

/** `planning`: Neon works on it. `ready`: a valid plan to review. `draft`: not a valid plan, its text only. `failed`: no answer (`reason`). */
export const NeonPlanState=z.enum(['planning','ready','draft','failed']);
export type NeonPlanState=z.infer<typeof NeonPlanState>;
/** Not strict, here and below: a client of an older or newer Control keeps reading the parts it knows. */
export const NeonPlanCard=z.object({
 id:z.uuid(),
 /** Counts the owner's edits; an action names the revision it was shown. */
 revision:z.number().int().nonnegative(),
 state:NeonPlanState,goal:z.string(),
 plan:NeonPlan.nullable(),draft:z.string().nullable(),reason:z.string().nullable(),
 /** The current model was asked to plan instead (after a failure). */
 fallback:z.boolean().default(false),
 startedAt:z.string(),durationMs:z.number().nonnegative().nullable(),
 /** Tokens as the CLI reported them; null: it did not say. */
 tokens:z.number().int().nonnegative().nullable(),
 reply:ModelReply.optional().catch(undefined),
});
export type NeonPlanCard=z.infer<typeof NeonPlanCard>;
/** `GET /api/native-agent/sessions/:id/neon` and the answer of every change to it. */
export const NeonView=z.object({
 enabled:z.boolean(),
 /** Whether the Antigravity connection offers the model now, and the sentence shown when it does not. */
 ready:z.boolean(),reason:z.string().nullable(),connection:z.string().nullable(),
 model:z.string(),card:NeonPlanCard.nullable(),
});
export type NeonView=z.infer<typeof NeonView>;
export const NeonSwitch=z.object({enabled:z.boolean()}).strict();
export const NeonPlanRequest=z.object({goal:line(limits.goalChars)}).strict();
export const NeonPlanAction=z.object({planId:z.uuid(),revision:z.number().int().nonnegative()}).strict();
export const NeonPlanEdit=NeonPlanAction.extend({plan:NeonPlan}).strict();
