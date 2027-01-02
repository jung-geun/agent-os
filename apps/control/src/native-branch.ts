import {createHash,randomUUID} from 'node:crypto';
import {copyFile,lstat,mkdir,open,readFile,realpath,rename,unlink} from 'node:fs/promises';
import {dirname,isAbsolute,relative,sep} from 'node:path';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {AppError} from '@agent-os/contracts';
import {parseNativeCommand,type NativeAttachment} from '@agent-os/contracts/native-agent';
import {NativeBranchSwitchRequest,NativeBranchSwitchResult,NativeBranchTree,NativeForkRequest,NativeRewindRequest,NativeRewindResult,branchNumber,rewindOptions,type NativeForkOrigin,type NativeRewindFile} from '@agent-os/contracts/native-branch';
import type {SharedHistory} from './native-share.ts';
import type {Database,Sql} from '@agent-os/db';
import {summaryNote} from './native-compaction.ts';

export const memberCopyLimits={bytes:256*1024,count:32,messages:512} as const;
/** Caller holds a write transaction across authorization, deduplication and quota enforcement. */
export async function forkReadableHistory(sql:Sql,memberId:string,history:SharedHistory){
 const {title}=history,messages=history.messages.map(({role,text})=>({role,text}));
 if(messages.length>memberCopyLimits.messages||Buffer.byteLength(JSON.stringify({title,messages}))>memberCopyLimits.bytes)
  throw new AppError('member_copy_too_large','저장할 대화가 너무 큽니다.',413);
 const [existing]=await sql`SELECT id FROM collaboration_copies WHERE member_id=${memberId} AND title=${title} AND messages=${sql.json(messages)} ORDER BY created_at,id LIMIT 1`;
 if(existing)return {id:String(existing.id),title};
 const [usage]=await sql`SELECT count(*) AS total FROM collaboration_copies WHERE member_id=${memberId}`;
 if(Number(usage?.total)>=memberCopyLimits.count)throw new AppError('member_copy_limit','저장할 수 있는 대화 수를 초과했습니다.',409);
 const id=randomUUID();
 await sql`INSERT INTO collaboration_copies(id,member_id,title,messages) VALUES(${id},${memberId},${title},${sql.json(messages)})`;
 return {id,title};
}

/**
 * Branches of a main conversation: fork/clone, rewind (conversation, optionally code) and the file checkpoints rewind restores.
 *
 * The model's context is the conversation's transcript file (native-agent saveTranscript): every message in it carries the time it
 * was made, and a main run's messages are all made after the run was claimed (`started_at`), one run of a conversation at a time.
 * So "the context up to message N" is the transcript's prefix of messages older than the next run's start. A compaction keeps that
 * true: the summary rides on the first message it kept, with that message's time. A point before a compaction survives only as the
 * summary (`summaryOnly`).
 *
 * Messages are main runs. A rewind hides runs (rewound_at), never deletes them, and cuts the transcript (the old one is copied aside).
 * A fork is a new console conversation with copies of the runs and their events (model.usage records stay with the original, so
 * usage is counted once) and the transcript prefix; sub-sessions are not copied: the copied events still name them, as links.
 *
 * Checkpoints: before a run's first write_file/edit_file of a file, what it held (text up to `checkpointLimits.fileBytes`, inside the
 * workspace); after each change, the hash written. Like Claude Code's checkpoints, changes made by exec (shell commands), by the
 * owner or by other programs are not seen; a file whose content is not what the agent last wrote is a conflict a rewind restores
 * only when asked to (`force`).
 */

export const checkpointLimits={fileBytes:512*1024,filesPerRun:200,sessionBytes:50*1024*1024} as const;
const sha=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
// timestamptz columns come back as Date objects: String() of one would drop the milliseconds the cut depends on.
const ms=(value:unknown)=>{const at=value instanceof Date?value.getTime():typeof value==='string'?Date.parse(value):Number.NaN;return Number.isFinite(at)?at:null;};
const text=(value:unknown)=>typeof value==='string'?value:'';
const clip=(value:string,max:number)=>{const flat=value.replace(/\s+/g,' ').trim();return flat.length>max?flat.slice(0,max-1)+'…':flat;};
const insideOf=(base:string,path:string)=>{const rel=relative(base,path);return rel!==''&&rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel);};
const skipReasons:Record<string,string>={outside:'작업 폴더 밖 파일이라 체크포인트에 넣지 않았습니다',too_big:'파일이 커서(512KB 초과) 체크포인트에 넣지 않았습니다',binary:'텍스트가 아닌 파일이라 체크포인트에 넣지 않았습니다',not_file:'일반 파일이 아니라 체크포인트에 넣지 않았습니다',limit:'체크포인트 한도(실행당 200개·대화당 50MB)를 넘어 넣지 않았습니다',error:'체크포인트를 만들지 못했습니다',remote:'다른 컴퓨터에서 복제한 대화의 파일이라 되돌리지 않습니다'};
export const execNote='exec(셸 명령)·사용자·다른 프로그램이 바꾼 파일은 추적하지 않습니다 (Claude Code 체크포인트와 같은 한계). 버전 관리(git)를 대신하지 않습니다.';

