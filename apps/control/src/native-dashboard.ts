import type {Database} from '@agent-os/db';
import {NativeDashboard,NativeDashboardQuery,dashboardRecentMs,type NativeDashboardChannel,type NativeDashboardEnded,type NativeDashboardError,type NativeDashboardQuestion,type NativeDashboardWork} from '@agent-os/contracts/native-dashboard';
import {statusbarChannel,type NativeStatusbarChannel} from '@agent-os/contracts/native-statusbar';
import {ModelReply} from '@agent-os/contracts/native-reply';
import {localDayStart} from './native-statusbar.ts';
import {collectUsagePage} from './native-dashboard-usage.ts';

/** The agent chat's 대시보드 (GET /api/native-agent/dashboard): small indexed reads of the runs and events tables, nothing cached. */
const iso=(at:number)=>new Date(at).toISOString();
const ms=(value:unknown)=>value instanceof Date?value.getTime():value===null||value===undefined?Number.NaN:Date.parse(String(value));
const text=(value:unknown)=>typeof value==='string'?value:value===null||value===undefined?null:String(value);
const clip=(value:string,max:number)=>{const one=value.replace(/\s+/g,' ').trim();return one.length>max?one.slice(0,max-1)+'…':one;};
const listLimit=20;
const toolLabels:Record<string,string>={exec:'명령 실행',read_file:'파일 읽기',write_file:'파일 쓰기',edit_file:'파일 수정',list_dir:'폴더 보기',browser:'브라우저',spawn_agent:'하위 에이전트 시작',wait_agent:'하위 에이전트 대기',memory_search:'기억 검색',memory_remember:'기억 저장',todo_write:'할 일 갱신',ask_user:'질문'};
const field=(input:unknown,key:string)=>typeof input==='object'&&input!==null&&typeof (input as Record<string,unknown>)[key]==='string'?(input as Record<string,string>)[key]!:'';

/** One line for the newest step of a run: "명령 실행: npm test", "답변 작성 중", or null. */
export function doingLine(type:string|null,payload:unknown):string|null{
 if(!type)return null;
 const data=(typeof payload==='object'&&payload!==null?payload:{}) as Record<string,unknown>;
 if(type==='message.final'||type==='message.interim')return '답변 작성함';
 const name=String(data.name??'');
 if(!name)return null;
 const about=field(data.input,'command')||field(data.input,'path')||field(data.input,'query')||field(data.input,'task')||field(data.input,'url')||field(data.input,'title');
 const label=toolLabels[name]??name;
 return clip(type==='tool.start'?label+(about?': '+about:''):label+(data.isError===true?' 실패':' 끝')+(about?': '+about:''),200);
}

interface Row {activity?:NativeDashboardWork['activity'];id:string;sessionId:string;parentSessionId:string|null;role:'main'|'coding'|'task';title:string;channel:NativeStatusbarChannel;state:string;created:number;started:number;finished:number;error:string|null}
const rowOf=(row:Record<string,unknown>):Row=>({id:String(row.id),sessionId:String(row.session_id),parentSessionId:text(row.parent_session_id),role:row.role==='coding'?'coding':row.role==='task'?'task':'main',
 title:clip(text(row.title)??'',200)||clip(text(row.prompt)??'',80)||'대화',channel:statusbarChannel(String(row.channel),text(row.external_ref)),state:String(row.state),created:ms(row.created_at),started:ms(row.started_at),finished:ms(row.finished_at),error:text(row.error_message)});

