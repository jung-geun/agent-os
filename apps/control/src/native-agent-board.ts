import {createHash} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {BoardContent,BoardMessage,type BoardInput,type BoardList,type BoardSnapshot} from '@agent-os/contracts/native-agent-board';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import type {RunRole} from '@agent-os/contracts/run-policy';
import type {Database} from '@agent-os/db';
import {readRequester} from './native-requester.ts';
import {lowestRole} from './run-policy.ts';
import {wrapToolResult} from './run-taint.ts';

const hour=3_600_000,retention=7*24*hour,maxMessages=128,pageSize=16;
export const boardMentionPrefix='[AgentOS] 작업 보드 멘션:\n';
export const boardStoredLabel='작업 보드 기록은 태스크 보드에서 확인하세요.';
export const boardLimits={retention,maxMessages,pageSize,wakesPerHour:4,pairMs:10*60_000,pairDeliveries:4};
export const boardDescription='Short private board for this task only. read {since?,wait?} lists entries and peer sessionIds; wait:true parks a worker without model calls until a mention or task event. The coordinator can select its graphId and set independent:true before the first post. post {kind,summary,recipients?,evidence?,confidence?,reference?}; request_verification {worker?,verifier,summary,evidence?}; answer {reference,summary,evidence?,outcome?}. Share early, answer mentions, verify by another method, and never agree without a concrete reason. In independent mode post your own finding before reading others, then compare only differences. A completed run is not proof.';
export interface BoardActor {
 sessionId:string;runId:string;parentRunId:string|null;role:RunRole;authority:readonly NativeRequester[];nonce:string;
 tainted:boolean;readSecret:boolean;
 accept:(trust:BoardTrust)=>Promise<void>;
}
export interface BoardTrust {role:RunRole;authority:NativeRequester[];tainted:boolean;readSecret:boolean}
interface Scope {id:string;session_id:string;parent_run_id:string;graph_id:string|null;independent:number;stopped:number;created_ms:number;last_seq:number;wake_count:number;last_activity_ms:number;check_count:number;confirmed_count:number;refuted_count:number;not_checked_count:number}
type Row=Record<string,unknown>;
export interface BoardDelivery {boardId:string;recipient:string;seq:number;sender:string;parentRunId:string;initialRunId:string|null}
const denied=()=>new AppError('forbidden','이 에이전트가 참여하는 작업 보드가 아닙니다.',403);
const conflict=(message:string)=>new AppError('conflict',message,409);
const invalid=(message:string)=>new AppError('invalid_input',message,422);
const allowed=(role:RunRole)=>role==='owner'||role==='manager';
const terminal=(state:unknown)=>state==='succeeded'||state==='failed'||state==='cancelled'||state==='interrupted';
const parseJson=(value:unknown):unknown=>typeof value==='string'?JSON.parse(value):value;
const asScope=(row:Row|undefined)=>row as unknown as Scope|undefined;