export interface BranchHost {
 db:Database;
 workspaceRoot:string;
 loadTranscript(sessionId:string):Promise<AgentMessage[]>;
 saveTranscript(sessionId:string,messages:AgentMessage[]):Promise<void>;
 sessionFile(sessionId:string):string;
 /** Runs `change` with no run of the conversation in flight or starting meanwhile (`except`: the command run asking); null when busy. */
 held<T>(sessionId:string,except:string|undefined,change:()=>Promise<T>):Promise<T|null>;
 /** Gives a fork the secret placeholders of its source, so placeholders in the copied context still mean the same values. */
 copyRedaction(from:string,to:string):Promise<void>;
 attachments:{forRun(runId:string):Promise<NativeAttachment[]>;bindRun(runId:string,items:readonly NativeAttachment[]):Promise<void>};
 audit(type:string,payload:Record<string,unknown>):Promise<void>;
 onError?:(error:unknown)=>void;
}

interface Turn {id:string;prompt:string;state:string;at:number;hidden:boolean;command:boolean;number:number|null;row:Record<string,unknown>}

/** The prefix of a transcript made before `cutoff` (ms; null = all), and whether only a compaction summary is left of it. */
export function cutTranscript(messages:AgentMessage[],cutoff:number|null):{messages:AgentMessage[];summaryOnly:boolean}{
 if(cutoff===null)return {messages,summaryOnly:false};
 const at=messages.findIndex(message=>typeof message.timestamp==='number'&&message.timestamp>=cutoff),end=at<0?messages.length:at;
 if(end>0||!messages.length)return {messages:messages.slice(0,end),summaryOnly:false};
 // The point lies before the oldest message kept: what came earlier is only in the summary the first message carries.
 const first=messages[0]!,head=summaryNote('');
 const note=first.role==='user'&&Array.isArray(first.content)?first.content.find(block=>block.type==='text'&&block.text.startsWith(head)):undefined;
 return note?{messages:[{role:'user',content:[note],timestamp:first.timestamp}] as AgentMessage[],summaryOnly:true}:{messages:[],summaryOnly:false};
}

export class NativeBranches {
 constructor(private readonly host:BranchHost){}
 private get sql(){return this.host.db.sql;}

 private async mainSession(sessionId:string){
  const [row]=await this.sql`SELECT * FROM native_sessions WHERE id=${sessionId}`;
  if(!row)throw new AppError('not_found','대화를 찾을 수 없습니다.',404);
  if(row.parent_session_id!==null&&row.parent_session_id!==undefined)throw new AppError('subsession_read_only','하위 세션은 분기·되감기할 수 없습니다. 상위 대화에서 하세요.',409);
  return row;
 }
 /** The conversation's messages (main runs) in order, numbered among the visible ones that are not commands. */
 async turns(sessionId:string):Promise<Turn[]>{
  const rows=await this.sql`SELECT * FROM native_runs WHERE session_id=${sessionId} AND role='main' ORDER BY created_at,rowid`;
  let number=0;
  return rows.map(row=>{
   const prompt=text(row.prompt),hidden=row.rewound_at!==null&&row.rewound_at!==undefined,command=parseNativeCommand(prompt)!==null;
   return {id:String(row.id),prompt,state:String(row.state),at:ms(row.started_at)??ms(row.created_at)??0,hidden,command,number:hidden||command?null:++number,row};
  });
 }
 /** The run of message `number` (from /tree), or null. */
 async byNumber(sessionId:string,number:number):Promise<string|null>{return (await this.turns(sessionId)).find(turn=>turn.number===number)?.id??null;}
 private busy():never{throw new AppError('native_run_active','이 대화에서 작업이 진행 중이거나 대기 중이라 지금은 분기·되감기할 수 없습니다. 끝난 뒤(또는 취소한 뒤) 다시 시도하세요.',409);}

 /** Copies the conversation up to and including `runId` (all of it without) into a new console conversation; returns its id. */
 async fork(sessionId:string,input:unknown,except?:string):Promise<{sessionId:string;runs:number;messages:number;summaryOnly:boolean}>{
  const request=NativeForkRequest.parse(input??{}),source=await this.mainSession(sessionId);
  const done=await this.host.held(sessionId,except,async()=>{
   const visible=(await this.turns(sessionId)).filter(turn=>!turn.hidden&&turn.id!==except);
   let end=visible.length-1;
   if(request.runId){
    end=visible.findIndex(turn=>turn.id===request.runId);
    if(end<0)throw new AppError('not_found','분기할 메시지를 찾을 수 없습니다 (되감겨 숨겨진 메시지에서는 분기할 수 없습니다).',404);
   }
   const included=visible.slice(0,end+1).filter(turn=>turn.state!=='queued'&&turn.state!=='running');
   // The context ends where the next message began; for a clone, or the last message, it is all of it.
   const next=request.runId?visible[end+1]:undefined;
   const cut=cutTranscript(await this.host.loadTranscript(sessionId),next?next.at:null);
   return this.saveFork(source,sessionId,request.runId??null,request.title,included,cut);
  });
  return done??this.busy();
 }

