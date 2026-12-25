import type {Database} from '@agent-os/db';
import type {NativeBackgroundCounts,NativeBackgroundItem,NativeSessionBackground} from '@agent-os/contracts/native-agent';
import type {TerminalWork} from './agent-terminals.ts';
import {jobMarks,type BackgroundJob} from './native-async.ts';
import {redactSecretText} from './secret-patterns.ts';

/*
 * What a conversation started that still runs after its last run ended: detached jobs (native-detached-jobs.ts), sub-agents queued or
 * running, task graphs with work left (native-task-graph.ts, counted as one job each) and terminals it or its sub-agents made that still work (AgentTerminals.working, one shared snapshot). A sub-agent's
 * terminal counts for the sub-agent's own session and for its main conversation.
 * Display only: the session list, the open conversation, `pane list` and the TUI's task list read it. Run limits, draining, updates,
 * restart and housekeeping keep counting runs and jobs themselves (ownedWork, agent.limits) and never read this.
 */
export interface BackgroundSource {
 db:Database;
 jobs:()=>readonly {conversationId:string;parentRunId:string;job:BackgroundJob}[];
 terminals?:(()=>Promise<TerminalWork[]>)|undefined;
}
export interface SessionTerminal {work:TerminalWork;
 /** The session that made it, and the conversation that session belongs to (the same one unless a sub-agent made it). */
 sessionId:string;mainId:string;mainTitle:string;archived:boolean}

const itemLimit=50;
const line=(value:unknown,max=120)=>{const flat=redactSecretText(String(value??'')).replace(/\s+/g,' ').trim();return flat.length>max?flat.slice(0,max-1)+'…':flat;};
const at=(value:unknown)=>{const time=value?Date.parse(String(value)):NaN;return Number.isFinite(time)?new Date(time).toISOString():null;};

/** Working terminals whose label names a session that exists; any other label (owner, a deleted conversation) belongs to none. */
export async function sessionTerminals(source:BackgroundSource):Promise<SessionTerminal[]>{
 const works=await source.terminals?.().catch(()=>[])??[];
 if(!works.length)return [];
 const rows=await source.db.sql`SELECT s.id,coalesce(p.id,s.id) AS main,coalesce(p.title,s.title) AS title,coalesce(p.archived_at,s.archived_at) AS archived
  FROM native_sessions s LEFT JOIN native_sessions p ON p.id=s.parent_session_id WHERE s.id IN ${source.db.sql([...new Set(works.map(work=>work.createdBy))])}`;
 const sessions=new Map(rows.map(row=>[String(row.id),row]));
 return works.flatMap(work=>{const row=sessions.get(work.createdBy);return row?[{work,sessionId:work.createdBy,mainId:String(row.main),mainTitle:String(row.title??''),archived:!!row.archived}]:[];});
}

/** Open background work per session; a session without any is absent. */
export async function backgroundCounts(source:BackgroundSource):Promise<Map<string,NativeBackgroundCounts>>{
 const counts=new Map<string,NativeBackgroundCounts>();
 const add=(id:string,kind:keyof NativeBackgroundCounts)=>{const item=counts.get(id)??{jobs:0,agents:0,terminals:0};item[kind]++;counts.set(id,item);};
 const [terminals,graphs,agents]=await Promise.all([sessionTerminals(source),
  source.db.sql`SELECT session_id FROM native_task_graphs WHERE state='running'`,
  source.db.sql`SELECT DISTINCT s.id,s.parent_session_id AS parent FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.state IN ('queued','running') AND s.parent_session_id IS NOT NULL`]);
 for(const row of agents)add(String(row.parent),'agents');
 for(const {conversationId} of source.jobs())add(conversationId,'jobs');
 for(const row of graphs)add(String(row.session_id),'jobs');
 for(const item of terminals)for(const id of new Set([item.sessionId,item.mainId]))add(id,'terminals');
 return counts;
}

/** The same work of one session, listed: terminals, sub-agents, jobs; the longest running first in each. */
export async function sessionBackground(source:BackgroundSource,id:string):Promise<NativeSessionBackground>{
 const [terminals,graphs,agents]=await Promise.all([sessionTerminals(source),
  source.db.sql`SELECT g.id,g.title,g.created_at,(SELECT count(*) FROM native_task_graph_nodes n WHERE n.graph_id=g.id) AS nodes,(SELECT count(*) FROM native_task_graph_nodes n WHERE n.graph_id=g.id AND n.state='succeeded') AS done
   FROM native_task_graphs g WHERE g.session_id=${id} AND g.state='running' ORDER BY g.created_at`,
  source.db.sql`SELECT s.id,s.title,min(coalesce(r.started_at,r.created_at)) AS started FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE s.parent_session_id=${id} AND r.state IN ('queued','running') GROUP BY s.id ORDER BY started`]);
 const own=terminals.filter(item=>item.sessionId===id||item.mainId===id).sort((a,b)=>String(a.work.startedAt).localeCompare(String(b.work.startedAt))),jobs=source.jobs().filter(item=>item.conversationId===id);
 const items:NativeBackgroundItem[]=[
  ...own.map(({work})=>({kind:'terminal' as const,id:'terminal:'+work.address,label:work.label,startedAt:work.startedAt,sessionId:null,address:work.address,attach:work.attach})),
  ...agents.map(row=>({kind:'agent' as const,id:'agent:'+String(row.id),label:line(row.title)||'하위 에이전트',startedAt:at(row.started),sessionId:String(row.id),address:null,attach:null})),
  ...graphs.map(row=>({kind:'job' as const,id:'graph:'+String(row.id),label:'작업 그래프 '+line(row.title,90)+' · '+Number(row.done)+'/'+Number(row.nodes),startedAt:at(row.created_at),sessionId:null,address:null,attach:null})),
  ...jobs.map(({job,parentRunId})=>({kind:'job' as const,id:'job:'+parentRunId+':'+job.id,label:(line(job.label)||job.tool)+jobMarks(job),startedAt:new Date(job.startedAt).toISOString(),sessionId:null,address:null,attach:null})),
 ];
 return {jobs:jobs.length+graphs.length,agents:agents.length,terminals:own.length,items:items.slice(0,itemLimit)};
}
