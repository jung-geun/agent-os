import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {isStructuredKind,StudioCreate,studioContentProblem,studioDefaultEntry,StudioFiles,studioFilesBytes,studioFrameable,studioLimits,StudioListFilter,StudioPatch,StudioRestore,StudioUpdate,
 type StudioArtifact,type StudioAuthor,type StudioDetail,type StudioEdit,type StudioKind,type StudioList,type StudioSaved,type StudioVersion,type StudioVersionContent} from '@agent-os/contracts/studio';
import {canonicalJson,type Database,type Sql} from '@agent-os/db';

/*
 * Artifacts of the studio (docs/artifacts.md; tables studio_artifacts and studio_artifact_versions, migration 0056). A version is
 * immutable: an edit and a restore add a new one, only deleting the whole artifact removes them. Who may call is decided by the callers
 * (studio-routes.ts: the owner; studio-tools.ts: owner and manager runs); deleting is checked here again, because nothing brings it back.
 */

export interface StudioWriter {
 author:StudioAuthor;
 /** The conversation and run that made it (create only). */
 sessionId?:string|null;runId?:string|null;
 /** Applied to the title, the note and every file this change wrote, before validation (the agent's secret redaction). */
 sanitize?:(text:string)=>string;
}
type Row=Record<string,unknown>;
const iso=(value:unknown)=>value instanceof Date?value.toISOString():String(value);
const isoOrNull=(value:unknown)=>value == null?null:iso(value);
const textOrNull=(value:unknown)=>value == null?null:String(value);
const invalid=(message:string)=>new AppError('invalid_input',message,422);
const missing=()=>new AppError('not_found','아티팩트를 찾을 수 없습니다.',404);

const artifactOf=(row:Row):StudioArtifact=>{
 const kind=row.kind as StudioKind,entry=String(row.entry);
 return {id:String(row.id),title:String(row.title),kind,sessionId:textOrNull(row.session_id),runId:textOrNull(row.run_id),pinned:!!row.pinned,archivedAt:isoOrNull(row.archived_at),
  createdAt:iso(row.created_at),updatedAt:iso(row.updated_at),openedAt:isoOrNull(row.opened_at),currentVersion:Number(row.current_version),entry,size:Number(row.size),frameable:studioFrameable(kind,entry)};
};
const versionOf=(row:Row):StudioVersion=>({version:Number(row.version),entry:String(row.entry),sha256:String(row.sha256),size:Number(row.size),author:row.author as StudioAuthor,note:textOrNull(row.note),createdAt:iso(row.created_at)});
const hashOf=(entry:string,files:Record<string,string>)=>createHash('sha256').update(canonicalJson({entry,files})).digest('hex');

/** Exact-text edits, applied in order; each must match exactly once unless replaceAll. */
export function applyStudioEdits(files:Readonly<Record<string,string>>,entry:string,edits:readonly StudioEdit[]):Record<string,string>{
 const out={...files};
 for(const [index,edit] of edits.entries()){
  const path=edit.path??entry,label='편집 '+(index+1)+' ('+path+')';
  if(!Object.hasOwn(out,path))throw invalid(label+': 없는 파일입니다.');
  const parts=out[path]!.split(edit.oldText),count=parts.length-1;
  if(!count)throw invalid(label+': oldText를 찾지 못했습니다. 아티팩트를 다시 읽고 정확한 텍스트를 쓰세요.');
  if(count>1&&!edit.replaceAll)throw invalid(label+': oldText가 '+count+'번 나옵니다. 앞뒤 문맥을 더 넣거나 replaceAll을 쓰세요.');
  // Refused before the text is built: many short matches with a long replacement would otherwise grow far past any limit.
  if(out[path]!.length+count*(edit.newText.length-edit.oldText.length)>studioLimits.versionBytes)throw invalid(label+': 한 버전은 2 MB까지입니다.');
  out[path]=parts.join(edit.newText);
 }
 return out;
}

export class StudioStore {
 constructor(private readonly db:Database,private readonly options:{now?:()=>Date;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>}={}){}
 #now(){return (this.options.now?.()??new Date()).toISOString();}