 /** Timeline snapshots use the selected time, not the end of its run. Unlike normal forks, this can copy a child session. */
 async timelinePoint(sessionId:string,at:string,runId:string|null):Promise<{turns:Turn[];anchor:string|null;contextUntil:number|null}> {
  const [source]=await this.sql`SELECT created_at FROM native_sessions WHERE id=${sessionId}`;
  const cutoff=ms(at);
  if(!source)throw new AppError('not_found','원본 대화가 삭제되었거나 남아 있지 않습니다.',404);
  if(cutoff===null)throw new AppError('invalid_point','이 이벤트 시각에는 원본 대화 기록이 없습니다.',409);
  const rows=await this.sql`SELECT * FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at,rowid`;
  if(rows.some(row=>!row.rewound_at&&(row.state==='running'||row.state==='queued')))this.busy();
  // Older child enrollment wrote started_at explicitly just before SQLite assigned created_at.
  const effectiveStart=(row:Record<string,unknown>)=>Math.min(ms(row.created_at)??Infinity,ms(row.started_at)??Infinity);
  const eligible=rows.filter(row=>effectiveStart(row)<=cutoff);
  if(!eligible.length&&(ms(source.created_at)??Infinity)>cutoff)throw new AppError('invalid_point','이 이벤트 시각에는 원본 대화 기록이 없습니다.',409);
  const [changed]=await this.sql`SELECT id FROM native_rewinds WHERE session_id=${sessionId} AND (julianday(created_at)>julianday(${at}) OR julianday(restored_at)>julianday(${at})) LIMIT 1`;
  if(changed)throw new AppError('invalid_point','이 시점 뒤에 원본 대화의 가지가 바뀌어 당시 맥락을 확인할 수 없습니다.',409);
  // A rewind after the point may have removed its model context. Don't substitute today's sibling history.
  if(eligible.some(row=>(ms(row.rewound_at)??-Infinity)>cutoff)||runId&&!eligible.some(row=>row.id===runId&&!row.rewound_at))
   throw new AppError('invalid_point','되감겨 숨겨졌거나 이벤트와 일치하지 않는 실행 기록입니다.',409);
  let contextUntil:number|null=null;
  const turns:Turn[]=eligible.filter(row=>!row.rewound_at).map(row=>{
   const finished=ms(row.finished_at),started=ms(row.started_at),partial=finished===null||finished>cutoff;
   const prompt=text(row.prompt),command=parseNativeCommand(prompt)!==null;
   if(!partial&&!command&&started!==null)contextUntil=Math.max(contextUntil??0,finished);
   return {id:String(row.id),prompt,state:partial?'interrupted':String(row.state),at:started??ms(row.created_at)??0,hidden:false,command,number:null,
    row:partial?{...row,final_text:null,error_code:null,error_message:null,finished_at:null,started_at:started!==null&&started<=cutoff?row.started_at:null}:row};
  });
  return {turns,anchor:runId??turns.at(-1)?.id??null,contextUntil};
 }
 async forkTimeline(sessionId:string,at:string,runId:string|null){
  const done=await this.host.held(sessionId,undefined,async()=>{
   const {turns,anchor,contextUntil}=await this.timelinePoint(sessionId,at,runId);
   const [source]=await this.sql`SELECT * FROM native_sessions WHERE id=${sessionId}`;
   if(!source)throw new AppError('not_found','원본 대화가 삭제되었거나 남아 있지 않습니다.',404);
   // Only complete model turns are safe to resume. Never reuse a compaction summary of uncertain vintage.
   const transcript=contextUntil===null?[]:await this.host.loadTranscript(sessionId);
   const messages=cutTranscript(transcript,contextUntil===null?0:contextUntil+1).messages.filter(message=>
    typeof message.timestamp==='number'&&contextUntil!==null&&message.timestamp<=contextUntil&&
    !(message.role==='user'&&Array.isArray(message.content)&&message.content.some(block=>block.type==='text'&&block.text.startsWith(summaryNote('')))));
   // Cut can touch a partial exchange, e.g. a steering message delivered just after the selected turn. Never resume dangling calls.
   const last=messages.findLastIndex(message=>message.role==='assistant'&&!message.content.some(block=>block.type==='toolCall'));
   return this.saveFork(source,sessionId,anchor,'타임라인 · '+text(source.title),turns,{messages:messages.slice(0,last+1),summaryOnly:false},at);
  });
  return done??this.busy();
 }

