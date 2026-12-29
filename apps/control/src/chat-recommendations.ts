import {createHash} from 'node:crypto';
import {recommendationLimits as limits,type ChatRecommendation} from '@agent-os/contracts/chat-start';
import {NativeTodoList,parseNativeCommand,type NativeQuestionQueue} from '@agent-os/contracts/native-agent';
import type {Database} from '@agent-os/db';
import {readRequester} from './native-requester.ts';
import {redactSecretText} from './secret-patterns.ts';

/*
 * What the owner could begin a new chat with, from their own unfinished web chats. Fixed rules, no model and no timer; read when the start
 * screen asks. Best first (`rank`), then newest; one per conversation; at most three of one source.
 *  - question  a question or confirmation card waiting for an answer
 *  - graph     a task graph that waits for the owner, or ended with failed tasks
 *  - run       a conversation whose newest run failed or was cut off (one the owner cancelled comes last)
 *  - todo      a conversation that ended normally with open items on its todo list
 * Only main conversations of the web console in which nobody but the owner wrote or started a run lately: no chat channel, member, guest,
 * automation, external agent or project orchestrator; no archived one and nothing older than two weeks.
 * Titles and reasons come from tasks, so they are data: one line, secrets hidden, clipped, and quoted in a draft. They are only shown, or
 * put into the composer for the owner to read, change and send.
 */
const ranks={question:10,graphStuck:20,graphFailed:25,run:30,todo:55,cancelled:60} as const;
interface Candidate extends Omit<ChatRecommendation,'id'> {rank:number;/** What it is about, with its state: a dismissed one stays away until that changes. */key:string}
export interface RecommendationInput {
 db:Database;questions:()=>Promise<NativeQuestionQueue>;knownSecrets:()=>readonly string[];now:number;dismissed:ReadonlySet<string>;
}

const json=(value:unknown):unknown=>{
 if(typeof value!=='string')return value;
 try{return JSON.parse(value);}catch{return null;}
};
const time=(value:unknown)=>value instanceof Date?value.toISOString():String(value??'');
/** Text of a task as one safe line: no control or direction-changing characters, secrets hidden before it is cut. */
export function safeLine(value:unknown,max:number,known:readonly string[]=[]):string{
 let text=redactSecretText(String(value??''));
 for(const secret of known)if(secret.length>=6)text=text.split(secret).join('(비밀값 가림)');
 text=text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu,' ').trim();
 const chars=[...text];
 return chars.length>max?chars.slice(0,max-1).join('')+'…':text;
}
/** Keys of records that are no work of the agent: notices put into a conversation. */
const noticeKey=/^(?:notice:|note:|resume-notice:)/;