 /** The files as they are stored: sanitized where this change wrote them, within the limits, and valid for the kind. */
 #checked(kind:StudioKind,files:Record<string,string>,entry:string,writer:StudioWriter,previous:Readonly<Record<string,string>>={}):{files:Record<string,string>;entry:string;size:number;sha256:string}{
  const clean=writer.sanitize?Object.fromEntries(Object.entries(files).map(([path,text])=>[path,Object.hasOwn(previous,path)&&previous[path] === text?text:writer.sanitize!(text)])):files;
  const parsed=StudioFiles.safeParse(clean);
  if(!parsed.success)throw invalid(parsed.error.issues.slice(0,3).map(issue=>issue.message).join(' '));
  const problem=studioContentProblem(kind,clean,entry);
  if(problem)throw invalid(problem);
  return {files:clean,entry,size:studioFilesBytes(clean),sha256:hashOf(entry,clean)};
 }
 async #artifact(sql:Sql,id:string):Promise<StudioArtifact>{
  const [row]=await sql`SELECT a.*,v.entry,v.size FROM studio_artifacts a JOIN studio_artifact_versions v ON v.artifact_id=a.id AND v.version=a.current_version WHERE a.id=${id}`;
  if(!row)throw missing();
  return artifactOf(row);
 }
 async #content(sql:Sql,id:string,version:number):Promise<StudioVersionContent>{
  const [row]=await sql`SELECT * FROM studio_artifact_versions WHERE artifact_id=${id} AND version=${version}`;
  if(!row)throw new AppError('not_found','아티팩트의 버전 '+version+'을(를) 찾을 수 없습니다.',404);
  return {...versionOf(row),files:row.files as Record<string,string>};
 }
 async #insert(sql:Sql,id:string,version:number,content:{files:Record<string,string>;entry:string;size:number;sha256:string},writer:StudioWriter,note:string|null,at:string):Promise<StudioVersion>{
  const [row]=await sql`INSERT INTO studio_artifact_versions(artifact_id,version,entry,files,sha256,size,author,note,created_at) VALUES(${id},${version},${content.entry},${sql.json(content.files)},${content.sha256},${content.size},${writer.author},${note},${at}) RETURNING version,entry,sha256,size,author,note,created_at`;
  return versionOf(row!);
 }

 async create(input:unknown,writer:StudioWriter):Promise<StudioSaved>{
  const value=StudioCreate.parse(input),clean=writer.sanitize??((text:string)=>text);
  const names=Object.keys(value.files??{}),fallback=studioDefaultEntry[value.kind];
  // Without an `entry`, a map of files starts at the kind's usual file, or at its only one.
  const entry=value.entry??(value.files&&!names.includes(fallback)&&names.length === 1?names[0]!:fallback);
  const content=this.#checked(value.kind,value.files??{[entry]:value.content!},entry,writer),id=randomUUID(),at=this.#now();
  const title=clean(value.title).slice(0,studioLimits.titleChars),note=value.note?clean(value.note).slice(0,studioLimits.noteChars):null;
  return this.db.tx(async sql=>{
   await sql`INSERT INTO studio_artifacts(id,title,kind,session_id,run_id,created_at,updated_at,current_version) VALUES(${id},${title},${value.kind},${writer.sessionId??null},${writer.runId??null},${at},${at},1)`;
   const version=await this.#insert(sql,id,1,content,writer,note,at);
   return {artifact:await this.#artifact(sql,id),version,changed:true};
  });
 }

 /** Adds a version made by `next` from the current one; none when nothing changed. */
 async #revise(id:string,baseVersion:number|undefined,writer:StudioWriter,title:string|undefined,note:string|null,next:(sql:Sql,artifact:StudioArtifact,current:StudioVersionContent)=>Promise<{files:Record<string,string>;entry:string}>):Promise<StudioSaved>{
  z.uuid().parse(id);
  return this.db.tx(async sql=>{
   const artifact=await this.#artifact(sql,id);
   if(baseVersion !== undefined&&baseVersion!==artifact.currentVersion)throw new AppError('revision_conflict','그 사이 아티팩트가 버전 '+artifact.currentVersion+'(으)로 바뀌었습니다. 다시 읽고 시도하세요.',409);
   const current=await this.#content(sql,id,artifact.currentVersion),wanted=await next(sql,artifact,current);
   const content=this.#checked(artifact.kind,wanted.files,wanted.entry,writer,current.files),at=this.#now();
   const changed=content.sha256!==current.sha256,renamed=title !== undefined&&title!==artifact.title;
   let version:StudioVersion={version:current.version,entry:current.entry,sha256:current.sha256,size:current.size,author:current.author,note:current.note,createdAt:current.createdAt};
   if(changed){
    if(artifact.currentVersion>=studioLimits.versions)throw new AppError('capacity_exceeded','아티팩트 하나의 버전은 '+studioLimits.versions+'개까지입니다. 새 아티팩트로 만드세요.',409);
    version=await this.#insert(sql,id,artifact.currentVersion+1,content,writer,note,at);
   }
   if(changed||renamed)await sql`UPDATE studio_artifacts SET current_version=${version.version},title=${renamed?title:artifact.title},updated_at=${at} WHERE id=${id}`;
   return {artifact:await this.#artifact(sql,id),version,changed};
  });
 }
 async update(id:string,input:unknown,writer:StudioWriter):Promise<StudioSaved>{
  const value=StudioUpdate.parse(input),clean=writer.sanitize??((text:string)=>text);
  const title=value.title === undefined?undefined:clean(value.title).slice(0,studioLimits.titleChars),note=value.note?clean(value.note).slice(0,studioLimits.noteChars):null;
  return this.#revise(id,value.baseVersion,writer,title,note,async(_sql,artifact,current)=>{
   const entry=value.entry??current.entry;
   if(value.files)return {files:value.files,entry};
   if(value.edits)return {files:applyStudioEdits(current.files,entry,value.edits),entry};
   // A structured kind is one file: a new name replaces it instead of adding a second one.
   return {files:{...isStructuredKind(artifact.kind)?{}:current.files,[entry]:value.content!},entry};
  });
 }
 /** Restoring adds a new version with the content of an earlier one. */
 async restore(id:string,version:number,input:unknown,writer:StudioWriter):Promise<StudioSaved>{
  const {baseVersion}=StudioRestore.parse(input??{});
  return this.#revise(id,baseVersion,writer,undefined,'버전 '+version+'에서 되돌림',sql=>this.#content(sql,id,version));
 }

 async list(input:StudioListFilter={}):Promise<StudioList>{
  const filter=StudioListFilter.parse(input),{sql}=this.db;
  const search=filter.search?.toLowerCase()||null,kind=filter.kind??null,pinned=filter.pinned ?? null;
  const where=()=>sql`(${search} IS NULL OR instr(lower(a.title),${search})>0) AND (${kind} IS NULL OR a.kind=${kind}) AND (${pinned} IS NULL OR a.pinned=${pinned}) AND (${filter.archived}='all' OR (${filter.archived}='only')=(a.archived_at IS NOT NULL))`;
  const rows=await sql`SELECT a.*,v.entry,v.size FROM studio_artifacts a JOIN studio_artifact_versions v ON v.artifact_id=a.id AND v.version=a.current_version WHERE ${where()} ORDER BY a.pinned DESC,a.updated_at DESC,a.id LIMIT ${filter.limit} OFFSET ${filter.offset}`;
  const [count]=await sql`SELECT count(*) AS n FROM studio_artifacts a WHERE ${where()}`;
  return {items:rows.map(artifactOf),total:Number(count!.n)};
 }
 /** The artifact and its versions, newest first, without their content. */
 async get(id:string):Promise<StudioDetail>{
  z.uuid().parse(id);
  const artifact=await this.#artifact(this.db.sql,id);
  const rows=await this.db.sql`SELECT version,entry,sha256,size,author,note,created_at FROM studio_artifact_versions WHERE artifact_id=${id} ORDER BY version DESC`;
  return {artifact,versions:rows.map(versionOf)};
 }
 /** One version with its files (default: the current one). */
 async read(id:string,version?:number):Promise<{artifact:StudioArtifact;content:StudioVersionContent}>{
  z.uuid().parse(id);
  const artifact=await this.#artifact(this.db.sql,id);
  return {artifact,content:await this.#content(this.db.sql,id,version??artifact.currentVersion)};
 }
 /** Title, pin and archive: not versioned. Only a new title counts as a change of the artifact. */
 async patch(id:string,input:unknown):Promise<StudioArtifact>{
  z.uuid().parse(id);
  const value=StudioPatch.parse(input);
  return this.db.tx(async sql=>{
   const artifact=await this.#artifact(sql,id),at=this.#now();
   const title=value.title??artifact.title,archivedAt=value.archived === undefined?artifact.archivedAt:value.archived?artifact.archivedAt??at:null;
   await sql`UPDATE studio_artifacts SET title=${title},pinned=${value.pinned??artifact.pinned},archived_at=${archivedAt},updated_at=${title===artifact.title?artifact.updatedAt:at} WHERE id=${id}`;
   return this.#artifact(sql,id);
  });
 }
 /** The owner opened it in the viewer. */
 async opened(id:string):Promise<StudioArtifact>{
  z.uuid().parse(id);
  await this.db.sql`UPDATE studio_artifacts SET opened_at=${this.#now()} WHERE id=${id}`;
  return this.#artifact(this.db.sql,id);
 }
 /** Deletes the artifact and all its versions. The owner in person only, and only with an explicit confirmation. */
 async delete(by:Principal,id:string,input:{confirm?:unknown}={}):Promise<{id:string;versions:number}>{
  requireOwner(by);
  if(by.delegated)throw new AppError('forbidden','아티팩트 삭제는 소유자만 할 수 있습니다.',403);
  z.uuid().parse(id);
  if(input.confirm!==true)throw invalid('삭제하려면 확인(confirm)이 필요합니다. 모든 버전이 지워지며 되돌릴 수 없습니다.');
  const versions=await this.db.tx(async sql=>{
   const artifact=await this.#artifact(sql,id);
   await sql`DELETE FROM studio_artifact_versions WHERE artifact_id=${id}`;
   await sql`DELETE FROM studio_artifacts WHERE id=${id}`;
   return artifact.currentVersion;
  });
  await this.options.audit?.('studio.deleted',{artifactId:id,versions});
  return {id,versions};
 }
}
