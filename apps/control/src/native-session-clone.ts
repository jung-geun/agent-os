import {randomUUID} from 'node:crypto';
import {unlink} from 'node:fs/promises';
import {join} from 'node:path';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {AppError} from '@agent-os/contracts';
import type {NativeAttachment} from '@agent-os/contracts/native-agent';
import {remoteLimits,RemoteSessionPayload,type RemoteImportItem,type RemoteSessionItem} from '@agent-os/contracts/remote-clone';
import type {Database} from '@agent-os/db';
import type {NativeAttachmentStore} from './native-attachments.ts';

/*
 * A main conversation as it moves to another installation (`agentos remote clone --session`, docs/remote.md): the conversation with its
 * sub-sessions, their runs, the events that show them, the model's context (transcript files) and the attachments.
 *
 * What is left behind, because it would act or point at something here: queued work, open questions and confirmation cards, background
 * jobs, goals and loops, work ledgers (their idle TODOs wake a conversation), task graphs and boards, share links, channel and project
 * bindings, permission modes, model choices (connection ids of the other installation), usage records, messages hidden by a rewind, the
 * contents of file checkpoints, and the values behind secret placeholders. A run that was at work arrives as `interrupted`.
 */
export interface SessionCloneHost {
 db:Database;
 attachments:NativeAttachmentStore;
 sessionFile(sessionId:string):string;
 loadTranscript(sessionId:string):Promise<AgentMessage[]>;
 saveTranscript(sessionId:string,messages:AgentMessage[]):Promise<void>;
 /** The transcript as the agent stores it; throws when it is not one. */
 parseTranscript(raw:unknown):AgentMessage[];
 audit(type:string,payload:Record<string,unknown>):Promise<void>;
 onError?:(error:unknown)=>void;
}
/** Events that only show what happened. Everything else (questions, jobs, goals, safety cards, usage) is state of the other Control. */
const shownEvents=['run.queued','run.started','run.steered','run.merged','run.finished','run.compacted','run.failover','run.retry','message.interim','message.final','message.thinking','tool.start','tool.result','session.titled'] as const;
const shown=new Set<string>(shownEvents);
/** Routing of the other installation: where an answer goes, which work continues which, who may be woken. */
const routing=['origin','resumeKey','resumedFrom','typed','wake','key','hash','previousHash','queueMode','waitReason','branch'];
const chatRequesters=new Set(['discord','telegram','slack','googlechat']);
const uuids=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Placeholders are numbered per conversation: kept as they are, one could later stand for another secret of this computer. */
const placeholder=/⟦secret:([a-z0-9-]{1,24}):(\d{1,6})⟧/g;
const iso=(value:unknown)=>value===null||value===undefined?null:value instanceof Date?value.toISOString():String(value);
const str=(value:unknown)=>value===null||value===undefined?null:String(value);
const clip=(value:string,max:number)=>{const flat=value.replace(/\s+/g,' ').trim();return flat.length>max?flat.slice(0,max-1)+'…':flat;};
const open=new Set(['queued','running']);

function visiblePayload(raw:unknown):Record<string,unknown>{
 const payload={...(typeof raw==='string'?JSON.parse(raw):raw) as Record<string,unknown>};
 for(const key of routing)delete payload[key];
 // An automation or client token is known by an id of the other installation; a chat user stays named, so a guest's words stay a guest's.
 const requester=payload.requester as {kind?:unknown}|null|undefined;
 if(requester&&!(typeof requester.kind==='string'&&chatRequesters.has(requester.kind)))delete payload.requester;
 return payload;
}

export class NativeSessionClones{
 constructor(private readonly host:SessionCloneHost){}
 private get sql(){return this.host.db.sql;}