export async function collectRecommendations(input:RecommendationInput):Promise<ChatRecommendation[]>{
 const {db,now}=input,known=input.knownSecrets(),line=(value:unknown,max:number)=>safeLine(value,max,known);
 const since=new Date(now-limits.recentDays*86_400_000).toISOString(),found:Candidate[]=[];
 const titleOf=(value:unknown)=>line(value,limits.titleChars)||'제목 없는 대화';
 // The title is never the start of the message: a task's words cannot become a command.
 const draftOf=(title:string,rest:string)=>'지난 대화 "'+title+'"에서 '+rest;
 const unfinished=(title:string)=>draftOf(title,'끝내지 못한 일을 이어서 해 줘. 먼저 어디까지 됐는지 확인해 줘.');

 const mine=new Map<string,string>(),busy=new Set<string>();
 for(const session of await db.sql`SELECT id,title FROM native_sessions WHERE channel='console' AND project_id IS NULL AND parent_session_id IS NULL AND archived_at IS NULL AND updated_at>=${since} ORDER BY updated_at DESC LIMIT 60`){
  const sessionId=String(session.id),title=titleOf(session.title);
  const rows=await db.sql`SELECT r.id,r.state,r.prompt,r.error_message,r.idempotency_key,r.created_at,r.finished_at,(SELECT e.payload FROM native_events e WHERE e.run_id=r.id AND e.type='run.queued' ORDER BY e.seq LIMIT 1) AS queued FROM native_runs r WHERE r.session_id=${sessionId} AND r.role='main' AND r.rewound_at IS NULL ORDER BY r.created_at DESC,r.rowid DESC LIMIT 8`;
  const runs=rows.filter(row=>!noticeKey.test(String(row.idempotency_key??'')));
  // Without a recorded requester a console run is the owner's (native-requester.ts).
  const strangers=runs.some(row=>{
   const requester=readRequester((json(row.queued) as {requester?:unknown}|null)?.requester);
   return requester!==null&&requester.kind!=='owner';
  });
  const run=runs.find(row=>!parseNativeCommand(String(row.prompt??'')));
  if(strangers||!run)continue;
  mine.set(sessionId,title);
  const state=String(run.state),at=time(run.finished_at??run.created_at);
  if(state==='queued'||state==='running'){busy.add(sessionId);continue;}
  if(at<since)continue;
  const [written]=await db.sql`SELECT payload FROM native_events WHERE run_id=${String(run.id)} AND type='tool.start' AND json_extract(payload,'$.name')='todo_write' ORDER BY seq DESC LIMIT 1`;
  const list=NativeTodoList.safeParse((json(written?.payload) as {input?:unknown}|null)?.input);
  // The newest successful result carries the saved list; the input alone is a patch of it.
  const [result]=await db.sql`SELECT payload FROM native_events WHERE run_id=${String(run.id)} AND type='tool.result' AND json_extract(payload,'$.name')='todo_write' AND json_type(payload,'$.todos')='array' ORDER BY seq DESC LIMIT 1`;
  const saved=NativeTodoList.shape.todos.safeParse((json(result?.payload) as {todos?:unknown[]}|null)?.todos?.slice(0,20));
  const todos=saved.success?saved.data:list.success?list.data.todos:[],left=todos.filter(item=>item.status!=='completed');
  if(state==='failed'||state==='interrupted'||state==='cancelled'){
   const what=state==='failed'?'작업이 실패했습니다':state==='interrupted'?'작업이 중간에 끊겼습니다':'취소한 작업입니다';
   const why=what+(todos.length?' · 할 일 '+(todos.length-left.length)+'/'+todos.length:'')+(state==='failed'&&run.error_message?' · '+line(run.error_message,80):'');
   found.push({source:'run',rank:state==='cancelled'?ranks.cancelled:ranks.run,key:'run:'+String(run.id),sessionId,title,why,at,draft:unfinished(title)});
  }else if(left.length){
   const next=line(left[0]!.content,80);
   found.push({source:'todo',rank:ranks.todo,key:'todo:'+String(run.id),sessionId,title,why:'남은 할 일 '+left.length+'개: '+next,at,draft:draftOf(title,'남은 할 일 "'+next+'" 항목을 이어서 해 줘.')});
  }
 }

 for(const item of (await input.questions()).questions){
  // A sub-agent's question is asked in its own conversation; the main one shows it.
  const [row]=await db.sql`SELECT parent_session_id FROM native_sessions WHERE id=${item.sessionId}`;
  const sessionId=String(row?.parent_session_id??item.sessionId),title=mine.get(sessionId);
  if(title)found.push({source:'question',rank:ranks.question,key:'question:'+item.askId,sessionId,title,why:'답을 기다립니다: '+line(item.question.question,100),at:item.askedAt,draft:null});
 }

 for(const row of await db.sql`SELECT id,session_id,title,state,round,stuck_reason,stuck_at,updated_at FROM native_task_graphs WHERE updated_at>=${since} AND (state='running' AND stuck_at IS NOT NULL OR state='failed') ORDER BY updated_at DESC LIMIT 20`){
  const sessionId=String(row.session_id),failed=row.state==='failed',title=titleOf(row.title);
  if(!mine.has(sessionId)||failed&&busy.has(sessionId))continue;
  found.push({source:'graph',rank:failed?ranks.graphFailed:ranks.graphStuck,key:'graph:'+String(row.id)+':'+String(row.round)+':'+String(row.state),sessionId,title,
   why:failed?'작업 그래프의 일부가 실패했습니다':'작업 그래프가 기다립니다'+(row.stuck_reason?': '+line(row.stuck_reason,90):''),at:time(row.stuck_at??row.updated_at),
   // A graph that waits goes on in its own conversation.
   draft:failed?draftOf(mine.get(sessionId)!,'실패한 작업 그래프 "'+title+'"의 원인을 확인하고 이어서 해 줘.'):null});
 }

 found.sort((a,b)=>a.rank-b.rank||b.at.localeCompare(a.at)||a.key.localeCompare(b.key));
 const taken=new Set<string>(),perSource=new Map<string,number>(),items:ChatRecommendation[]=[];
 for(const {rank:_rank,key,...item} of found){
  const id=createHash('sha256').update(key).digest('hex').slice(0,24),count=perSource.get(item.source)??0;
  if(input.dismissed.has(id)||count>=limits.perSource||taken.has(item.sessionId))continue;
  taken.add(item.sessionId);perSource.set(item.source,count+1);
  items.push({...item,id,why:line(item.why,limits.whyChars)});
  if(items.length>=limits.shown)break;
 }
 return items;
}