export class AgentBoards {
 constructor(readonly db:Database,readonly host:{mask(text:string):string;role(who:NativeRequester):RunRole;event():void},readonly now=Date.now){}
 async register(sql:Database['sql'],input:{sessionId:string;runId:string;parentSessionId:string;parentRunId:string;graphId?:string}){
  const board=input.graphId??input.parentRunId;
  await this.ensure(sql,board,input.parentSessionId,input.parentRunId,input.graphId??null);
  if(input.graphId)await sql`UPDATE native_task_graph_nodes SET session_id=${input.sessionId} WHERE graph_id=${input.graphId} AND run_id=${input.runId} AND state='running'`;
  await sql`INSERT INTO native_agent_board_workers(session_id,board_id,initial_run_id,parent_run_id) VALUES(${input.sessionId},${board},${input.runId},${input.parentRunId})`;
 }
 async ensure(sql:Database['sql'],id:string,sessionId:string,parentRunId:string,graphId:string|null){
  await sql`INSERT INTO native_agent_boards(id,session_id,graph_id,parent_run_id,created_ms) VALUES(${id},${sessionId},${graphId},${parentRunId},${this.now()}) ON CONFLICT(id) DO NOTHING`;
 }
 async initIndependent(sql:Database['sql'],id:string,sessionId:string,runId:string){
  await this.ensure(sql,id,sessionId,runId,id);
  await sql`UPDATE native_agent_boards SET independent=1 WHERE id=${id}`;
 }
 async independent(boardId:string){return !!(await this.db.sql`SELECT id FROM native_agent_boards WHERE id=${boardId} AND independent=1`)[0];}
 async hidesFromCoordinator(sessionId:string,worker:string){
  return !!(await this.db.sql`SELECT b.id FROM native_agent_board_workers w JOIN native_agent_boards b ON b.id=w.board_id WHERE w.session_id=${worker} AND b.independent=1 AND NOT EXISTS(SELECT 1 FROM native_agent_board_conclusions c WHERE c.board_id=b.id AND c.sender=${sessionId})`)[0];
 }
 async enrolled(sessionId:string,parentRunId:string|null){
  if(!parentRunId)return false;
  return !!(await this.db.sql`SELECT session_id FROM native_agent_board_workers WHERE session_id=${sessionId} AND parent_run_id=${parentRunId}`)[0];
 }
 private async scope(sql:Database['sql'],actor:BoardActor,graphId?:string){
  if(!allowed(actor.role))throw denied();
  if(actor.parentRunId){
   const scope=asScope((await sql`SELECT b.* FROM native_agent_boards b JOIN native_agent_board_workers w ON w.board_id=b.id WHERE w.session_id=${actor.sessionId} AND w.parent_run_id=${actor.parentRunId}`)[0]);
   if(!scope||(graphId&&scope.id!==graphId)||!await this.participant(sql,scope,actor.sessionId))throw denied();
   return scope;
  }
  if(graphId&&!(await sql`SELECT id FROM native_task_graphs WHERE id=${graphId} AND session_id=${actor.sessionId} AND run_id=${actor.runId}`)[0])throw denied();
  const id=graphId??actor.runId;
  await this.ensure(sql,id,actor.sessionId,actor.runId,graphId??null);
  const scope=asScope((await sql`SELECT * FROM native_agent_boards WHERE id=${id} AND session_id=${actor.sessionId}`)[0]);
  if(!scope)throw denied();
  return scope;
 }
 private async participant(sql:Database['sql'],scope:Scope,sessionId:string){
  if(sessionId===scope.session_id)return true;
  const [row]=await sql`SELECT s.id FROM native_agent_board_workers w JOIN native_sessions s ON s.id=w.session_id WHERE w.board_id=${scope.id} AND w.session_id=${sessionId} AND s.archived_at IS NULL AND (${scope.graph_id} IS NULL OR EXISTS(SELECT 1 FROM native_task_graph_nodes n WHERE n.graph_id=${scope.graph_id} AND n.session_id=s.id))`;
  return !!row;
 }
 private async blocked(sql:Database['sql'],scope:Scope){
  if(scope.stopped)return true;
  const [row]=await sql`SELECT s.id FROM native_sessions s WHERE s.id=${scope.session_id} AND s.archived_at IS NULL AND NOT EXISTS(SELECT 1 FROM native_runs r WHERE r.id=${scope.parent_run_id} AND r.state='cancelled') AND NOT EXISTS(SELECT 1 FROM projects p WHERE p.session_id=s.id AND p.state<>'active') AND NOT EXISTS(SELECT 1 FROM native_task_graphs g WHERE g.id=${scope.graph_id} AND g.state='cancelled')`;
  return !row;
 }
 private async unlocked(sql:Database['sql'],scope:Scope,sessionId:string){
  return !scope.independent||!!(await sql`SELECT sender FROM native_agent_board_conclusions WHERE board_id=${scope.id} AND sender=${sessionId}`)[0];
 }
 private trust(row:Row):BoardTrust{
  const raw=parseJson(row.authority),authority=Array.isArray(raw)?raw.flatMap(item=>{const who=readRequester(item);return who?[who]:[];}):[];
  return {role:lowestRole([row.role as RunRole,...authority.map(who=>this.host.role(who))]),authority,tainted:Boolean(row.tainted),readSecret:Boolean(row.read_secret)};
 }
 private message(row:Row){return BoardMessage.parse({...parseJson(row.payload) as object,seq:Number(row.seq),sender:row.sender,at:Number(row.at_ms),role:row.role});}
 private content(actor:BoardActor,row:Row){return wrapToolResult(JSON.stringify(this.message(row)),{source:'board',trust:'untrusted',id:String(row.seq),nonce:actor.nonce});}
 private async workers(sql:Database['sql'],scope:Scope){
  const rows=await sql`SELECT s.id,s.title,r.state,r.id AS run_id FROM native_agent_board_workers w JOIN native_sessions s ON s.id=w.session_id JOIN native_runs r ON r.id=(SELECT id FROM native_runs WHERE session_id=w.session_id AND parent_run_id=w.parent_run_id ORDER BY created_at DESC,rowid DESC LIMIT 1) WHERE w.board_id=${scope.id} AND (${scope.graph_id} IS NULL OR EXISTS(SELECT 1 FROM native_task_graph_nodes n WHERE n.graph_id=${scope.graph_id} AND n.session_id=w.session_id)) ORDER BY s.created_at LIMIT 100`;
  return rows.map(row=>({sessionId:String(row.id),title:this.host.mask(String(row.title)).slice(0,120),state:String(row.state),runId:String(row.run_id)}));
 }
 async readText(actor:BoardActor,input:BoardInput){
  const read=await this.db.tx(async sql=>{
   const scope=await this.scope(sql,actor,input.graphId),unlocked=await this.unlocked(sql,scope,actor.sessionId),since=input.since??0;
   const rows=await sql`SELECT * FROM native_agent_board_messages WHERE board_id=${scope.id} AND seq>${since} AND at_ms>=${this.now()-retention} AND (${unlocked?1:0}=1 OR sender=${actor.sessionId}) ORDER BY seq LIMIT ${pageSize+1}`;
   return {messages:rows.slice(0,pageSize).filter(row=>allowed(this.trust(row).role)),cursor:unlocked?(rows.length>pageSize?Number(rows[pageSize-1]!.seq):scope.last_seq):since,unlocked,scope,workers:await this.workers(sql,scope),stopped:await this.blocked(sql,scope)};
  });
  for(const row of read.messages)await actor.accept(this.trust(row));
  const parts=[`Board ${read.scope.id} · cursor ${read.cursor}${read.stopped?' · stopped':''}${!read.unlocked?' · Independent mode: post your own finding, then read again from your previous cursor.':''}`,
   `Coordinator: ${read.scope.session_id}; workers: `+read.workers.map(w=>`${w.sessionId} (${w.state}, run ${w.runId})`).join('; '),...read.messages.map(row=>this.content(actor,row))];
  return {text:parts.join('\n'),hasMessages:read.messages.length>0,stopped:read.stopped};
 }
 async configure(actor:BoardActor,input:BoardInput){
  if(actor.parentRunId||input.independent!==true)throw denied();
  await this.db.tx(async sql=>{
   const scope=await this.scope(sql,actor,input.graphId);
   if(await this.blocked(sql,scope))throw conflict('작업이 멈췄습니다.');
   if(!scope.independent&&scope.graph_id)throw conflict('그래프는 생성할 때 independent:true를 지정하세요.');
   if(scope.last_seq&&!scope.independent)throw conflict('첫 게시 전에 독립 모드를 설정하세요.');
   await sql`UPDATE native_agent_boards SET independent=1 WHERE id=${scope.id}`;
  });
 }
 async post(actor:BoardActor,input:BoardInput){
  const result=await this.db.tx(async sql=>{
   const scope=await this.scope(sql,actor,input.graphId),now=this.now();
   if(await this.blocked(sql,scope))throw conflict('작업이 멈췄습니다.');
   if(!input.summary)throw invalid('summary가 필요합니다.');
   let recipients=[...new Set(input.recipients??[])].sort(),worker:string|undefined,workerRun:string|undefined,verifier:string|undefined,verification:Row|undefined,reference:Row|undefined,verifiedRun:string|null=null;
   if(input.reference){
    [reference]=await sql`SELECT sender,role,authority FROM native_agent_board_messages WHERE board_id=${scope.id} AND seq=${input.reference} AND at_ms>=${now-retention}`;
    if(!reference||!allowed(this.trust(reference).role)||(reference.sender!==actor.sessionId&&!await this.unlocked(sql,scope,actor.sessionId)))throw invalid('이 보드에서 볼 수 있는 reference가 아닙니다.');
   }
   if(input.action==='request_verification'){
    worker=input.worker??actor.sessionId;verifier=input.verifier;
    if(!verifier||worker===verifier||worker===scope.session_id||verifier===scope.session_id)throw invalid('작업자와 검증자는 서로 다른 하위 에이전트여야 합니다.');
    if(actor.parentRunId&&worker!==actor.sessionId)throw denied();
    const workers=await this.workers(sql,scope);
    workerRun=workers.find(w=>w.sessionId===worker)?.runId;
    if(!workerRun||!workers.some(w=>w.sessionId===verifier))throw denied();
    recipients=[verifier];
   }else if(input.action==='answer'){
    if(!reference||!input.reference)throw invalid('답할 메시지의 reference가 필요합니다.');
    [verification]=await sql`SELECT * FROM native_agent_board_verifications WHERE board_id=${scope.id} AND request_seq=${input.reference}`;
    if(verification){
     if(verification.verifier!==actor.sessionId||verification.worker===actor.sessionId)throw denied();
     if(!input.outcome||!input.evidence?.length)throw invalid('검증 결과와 근거가 필요합니다.');
     if(input.outcome!=='not_checked'){
      const [run]=await sql`SELECT state,finished_at FROM native_runs WHERE id=${String(verification.worker_run)}`;
      if(run?.state!=='succeeded'||!run.finished_at||!input.evidence.some(e=>e.toolCallId))throw invalid('완료한 작업과 검증자가 실행한 exec의 toolCallId가 필요합니다.');
      verifiedRun=String(verification.worker_run);
     }
     recipients=[String(verification.worker)];
    }else{
     if(input.outcome)throw invalid('검증 요청에만 검증 결과를 기록할 수 있습니다.');
     recipients=[String(reference.sender)];
    }
   }else if(input.kind==='verification'||input.outcome)throw invalid('검증은 request_verification 또는 answer를 사용하세요.');
   if(recipients.includes(actor.sessionId))throw invalid('자신을 멘션할 수 없습니다.');
   for(const recipient of recipients)if(!await this.participant(sql,scope,recipient))throw denied();
   const kind=input.action==='request_verification'||verification?'verification':input.kind??(input.action==='answer'?'finding':undefined);
   const evidence=await Promise.all((input.evidence??[]).map(async e=>{
    const item={...e};
    if(e.toolCallId){
     const [event]=await sql`SELECT e.created_at,e.payload,s.payload AS start FROM native_events e JOIN native_events s ON s.run_id=e.run_id AND s.type='tool.start' AND json_extract(s.payload,'$.name')='exec' AND s.seq<e.seq AND json_extract(s.payload,'$.toolCallId')=${e.toolCallId} WHERE e.run_id=${actor.runId} AND e.type='tool.result' AND json_extract(e.payload,'$.name')='exec' AND json_extract(e.payload,'$.toolCallId')=${e.toolCallId} AND json_type(e.payload,'$.exitCode')='integer' AND (${verifiedRun} IS NULL OR julianday(s.created_at)>=(SELECT julianday(finished_at) FROM native_runs WHERE id=${verifiedRun})) ORDER BY e.seq DESC,s.seq DESC LIMIT 1`;
     if(!event)throw invalid('종료 코드가 있는 본인의 exec를 첨부하세요. 확인·반증 근거는 작업이 완료된 뒤 실행해야 합니다.');
     const result=parseJson(event.payload) as {exitCode:number;summary?:string},started=parseJson(event.start) as {input?:{command?:string;truncated?:string}};
     const command=this.host.mask(String(started.input?.command??started.input?.truncated??'exec')).slice(0,250);
     item.commandResult=`$ ${command}\nexit ${result.exitCode} · ${result.summary??''}`;
     item.time=(event.created_at instanceof Date?event.created_at:new Date(String(event.created_at))).toISOString();
    }
    return {...item,...item.toolCallId?{toolCallId:this.host.mask(item.toolCallId).slice(0,120)}:{},...item.path?{path:this.host.mask(item.path).slice(0,320)}:{},...item.commandResult?{commandResult:this.host.mask(item.commandResult).slice(0,540)}:{}};
   }));
   const check=verification?{worker:verification.worker,runId:verification.worker_run,verifier:verification.verifier,outcome:input.outcome}:worker&&workerRun&&verifier?{worker,runId:workerRun,verifier,outcome:null}:undefined;
   const parsed=BoardContent.safeParse({kind,...check?{verification:check}:{},recipients,summary:this.host.mask(input.summary).slice(0,560),confidence:input.confidence??'medium',reference:input.reference,
    evidence});
   if(!parsed.success||JSON.stringify(parsed.data).length>4600)throw invalid('보드 메시지 형식 또는 크기가 올바르지 않습니다.');
   const payload=parsed.data,dedupe=createHash('sha256').update(JSON.stringify([payload,worker,workerRun,verifier,input.outcome])).digest('hex');
   const [prior]=await sql`SELECT seq FROM native_agent_board_messages WHERE board_id=${scope.id} AND sender=${actor.sessionId} AND dedupe=${dedupe}`;
   if(prior)return {seq:Number(prior.seq),duplicate:true};
   if(verification?.outcome)throw conflict('이미 검증 결과가 기록됐습니다.');
   if(workerRun&&(await sql`SELECT request_seq FROM native_agent_board_verifications WHERE board_id=${scope.id} AND worker_run=${workerRun}`)[0])throw conflict('이 실행에는 이미 검증 요청이 있습니다.');
   const seq=scope.last_seq+1,authority=[...new Map(actor.authority.map(who=>[JSON.stringify(who),who])).values()];
   if(JSON.stringify(authority).length>8192)throw conflict('참여자 정보가 보드 한도를 넘었습니다.');
   await sql`INSERT INTO native_agent_board_messages(board_id,seq,sender,role,authority,tainted,read_secret,dedupe,payload,at_ms) VALUES(${scope.id},${seq},${actor.sessionId},${actor.role},${sql.json(authority)},${actor.tainted?1:0},${actor.readSecret?1:0},${dedupe},${sql.json(payload)},${now})`;
   await sql`UPDATE native_agent_boards SET last_seq=${seq},last_activity_ms=${now},check_count=check_count+${workerRun?1:0},confirmed_count=confirmed_count+${verification&&input.outcome==='confirmed'?1:0},refuted_count=refuted_count+${verification&&input.outcome==='refuted'?1:0},not_checked_count=not_checked_count+${verification&&input.outcome==='not_checked'?1:0} WHERE id=${scope.id}`;
   if(input.action==='post'&&kind==='finding')await sql`INSERT INTO native_agent_board_conclusions(board_id,sender) VALUES(${scope.id},${actor.sessionId}) ON CONFLICT DO NOTHING`;
   if(worker&&workerRun&&verifier)await sql`INSERT INTO native_agent_board_verifications(board_id,request_seq,worker,worker_run,verifier) VALUES(${scope.id},${seq},${worker},${workerRun},${verifier})`;
   if(verification)await sql`UPDATE native_agent_board_verifications SET outcome=${input.outcome!},answer_seq=${seq} WHERE board_id=${scope.id} AND request_seq=${input.reference!}`;
   for(const recipient of recipients)await sql`INSERT INTO native_agent_board_mentions(board_id,seq,recipient,sender) VALUES(${scope.id},${seq},${recipient},${actor.sessionId})`;
   await sql`DELETE FROM native_agent_board_messages WHERE board_id=${scope.id} AND seq<=${seq-maxMessages}`;
   await sql`DELETE FROM native_agent_board_verifications WHERE board_id=${scope.id} AND request_seq<=${seq-maxMessages}`;
   return {seq,duplicate:false};
  });
  this.host.event();
  return `Board #${result.seq}${result.duplicate?' (duplicate; not sent again)':''}`;
 }
 async stop(sessionId?:string){
  const sql=this.db.sql;
  if(sessionId)await sql`UPDATE native_agent_boards SET stopped=1 WHERE session_id=${sessionId}`;
  else await sql`UPDATE native_agent_boards SET stopped=1 WHERE stopped=0`;
  this.host.event();
 }
 async expire(){
  const sql=this.db.sql;
  await sql`DELETE FROM native_agent_board_verifications WHERE NOT EXISTS(SELECT 1 FROM native_agent_board_messages m WHERE m.board_id=native_agent_board_verifications.board_id AND m.seq=native_agent_board_verifications.request_seq AND m.at_ms>=${this.now()-retention})`;
  await sql`DELETE FROM native_agent_board_messages WHERE at_ms<${this.now()-retention}`;
  await sql`DELETE FROM native_agent_board_wake_log WHERE at_ms<${this.now()-hour}`;
 }
 async pending(after=0):Promise<Array<BoardDelivery&{offset:number}>>{
  const rows=await this.db.sql`SELECT q.rowid AS position,q.*,coalesce(w.parent_run_id,g.run_id,b.parent_run_id) AS parent_run_id,w.initial_run_id FROM native_agent_board_mentions q JOIN native_agent_boards b ON b.id=q.board_id JOIN native_agent_board_messages m ON m.board_id=q.board_id AND m.seq=q.seq LEFT JOIN native_agent_board_workers w ON w.session_id=q.recipient LEFT JOIN native_task_graphs g ON g.id=b.graph_id WHERE q.state='pending' AND q.rowid>${after} AND m.at_ms>=${this.now()-retention} ORDER BY q.rowid LIMIT 128`;
  return rows.map(row=>({offset:Number(row.position),boardId:String(row.board_id),recipient:String(row.recipient),sender:String(row.sender),seq:Number(row.seq),parentRunId:String(row.parent_run_id),initialRunId:row.initial_run_id?String(row.initial_run_id):null}));
 }
 /** All claims are serialized in SQLite, including the resume transaction. */
 async claim(sql:Database['sql'],delivery:BoardDelivery,action:'delivered'|'woken',actor?:BoardActor){
  const {boardId,recipient,seq,sender}=delivery,now=this.now();
  const scope=asScope((await sql`SELECT * FROM native_agent_boards WHERE id=${boardId}`)[0]);
  const [row]=await sql`SELECT m.* FROM native_agent_board_messages m JOIN native_agent_board_mentions q ON q.board_id=m.board_id AND q.seq=m.seq WHERE q.board_id=${boardId} AND q.seq=${seq} AND q.recipient=${recipient} AND q.state='pending' AND m.at_ms>=${now-retention}`;
  if(!scope||!row)return null;
  const trust=this.trust(row);
  const mark=async(state:'delivered'|'woken'|'suppressed')=>(await sql`UPDATE native_agent_board_mentions SET state=${state},claimed_ms=${now} WHERE board_id=${boardId} AND seq=${seq} AND recipient=${recipient} AND state='pending' RETURNING seq`).length>0;
  if(!allowed(trust.role)||await this.blocked(sql,scope)||!await this.participant(sql,scope,recipient)||(actor&&!allowed(actor.role))){await mark('suppressed');return null;}
  if(!await this.unlocked(sql,scope,recipient))return null;
  const [verification]=await sql`SELECT r.state FROM native_agent_board_verifications v JOIN native_runs r ON r.id=v.worker_run WHERE v.board_id=${boardId} AND v.request_seq=${seq}`;
  if(verification&&!terminal(verification.state))return null;
  // Keep both active agents from replying to each other's interrupts indefinitely. A one-way stream
  // is not a loop; let it through (subject to the wake cap) unless the pair is already trading mentions.
  const [pair]=await sql`SELECT count(*) AS total,sum(CASE WHEN sender=${recipient} THEN 1 ELSE 0 END) AS reverse FROM native_agent_board_wake_log WHERE at_ms>=${now-boardLimits.pairMs} AND ((sender=${sender} AND recipient=${recipient}) OR (sender=${recipient} AND recipient=${sender}))`;
  if(Number(pair?.total)>=boardLimits.pairDeliveries&&Number(pair?.reverse)>0){await mark('suppressed');return null;}

  if(action==='woken'){
   // Do not suppress useful new messages to an already-running agent. Only the reverse direction
   // of a recent wake can close a reciprocal wake loop, even across retries in the same sessions.
   const [reverseWake]=await sql`SELECT seq FROM native_agent_board_wake_log WHERE woke=1 AND at_ms>=${now-boardLimits.pairMs} AND sender=${recipient} AND recipient=${sender} LIMIT 1`;
   const [limit]=await sql`SELECT count(*) AS n FROM native_agent_board_wake_log WHERE recipient=${recipient} AND woke=1 AND at_ms>=${now-hour}`;
   if(reverseWake||Number(limit?.n)>=boardLimits.wakesPerHour){await mark('suppressed');return null;}
  }
  if(!await mark(action))return null;
  await sql`INSERT INTO native_agent_board_wake_log(board_id,seq,recipient,sender,woke,at_ms) VALUES(${boardId},${seq},${recipient},${sender},${action==='woken'?1:0},${now})`;
  if(action==='woken')await sql`UPDATE native_agent_boards SET wake_count=wake_count+1,last_activity_ms=${now} WHERE id=${boardId}`;
  return {trust,text:actor?this.content(actor,row):''};
 }
 async rememberWorkerSecret(sql:Database['sql'],sessionId:string){
  await sql`UPDATE native_agent_board_workers SET read_secret=1 WHERE session_id=${sessionId} AND read_secret=0`;
 }
 async rememberTrust(sql:Database['sql'],sessionId:string,trust:BoardTrust){
  await sql`INSERT INTO native_agent_board_run_trust(session_id,role,read_secret) VALUES(${sessionId},${trust.role==='owner'?'owner':'manager'},max(${trust.readSecret?1:0},coalesce((SELECT read_secret FROM native_agent_board_workers WHERE session_id=${sessionId}),0))) ON CONFLICT(session_id) DO UPDATE SET role=CASE WHEN role='manager' OR excluded.role='manager' THEN 'manager' ELSE 'owner' END,read_secret=max(read_secret,excluded.read_secret)`;
 }
 async sessionTrust(sessionId:string){
  const [row]=await this.db.sql`SELECT role,read_secret FROM native_agent_board_run_trust WHERE session_id=${sessionId}`;
  return row?{role:row.role as RunRole,readSecret:Boolean(row.read_secret),tainted:true,authority:[]}:null;
 }
 async workerVerification(runId:string){
  const [row]=await this.db.sql`SELECT outcome FROM native_agent_board_verifications WHERE worker_run=${runId}`;
  return row?(row.outcome??'pending') as NonNullable<BoardSnapshot['verifications'][number]['outcome']>|'pending':null;
 }
 async list(sessionId:string):Promise<BoardList>{
  const sql=this.db.sql;
  const scopes=await sql`SELECT * FROM native_agent_boards WHERE session_id=${sessionId} AND last_seq>0 ORDER BY created_ms DESC LIMIT 12`;
  const items:BoardSnapshot[]=[];
  for(const row of scopes){
   const scope=asScope(row)!,workers=await this.workers(sql,scope);
   const messages=(await sql`SELECT * FROM native_agent_board_messages WHERE board_id=${scope.id} AND at_ms>=${this.now()-retention} ORDER BY seq DESC LIMIT ${pageSize}`).reverse().filter(row=>allowed(this.trust(row).role)).map(row=>this.message(row));
   const verifications=(await sql`SELECT v.*,r.state AS work_state FROM native_agent_board_verifications v JOIN native_runs r ON r.id=v.worker_run JOIN native_agent_board_messages m ON m.board_id=v.board_id AND m.seq=v.request_seq WHERE v.board_id=${scope.id} AND m.at_ms>=${this.now()-retention} ORDER BY v.request_seq`).map(v=>({request:Number(v.request_seq),worker:String(v.worker),runId:String(v.worker_run),workState:String(v.work_state),verifier:String(v.verifier),outcome:v.outcome as BoardSnapshot['verifications'][number]['outcome'],answer:v.answer_seq==null?null:Number(v.answer_seq)}));
   const [stat]=await sql`SELECT coalesce(sum(r.total_tokens),0) AS tokens,min(r.started_at) AS started,max(r.finished_at) AS finished,sum(CASE WHEN r.finished_at IS NULL THEN 1 ELSE 0 END) AS running FROM native_runs r WHERE (r.id=${scope.parent_run_id} AND ${scope.graph_id} IS NULL) OR EXISTS(SELECT 1 FROM native_agent_board_workers w WHERE w.board_id=${scope.id} AND w.session_id=r.session_id AND w.parent_run_id=r.parent_run_id)`;
   const started=stat?.started?Date.parse(String(stat.started)):scope.created_ms,finished=!stat?.running&&stat?.finished?Date.parse(String(stat.finished)):this.now();
   items.push({id:scope.id,graphId:scope.graph_id,independent:Boolean(scope.independent),stopped:await this.blocked(sql,scope),createdAt:scope.created_ms,cursor:scope.last_seq,workers,messages,verifications,measurements:{elapsedMs:Math.max(0,Math.max(finished,scope.last_activity_ms)-started),tokens:Number(stat?.tokens??0),messages:scope.last_seq,wakeUps:scope.wake_count,verification:{requested:scope.check_count,confirmed:scope.confirmed_count,refuted:scope.refuted_count,notChecked:scope.not_checked_count}}});
  }
  return {items};
 }
}