 async list():Promise<{items:RemoteSessionItem[];more:number}>{
  const rows=await this.sql`SELECT s.id,s.title,s.updated_at,s.archived_at,(SELECT count(*) FROM native_runs r WHERE r.session_id=s.id AND r.rewound_at IS NULL) AS runs,
   EXISTS(SELECT 1 FROM native_runs r JOIN native_sessions c ON c.id=r.session_id WHERE (c.id=s.id OR c.parent_session_id=s.id) AND r.state IN ('queued','running')) AS active
   FROM native_sessions s WHERE s.parent_session_id IS NULL ORDER BY s.updated_at DESC LIMIT ${remoteLimits.sessions}`;
  const [all]=await this.sql`SELECT count(*) AS n FROM native_sessions WHERE parent_session_id IS NULL`;
  return {items:rows.map(row=>({id:String(row.id),title:clip(String(row.title),300),updatedAt:iso(row.updated_at)!,runs:Number(row.runs),active:!!Number(row.active),archived:row.archived_at!==null})),more:Math.max(0,Number(all?.n??0)-rows.length)};
 }

 /** One conversation to send; `budget` counts down the bytes one clone may hold. */
 async read(id:string,budget:{bytes:number}):Promise<RemoteSessionPayload>{
  const spend=(bytes:number)=>{budget.bytes-=bytes;if(budget.bytes<0)throw new AppError('invalid_input','고른 대화가 너무 큽니다(합계 최대 '+remoteLimits.bytes/1024/1024+'MB). 대화를 나눠서 복제하세요.',413);};
  const found=await this.host.db.readSnapshot(async sql=>{
   const sessions=await sql`WITH RECURSIVE t(id,depth) AS (SELECT id,0 FROM native_sessions WHERE id=${id} AND parent_session_id IS NULL UNION ALL SELECT s.id,t.depth+1 FROM native_sessions s JOIN t ON s.parent_session_id=t.id WHERE t.depth<50)
    SELECT s.*,t.depth FROM t JOIN native_sessions s ON s.id=t.id ORDER BY t.depth,s.created_at,s.rowid`;
   if(!sessions.length)throw new AppError('not_found','대화를 찾을 수 없습니다: '+id,404);
   const ids=sessions.map(row=>String(row.id));
   const rows=await sql`SELECT * FROM native_runs WHERE session_id IN ${sql(ids)} AND rewound_at IS NULL ORDER BY created_at,rowid`;
   const [size]=await sql`SELECT coalesce(sum(length(CAST(payload AS BLOB))),0) AS n FROM native_events WHERE session_id IN ${sql(ids)} AND type IN ${sql([...shownEvents])}`;
   spend(Number(size?.n??0));
   const events=await sql`SELECT session_id,run_id,type,payload,created_at FROM native_events WHERE session_id IN ${sql(ids)} AND type IN ${sql([...shownEvents])} ORDER BY seq`;
   const checkpoints=await sql`SELECT session_id,run_id,path,created_at FROM native_checkpoints WHERE session_id IN ${sql(ids)} ORDER BY created_at,rowid`;
   const [hidden]=await sql`SELECT count(*) AS n FROM native_runs WHERE session_id=${id} AND role='main' AND rewound_at IS NOT NULL`;
   return {sessions,rows,events,checkpoints,hidden:Number(hidden?.n??0)};
  });
  // A sub-agent of a hidden message goes with it: a run is kept when its parent is.
  const byId=new Map(found.rows.map(row=>[String(row.id),row])),kept=new Map<string,boolean>();
  const keep=(runId:string):boolean=>{
   const known=kept.get(runId);if(known!==undefined)return known;
   kept.set(runId,false);
   const row=byId.get(runId),parent=row&&str(row.parent_run_id),value=!!row&&(!parent||keep(parent));
   kept.set(runId,value);return value;
  };
  const runs=found.rows.filter(row=>keep(String(row.id)));
  const held=new Set(runs.map(row=>String(row.session_id))),sessionIds=new Set([id,...found.sessions.map(row=>String(row.id)).filter(sessionId=>held.has(sessionId))]);
  const payload:RemoteSessionPayload={id,sessions:[],runs:[],events:[],checkpoints:[],attachments:[],attachmentRoot:this.host.attachments.root,hidden:found.hidden};
  for(const row of found.sessions){
   const sessionId=String(row.id),parent=str(row.parent_session_id);
   // A parent without runs of its own still holds its children together.
   if(!sessionIds.has(sessionId)||parent&&!sessionIds.has(parent))continue;
   const transcript=await this.host.loadTranscript(sessionId).catch(error=>{if(error instanceof AppError&&error.code==='resume_state_missing')return [] as AgentMessage[];throw error;});
   const messages=JSON.parse(JSON.stringify(transcript)) as Record<string,unknown>[];
   spend(Buffer.byteLength(JSON.stringify(messages)));
   payload.sessions.push({id:sessionId,parentId:parent,title:String(row.title),titleManual:!!Number(row.title_manual),createdAt:iso(row.created_at)!,executionHost:str(row.execution_host),executionHostFingerprint:str(row.execution_host_fingerprint),transcript:messages});
  }
  const sent=new Set(payload.sessions.map(session=>session.id)),now=new Date().toISOString();
  for(const row of runs){
   const active=open.has(String(row.state)),runId=String(row.id);
   if(!sent.has(String(row.session_id))){kept.set(runId,false);continue;}
   payload.runs.push({id:runId,sessionId:String(row.session_id),parentRunId:str(row.parent_run_id),role:row.role,prompt:String(row.prompt),promptHash:String(row.prompt_hash),state:active?'interrupted':row.state,
    finalText:str(row.final_text),errorCode:active?'remote_cloned':str(row.error_code),errorMessage:active?'원격 서버에서 진행 중이던 작업입니다. 복제한 대화에서는 시작하지 않습니다.':str(row.error_message),model:str(row.model),
    createdAt:iso(row.created_at)!,startedAt:iso(row.started_at),finishedAt:active?now:iso(row.finished_at)});
   spend(String(row.prompt).length+(str(row.final_text)?.length??0));
   for(const item of await this.host.attachments.forRun(runId)){
    const data=await this.host.attachments.read(item.id).then(file=>file.data,()=>null);
    if(data)spend(Math.ceil(data.length*4/3));
    payload.attachments.push({id:item.id,runId,name:item.name,mimeType:item.mimeType,data:data?.toString('base64')??null});
   }
  }
  const has=(row:Record<string,unknown>)=>kept.get(String(row.run_id))===true&&sent.has(String(row.session_id));
  payload.events=found.events.filter(has).map(row=>({sessionId:String(row.session_id),runId:String(row.run_id),type:String(row.type),payload:visiblePayload(row.payload),at:iso(row.created_at)!}));
  payload.checkpoints=found.checkpoints.filter(has).map(row=>({sessionId:String(row.session_id),runId:String(row.run_id),path:String(row.path),at:iso(row.created_at)!}));
  return payload;
 }

