import {createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {dirname,join,resolve,sep} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {
 agentVaultArchiveLimits,agentVaultDatabaseFiles,agentVaultUnreadableReason,agentVaultUploadLayout,AgentVaultArchiveFinish,AgentVaultArchivePiece,AgentVaultArchiveStart,AgentVaultUploadFromPath,AgentVaultUploadSkipped,agentVaultUploadLimits,agentVaultUploadSkip,AgentVaultUploadApply,AgentVaultUploadBatch,AgentVaultUploadChunk,AgentVaultUploadOptions,AgentVaultUploadStart,
 type AgentVaultArchiveFormat,type AgentVaultConflictChoice,type AgentVaultFolderScan,type AgentVaultUploadAction,type AgentVaultUploadConflict,type AgentVaultUploadGroup,type AgentVaultUploadItem,type AgentVaultUploadJob,type AgentVaultUploadOutcome,type AgentVaultUploadPlan,type AgentVaultUploadResult,type AgentVaultUploadSession,
} from '@agent-os/contracts/agent-vault';
import type {z} from 'zod';
import {agentProject,isCredentialRefusal,stripFrontmatter,stripKindLine,type AgentVault} from './native-memory.ts';
import {importTag,skillSecretDetector} from './agent-vault-import.ts';
import {listArchive,sniffArchive,walkArchive} from './agent-vault-archive.ts';
import {frontmatterOf,sha,normalized,projectId,logKinds,maxItemsShown,maxContentChars,maxDatabaseRows,folderSlug,titleOf,day,prefixKey,mappingKey,vacuumInto,readDatabase,type Row,type Options,type StagedFile,type Session,type Operation,type Planned,type KnownMemories,type DatabaseRow} from './agent-vault-upload.ts';
import {maxConflictsShown,planReuseMs,databasePath,databaseWal,vaultAreas,message,reasonKey,type ApplyInput,type ArchiveState,type ConflictInfo,type Existing,type JobEntry,type Progress,type DocOperation,type Classified} from './agent-vault-upload-shared.ts';


/** The job of an upload session (running, or finished in the last two hours). */
export function job_(this:Host,id:string):AgentVaultUploadJob{
 const entry=/^[a-f0-9]{16}$/.test(id)?this.jobs.get(id):undefined;
 if(!entry)throw new AppError('not_found','이 가져오기의 실행 기록이 없습니다.',404);
 return this.jobView(entry.job);
}

/** Every recent apply job, newest first (a reloaded page finds the one still running here). */
export async function jobList_(this:Host):Promise<{jobs:AgentVaultUploadJob[]}>{
 await this.sweep();
 return {jobs:[...this.jobs.values()].map(entry=>this.jobView(entry.job)).sort((a,b)=>b.startedAt.localeCompare(a.startedAt)).map(job=>job.state==='running'?job:{...job,result:null})};
}

type Host=Record<string,any>&{run(session:Session,input:ApplyInput,job:AgentVaultUploadJob,afterWrite?:()=>void):Promise<AgentVaultUploadResult>;classify(session:Session,options:Options,progress?:Progress):Promise<Classified>;backup(plan:AgentVaultUploadPlan,items:Planned[],progress?:(done:number,total:number,bytesDone:number,bytesTotal:number)=>void):Promise<string|null>;resolve(session:Session,classified:Classified,options:Options):{plan:AgentVaultUploadPlan;items:Planned[]};jobView(job:AgentVaultUploadJob):AgentVaultUploadJob;startJob(id:string,raw:unknown,afterWrite?:()=>void):JobEntry};

export async function applyStart_(this:Host,id:string,raw:unknown,afterWrite?:()=>void):Promise<AgentVaultUploadJob>{return this.jobView(this.startJob(id,raw,afterWrite).job);}

/** Applies and waits for the result (the same job). */
export async function apply_(this:Host,id:string,raw:unknown,afterWrite?:()=>void):Promise<AgentVaultUploadResult>{return this.startJob(id,raw,afterWrite).promise;}

export function startJob_(this:Host,id:string,raw:unknown,afterWrite?:()=>void):JobEntry{
 const session=this.session(id),input=AgentVaultUploadApply.parse(raw);
 this.complete(session);
 if(session.busy)throw new AppError('conflict','이 가져오기는 이미 진행 중입니다.',409);
 const cached=this.cachedPlan(session,input);
 if(cached&&cached.planId!==input.planId)throw new AppError('revision_conflict','미리보기 이후 vault나 선택이 바뀌었습니다. 미리보기를 다시 확인한 뒤 가져오세요.',409,false,{planId:cached.planId});
 session.busy=true;session.state='applying';
 const at=this.now().toISOString();
 const job:AgentVaultUploadJob={id:session.id,name:session.name,planId:input.planId,state:'running',phase:'plan',done:0,total:0,bytes:{done:0,total:0},
  counts:{written:0,keptBoth:0,skipped:0,failed:0},startedAt:at,updatedAt:at,finishedAt:null,backup:null,result:null,error:null};
 const finished=()=>{job.finishedAt=job.updatedAt=this.now().toISOString();};
 const promise=this.run(session,input,job,afterWrite).then(result=>{job.state='done';job.phase='done';job.result=result;finished();return result;},(error:unknown)=>{
  job.state='failed';job.error={code:error instanceof AppError?error.code:'internal_error',message:error instanceof AppError?error.message:'가져오기를 끝내지 못했습니다: '+message(error).slice(0,300)};finished();
  throw error;
 }).finally(()=>{session.busy=false;});
 promise.catch(()=>undefined);// reported through the job
 const entry={job,promise};
 this.jobs.delete(session.id);this.jobs.set(session.id,entry);
 for(const [key,old] of [...this.jobs])if(this.jobs.size>10&&old.job.state!=='running')this.jobs.delete(key);
 return entry;
}

export function cachedPlan_(this:Host,session:Session,options:Options):Classified|null{
 const cached=session.classified;
 return cached&&cached.key===mappingKey(options)&&Date.now()-cached.at<planReuseMs?cached:null;
}

export async function run_(this:Host,session:Session,input:ApplyInput,job:AgentVaultUploadJob,afterWrite?:()=>void):Promise<AgentVaultUploadResult>{
 const {planId,...options}=input;
 const touch=(patch:Partial<AgentVaultUploadJob>)=>{Object.assign(job,patch);job.updatedAt=this.now().toISOString();};
 try{
  let classified=this.cachedPlan(session,options);
  if(!classified){
   touch({phase:'plan',done:0,total:session.files.size});
   classified=await this.classify(session,options,(done,total)=>touch({done,total}));
   session.classified=classified;
  }
  if(classified.planId!==planId)throw new AppError('revision_conflict','미리보기 이후 vault나 선택이 바뀌었습니다. 미리보기를 다시 확인한 뒤 가져오세요.',409,false,{planId:classified.planId});
  const {plan,items}=this.resolve(session,classified,options);
  const writes=items.filter(item=>item.op);
  const warnings=[...plan.warnings];
  let backup:string|null=null;
  if(writes.length){
   touch({phase:'backup',done:0,total:0});
   try{backup=await this.backup(plan,items,(done,total,bytesDone,bytesTotal)=>touch({done,total,bytes:{done:bytesDone,total:bytesTotal}}));}
   catch(error){throw new AppError('backup_failed','가져오기 전에 vault를 백업하지 못해 아무것도 쓰지 않았습니다: '+message(error).slice(0,200),500);}
   touch({backup});
  }
  touch({phase:'write',done:0,total:writes.length+plan.newProjects.length});
  const createdProjects:string[]=[],failedProjects=new Set<string>();
  for(const project of plan.newProjects){
   try{await this.vault.tool('project_create',{project,title:project,sourceDir:project});createdProjects.push(project);}
   catch(error){failedProjects.add(project);warnings.push('프로젝트 '+project+'를 만들지 못했습니다: '+message(error).slice(0,200));}
   touch({done:job.done+1});
  }
  const results:AgentVaultUploadResult['items']=[];
  const count=(outcome:AgentVaultUploadOutcome)=>{
   const counts=job.counts;
   if(outcome==='created'||outcome==='replaced'||outcome==='appended')counts.written++;
   else if(outcome==='kept-both')counts.keptBoth++;
   else if(outcome==='failed')counts.failed++;
   else counts.skipped++;
  };
  try{
   for(const item of items){
    const {op,project,backup:_backup,hash:_hash,conflict:_conflict,...view}=item;
    if(!op){results.push({...view,outcome:item.action as AgentVaultUploadOutcome,ref:null,error:null});count(item.action as AgentVaultUploadOutcome);continue;}
    let result:AgentVaultUploadResult['items'][number];
    if(project&&failedProjects.has(project))result={...view,outcome:'failed',ref:null,error:'프로젝트 '+project+'를 만들지 못했습니다.'};
    else{
     try{result={...view,...await this.write(op,item.action)};}
     catch(error){
      if(isCredentialRefusal(error))result={...view,outcome:'credential',ref:null,error:'Agent Vault가 자격 증명으로 보이는 내용을 거부했습니다.'};
      else if(error instanceof AppError&&error.code==='revision_conflict')result={...view,outcome:'conflict',ref:null,error:'쓰는 사이에 문서가 바뀌었거나 이미 있습니다: '+error.message.slice(0,200)};
      else result={...view,outcome:'failed',ref:null,error:message(error).slice(0,300)};
     }
    }
    results.push(result);count(result.outcome);
    touch({done:job.done+1});
   }
  }finally{afterWrite?.();}
  touch({phase:'index',done:0,total:1});
  let linkCheck:AgentVaultUploadResult['linkCheck']=null;
  if(writes.length){
   try{
    const audit=await this.vault.tool('tidy',{limit:5});
    const links=audit.links as {totals?:Row;orphans?:Row}|undefined;
    linkCheck={total:Number(links?.totals?.total??0),broken:Number(links?.totals?.broken??0),orphans:Number(links?.orphans?.total??0)};
   }catch{warnings.push('Agent Vault의 연결 점검(tidy)을 실행하지 못했습니다.');}
  }
  touch({done:1});
  const counts=Object.fromEntries((['created','duplicate','replaced','kept-both','appended','conflict','credential','invalid','skipped','failed'] as const).map(key=>[key,0])) as Record<AgentVaultUploadOutcome,number>;
  for(const result of results)counts[result.outcome]++;
  session.state='applied';
  session.busy=false;await this.drop(session);
  return {planId,backup,counts,items:results.slice(0,maxItemsShown),itemsTotal:results.length,linkCheck,createdProjects,warnings};
 }catch(error){if(session.state==='applying')session.state='ready';throw error;}
}

