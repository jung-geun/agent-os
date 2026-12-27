import {createHash,randomUUID} from 'node:crypto';
import {readdir,readFile,unlink} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeAttachment} from '@agent-os/contracts/native-agent';
import type {Database} from '@agent-os/db';
import {findSessionFiles,importLimits,insideRoots,readSessionFile,type ImportCandidate,type ImportedConversation} from './native-session-import.ts';

/*
 * Session management of main conversations: pin, archive, delete, and import of Claude Code / Codex session files.
 * Pin and archive are flags on the row (migration 0054); a pinned conversation is listed first, an archived one only in the archive.
 * Delete removes the conversation, its sub-sessions, runs, journal, branch bookkeeping, share links, transcript files and attachments
 * (an attachment a fork still points at stays); it is refused while any run of the tree works or waits, for a project's own
 * conversation, and for a sub-session (it goes with its parent).
 */
export interface SessionAdminHost {
 db:Database;
 stopDetached?(id:string):Promise<number>;
 attachments:{root:string;forRun(runId:string):Promise<NativeAttachment[]>;remove(items:readonly NativeAttachment[]):Promise<void>;bindRun?(runId:string,items:readonly NativeAttachment[]):Promise<void>};
 sessionFile(sessionId:string):string;
 saveTranscript(sessionId:string,messages:AgentMessage[]):Promise<void>;
 held<T>(sessionId:string,except:string|null|void,change:()=>Promise<T>):Promise<T|null>;
 audit(type:string,payload:Record<string,unknown>):Promise<void>;
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 /** Folders the web may import from (the other tools' session folders). The CLI may name any path. */
 importRoots:readonly string[];
 onError?:(error:unknown)=>void;
}
const Flag=z.object({value:z.boolean()}).strict();
const importsFile='native-session-imports.json';
const now=()=>new Date().toISOString();

export class NativeSessionAdmin {
 constructor(private readonly host:SessionAdminHost){}
 private get sql(){return this.host.db.sql;}

 private async main(id:string){
  const [row]=await this.sql`SELECT id,parent_session_id,title,voice_owner_id FROM native_sessions WHERE id=${id}`;
  if(!row)throw new AppError('not_found','대화를 찾을 수 없습니다.',404);
  if(row.parent_session_id!=null)throw new AppError('subsession_read_only','하위 세션은 상위 대화와 함께 관리됩니다. 상위 대화에서 하세요.',409);
  return row;
 }
 async setPinned(id:string,input:unknown){
  const {value}=Flag.parse(input);
  const row=await this.main(id);
  if(!value&&row.voice_owner_id!=null)throw new AppError('conflict','메인 대화는 고정을 풀 수 없습니다.',409);
  await this.sql`UPDATE native_sessions SET pinned_at=${value?now():null} WHERE id=${id}`;
  await this.host.audit('native_agent.session_pin',{sessionId:id,pinned:value});
  return {id,pinned:value};
 }
 async setArchived(id:string,input:unknown){
  const {value}=Flag.parse(input);
  const row=await this.main(id);
  if(value&&row.voice_owner_id!=null)throw new AppError('conflict','메인 대화는 보관할 수 없습니다.',409);
  // Archiving also unpins: the archive is a place to put conversations away.
  if(value)await this.sql`UPDATE native_sessions SET archived_at=${now()},pinned_at=NULL WHERE id=${id}`;
  else await this.sql`UPDATE native_sessions SET archived_at=NULL WHERE id=${id}`;
  if(value)await this.host.stopDetached?.(id);
  await this.host.audit('native_agent.session_archive',{sessionId:id,archived:value});
  return {id,archived:value};
 }