 /** The conversations of `install` cloned before and still here: id there → newest id here. */
 async known(install:string,ids:readonly string[]):Promise<Map<string,string>>{
  if(!ids.length)return new Map();
  const rows=await this.sql`SELECT origin_session_id,session_id FROM native_remote_clones WHERE origin_install=${install} AND origin_session_id IN ${this.sql([...ids])} ORDER BY cloned_at,rowid`;
  return new Map(rows.map(row=>[String(row.origin_session_id),String(row.session_id)]));
 }

 /** What a payload says about itself must hold together before anything of it is written. */
 check(payload:RemoteSessionPayload){
  const bad=()=>new AppError('invalid_input','복제한 대화의 내용이 서로 맞지 않아 저장하지 않았습니다.',422);
  const sessions=new Set<string>(),runs=new Map<string,string>();
  for(const [index,session] of payload.sessions.entries()){
   if(sessions.has(session.id)||(index===0?session.id!==payload.id||session.parentId!==null:!session.parentId||!sessions.has(session.parentId)))throw bad();
   sessions.add(session.id);
   try{this.host.parseTranscript(session.transcript);}catch{throw bad();}
  }
  const pending=new Map(payload.runs.map(run=>[run.id,run]));
  if(pending.size!==payload.runs.length)throw bad();
  for(const run of payload.runs){
   if(!sessions.has(run.sessionId)||(run.role==='main')!==(run.parentRunId===null)||run.parentRunId&&!pending.has(run.parentRunId))throw bad();
   runs.set(run.id,run.sessionId);
  }
  for(const event of payload.events)if(runs.get(event.runId)!==event.sessionId||!shown.has(event.type))throw bad();
  for(const row of payload.checkpoints)if(runs.get(row.runId)===undefined||!sessions.has(row.sessionId))throw bad();
  if(payload.attachments.some(item=>!runs.has(item.runId)))throw bad();
 }