 private async saveFork(source:Record<string,unknown>,sessionId:string,runId:string|null,requestedTitle:string|undefined,included:Turn[],cut:{messages:AgentMessage[];summaryOnly:boolean},at?:string){
   const id=randomUUID(),title=clip(requestedTitle??text(source.title)+' · 분기',200)||'분기한 대화';
   const pairs:[string,string][]=[];
   // For a timeline snapshot, stage only the new file first; a failed save must not leave a visible half-fork.
   if(at)await this.host.saveTranscript(id,cut.messages);
   try{await this.sql.begin(async sql=>{
    await sql`INSERT INTO native_sessions(id,title,channel,connection_id,model,permission_mode,permission_choice,forked_from_session_id,forked_from_run_id,execution_host,execution_host_fingerprint) VALUES(${id},${title},'console',${source.connection_id??null},${source.model??null},${source.permission_mode??null},${source.permission_choice??null},${sessionId},${runId},${source.execution_host??null},${source.execution_host_fingerprint??null})`;
    for(const turn of included){
     const row=turn.row,copy=randomUUID();
     if(!at||row.finished_at) pairs.push([String(row.id),copy]);
     // Token totals stay with the original (statistics count each model reply once); the copy shows the messages and answers.
     await sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,final_text,error_code,error_message,model,total_tokens,turns,created_at,started_at,finished_at) VALUES(${copy},${id},'main',${row.prompt},${row.prompt_hash},${turn.state},${row.final_text??null},${row.error_code??null},${row.error_message??null},${row.model??null},0,0,${row.created_at},${row.started_at??null},${row.finished_at??null})`;
     if(at){
      // Historical display only. Don't recreate pending approval cards, jobs, or other actionable event state.
      await sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at)
       SELECT ${id},${copy},type,payload,created_at FROM native_events WHERE run_id=${row.id}
       AND julianday(created_at)<=julianday(${at}) AND type IN ('run.started','run.finished','message.interim','message.final','run.steered') ORDER BY seq`;
     }else await sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) SELECT ${id},${copy},type,payload,created_at FROM native_events WHERE run_id=${row.id} AND type<>'model.usage' ORDER BY seq`;
    }
   });}catch(error){
    if(at)await unlink(this.host.sessionFile(id)).catch(failure=>{if(failure.code!=='ENOENT')this.host.onError?.(failure);});
    throw error;
   }
   if(!at)await this.host.saveTranscript(id,cut.messages);
   await this.host.copyRedaction(sessionId,id).catch(error=>this.host.onError?.(error));
   for(const [from,to] of pairs){const items=await this.host.attachments.forRun(from).catch(()=>[]);if(items.length)await this.host.attachments.bindRun(to,items).catch(error=>this.host.onError?.(error));}
   const audit=this.host.audit('native_agent.fork',{sessionId,forkId:id,runId,...at?{timelineAt:at}:{},runs:included.length,messages:cut.messages.length});
   if(at)await audit.catch(error=>this.host.onError?.(error));else await audit;
   return {sessionId:id,runs:included.length,messages:cut.messages.length,summaryOnly:cut.summaryOnly};
 }

 /** Where the model context of the branch a rewind set aside is kept (beside the conversation's transcript). */
 snapshotFile(sessionId:string,rewindId:string){return this.host.sessionFile(sessionId).replace(/\.json$/,'.rewind-'+rewindId+'.json');}
 /** The last message (not a command) shown before `index` in `visible`: the place a branch from there grows from. */
 private anchorOf(visible:Turn[],index:number):string|null{
  for(let at=index-1;at>=0;at--)if(!visible[at]!.command)return visible[at]!.id;
  return null;
 }
 /**
  * Sets `turns` (visible, in order) aside as one branch: hidden, with the model context they had kept in a snapshot. The caller holds
  * the conversation. Returns the rewind id.
  */
 private async setAside(sessionId:string,turns:Turn[],anchor:string|null,reason:'rewind'|'edit'|'switch'):Promise<string>{
  const rewindId=randomUUID(),now=new Date().toISOString(),path=this.host.sessionFile(sessionId);
  // The context the branch had is copied aside first; a conversation that never answered has none (an empty one is restored).
  await copyFile(path,this.snapshotFile(sessionId,rewindId)).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
  await this.sql.begin(async sql=>{
   await sql`INSERT INTO native_rewinds(id,session_id,anchor_run_id,head_run_id,runs,reason) VALUES(${rewindId},${sessionId},${anchor},${turns[0]!.id},${turns.length},${reason})`;
   await sql`UPDATE native_runs SET rewound_at=${now},rewind_id=${rewindId} WHERE id IN ${sql(turns.map(turn=>turn.id))} AND rewound_at IS NULL`;
  });
  return rewindId;
 }

 /**
  * Rewinds to `runId`. With `conversation` (the default) it hides that message and every later one (kept as a branch that can be
  * brought back) and cuts the model's context to just before it; with `code` it also restores the files the agent's write_file/edit_file
  * changed from that message on. `conversation:false` with `code` restores only the files (the conversation stays).
  */
 async rewind(sessionId:string,input:unknown,except?:string,reason:'rewind'|'edit'='rewind'):Promise<NativeRewindResult>{
  const request=NativeRewindRequest.parse(input);
  await this.mainSession(sessionId);
  const done=await this.host.held(sessionId,except,async()=>{
   const visible=(await this.turns(sessionId)).filter(turn=>!turn.hidden&&turn.id!==except);
   const start=visible.findIndex(turn=>turn.id===request.runId);
   if(start<0)throw new AppError('not_found','되돌릴 메시지를 찾을 수 없습니다 (이미 되감긴 메시지일 수 있습니다).',404);
   const target=visible[start]!,later=visible.slice(start),ids=later.map(turn=>turn.id);
   const cut=request.conversation?cutTranscript(await this.host.loadTranscript(sessionId),target.at):{messages:[],summaryOnly:false};
   const plan=await this.plan(sessionId,ids,request.force);
   const files=request.code?plan.files:[];
   const conflicts=files.some(file=>file.action==='conflict');
   const notes:string[]=[];
   if(cut.summaryOnly)notes.push('이 지점은 컨텍스트 압축 이전이라, 그 앞 내용은 압축 요약으로만 남습니다(요약에 뒤 구간 내용이 일부 섞여 있을 수 있습니다).');
   if(request.code)notes.push(execNote);
   if(request.code&&!request.conversation)notes.push('파일만 되돌렸습니다. 대화와 에이전트의 기억은 그대로라, 에이전트는 파일이 바뀐 것을 모릅니다 — 필요하면 메시지로 알려 주세요.');
   if(conflicts)notes.push('체크포인트 뒤에 다른 곳에서 바뀐 파일이 있습니다. 덮어쓰려면 force(확인)로 다시 요청하세요.');
   const base={hidden:request.conversation?ids.length:0,prompt:target.prompt,code:request.code,conversation:request.conversation,checkpoints:plan.tracked,summaryOnly:cut.summaryOnly};
   if(request.dryRun||conflicts&&!request.force)return NativeRewindResult.parse({...base,done:false,rewindId:null,files,notes});
   let rewindId:string|null=null;
   if(request.conversation){
    rewindId=await this.setAside(sessionId,later,this.anchorOf(visible,start),reason);
    await this.host.saveTranscript(sessionId,cut.messages);
   }
   const applied=request.code?await this.restore(plan.apply,files):[];
   await this.host.audit('native_agent.rewind',{sessionId,runId:target.id,rewindId,hidden:base.hidden,conversation:request.conversation,code:request.code,reason,files:applied.map(file=>({path:file.path,action:file.action}))});
   return NativeRewindResult.parse({...base,done:true,rewindId,files:applied,notes});
  });
  return done??this.busy();
 }

 /**
  * Brings back the branch rewind `rewindId` set aside (edit-and-resend's `< 1/2 >`, or "복구" of a folded group). What is shown after
  * its branch point now is set aside in its turn, so nothing is lost; the model's context becomes the one that branch had. Files are
  * not touched.
  */
 async switchBranch(sessionId:string,input:unknown,except?:string):Promise<NativeBranchSwitchResult>{
  const {rewindId}=NativeBranchSwitchRequest.parse(input);
  await this.mainSession(sessionId);
  const done=await this.host.held(sessionId,except,async()=>{
   const [row]=await this.sql`SELECT * FROM native_rewinds WHERE id=${rewindId} AND session_id=${sessionId} AND restored_at IS NULL`;
   const [count]=row?await this.sql`SELECT count(*) AS n FROM native_runs WHERE rewind_id=${rewindId}`:[];
   if(!row||!Number(count?.n??0))throw new AppError('not_found','그 가지를 찾을 수 없습니다 (이미 되돌아왔거나 다른 대화의 가지입니다).',404);
   const turns=await this.turns(sessionId),visible=turns.filter(turn=>!turn.hidden&&turn.id!==except);
   const anchor=row.anchor_run_id===null||row.anchor_run_id===undefined?null:String(row.anchor_run_id);
   const at=anchor===null?-1:visible.findIndex(turn=>turn.id===anchor);
   if(anchor!==null&&at<0)throw new AppError('conflict','그 가지가 갈라진 메시지가 지금 숨겨져 있습니다. 먼저 그 메시지가 있는 가지로 옮기세요.',409);
   const after=visible.slice(at+1);
   const aside=after.length?await this.setAside(sessionId,after,anchor,'switch'):null;
   const snapshot=this.snapshotFile(sessionId,rewindId),path=this.host.sessionFile(sessionId);
   // The branch's own context replaces the current one in one rename (none kept: it had never answered).
   const temporary=path+'.'+randomUUID()+'.tmp';
   try{await copyFile(snapshot,temporary);await rename(temporary,path);}
   catch(error){await unlink(temporary).catch(()=>undefined);if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;await this.host.saveTranscript(sessionId,[]);}
   const now=new Date().toISOString();
   const restored=Number(count?.n??0);
   await this.sql.begin(async sql=>{
    await sql`UPDATE native_runs SET rewound_at=NULL,rewind_id=NULL WHERE rewind_id=${rewindId}`;
    await sql`UPDATE native_rewinds SET restored_at=${now} WHERE id=${rewindId}`;
   });
   await this.host.audit('native_agent.branch_switch',{sessionId,rewindId,restored,setAside:aside,hidden:after.length});
   return NativeBranchSwitchResult.parse({rewindId:aside,restored,hidden:after.length,note:'대화만 바꿨습니다. 파일은 그대로입니다 (파일까지 되돌리려면 되감기에서 "대화+파일"을 고르세요).'});
  });
  return done??this.busy();
 }

 /** What restoring the files changed in runs `ids` would do. `apply` holds what to write (null: delete) per path that will change. */
 private async plan(sessionId:string,ids:string[],force:boolean){
  const rows=ids.length?await this.sql`SELECT run_id,path,state,skip_reason,before_hash,before_content,after_hash FROM native_checkpoints WHERE session_id=${sessionId} AND run_id IN ${this.sql(ids)} ORDER BY created_at,rowid`:[];
  const byPath=new Map<string,Record<string,unknown>[]>();
  for(const row of rows){const path=String(row.path);byPath.set(path,[...byPath.get(path)??[],row]);}
  const files:NativeRewindFile[]=[],apply=new Map<string,string|null>();
  const roots=[this.host.workspaceRoot,await realpath(this.host.workspaceRoot).catch(()=>this.host.workspaceRoot)];
  for(const [path,list] of byPath){
   const first=list[0]!;
   if(first.state!=='tracked'){files.push({path,action:'skipped',reason:skipReasons[text(first.skip_reason)]??skipReasons.error!});continue;}
   if(!roots.some(root=>insideOf(root,path))){files.push({path,action:'skipped',reason:skipReasons.outside!});continue;}
   const before=first.before_hash===null||first.before_hash===undefined?null:String(first.before_hash);
   const tracked=list.filter(row=>row.state==='tracked'),last=tracked[tracked.length-1]!;
   const unverified=list.slice(1).some(row=>row.state!=='tracked');
   const expected=last.after_hash===null||last.after_hash===undefined?null:String(last.after_hash);
   let current:string|null;
   try{
    const info=await lstat(path);
    if(!info.isFile()){files.push({path,action:'conflict',reason:'지금은 일반 파일이 아닙니다'});continue;}
    current=sha(await readFile(path));
   }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;current=null;}
   if(current===before){files.push({path,action:'unchanged'});continue;}
   const action=before===null?'delete':'restore';
   if(!unverified&&expected!==null&&current===expected){files.push({path,action});apply.set(path,before===null?null:text(first.before_content));continue;}
   const reason=unverified?'뒤의 변경 일부가 체크포인트 밖이라 확인할 수 없습니다':current===null?'체크포인트 뒤에 지워졌습니다':'체크포인트 뒤에 다른 곳(exec·사용자 등)에서 바뀌었습니다';
   if(force){files.push({path,action,reason:reason+' — 확인을 받아 덮어씁니다'});apply.set(path,before===null?null:text(first.before_content));}
   else files.push({path,action:'conflict',reason});
  }
  return {files,apply,tracked:rows.some(row=>row.state==='tracked')};
 }
 private async restore(apply:Map<string,string|null>,files:NativeRewindFile[]):Promise<NativeRewindFile[]>{
  const out:NativeRewindFile[]=[];
  for(const file of files){
   if(!apply.has(file.path)){out.push(file);continue;}
   const content=apply.get(file.path)!;
   try{
    if(content===null)await unlink(file.path).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
    else{
     await mkdir(dirname(file.path),{recursive:true});
     const temporary=file.path+'.'+randomUUID()+'.rewind.tmp',handle=await open(temporary,'wx',0o644);
     try{await handle.writeFile(content);await handle.sync();}finally{await handle.close();}
     try{await rename(temporary,file.path);}catch(error){await unlink(temporary).catch(()=>undefined);throw error;}
    }
    out.push(file);
   }catch(error){out.push({path:file.path,action:'conflict',reason:clip('되돌리지 못했습니다: '+(error instanceof Error?error.message:String(error)),300)});}
  }
  return out;
 }

 /**
  * The checkpoint recorder of one run's file tools. `anchor` is the main run the changes belong to (a sub-agent working in the same
  * workspace records under the run that started it). Never throws: a checkpoint that cannot be made is recorded as skipped.
  */
 checkpointer(anchor:{sessionId:string;runId:string},root:string){
  const roots=realpath(root).then(real=>[root,real],()=>[root]);
  const record=async(path:string,values:{state:'tracked'|'skipped';reason?:string;hash?:string|null;content?:string|null;bytes?:number})=>{
   await this.sql`INSERT INTO native_checkpoints(id,session_id,run_id,path,state,skip_reason,before_hash,before_content,bytes) VALUES(${randomUUID()},${anchor.sessionId},${anchor.runId},${path},${values.state},${values.reason??null},${values.hash??null},${values.content??null},${values.bytes??0}) ON CONFLICT(run_id,path) DO NOTHING`;
  };
  const seen=new Set<string>();
  return {
   before:async(path:string)=>{
    if(seen.has(path))return;
    seen.add(path);
    try{
     const [have]=await this.sql`SELECT 1 AS x FROM native_checkpoints WHERE run_id=${anchor.runId} AND path=${path}`;
     if(have)return;
     if(!(await roots).some(base=>insideOf(base,path)))return await record(path,{state:'skipped',reason:'outside'});
     const [count]=await this.sql`SELECT count(*) AS n FROM native_checkpoints WHERE run_id=${anchor.runId}`;
     if(Number(count?.n??0)>=checkpointLimits.filesPerRun)return await record(path,{state:'skipped',reason:'limit'});
     let data:Buffer|null=null;
     try{
      const info=await lstat(path);
      if(!info.isFile())return await record(path,{state:'skipped',reason:'not_file'});
      if(info.size>checkpointLimits.fileBytes)return await record(path,{state:'skipped',reason:'too_big'});
      data=await readFile(path);
     }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
     if(data&&(data.includes(0)||!Buffer.from(data.toString('utf8'),'utf8').equals(data)))return await record(path,{state:'skipped',reason:'binary'});
     const [total]=await this.sql`SELECT coalesce(sum(bytes),0) AS n FROM native_checkpoints WHERE session_id=${anchor.sessionId}`;
     if(data&&Number(total?.n??0)+data.length>checkpointLimits.sessionBytes)return await record(path,{state:'skipped',reason:'limit'});
     await record(path,{state:'tracked',hash:data?sha(data):null,content:data?data.toString('utf8'):null,bytes:data?.length??0});
    }catch(error){
     this.host.onError?.(error);
     await record(path,{state:'skipped',reason:'error'}).catch(()=>undefined);
    }
   },
   after:async(path:string,content:string)=>{
    try{await this.sql`UPDATE native_checkpoints SET after_hash=${sha(Buffer.from(content,'utf8'))} WHERE run_id=${anchor.runId} AND path=${path} AND state='tracked'`;}
    catch(error){this.host.onError?.(error);}
   },
  };
 }

 /** The tree view: numbered messages, rewound ones, forks made from this conversation and where it was forked from. */
 async tree(sessionId:string):Promise<NativeBranchTree>{
  const session=await this.mainSession(sessionId),turns=await this.turns(sessionId);
  const ancestors:NativeForkOrigin[]=[];
  for(let from=session.forked_from_session_id,run=session.forked_from_run_id,depth=0;from&&depth<20;depth++){
   const [row]=await this.sql`SELECT id,title,forked_from_session_id,forked_from_run_id FROM native_sessions WHERE id=${from}`;
   ancestors.push({sessionId:String(from),runId:run?String(run):null,title:row?clip(text(row.title),200):null});
   if(!row)break;
   from=row.forked_from_session_id;run=row.forked_from_run_id;
  }
  const forks=await this.sql`SELECT id,title,forked_from_run_id FROM native_sessions WHERE forked_from_session_id=${sessionId} ORDER BY created_at`;
  const files=await this.sql`SELECT run_id,count(*) AS n FROM native_checkpoints WHERE session_id=${sessionId} AND state='tracked' GROUP BY run_id`;
  const fileCount=new Map(files.map(row=>[String(row.run_id),Number(row.n)]));
  const listed=new Set(turns.map(turn=>turn.id));
  // Branches set aside and still hidden, by the message they grew from ('' = the start), each with its first message.
  const groups=await this.sql`SELECT w.id,w.anchor_run_id,w.head_run_id,r.prompt,r.created_at,(SELECT count(*) FROM native_runs x WHERE x.rewind_id=w.id) AS n FROM native_rewinds w JOIN native_runs r ON r.id=w.head_run_id WHERE w.session_id=${sessionId} AND w.restored_at IS NULL ORDER BY r.created_at,w.created_at`;
  const byAnchor=new Map<string,{rewindId:string;prompt:string;runs:number;at:number}[]>();
  for(const group of groups){
   if(!Number(group.n))continue;
   const key=group.anchor_run_id?String(group.anchor_run_id):'';
   byAnchor.set(key,[...byAnchor.get(key)??[],{rewindId:String(group.id),prompt:clip(text(group.prompt),200),runs:Number(group.n),at:ms(group.created_at)??0}]);
  }
  const visible=turns.filter(turn=>!turn.hidden),branchesOf=new Map<string,{rewindId:string|null;prompt:string;runs:number}[]>();
  for(let index=0;index<visible.length;index++){
   const turn=visible[index]!;
   if(turn.command)continue;
   const anchor=this.anchorOf(visible,index),siblings=byAnchor.get(anchor??'');
   // Only the first message shown after the branch point is the sibling of the branches that grew from there.
   const first=visible.slice(anchor===null?0:visible.findIndex(item=>item.id===anchor)+1).find(item=>!item.command);
   if(!siblings?.length||first?.id!==turn.id)continue;
   const created=ms(turn.row.created_at)??0,runs=visible.length-index;
   branchesOf.set(turn.id,[...siblings.map(item=>({...item,at:item.at})),{rewindId:null,prompt:clip(turn.prompt,200),runs,at:created}].sort((a,b)=>a.at-b.at).map(({rewindId,prompt,runs:count})=>({rewindId,prompt,runs:count})));
  }
  return NativeBranchTree.parse({
   sessionId,title:text(session.title),ancestors,
   turns:turns.map(turn=>({runId:turn.id,number:turn.number,prompt:clip(turn.prompt,200),state:turn.state,hidden:turn.hidden,command:turn.command,files:fileCount.get(turn.id)??0,
    forks:forks.filter(row=>String(row.forked_from_run_id)===turn.id).map(row=>({sessionId:String(row.id),title:text(row.title)})),
    rewindId:turn.hidden&&turn.row.rewind_id?String(turn.row.rewind_id):null,branches:branchesOf.get(turn.id)??[]})),
   otherForks:forks.filter(row=>!row.forked_from_run_id||!listed.has(String(row.forked_from_run_id))).map(row=>({sessionId:String(row.id),title:text(row.title)})),
  });
 }
 /** The `/tree` text for chat channels. */
 async treeText(sessionId:string):Promise<string>{
  const tree=await this.tree(sessionId),lines:string[]=['**대화 트리** — '+tree.title];
  if(tree.ancestors[0])lines.push('↰ 분기 원본: '+(tree.ancestors[0].title??'(지워진 대화)')+' (`'+tree.ancestors[0].sessionId+'`)');
  let folded=0;
  const flush=()=>{if(folded){lines.push('  ⤺ 되감겨 숨긴 메시지 '+folded+'개');folded=0;}};
  for(const turn of tree.turns){
   if(turn.hidden){folded++;continue;}
   flush();
   if(turn.command)continue;
   lines.push(turn.number+'. '+clip(turn.prompt,70)+(turn.files?' · 파일 '+turn.files+'개':''));
   for(const fork of turn.forks)lines.push('   ⑂ '+fork.title+' (`'+fork.sessionId+'`)');
  }
  flush();
  for(const fork of tree.otherForks)lines.push('⑂ '+fork.title+' (`'+fork.sessionId+'`)');
  if(tree.turns.every(turn=>turn.number===null))lines.push('(아직 메시지가 없습니다)');
  lines.push('','`/fork <번호>` 그 메시지까지 새 대화로 · `/clone` 전체 복제 · `/rewind <번호> [code]` 그 메시지 앞으로 되돌리기');
  return lines.join('\n');
 }
}

/**
 * `/fork [n]`, `/clone`, `/rewind <n> [code] [force]`, `/tree` typed in a conversation (web or chat channel). `command` is the run of
 * the command itself (left out of the work-in-flight check and never hidden or copied); `manager`: the sender may change things.
 */
export async function branchCommand(branches:NativeBranches,input:{sessionId:string;command:string|null;name:'fork'|'clone'|'rewind'|'tree';args:string;manager:boolean}):Promise<string>{
 const {sessionId,name,args}=input,except=input.command??undefined;
 try{
  if(name==='tree')return await branches.treeText(sessionId);
  if(!input.manager)return '`/'+name+'`는 대화 기록을 바꾸는 명령이라 소유자·관리자만 쓸 수 있습니다.';
  if(name==='fork'||name==='clone'){
   const number=name==='fork'?branchNumber(args):null;
   if(name==='fork'&&args.trim()&&number===null)return '`/fork <메시지 번호>`처럼 번호를 적으세요. 번호는 `/tree`로 봅니다.';
   const runId=number===null?undefined:await branches.byNumber(sessionId,number);
   if(number!==null&&!runId)return number+'번 메시지가 없습니다. `/tree`로 번호를 확인하세요.';
   const forked=await branches.fork(sessionId,runId?{runId}:{},except);
   return '⑂ '+(number===null?'이 대화 전체를':number+'번 메시지까지')+' 새 대화로 '+(name==='clone'?'복제':'분기')+'했습니다: `'+forked.sessionId+'` (메시지 '+forked.runs+'개, 모델 맥락 '+forked.messages+'개 항목). 웹 콘솔 대화 목록에서 열 수 있고, 원래 대화는 그대로입니다.'+(forked.summaryOnly?' 그 지점은 컨텍스트 압축 이전이라 앞부분은 요약으로만 이어집니다.':'');
  }
  const number=branchNumber(args);
  if(number===null)return '`/rewind <메시지 번호> [code] [force]`처럼 번호를 적으세요. 번호는 `/tree`로 봅니다.';
  const runId=await branches.byNumber(sessionId,number);
  if(!runId)return number+'번 메시지가 없습니다. `/tree`로 번호를 확인하세요.';
  return rewindText(await branches.rewind(sessionId,{runId,...rewindOptions(args)},except),number);
 }catch(error){
  if(error instanceof AppError)return error.message;
  throw error;
 }
}

/** The reply to `/rewind` in a conversation. */
export function rewindText(result:NativeRewindResult,number:number):string{
 const files=result.files.filter(file=>file.action!=='unchanged');
 const fileLines=files.slice(0,20).map(file=>'- '+({restore:'↩ 되돌림',delete:'🗑 지움(에이전트가 만든 파일)',unchanged:'= 그대로',conflict:'⚠ 충돌',skipped:'· 추적 안 됨'} as const)[file.action]+' `'+file.path+'`'+(file.reason?' — '+file.reason:''));
 if(files.length>20)fileLines.push('- … 외 '+(files.length-20)+'개');
 const head=result.done
  ?'메시지 '+number+'부터 '+result.hidden+'개를 되감았습니다. 화면에는 접혀 남고, 에이전트는 그 앞까지만 기억합니다.'+(result.code?'':result.checkpoints?' 파일은 그대로입니다 (`/rewind '+number+' code`로 파일도 되돌릴 수 있었습니다).':'')
  :'되감지 않았습니다.';
 return [head,...fileLines,...result.notes.map(note=>'※ '+note),result.done?'되돌린 메시지: '+clip(result.prompt,300):'충돌을 무시하고 되돌리려면 `/rewind '+number+' code force`.'].join('\n');
}
