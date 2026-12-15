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

type Host=Record<string,any>&{readExisting(path:string):Promise<Existing>;knownMemories(scope:'project'|'global',project:string|null,existingProjects:Set<string>):Promise<KnownMemories>};

export async function classify_(this:Host,session:Session,options:Options,progress?:Progress):Promise<Classified>{
 if(options.projectMode==='single'&&!options.project)throw new AppError('invalid_input','‘모두 한 프로젝트로’를 고르면 프로젝트 이름이 필요합니다.',422);
 this.detector??=skillSecretDetector(this.vault.bundle);
 const secret=await this.detector,root=join(session.dir,'files');
 const paths=[...session.files.keys()].sort();
 const layout=agentVaultUploadLayout(paths);
 const warnings:string[]=[];
 const listed=await this.vault.tool('project_list',{});
 const existingProjects=new Set((Array.isArray(listed.projects)?listed.projects as Row[]:[]).map(project=>String(project.id)));
 const items:Planned[]=[];
 const plainFolder=folderSlug(session.name);
 const fallbackProject=options.project??agentProject;
 const projectFor=(source:string|null)=>options.projectMode==='single'?options.project!:source;
 const known=new Map<string,Promise<KnownMemories>>();
 const knownFor=(scope:'project'|'global',project:string|null)=>{const key=scope+':'+(project??'');let entry=known.get(key);if(!entry)known.set(key,entry=this.knownMemories(scope,project,existingProjects));return entry;};
 const existingCache=new Map<string,Promise<Existing>>();
 const existing=(path:string)=>{let entry=existingCache.get(path);if(!entry){entry=this.readExisting(path);entry.catch(()=>undefined);existingCache.set(path,entry);}return entry;};
 const plannedMemories=new Set<string>(),plannedTargets=new Map<string,string>(),legacyFiles=new Set<string>();
 let memories=0,journal=0;

 const memory=async(base:{path:string;bytes:number},input:{kind:'knowledge'|'log';scope:'project'|'global';project:string|null;title:string;content:string;tags:string[];logKind?:string})=>{
  const content=normalized(input.content),title=input.title.trim().slice(0,200)||'(제목 없음)';
  const item:Planned={...base,kind:input.kind,title,target:null,action:'create',reason:null,op:null,project:null,backup:null,hash:null};
  if(input.kind==='log'&&input.scope==='global'){items.push({...item,action:'skipped',reason:'전역 작업 기록은 가져오지 않습니다(작업 기록은 프로젝트에만 있습니다).'});return;}
  const scope=options.projectMode==='single'?'project':input.scope,project=scope==='global'?null:projectFor(input.project)??fallbackProject;
  if(project!==null&&!projectId.test(project)){items.push({...item,action:'invalid',reason:'프로젝트 이름이 Agent Vault 규칙(소문자·숫자·-)에 맞지 않습니다: '+project.slice(0,60)});return;}
  item.target=scope==='global'?'global':'projects/'+project;item.project=project;
  if(!content){items.push({...item,action:'invalid',reason:'내용이 비어 있습니다.'});return;}
  if(content.length>maxContentChars){items.push({...item,action:'invalid',reason:'200,000자를 넘는 기록입니다.'});return;}
  const label=secret(title+'\n'+content);
  if(label){items.push({...item,action:'credential',reason:'자격 증명으로 보이는 내용('+label+')이 있어 가져오지 않습니다.'});return;}
  const hash=sha(title+'\n'+content).slice(0,12);item.hash=hash;
  const key=(scope==='global'?'global':project)+':'+hash;
  if(plannedMemories.has(key)){items.push({...item,action:'duplicate',reason:'같은 기록이 이 가져오기에 이미 있습니다.'});return;}
  const vaultHas=await knownFor(scope,project);
  if(vaultHas.tags.has(importTag(hash))||vaultHas.exact.has(hash)||vaultHas.prefixes.has(prefixKey(title,content))){items.push({...item,action:'duplicate',reason:'Agent Vault에 같은 제목·내용의 기록이 이미 있습니다.'});return;}
  plannedMemories.add(key);
  const op:Operation=input.kind==='knowledge'
   ?{type:'remember',scope,project,title,content,tags:[...new Set([...input.tags.filter(tag=>/^[^\s,]{1,60}$/.test(tag)&&!/^import-[0-9a-f]+$/.test(tag)).slice(0,16),'imported',importTag(hash)])]}
   :{type:'log',project:project!,kind:input.logKind&&logKinds.has(input.logKind)?input.logKind:'work',slug:'import-'+hash,title,content};
  items.push({...item,op});
 };

 const note=async(base:{path:string;bytes:number},text:string,target:string,lastModified:number|null)=>{
  const title=titleOf(text,base.path),item:Planned={...base,kind:'note',title,target,action:'create',reason:null,op:null,project:/^projects\/([^/]+)\//.exec(target)?.[1]??null,backup:null,hash:null};
  if(item.project&&!projectId.test(item.project)){items.push({...item,action:'invalid',reason:'프로젝트 이름이 Agent Vault 규칙(소문자·숫자·-)에 맞지 않습니다.'});return;}
  if(target.split('/').some(part=>part.startsWith('.')||!part.trim())||target.length>900){items.push({...item,action:'invalid',reason:'Agent Vault에 쓸 수 없는 경로입니다.'});return;}
  const body=normalized(stripFrontmatter(text));
  if(!body){items.push({...item,action:'invalid',reason:'내용이 비어 있습니다.'});return;}
  if(text.length>maxContentChars){items.push({...item,action:'invalid',reason:'200,000자를 넘는 문서입니다.'});return;}
  const label=secret(title+'\n'+text);
  if(label){items.push({...item,action:'credential',reason:'자격 증명으로 보이는 내용('+label+')이 있어 가져오지 않습니다.'});return;}
  const hash=sha(body);item.hash=hash.slice(0,12);
  const content=text.endsWith('\n')?text:text+'\n';
  const append=target.startsWith('user/');
  const taken=plannedTargets.get(target.toLowerCase());
  if(taken===hash){items.push({...item,action:'duplicate',reason:'같은 내용의 문서가 이 가져오기에 이미 있습니다.'});return;}
  const uploadedDay=day(frontmatterOf(text).updated)??(lastModified!==null?new Date(lastModified).toISOString().slice(0,10):null);
  const alternativeOf=async()=>{
   const path=target.replace(/\.md$/i,'')+'-imported-'+hash.slice(0,8)+'.md',there=await existing(path);
   return {path,state:there.state==='missing'?plannedTargets.has(path.toLowerCase())?'other' as const:'missing' as const:there.bodyHash===hash?'same' as const:'other' as const};
  };
  const conflict=(info:Omit<ConflictInfo,'title'|'text'|'content'|'append'|'uploadedDay'>,reason:string)=>items.push({...item,action:'conflict',reason,conflict:{...info,title,text,content,append,uploadedDay}});
  if(taken){conflict({internal:true,existing:null,alternative:await alternativeOf()},'이 가져오기 안에 같은 경로의 다른 문서가 있습니다.');return;}
  const there=await existing(target);
  if(there.state==='missing'){
   plannedTargets.set(target.toLowerCase(),hash);
   items.push({...item,op:{type:'doc',path:target,mode:append?'append':'create',content:append?stripFrontmatter(text).trim()+'\n':content,title}});
   return;
  }
  if(there.bodyHash===hash){items.push({...item,action:'duplicate',reason:'같은 경로에 같은 내용의 문서가 이미 있습니다.'});return;}
  conflict({internal:false,existing:{sha256:there.sha256,updated:there.updated,replaceable:there.replaceable},alternative:await alternativeOf()},'같은 경로에 내용이 다른 문서가 있습니다.');
 };

 /** Where one staged Markdown file goes: a note, a legacy memory/journal entry, or nowhere (with the reason). */
 type Route={type:'skip';reason:string;kind:Planned['kind']}|{type:'note';target:string}|{type:'memory';knowledge:boolean;project:string};
 const route=(path:string):Route=>{
  const parts=path.split('/');
  const md=path.replace(/\.markdown$/i,'.md');
  if(layout.layout==='markdown')return {type:'note',target:'projects/'+fallbackProject+'/wiki/'+plainFolder+'/'+md};
  if(parts.length===1)return {type:'skip',reason:'vault 최상위 파일(README·안내문)은 가져오지 않습니다.',kind:'meta'};
  if(parts[0]==='_meta')return {type:'skip',reason:'vault 메타 파일(프로젝트 목록·설정)은 가져오지 않습니다.',kind:'meta'};
  if(/^(?:projects\/[^/]+|shared\/knowledge)\/weekly\//.test(path))return {type:'skip',reason:'기록에서 다시 만들어지는 주간 보기입니다.',kind:'log'};
  if(parts[0]==='projects'){
   const [, source,area,second,third]=parts;
   if(parts.length===3&&area==='memory.md'||area==='agents'&&third==='short-term.md')return {type:'skip',reason:'에이전트의 단기 작업 상태는 가져오지 않습니다.',kind:'meta'};
   const legacyKnowledge=area==='long-term'||area==='agents'&&third==='memory.md'&&parts.length===5;
   const legacyLog=area==='logs'||area==='worktrees'||area==='agents'&&second==='handoffs';
   if(legacyKnowledge||legacyLog)return {type:'memory',knowledge:legacyKnowledge,project:source!};
   return {type:'note',target:'projects/'+projectFor(source!)!+'/'+parts.slice(2).join('/').replace(/\.markdown$/i,'.md')};
  }
  if(parts[0]==='shared'){
   if(parts[1]!=='knowledge')return {type:'skip',reason:'shared/knowledge 밖의 공유 파일은 가져오지 않습니다.',kind:'meta'};
   if(parts[2]==='memory')return {type:'skip',reason:'에이전트의 단기 작업 상태는 가져오지 않습니다.',kind:'meta'};
   const rest=parts.slice(2).join('/').replace(/\.markdown$/i,'.md');
   return {type:'note',target:options.projectMode==='single'?'projects/'+options.project+'/wiki/shared/'+rest:'shared/knowledge/'+rest};
  }
  if(parts[0]==='user'){
   const rest=parts.slice(1).join('/').replace(/\.markdown$/i,'.md');
   return {type:'note',target:options.projectMode==='single'?'projects/'+options.project+'/wiki/user/'+rest:'user/'+rest};
  }
  return {type:'skip',reason:'Agent Vault 영역(projects/, shared/knowledge/, user/) 밖의 파일입니다.',kind:'meta'};
 };

 const files=paths.filter(path=>!(agentVaultDatabaseFiles as readonly string[]).includes(path));
 let done=0;
 const step=32;
 for(let start=0;start<files.length;start+=step){
  // Read a slice of files and ask the vault about their targets at the same time; then classify them in order.
  const prepared=await Promise.all(files.slice(start,start+step).map(async path=>{
   const file=session.files.get(path)!,base={path,bytes:file.total};
   if(!/\.(?:md|markdown)$/i.test(path))return {path,base,file,text:null as string|null,route:{type:'skip',reason:'JSON 파일은 가져오지 않습니다 (설정·메타 정보).',kind:'meta'} as Route,error:null as string|null};
   const route_=route(path);
   if(route_.type==='skip')return {path,base,file,text:null,route:route_,error:null};
   const buffer=await readFile(join(root,path));
   let text:string;
   try{text=new TextDecoder('utf-8',{fatal:true}).decode(buffer).replace(/^\uFEFF/,'');}catch{return {path,base,file,text:null,route:route_,error:'UTF-8 텍스트가 아닙니다.'};}
   if(text.includes('\0'))return {path,base,file,text:null,route:route_,error:'NUL 문자가 있는 파일입니다.'};
   if(route_.type==='note')void existing(route_.target);
   return {path,base,file,text,route:route_,error:null};
  }));
  for(const {path,base,file,text,route:where,error} of prepared){
   if(where.type==='skip')items.push({...base,kind:where.kind,title:null,target:null,action:'skipped',reason:where.reason,op:null,project:null,backup:null,hash:null});
   else if(error||text===null)items.push({...base,kind:'note',title:null,target:null,action:'invalid',reason:error??'읽지 못했습니다.',op:null,project:null,backup:null,hash:null});
   else if(where.type==='note')await note(base,text,where.target,file.lastModified);
   else{
    legacyFiles.add(path);
    await memory(base,{kind:where.knowledge?'knowledge':'log',scope:'project',project:where.project,title:titleOf(text,path),content:stripFrontmatter(text),tags:['legacy-file']});
   }
   progress?.(++done,files.length);
  }
 }

 // Durable memories and journal entries of the uploaded database.
 if(session.files.has(databasePath)){
  const rows=await readDatabase(join(root,'.agent-vault','memory.db')).catch((error:unknown)=>{
   items.push({path:databasePath,kind:'knowledge',title:null,target:null,action:'invalid',reason:'기억 데이터베이스를 읽지 못했습니다: '+message(error).slice(0,200),bytes:session.files.get(databasePath)!.total,op:null,project:null,backup:null,hash:null});
   return null;
  });
  if(rows&&rows.truncated)warnings.push('기억 데이터베이스에 기록이 많아 최근 '+maxDatabaseRows+'개만 가져옵니다.');
  const all=rows?.rows??[];
  for(const [index,row] of all.entries()){
   progress?.(files.length+index,files.length+all.length);
   const base={path:databasePath+'#'+row.id,bytes:Buffer.byteLength(row.content)};
   const kind=row.kind==='knowledge'?'knowledge':'log';
   if(kind==='knowledge')memories++;else journal++;
   const skip=(action:AgentVaultUploadAction,reason:string)=>items.push({...base,kind,title:row.title,target:null,action,reason,op:null,project:null,backup:null,hash:null});
   // The skill migrated this record from a legacy Markdown note that is part of the upload: it is imported once, from that note.
   if(row.sourcePath&&legacyFiles.has(row.sourcePath)){skip('duplicate','같은 기록의 이전 형식 Markdown 파일로 가져옵니다 ('+row.sourcePath+').');continue;}
   if(row.scope==='team'){skip('skipped','팀 저장소 기록은 가져오지 않습니다.');continue;}
   if(row.status!=='active'){skip('skipped',row.status==='superseded'?'다른 기록으로 대체된 기록입니다.':'보관(archived)된 기록입니다.');continue;}
   const logKind=/^Kind: (\w+)\n/.exec(row.content)?.[1];
   // Worktree and handoff records become work journal entries, like their legacy Markdown notes.
   await memory(base,{kind,scope:row.scope==='global'?'global':'project',project:row.project,title:row.title,content:stripKindLine(row.content),tags:row.tags,...logKind?{logKind}:{}});
  }
 }

 if(layout.layout==='markdown')warnings.push('Agent Vault 구조가 아닌 Markdown 폴더라 projects/'+fallbackProject+'/wiki/'+plainFolder+'/ 아래에 문서로 넣습니다.');
 if(options.projectMode==='single'&&items.some(item=>item.kind==='note'&&item.op))warnings.push('문서 안의 [[링크]]는 고치지 않습니다. 가져온 뒤 연결 점검 결과(깨진 링크)를 확인하세요.');
 const planId=sha(JSON.stringify([mappingKey(options),items.map(item=>[item.path,item.action,item.target,item.hash])])).slice(0,16);
 return {key:mappingKey(options),planId,at:Date.now(),items,layout:layout.layout,warnings,existingProjects,
  detected:{projects:layout.projects,shared:layout.shared,user:layout.user,meta:layout.meta,notes:layout.notes,memories,journal,legacy:layout.legacy,json:layout.json,database:layout.database}};
}

/** The owner's conflict choices applied to a classification: the final writes and the plan the owner sees. No I/O. */
export function resolve_(this:Host,session:Session,classified:Classified,options:Options):{plan:AgentVaultUploadPlan;items:Planned[]}{
 const chosen=new Map((options.resolutions??[]).map(item=>[item.path,item.choice]));
 const targets=new Set(classified.items.flatMap(item=>item.op?.type==='doc'?[item.op.path.toLowerCase()]:[]));
 const choicesOf=(info:ConflictInfo):AgentVaultConflictChoice[]=>[
  ...!info.internal&&(info.append||info.existing?.replaceable)?['replace' as const]:[],
  ...info.alternative.state==='same'||info.alternative.state==='missing'&&!targets.has(info.alternative.path.toLowerCase())?['keep-both' as const]:[],
  'skip',
 ];
 const conflicts:AgentVaultUploadConflict[]=[];
 const items=classified.items.map((item):Planned=>{
  const info=item.conflict;
  if(!info)return item;
  const target=item.target!;
  conflicts.push({path:item.path,title:item.title,target,reason:item.reason??'',existingUpdated:info.existing?.updated??null,uploadedUpdated:info.uploadedDay,choices:choicesOf(info),alternative:info.alternative.path,append:info.append});
  const keep=(reason:string):Planned=>({...item,action:'conflict',reason,op:null,backup:null});
  const write=(action:AgentVaultUploadAction,path:string,mode:DocOperation['mode'],extra:{reason?:string;backup?:string;expectedHash?:string}={}):Planned=>{
   targets.add(path.toLowerCase());
   return {...item,target:path,action,reason:extra.reason??null,backup:extra.backup??null,
    op:{type:'doc',path,mode,content:mode==='append'?stripFrontmatter(info.text).trim()+'\n':info.content,title:info.title,...extra.expectedHash?{expectedHash:extra.expectedHash}:{}}};
  };
  const overwrite=(reason?:string):Planned=>{
   if(info.internal)return keep('이 가져오기 안에 같은 경로의 다른 문서가 있어 덮어쓰지 않습니다.');
   if(info.append)return write('append',target,'append',{backup:target,reason:reason??'user/ 문서는 덧붙이기만 됩니다: 가져온 내용을 끝에 붙입니다.'});
   if(!info.existing?.replaceable)return keep('Agent Vault 규칙상 이 문서는 덮어쓸 수 없습니다.');
   return write('replace',target,'replace',{backup:target,expectedHash:info.existing.sha256,...reason?{reason}:{reason:'기존 문서를 백업한 뒤 덮어씁니다.'}});
  };
  const choice=chosen.get(item.path)??options.conflict;
  if(choice==='replace')return overwrite();
  if(choice==='keep-both'){
   if(info.alternative.state==='same')return {...item,target:info.alternative.path,action:'duplicate',reason:'이전에 따로 가져온 같은 내용의 문서가 있습니다.',op:null,backup:null};
   if(info.alternative.state!=='missing'||targets.has(info.alternative.path.toLowerCase()))return keep('같은 경로와 새 이름 모두에 다른 문서가 있습니다.');
   return write('keep-both',info.alternative.path,info.append?'append':'create',{reason:'가져온 문서를 새 이름으로 둡니다.'});
  }
  if(choice==='prefer-newer'&&!info.internal){
   const existingDay=info.existing?.updated??null;
   const newer=info.uploadedDay!==null&&(existingDay===null||info.uploadedDay>existingDay);
   if(!newer)return keep('vault의 문서가 같거나 더 최신이라 그대로 둡니다 ('+(existingDay??'날짜 없음')+' ≥ '+(info.uploadedDay??'날짜 없음')+').');
   return overwrite('가져온 문서가 더 최신입니다 ('+info.uploadedDay+' > '+(existingDay??'날짜 없음')+').');
  }
  return keep(item.reason==='같은 경로에 내용이 다른 문서가 있습니다.'?'같은 경로에 내용이 다른 문서가 있어 건너뜁니다.':item.reason??'충돌이라 건너뜁니다.');
 });
 const warnings=[...classified.warnings];
 const targetProjects=[...new Set(items.filter(item=>item.op&&item.project).map(item=>item.project!))].sort();
 const newProjects=targetProjects.filter(project=>!classified.existingProjects.has(project));
 if(newProjects.length)warnings.unshift('Agent Vault에 없는 프로젝트 '+newProjects.length+'개를 새로 만듭니다.');
 const counts=Object.fromEntries((['create','duplicate','conflict','replace','keep-both','append','credential','invalid','skipped'] as const).map(key=>[key,0])) as Record<AgentVaultUploadAction,number>;
 const groups=new Map<string,AgentVaultUploadGroup>();
 for(const item of items){
  counts[item.action]++;
  if(item.op)continue;
  const reason=reasonKey(item.reason??'')||'이유 없음',key=item.action+'\0'+reason;
  const group=groups.get(key);
  if(group){group.count++;if(group.examples.length<3)group.examples.push(item.path);}
  else groups.set(key,{action:item.action,reason,count:1,examples:[item.path]});
 }
 const plan:AgentVaultUploadPlan={planId:classified.planId,sessionId:session.id,generatedAt:this.now().toISOString(),layout:classified.layout,detected:classified.detected,
  options,targetProjects,newProjects,counts,items:items.slice(0,maxItemsShown).map(({op:_op,project:_project,backup:_backup,hash:_hash,conflict:_conflict,...item})=>item),itemsTotal:items.length,warnings,
  conflicts:conflicts.slice(0,maxConflictsShown),conflictsTotal:conflicts.length,groups:[...groups.values()].sort((a,b)=>b.count-a.count)};
 return {plan,items};
}