 /** Every conversation of the tree below `id` (itself first). */
 private async tree(id:string):Promise<string[]>{
  const rows=await this.sql`WITH RECURSIVE t(id) AS (SELECT ${id} UNION SELECT s.id FROM native_sessions s JOIN t ON s.parent_session_id=t.id) SELECT id FROM t`;
  return rows.map(row=>String(row.id));
 }
 async delete(id:string,input?:unknown):Promise<{id:string;sessions:number;runs:number;files:number}>{
  if((input as {confirm?:unknown}|null|undefined)?.confirm!==true)throw new AppError('invalid_input','삭제하려면 확인(confirm)이 필요합니다. 되돌릴 수 없습니다.',422);
  if((await this.main(id)).voice_owner_id!=null)throw new AppError('conflict','메인 대화는 삭제할 수 없습니다.',409);
  const done=await this.host.held(id,undefined,async()=>{
   const ids=await this.tree(id);
   const [project]=await this.sql`SELECT name FROM projects WHERE session_id IN ${this.sql(ids)} LIMIT 1`;
   if(project)throw new AppError('conflict','프로젝트 "'+String(project.name)+'"의 대화라서 삭제할 수 없습니다. 프로젝트를 먼저 정리하세요.',409);
   await this.host.stopDetached?.(id);
   const open=await this.sql`SELECT 1 AS x FROM native_runs WHERE session_id IN ${this.sql(ids)} AND state IN ('queued','running') LIMIT 1`;
   if(open.length)throw new AppError('native_run_active','진행 중이거나 대기 중인 작업이 있어 삭제할 수 없습니다. 끝난 뒤(또는 취소한 뒤) 다시 시도하세요.',409);
   const runRows=await this.sql`SELECT id FROM native_runs WHERE session_id IN ${this.sql(ids)}`,runIds=runRows.map(row=>String(row.id));
   // Attachments a surviving run (a fork) still lists stay on disk.
   const attached:NativeAttachment[]=[];
   for(const runId of runIds)attached.push(...await this.host.attachments.forRun(runId).catch(()=>[]));
   const keep=await this.referencedElsewhere(new Set(runIds));
   await this.sql.begin(async sql=>{
    if(runIds.length){
     await sql`UPDATE native_sessions SET forked_from_run_id=NULL WHERE forked_from_run_id IN ${sql(runIds)}`;
     await sql`DELETE FROM native_checkpoints WHERE session_id IN ${sql(ids)}`;
     await sql`DELETE FROM native_rewinds WHERE session_id IN ${sql(ids)}`;
     await sql`DELETE FROM native_events WHERE session_id IN ${sql(ids)}`;
     await sql`DELETE FROM native_runs WHERE session_id IN ${sql(ids)}`;
    }
    await sql`DELETE FROM native_share_links WHERE session_id IN ${sql(ids)}`;
    await sql`UPDATE native_sessions SET forked_from_session_id=NULL,forked_from_run_id=NULL WHERE forked_from_session_id IN ${sql(ids)}`;
    await sql`UPDATE project_assignments SET from_session=NULL WHERE from_session IN ${sql(ids)}`;
    await sql`UPDATE native_sessions SET parent_session_id=NULL WHERE id IN ${sql(ids)}`;
    await sql`DELETE FROM native_sessions WHERE id IN ${sql(ids)}`;
   });
   let files=0;
   const drop=async(path:string)=>{try{await unlink(path);files++;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')this.host.onError?.(error);}};
   for(const sessionId of ids){
    const path=this.host.sessionFile(sessionId),dir=dirname(path),stem=basename(path).replace(/\.json$/,'');
    await drop(path);
    // Snapshots of rewound branches live beside the transcript: <id>.rewind-<rewind id>.json.
    for(const name of await readdir(dir).catch(()=>[] as string[]))if(name.startsWith(stem+'.rewind-'))await drop(join(dir,name));
   }
   const gone=attached.filter(item=>!keep.has(item.id)),seen=new Set<string>();
   await this.host.attachments.remove(gone.filter(item=>!seen.has(item.id)&&seen.add(item.id)));
   files+=seen.size;
   for(const runId of runIds)await drop(join(this.host.attachments.root,'runs',runId+'.json'));
   await this.host.audit('native_agent.session_delete',{sessionId:id,sessions:ids.length,runs:runIds.length,files});
   return {id,sessions:ids.length,runs:runIds.length,files};
  });
  return done??(()=>{throw new AppError('native_run_active','이 대화가 지금 다른 변경을 처리 중입니다. 잠시 뒤 다시 시도하세요.',409);})();
 }
 /** Attachment ids that runs outside `deleted` still list (a fork copies the list of the run it came from). */
 private async referencedElsewhere(deleted:ReadonlySet<string>):Promise<Set<string>>{
  const keep=new Set<string>(),dir=join(this.host.attachments.root,'runs');
  for(const name of await readdir(dir).catch(()=>[] as string[])){
   if(!name.endsWith('.json')||deleted.has(name.slice(0,-5)))continue;
   try{for(const item of JSON.parse(await readFile(join(dir,name),'utf8')) as {id?:unknown}[])if(typeof item.id==='string')keep.add(item.id);}catch{/* unreadable lists keep nothing */}
  }
  return keep;
 }

 // ---- import ---------------------------------------------------------------------------------------------------------------
 /** Session files of the other tools on this computer that the web may offer for import. */
 async candidates():Promise<(ImportCandidate&{imported:boolean})[]>{
  const done=await this.imported(),out:(ImportCandidate&{imported:boolean})[]=[];
  for(const root of this.host.importRoots)for(const item of await findSessionFiles(root,100).catch(()=>[]))out.push({...item,imported:done.has(item.path)});
  return out.sort((a,b)=>b.modifiedAt.localeCompare(a.modifiedAt)).slice(0,200);
 }
 private async imported():Promise<Map<string,string>>{
  try{return new Map(Object.entries(JSON.parse(await this.host.store.get(importsFile)??'{}') as Record<string,string>));}catch{return new Map();}
 }
 /**
  * Imports session files: `path` is a file or a folder. Each becomes a new console conversation (messages, tool call summaries);
  * the original is only read. A file imported before is skipped while its conversation exists. `anywhere` (the CLI) lifts the
  * limit to the other tools' own folders.
  */
 async importFrom(input:unknown,{anywhere=false}:{anywhere?:boolean}={}){
  const {path,again}=z.object({path:z.string().min(1).max(4096),again:z.boolean().optional()}).strict().parse(input);
  if(!path.startsWith('/'))throw new AppError('invalid_input','절대 경로여야 합니다.',422);
  if(!anywhere&&!await insideRoots(path,this.host.importRoots))throw new AppError('forbidden','웹에서는 Claude Code(~/.claude/projects)와 Codex(~/.codex/sessions) 세션 폴더의 파일만 가져올 수 있습니다. 다른 경로는 `agentos session import`를 쓰세요.',403);
  const files=await findSessionFiles(path),results:{path:string;sessionId?:string;skipped?:string;turns?:number;tools?:number}[]=[];
  if(!files.length)throw new AppError('not_found','가져올 .jsonl 세션 파일이 없습니다.',404);
  const done=await this.imported();
  for(const file of files){
   const earlier=done.get(file.path);
   if(earlier&&!again){const [alive]=await this.sql`SELECT id FROM native_sessions WHERE id=${earlier}`;if(alive){results.push({path:file.path,sessionId:earlier,skipped:'이미 가져왔습니다'});continue;}}
   try{
    const created=await this.create(await readSessionFile(file.path));
    done.set(file.path,created.sessionId);
    results.push({path:file.path,...created});
   }catch(error){results.push({path:file.path,skipped:error instanceof AppError?error.message:'가져오지 못했습니다.'});}
  }
  await this.host.store.set(importsFile,JSON.stringify(Object.fromEntries(done)));
  await this.host.audit('native_agent.session_import',{files:files.length,imported:results.filter(item=>item.turns!==undefined).length});
  return {items:results};
 }
 /** One imported conversation as a console conversation: runs and journal for the view, a transcript for the model to continue from. */
 private async create(conversation:ImportedConversation):Promise<{sessionId:string;turns:number;tools:number}>{
  const id=randomUUID(),label=conversation.source==='codex'?'Codex':'Claude Code',title=(label+' · '+conversation.title).slice(0,200);
  const messages:Record<string,unknown>[]=[],zero={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
  let tools=0,clock=conversation.startedAt;
  const created=new Date(conversation.startedAt).toISOString();
  await this.sql.begin(async sql=>{
   await sql`INSERT INTO native_sessions(id,title,channel,created_at,updated_at) VALUES(${id},${title},'console',${created},${created})`;
   for(const turn of conversation.turns){
    const runId=randomUUID(),at=Math.max(turn.at,clock+1);clock=at;
    const when=new Date(at).toISOString(),final=turn.texts.at(-1)??null;
    const hash=createHash('sha256').update(turn.prompt).digest('hex');
    await sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,final_text,turns,created_at,started_at,finished_at) VALUES(${runId},${id},'main',${turn.prompt},${hash},'succeeded',${final},1,${when},${when},${when})`;
    const emit=async(type:string,payload:Record<string,unknown>)=>{await sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${id},${runId},${type},${JSON.stringify(payload)},${when})`;};
    await emit('run.queued',{text:turn.prompt,imported:conversation.source});
    for(const tool of turn.tools){
     tools++;
     const callId='import-'+tools;
     await emit('tool.start',{name:tool.name,toolCallId:callId,input:{summary:tool.detail}});
     await emit('tool.result',{toolCallId:callId,isError:tool.isError,summary:tool.summary});
    }
    for(const [index,text] of turn.texts.entries())await emit(index===turn.texts.length-1?'message.final':'message.interim',{text});
    await emit('run.finished',{state:'succeeded'});
    messages.push({role:'user',content:[{type:'text',text:turn.prompt}],timestamp:at});
    const toolLines=turn.tools.map(tool=>'[도구 '+tool.name+(tool.detail?': '+tool.detail:'')+(tool.summary?' → '+tool.summary:'')+']').join('\n');
    const reply=[toolLines,...turn.texts].filter(Boolean).join('\n\n');
    if(reply)messages.push({role:'assistant',content:[{type:'text',text:reply}],api:'imported',provider:'imported',model:conversation.source,usage:zero,stopReason:'stop',timestamp:at+1});
   }
   await sql`UPDATE native_sessions SET updated_at=${new Date(clock+1).toISOString()} WHERE id=${id}`;
  });
  await this.host.saveTranscript(id,messages as unknown as AgentMessage[]);
  return {sessionId:id,turns:conversation.turns.length,tools};
 }
}
export {importLimits};