/** The pure shaping of what the queries returned (exported for tests). */
export function shapeDashboard(input:{now:number;since:number;active:(Row&{doing:string|null})[];ended:Row[];questions:NativeDashboardQuestion[];hasMore?:boolean}){
 const work=(row:Row&{doing:string|null}):NativeDashboardWork=>({sessionId:row.sessionId,runId:row.id,parentSessionId:row.parentSessionId,role:row.role,title:row.title,channel:row.channel,state:row.state==='running'?'running':'queued',
  startedAt:Number.isFinite(row.started)?iso(row.started):null,createdAt:iso(row.created),doing:row.doing,...row.activity?{activity:row.activity}:{}});
 const order=(a:NativeDashboardWork,b:NativeDashboardWork)=>(a.state==='running'?0:1)-(b.state==='running'?0:1)||Date.parse(a.startedAt??a.createdAt)-Date.parse(b.startedAt??b.createdAt);
 const mains=input.active.filter(row=>row.role==='main'),children=input.active.filter(row=>row.role!=='main');
 // A conversation shows once: its running run, else its first queued one.
 const bySession=new Map<string,NativeDashboardWork>();
 for(const row of mains){const item=work(row),old=bySession.get(item.sessionId);if(!old||order(item,old)<0)bySession.set(item.sessionId,item);}
 const empty=():NativeDashboardChannel=>({active:0,finished:0,failed:0,lastAt:null});
 const channels:Record<NativeStatusbarChannel,NativeDashboardChannel>={web:empty(),discord:empty(),telegram:empty(),slack:empty()};
 const touch=(channel:NativeStatusbarChannel,at:number)=>{if(Number.isFinite(at)&&(!channels[channel].lastAt||at>Date.parse(channels[channel].lastAt!)))channels[channel].lastAt=iso(at);};
 for(const item of bySession.values()){channels[item.channel].active++;touch(item.channel,Date.parse(item.startedAt??item.createdAt));}
 const todayEnded=input.ended.filter(row=>row.role==='main'&&row.finished>=input.since&&row.state!=='queued'&&row.state!=='running');
 for(const row of todayEnded){channels[row.channel].finished++;if(row.state==='failed')channels[row.channel].failed++;touch(row.channel,row.finished);}
 const errors:NativeDashboardError[]=input.ended.filter(row=>row.state==='failed'||row.state==='interrupted').sort((a,b)=>b.finished-a.finished).slice(0,5)
  .map(row=>({sessionId:row.sessionId,runId:row.id,role:row.role,title:row.title,channel:row.channel,state:row.state==='failed'?'failed':'interrupted',message:clip(row.error??'오류 내용이 없습니다.',300),at:iso(row.finished)}));
 const recent:NativeDashboardEnded[]=input.ended.filter(row=>row.role==='main'&&row.finished>=input.now-dashboardRecentMs&&['succeeded','failed','cancelled','interrupted'].includes(row.state)).sort((a,b)=>b.finished-a.finished).slice(0,30)
  .map(row=>({runId:row.id,sessionId:row.sessionId,title:row.title,channel:row.channel,state:row.state as NativeDashboardEnded['state'],at:iso(row.finished)}));
 return NativeDashboard.parse({generatedAt:iso(input.now),since:iso(input.since),
  running:{sessions:[...bySession.values()].sort(order).slice(0,listLimit),subagents:children.map(work).sort(order).slice(0,listLimit),...input.hasMore!==undefined?{hasMore:input.hasMore}:{}},
  today:{finished:todayEnded.length,failed:todayEnded.filter(row=>row.state==='failed').length},
  questions:input.questions.slice(0,listLimit),errors,recent,channels});
}