 /**
  * Saves one checked conversation: files first, then every row in one transaction, so a failure leaves no half conversation in the list.
  * Ids that are taken here get new ones, everywhere they are named.
  */
 async write(payload:RemoteSessionPayload,from:{install:string;remote:string;again:boolean}):Promise<RemoteImportItem>{
  const label=clip(payload.sessions[0]!.title,300),earlier=(await this.known(from.install,[payload.id])).get(payload.id);
  if(earlier&&!from.again)return {id:payload.id,label,outcome:'skipped',localId:earlier,notes:['이미 복제한 대화입니다. 한 번 더 복제하려면 --again 을 붙이세요.']};
  const ids=new Map<string,string>(),notes:string[]=[];
  const taken=async(table:'native_sessions'|'native_runs',all:string[])=>{
   for(let at=0;at<all.length;at+=500)for(const row of await this.sql.unsafe<{id:string}[]>('SELECT id FROM '+table+' WHERE id IN (SELECT value FROM json_each($1))',[JSON.stringify(all.slice(at,at+500))]))ids.set(String(row.id),randomUUID());
  };
  await taken('native_sessions',payload.sessions.map(session=>session.id));
  await taken('native_runs',payload.runs.map(run=>run.id));
  const files:string[]=[],stored:NativeAttachment[]=[],lists=new Map<string,NativeAttachment[]>();
  const local=(id:string)=>ids.get(id)??id;
  try{
   for(const item of payload.attachments){
    if(item.data===null){notes.push('첨부가 원격에 없어 빠졌습니다: '+clip(item.name,120));continue;}
    try{
     // The same attachment may belong to several runs (a fork there): stored once.
     const before=ids.get(item.id),kept=before?stored.find(one=>one.id===before):undefined;
     const [saved]=kept?[kept]:await this.host.attachments.save([{name:item.name,mimeType:item.mimeType,data:Buffer.from(item.data,'base64')}]);
     if(!kept){stored.push(saved!);ids.set(item.id,saved!.id);}
     lists.set(item.runId,[...lists.get(item.runId)??[],saved!]);
    }catch(error){notes.push('첨부를 저장하지 못해 빠졌습니다: '+clip(item.name,120)+(error instanceof AppError?' ('+clip(error.message,150)+')':''));}
   }
   const root=JSON.stringify(payload.attachmentRoot).slice(1,-1),here=JSON.stringify(this.host.attachments.root).slice(1,-1);
   const rewrite=(json:string)=>{
    const moved=json.replace(uuids,id=>ids.get(id.toLowerCase())??id).replace(placeholder,(_all,kind:string,number:string)=>'[원격 비밀값 '+kind+' '+number+': 복제하지 않음]');
    return root.length>1?moved.split(root+'/').join(here+'/'):moved;
   };
   const plain=(value:string|null)=>value===null?null:JSON.parse(rewrite(JSON.stringify(value))) as string;
   for(const session of payload.sessions){
    const id=local(session.id),messages=this.host.parseTranscript(JSON.parse(rewrite(JSON.stringify(session.transcript))));
    files.push(this.host.sessionFile(id));
    await this.host.saveTranscript(id,messages);
   }
   for(const [runId,items] of lists){files.push(join(this.host.attachments.root,'runs',local(runId)+'.json'));await this.host.attachments.bindRun(local(runId),items);}
   // Parents before children, whatever order their times give.
   const runs=[...payload.runs],placed=new Set<string>(),ordered:typeof runs=[];
   for(let left=runs;left.length;){
    const ready=left.filter(run=>!run.parentRunId||placed.has(run.parentRunId));
    if(!ready.length)throw new AppError('invalid_input','복제한 대화의 내용이 서로 맞지 않아 저장하지 않았습니다.',422);
    for(const run of ready){placed.add(run.id);ordered.push(run);}
    left=left.filter(run=>!placed.has(run.id));
   }
   const now=new Date().toISOString(),localId=local(payload.id);
   await this.sql.begin(async sql=>{
    for(const session of payload.sessions)await sql`INSERT INTO native_sessions(id,title,channel,parent_session_id,title_manual,execution_host,execution_host_fingerprint,created_at,updated_at)
     VALUES(${local(session.id)},${session.title},'console',${session.parentId?local(session.parentId):null},${session.titleManual?1:0},${session.executionHost},${session.executionHostFingerprint},${session.createdAt},${now})`;
    // No idempotency key, owner or token totals: the work was done, counted and delivered there.
    for(const run of ordered)await sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,final_text,error_code,error_message,model,total_tokens,turns,created_at,started_at,finished_at)
     VALUES(${local(run.id)},${local(run.sessionId)},${run.parentRunId?local(run.parentRunId):null},${run.role},${plain(run.prompt)},${run.promptHash},${run.state},${plain(run.finalText)},${run.errorCode},${plain(run.errorMessage)},${run.model},0,0,${run.createdAt},${run.startedAt},${run.finishedAt??now})`;
    for(const event of payload.events)await sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${local(event.sessionId)},${local(event.runId)},${event.type},${rewrite(JSON.stringify(visiblePayload(event.payload)))},${event.at})`;
    for(const row of payload.checkpoints)await sql`INSERT INTO native_checkpoints(id,session_id,run_id,path,state,skip_reason,created_at) VALUES(${randomUUID()},${local(row.sessionId)},${local(row.runId)},${row.path},'skipped','remote',${row.at}) ON CONFLICT(run_id,path) DO NOTHING`;
    await sql`INSERT INTO native_remote_clones(session_id,origin_install,origin_session_id,remote_name) VALUES(${localId},${from.install},${payload.id},${from.remote})`;
   });
   const stopped=payload.runs.filter(run=>run.errorCode==='remote_cloned').length;
   if(stopped)notes.unshift('원격에서 진행 중이던 작업 '+stopped+'개는 중단된 것으로 저장했습니다. 여기서 시작하지 않습니다.');
   if(payload.hidden)notes.push('되감아 숨긴 메시지 '+payload.hidden+'개는 가져오지 않았습니다.');
   if(payload.sessions[0]!.executionHost)notes.push('이 대화는 개발 컴퓨터 "'+clip(payload.sessions[0]!.executionHost,100)+'"에서 실행하도록 고정돼 있습니다. 이어서 쓰려면 같은 컴퓨터를 등록하세요.');
   if(localId!==payload.id)notes.push('같은 ID가 있어 새 ID로 저장했습니다.');
   await this.host.audit('native_agent.session_clone',{sessionId:localId,install:from.install,remote:from.remote,runs:payload.runs.length,attachments:stored.length}).catch(error=>this.host.onError?.(error));
   return {id:payload.id,label,outcome:'created',localId,notes:notes.slice(0,30)};
  }catch(error){
   await Promise.all(files.map(path=>unlink(path).catch(()=>undefined)));
   await this.host.attachments.remove(stored);
   throw error;
  }
 }
}