export class NativeDashboardService {
 constructor(private readonly options:{db:Database;now?:()=>number}){}
 async read(query:unknown){
  const {tzOffset,page}=NativeDashboardQuery.parse(query??{}),now=this.options.now?.()??Date.now(),since=localDayStart(now,tzOffset),db=this.options.db;
  const columns=db.sql`r.id,r.session_id,r.role,r.state,substr(r.prompt,1,200) AS prompt,r.error_message,r.created_at,r.started_at,r.finished_at,s.title,s.channel,s.external_ref,s.parent_session_id`;
  const [activeRows,endedRows,questionRows,counts]=await Promise.all([
   page===undefined?db.sql`SELECT ${columns} FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.state IN ('queued','running') ORDER BY r.created_at LIMIT 200`:
    db.sql`WITH candidates AS (
      SELECT r.*,row_number() OVER (PARTITION BY CASE WHEN r.role='main' THEN r.session_id ELSE r.id END ORDER BY r.state='queued',coalesce(r.started_at,r.created_at),r.id) AS rank
      FROM native_runs r WHERE r.state IN ('queued','running')
     ), numbered AS (
      SELECT c.*,row_number() OVER (PARTITION BY c.role='main' ORDER BY c.state='queued',coalesce(c.started_at,c.created_at),c.id) AS position
      FROM candidates c WHERE c.rank=1
     ) SELECT ${columns},r.position FROM numbered r JOIN native_sessions s ON s.id=r.session_id
     WHERE r.position>${page*listLimit} AND r.position<=${(page+1)*listLimit+1}`,
   db.sql`SELECT ${columns} FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.finished_at IS NOT NULL AND r.finished_at>=${iso(Math.min(since,now-dashboardRecentMs))} AND r.state IN ('succeeded','failed','cancelled','interrupted') ORDER BY r.finished_at DESC LIMIT 500`,
   // A question waits when the newest main run of a conversation ended with one (it is answered by the next message).
   db.sql`SELECT r.id,r.session_id,r.prompt,r.finished_at,s.title,s.channel,s.external_ref,json_extract(e.payload,'$.question') AS question
    FROM native_runs r JOIN native_sessions s ON s.id=r.session_id CROSS JOIN native_events e ON e.run_id=r.id AND e.type='run.finished'
    WHERE r.role='main' AND r.state='succeeded' AND r.finished_at IS NOT NULL AND json_extract(e.payload,'$.question') IS NOT NULL AND r.finished_at>=${iso(now-7*24*60*60_000)}
     AND NOT EXISTS (SELECT 1 FROM native_runs n WHERE n.session_id=r.session_id AND n.role='main' AND n.created_at>r.created_at)
    ORDER BY r.finished_at DESC LIMIT ${listLimit}`,
   db.sql`SELECT s.channel,s.external_ref,count(DISTINCT r.session_id) AS active,0 AS finished,0 AS failed,max(coalesce(r.started_at,r.created_at)) AS latest
    FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.role='main' AND r.state IN ('queued','running') GROUP BY s.channel,s.external_ref
    UNION ALL
    SELECT s.channel,s.external_ref,0 AS active,count(*) AS finished,sum(r.state='failed') AS failed,max(r.finished_at) AS latest
    FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.role='main' AND r.finished_at IS NOT NULL AND r.finished_at>=${iso(since)}
    AND r.state IN ('succeeded','failed','cancelled','interrupted') GROUP BY s.channel,s.external_ref`,
  ]);
  // Paged activity uses the collected totals for runs whose retries reset their token counters.
  if(page!==undefined&&activeRows.some(raw=>raw.state==='running'))await collectUsagePage(db);
  const active=await Promise.all(activeRows.filter(raw=>page===undefined||Number(raw.position)<=(page+1)*listLimit).map(async raw=>{
   const row=rowOf(raw);
   const [last]=row.state==='running'?await db.sql`SELECT type,payload FROM native_events WHERE run_id=${row.id} AND type IN ('tool.start','tool.result','message.final','message.interim') ORDER BY seq DESC LIMIT 1`:[];
   return {...row,...page!==undefined?{activity:await this.activity(row)}:{},doing:last?doingLine(String(last.type),typeof last.payload==='string'?safeJson(last.payload):last.payload):null};
  }));
  const questions=questionRows.map(raw=>{const row=rowOf(raw);return {sessionId:row.sessionId,runId:row.id,title:row.title,channel:row.channel,question:clip(text(raw.question)??'',400)||'질문이 있습니다.',at:iso(row.finished)};});
  const data=shapeDashboard({now,since,active,ended:endedRows.map(rowOf),questions,...page!==undefined?{hasMore:activeRows.some(raw=>Number(raw.position)>(page+1)*listLimit)}:{}});
  data.today={finished:0,failed:0};
  for(const channel of Object.values(data.channels))Object.assign(channel,{active:0,finished:0,failed:0,lastAt:null});
  for(const raw of counts){
   const row=data.channels[statusbarChannel(String(raw.channel),text(raw.external_ref))];
   const active=Number(raw.active),finished=Number(raw.finished),failed=Number(raw.failed),latest=ms(raw.latest);
   row.active+=active;row.finished+=finished;row.failed+=failed;data.today.finished+=finished;data.today.failed+=failed;
   if(Number.isFinite(latest)&&(!row.lastAt||latest>Date.parse(row.lastAt)))row.lastAt=iso(latest);
  }
  return data;
 }
 private async activity(row:Row):Promise<NonNullable<NativeDashboardWork['activity']>>{
  const result:NonNullable<NativeDashboardWork['activity']>={model:null,effort:null,account:null,otherModels:0,turns:0,tokens:0,tools:[],waitingFor:null};
  if(row.state==='queued'){
   result.waitingFor='빈 실행 슬롯';
   const [running]=await this.options.db.sql`SELECT id FROM native_runs WHERE session_id=${row.sessionId} AND state='running' LIMIT 1`;
   if(running)result.waitingFor='앞선 실행 완료';
   return result;
  }
  const sql=this.options.db.sql;
  const [events,[measured]]=await Promise.all([
   sql`SELECT type,payload FROM (SELECT type,payload,seq FROM native_events WHERE run_id=${row.id} AND type IN ('run.started','run.usage','run.failover','run.model_changed')
    UNION ALL SELECT 'tool.start',json_object('name',json_extract(payload,'$.name')),min(seq) FROM native_events WHERE run_id=${row.id} AND type='tool.start'
    GROUP BY json_extract(payload,'$.name')) ORDER BY seq`,
   sql`SELECT sum(tokens) AS tokens FROM native_dashboard_measurements WHERE run_id=${row.id} AND kind='model'`,
  ]);
  const models=new Set<string>(),tools=new Set<string>();let model:string|null=null;
  for(const event of events){
   const payload=typeof event.payload==='string'?safeJson(event.payload):event.payload;
   if(!payload||typeof payload!=='object')continue;
   const data=payload as Record<string,unknown>;
   if(event.type==='tool.start'){const name=field(data,'name');if(name)tools.add(name);continue;}
   if(event.type==='run.usage'){
    result.turns=Math.max(result.turns,Number(data.turns)||0);result.tokens=Math.max(result.tokens,Number(data.totalTokens)||0);
    const {data:reply}=ModelReply.safeParse(data.reply);
    if(reply){model=reply.model;result.model=reply.name;result.effort=reply.effort??null;result.account=reply.connectionLabel??null;result.turns=Math.max(result.turns,reply.turn??0);}
   }else if(event.type==='run.started'){
    model=field(data,'model')||null;result.model=field(data,'modelName')||model;result.effort=field(data,'effort')||null;result.account=field(data,'connectionLabel')||null;
   }else if(event.type==='run.failover'||data.state==='applied'){
    const next:string|null=field(data.to,'model')||field(data,'model')||model,changed=next!==model;
    result.model=field(data.to,'name')||(changed?next:result.model);model=next;
    const effort=data.effort;
    if(effort&&typeof effort==='object'&&'to' in effort)result.effort=field(effort,'to')||null;
    else if(changed&&event.type==='run.failover')result.effort=null;
    if(changed||data.change==='account'||field(data.to,'connectionLabel'))result.account=field(data.to,'connectionLabel')||null;
   }
   if(model)models.add(model);
  }
  // A retry can reset the attempt's cumulative tokens; the unique reply measurements span all attempts.
  result.tokens=Math.max(result.tokens,Number(measured?.tokens)||0);
  result.otherModels=Math.max(0,models.size-1);result.tools=[...tools];
  return result;
 }
}
function safeJson(value:string):unknown{try{return JSON.parse(value);}catch{return null;}}
