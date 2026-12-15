import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,readFile,realpath,rename,rmdir,unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {canonical,requireOwner,sha256} from '@agent-os/contracts/security';
import {SOURCE_PATCH_FORMAT,SourceDevAction,SourcePatch,SourcePatchDecision,SourcePatchRollback,SourcePatchState,SourceRootInput,nextSourceMigration,sourceMigrationDirectory,sourcePatchConfirm,sourcePatchLimits,sourcePatchPathProblem,sourceSnapshotExclusion,type SourcePatchView} from '@agent-os/contracts/source-dev';
import {appendEvent,type Database,type Sql} from '@agent-os/db';
import {collectLibrarySnapshot} from '@agent-os/runtime';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import type {LibraryVolumes} from './library.ts';
import type {MainSpawnHooks,MainSubagentAuthority} from './orchestration.ts';
import {requestHeaders} from './settings.ts';

/** One verification of the whole source root. settled=false means the process group could not be confirmed gone. */
export interface SourceVerificationRun {command:string;exitCode:number|null;signal:string|null;timedOut:boolean;durationMs:number;output:string;settled:boolean}
export interface SourceVerifier {probe(root:string):Promise<{available:true;command:string}|{available:false;reason:string}>;run(root:string):Promise<SourceVerificationRun>}
export type SourceSpawn=(authority:MainSubagentAuthority,input:{templateId:string;templateHash:string;task:string;idempotencyKey:string;selection?:{connectionId?:string;model?:string}},journal:unknown,hooks:MainSpawnHooks)=>Promise<unknown>;
/** connections lists configured central model connections without credentials; null means the catalog is unreadable, never empty. */
export interface SourceDevDependencies {db:Database;home:string;privateDir:string;artifactsDir:string;volumes:Pick<LibraryVolumes,'appendSnapshot'>;spawn:SourceSpawn;connections?:()=>Promise<{id:string;providerId:string;label:string;models:string[]}[]>;verifier?:SourceVerifier}

const rootKey='source-dev:root',templateName='agentos-dev',verifyTimeoutMs=600_000,outputCap=64*1024,tailCap=8*1024;
const StoredRoot=z.object({path:z.string(),registeredAt:z.iso.datetime(),registeredBy:z.string()}).strict();
const Journal=z.object({id:z.uuid(),phase:z.enum(['applying','rolling_back']),root:z.string(),written:z.array(z.string()),createdDirs:z.array(z.string())}).strict();
type Journal=z.infer<typeof Journal>;
/** createdDirs are root-relative directories the apply created; a rollback removes them again once empty. */
const BackupManifest=z.object({id:z.uuid(),root:z.string(),files:z.array(z.object({path:z.string(),op:z.enum(['create','modify']),before_sha256:z.string().nullable(),after_sha256:z.string(),mode:z.number().int(),backup:z.string().nullable()}).strict()),createdDirs:z.array(z.string()).default([])}).strict();
type BackupManifest=z.infer<typeof BackupManifest>;
const FileSummary=z.object({path:z.string(),op:z.enum(['create','modify']),before_sha256:z.string().nullable(),after_sha256:z.string(),after_bytes:z.number(),lines_added:z.number().nullable(),lines_removed:z.number().nullable()}).strict();
type FileSummary=z.infer<typeof FileSummary>;
interface PatchRow {id:string;run_id:string;artifact_id:string;proposer:{kind:'main';id:string};root_path:string;base_manifest_hash:string;patch_hash:string;files:FileSummary[];summary:string|null;state:SourcePatchView['state'];created_at:Date;expires_at:Date;decided_by:string|null;decided_at:Date|null;skip_verification:boolean;result:Record<string,unknown>|null}
interface Loaded {patch:SourcePatch;contents:Buffer[]}
type Live={state:'missing'}|{state:'file';sha:string;mode:number;bytes:Buffer}|{state:'unsafe';reason:string};

const within=(root:string,path:string)=>path===root||path.startsWith(root+sep);
export const displayPath=(path:string)=>{const home=homedir();return within(home,path)?'~'+path.slice(home.length):path;};
const iso=(value:Date|string|null)=>value===null?null:new Date(value).toISOString();
const utf8=new TextDecoder('utf-8',{fatal:true});
const decodeText=(bytes:Buffer)=>{try{const text=utf8.decode(bytes);return text.includes('\u0000')?null:text;}catch{return null;}};
export const sourcePatchHash=(patch:SourcePatch)=>sha256(canonical({format:patch.format,base_manifest_hash:patch.base_manifest_hash,files:patch.files.map(({path,op,before_sha256,after_sha256})=>({path,op,before_sha256,after_sha256}))}));
/** Paths are shown relative to the source root and home; ANSI and token-shaped values never leave Control. */
function redact(text:string,root:string){
 let value=text.replace(/\u001b\[[0-9;]*[A-Za-z]/g,'').split(root).join('<source>').split(homedir()).join('~');
 value=value.replace(/\b(?:sk|ghp|gho|xox[abps]|glpat)[-_][A-Za-z0-9_-]{12,}\b/g,'[redacted]').replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,'$1 [redacted]');
 return value.length>tailCap?'…'+value.slice(-tailCap):value;
}

/** Line diff (Myers, bounded): beyond the edit budget the changed middle is shown as one replacement, never omitted. */
export function unifiedDiff(before:string,after:string,path:string,cap=64*1024):{text:string;added:number;removed:number;truncated:boolean}{
 const split=(value:string)=>value.match(/[^\n]*\n|[^\n]+$/g)??[];
 const a=split(before),b=split(after);let start=0,endA=a.length,endB=b.length;
 while(start<endA&&start<endB&&a[start]===b[start])start++;
 while(endA>start&&endB>start&&a[endA-1]===b[endB-1]){endA--;endB--;}
 const ops:('='|'-'|'+')[]=Array(start).fill('=');const middle=myers(a.slice(start,endA),b.slice(start,endB));
 ops.push(...middle,...Array(a.length-endA).fill('=') as '='[]);
 let ia=0,ib=0,added=0,removed=0;const lines:{op:string;text:string;a:number;b:number}[]=[];
 for(const op of ops){if(op==='=')lines.push({op:' ',text:a[ia]!,a:ia++,b:ib++});else if(op==='-'){lines.push({op:'-',text:a[ia]!,a:ia++,b:ib});removed++;}else{lines.push({op:'+',text:b[ib]!,a:ia,b:ib++});added++;}}
 const out=['--- a/'+path,'+++ b/'+path];
 for(let index=0;index<lines.length;){
  if(lines[index]!.op===' '){index++;continue;}
  const from=Math.max(0,index-3);let to=index;
  while(to<lines.length){if(lines[to]!.op!==' '){to++;continue;}let run=to;while(run<lines.length&&lines[run]!.op===' ')run++;if(run===lines.length||run-to>6){to=Math.min(run,to+3);break;}to=run;}
  const hunk=lines.slice(from,to),countA=hunk.filter(line=>line.op!=='+').length,countB=hunk.filter(line=>line.op!=='-').length;
  out.push(`@@ -${countA?hunk[0]!.a+1:hunk[0]!.a},${countA} +${countB?hunk[0]!.b+1:hunk[0]!.b},${countB} @@`);
  for(const line of hunk){out.push(line.op+line.text.replace(/\n$/,''));if(!line.text.endsWith('\n'))out.push('\\ No newline at end of file');}
  index=to;
 }
 const text=out.join('\n');return {text:text.length>cap?text.slice(0,cap):text,added,removed,truncated:text.length>cap};
}
function myers(a:string[],b:string[],budget=400):('='|'-'|'+')[]{
 const n=a.length,m=b.length,trace:Int32Array[]=[];
 if(n+m>40_000)return [...Array(n).fill('-'),...Array(m).fill('+')];
 for(let d=0;d<=Math.min(n+m,budget);d++){
  const v=new Int32Array(2*d+1),prev=trace[d-1];
  for(let k=-d;k<=d;k+=2){
   let x=d===0?0:k===-d||(k!==d&&prev![k-1+d-1]!<prev![k+1+d-1]!)?prev![k+1+d-1]!:prev![k-1+d-1]!+1,y=x-k;
   while(x<n&&y<m&&a[x]===b[y]){x++;y++;}
   v[k+d]=x;
   if(x>=n&&y>=m){
    trace.push(v);const ops:('='|'-'|'+')[]=[];let cx=n,cy=m;
    for(let step=d;step>0;step--){
     const p=trace[step-1]!,ck=cx-cy,down=ck===-step||(ck!==step&&p[ck-1+step-1]!<p[ck+1+step-1]!),pk=down?ck+1:ck-1,px=p[pk+step-1]!,py=px-pk;
     while(cx>px&&cy>py){ops.push('=');cx--;cy--;}
     if(down){ops.push('+');cy--;}else{ops.push('-');cx--;}
    }
    while(cx>0&&cy>0){ops.push('=');cx--;cy--;}
    return ops.reverse();
   }
  }
  trace.push(v);
 }
 return [...Array(n).fill('-'),...Array(m).fill('+')];
}

/** The source root's own TypeScript, run as node <root>/node_modules/typescript/bin/tsc with fixed argv and a minimal environment. */
async function resolveTsc(root:string):Promise<{bin:string;version:string}|{reason:string}>{
 try{
  if(!(await lstat(join(root,'tsconfig.json'))).isFile())return {reason:'tsconfig.json is not a regular file'};
  const pkg=await realpath(join(root,'node_modules','typescript'));if(!within(root,pkg))return {reason:'node_modules/typescript resolves outside the source root'};
  const manifest=z.object({version:z.string().max(64),bin:z.union([z.string(),z.object({tsc:z.string()}).passthrough()])}).passthrough().parse(JSON.parse(await readFile(join(pkg,'package.json'),'utf8')));
  const bin=await realpath(join(pkg,typeof manifest.bin==='string'?manifest.bin:manifest.bin.tsc));
  if(!within(pkg,bin)||!(await lstat(bin)).isFile())return {reason:'the TypeScript compiler entry is not a regular file inside the package'};
  return {bin,version:manifest.version};
 }catch(error){
  const code=(error as NodeJS.ErrnoException).code;
  return {reason:code==='ENOENT'?'TypeScript is not installed in the source root (node_modules/typescript or tsconfig.json missing); run pnpm install there first':'the TypeScript installation could not be verified'};
 }
}
export const tscVerifier:SourceVerifier={
 async probe(root){const found=await resolveTsc(root);return 'bin' in found?{available:true,command:'tsc '+found.version+' --noEmit -p tsconfig.json'}:{available:false,reason:found.reason};},
 async run(root){
  const found=await resolveTsc(root);if(!('bin' in found))throw new AppError('verification_unavailable',found.reason,409);
  const command='tsc '+found.version+' --noEmit -p tsconfig.json',started=Date.now();
  const child=spawn(process.execPath,[found.bin,'--noEmit','-p','tsconfig.json','--pretty','false'],{cwd:root,detached:true,shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',LANG:'C',LC_ALL:'C',NO_COLOR:'1'}});
  let output='',timedOut=false;const take=(chunk:Buffer)=>{output=(output+chunk.toString('utf8')).slice(-outputCap);};
  child.stdout.on('data',take);child.stderr.on('data',take);
  const group=(signal:NodeJS.Signals|0)=>{try{process.kill(-child.pid!,signal);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
  const timer=setTimeout(()=>{timedOut=true;group('SIGKILL');},verifyTimeoutMs);
  const closed=Promise.withResolvers<{exitCode:number|null;signal:string|null}>();child.once('error',closed.reject);child.once('close',(code,sig)=>closed.resolve({exitCode:code,signal:sig}));
  const {exitCode,signal}=await closed.promise.finally(()=>clearTimeout(timer));
  // The whole process group must be gone before files are restored or the result is trusted.
  let settled=!group(0);
  for(let attempt=0;!settled&&attempt<20;attempt++){group('SIGKILL');await delay(100);settled=!group(0);}
  return {command,exitCode,signal,timedOut,durationMs:Date.now()-started,output,settled};
 },
};

export class SourceDevService {
 private busy=false;
 readonly verifier:SourceVerifier;
 constructor(readonly deps:SourceDevDependencies){this.verifier=deps.verifier??tscVerifier;}
 private get sql(){return this.deps.db.sql;}

 // ---- Source root registry (owner only) ----
 /** A registrable root is a real, symlink-free AgentOS checkout outside AgentOS's own data home and never a frozen release stage. */
 async validateRoot(input:string):Promise<string>{
  if(!isAbsolute(input)||resolve(input)!==input)throw new AppError('invalid_input','정규화된 절대 경로를 입력하세요 (끝의 / 와 . 구성 요소 없이)',422);
  let real:string;try{if((await lstat(input)).isSymbolicLink())throw new AppError('invalid_input','소스 루트는 심볼릭 링크일 수 없습니다',422);real=await realpath(input);}catch(error){if(error instanceof AppError)throw error;throw new AppError('invalid_input','소스 루트 디렉터리를 찾을 수 없습니다',422);}
  if(real!==input)throw new AppError('invalid_input','소스 루트 경로에 심볼릭 링크 구성 요소가 있습니다. 실제 경로를 입력하세요',422);
  if(!(await lstat(real)).isDirectory())throw new AppError('invalid_input','소스 루트는 디렉터리여야 합니다',422);
  if(real.split(sep).some(part=>part.startsWith('agent-os-frozen-stage-')))throw new AppError('invalid_input','고정된 배포 스테이지(agent-os-frozen-stage-*)는 소스 루트로 등록할 수 없습니다',422);
  for(const data of [this.deps.home,this.deps.privateDir]){const owned=await realpath(data).catch(()=>resolve(data));if(within(owned,real))throw new AppError('invalid_input','AgentOS 데이터 홈 안의 디렉터리는 소스 루트가 될 수 없습니다',422);}
  try{
   const manifest=await lstat(join(real,'package.json'));if(!manifest.isFile())throw new Error();
   if(JSON.parse(await readFile(join(real,'package.json'),'utf8'))?.name!=='agent-os')throw new Error();
   const control=await lstat(join(real,'apps','control'));if(!control.isDirectory())throw new Error();
  }catch{throw new AppError('invalid_input','AgentOS 저장소가 아닙니다 (package.json name "agent-os"와 apps/control 디렉터리가 필요합니다)',422);}
  return real;
 }
 private async storedRoot(sql:Sql=this.sql){const [row]=await sql`SELECT value FROM settings WHERE key=${rootKey}`;return row?StoredRoot.parse(row.value):null;}
 /** The registered root revalidated now; refusal names the exact problem. */
 private async requireRoot():Promise<string>{
  const stored=await this.storedRoot();if(!stored)throw new AppError('source_root_not_registered','소유자가 AgentOS 소스 루트를 등록하지 않아 소스 개발이 꺼져 있습니다',409);
  return this.validateRoot(stored.path);
 }
 async rootView(owner:Principal){
  this.owner(owner);const stored=await this.storedRoot();
  const [applying]=await this.sql`SELECT 1 FROM source_patches WHERE state IN ('approved','rolling_back') LIMIT 1`;
  if(!stored)return {root:null,applying:Boolean(applying)};
  let problem:string|null=null;try{await this.validateRoot(stored.path);}catch(error){problem=error instanceof Error?error.message:'확인 실패';}
  const probe=problem?{available:false as const,reason:'소스 루트를 먼저 확인하세요'}:await this.verifier.probe(stored.path);
  return {root:{display:displayPath(stored.path),registeredAt:stored.registeredAt,valid:problem===null,problem,verification:{available:probe.available,reason:probe.available?null:probe.reason}},applying:Boolean(applying)};
 }
 async registerRoot(owner:Principal,raw:unknown){
  this.owner(owner);const path=await this.validateRoot(SourceRootInput.parse(raw).path);
  await this.deps.db.tx(async sql=>{
   if((await sql`SELECT 1 FROM source_patches WHERE state IN ('approved','rolling_back') LIMIT 1`).length)throw new AppError('source_dev_busy','패치 적용 또는 되돌리기가 진행 중입니다',409);
   await sql`INSERT INTO settings(key,value) VALUES(${rootKey},${sql.json({path,registeredAt:new Date().toISOString(),registeredBy:owner.id})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1,updated_at=now()`;
   await appendEvent(sql,{type:'source_dev.root_registered',payload:{root:displayPath(path)}});
  });
  return this.rootView(owner);
 }
 async clearRoot(owner:Principal){
  this.owner(owner);
  await this.deps.db.tx(async sql=>{
   if((await sql`SELECT 1 FROM source_patches WHERE state IN ('approved','rolling_back') LIMIT 1`).length)throw new AppError('source_dev_busy','패치 적용 또는 되돌리기가 진행 중입니다',409);
   const removed=await sql`DELETE FROM settings WHERE key=${rootKey} RETURNING key`;
   if(removed.length)await appendEvent(sql,{type:'source_dev.root_cleared',payload:{}});
  });
  return this.rootView(owner);
 }
 private owner(principal:Principal){requireOwner(principal);if(principal.delegated)throw new AppError('forbidden','위임된 주체는 AgentOS 소스 개발을 보거나 승인할 수 없습니다',403);}

 // ---- Snapshot ----
 /** Exclusions are counted, never read; any limit violation refuses the whole snapshot with its exact reason. */
 async snapshot(root:string){
  const excluded:Record<string,number>={};
  const snapshot=await collectLibrarySnapshot(root,{exclude:sourceSnapshotExclusion,onExcluded:(_path,reason)=>{excluded[reason]=(excluded[reason]??0)+1;}});
  return {snapshot,stats:{files:snapshot.files.length,bytes:snapshot.files.reduce((sum,file)=>sum+Buffer.byteLength(file.content,'base64'),0),excluded}};
 }
 private async migrations(root:string){try{return (await readdir(join(root,sourceMigrationDirectory))).filter(name=>name.endsWith('.sql'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}}
 private async template(){
  const [row]=await this.sql`SELECT r.id,v.content_hash FROM resources r JOIN LATERAL (SELECT content_hash FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true WHERE r.kind='agent_template' AND r.name=${templateName}`;
  return row?{id:String(row.id),hash:String(row.content_hash)}:null;
 }

 // ---- Main agent tool (source:develop) ----
 async agentAction(authority:MainSubagentAuthority,raw:unknown,signal?:AbortSignal):Promise<unknown>{
  const input=SourceDevAction.parse(raw),actor='main:'+authority.actor.id;
  await authority.assertCurrent();signal?.throwIfAborted();
  switch(input.action){
   case 'status':return this.agentStatus(actor,input.run_id);
   case 'develop':return this.develop(authority,actor,input,signal);
   case 'propose_patch':return this.propose(authority,actor,input.run_id,input.artifact_id);
   case 'patches':{
    await this.expire();
    const rows=await this.sql<PatchRow[]>`SELECT p.* FROM source_patches p JOIN source_dev_runs s ON s.run_id=p.run_id WHERE s.actor=${actor} ${input.patch_id?this.sql`AND p.id=${input.patch_id}`:this.sql``} ORDER BY p.created_at DESC LIMIT 50`;
    if(input.patch_id&&!rows.length)throw new AppError('not_found','Source patch not found for this creator',404);
    return {items:rows.map(row=>{const {root:_root,...view}=this.view(row);return view;})};
   }
  }
 }
 private async agentStatus(actor:string,runId?:string){
  const stored=await this.storedRoot();let root:string|null=null,problem:string|null=null;
  if(stored)try{root=await this.validateRoot(stored.path);}catch(error){problem=error instanceof Error?error.message:'invalid';}
  let snapshot:Record<string,unknown>|null=null;
  if(root)try{const {stats,snapshot:collected}=await this.snapshot(root);snapshot={...stats,base_manifest_hash:collected.profileHash,within_limits:true};}catch(error){snapshot={within_limits:false,refusal:error instanceof Error?error.message:'snapshot refused'};}
  const template=await this.template();
  let connections:{id:string;providerId:string;label:string;models:string[]}[]|null=null;try{connections=this.deps.connections?await this.deps.connections():null;}catch{connections=null;}
  let run=null;
  if(runId){
   const [row]=await this.sql`SELECT s.run_id,s.agent_id,s.base_manifest_hash,s.file_count,r.state,r.result,r.error,r.created_at,r.completed_at FROM source_dev_runs s JOIN runs r ON r.id=s.run_id WHERE s.run_id=${runId} AND s.actor=${actor}`;
   if(!row)throw new AppError('not_found','Source development run not found for this creator',404);
   const artifacts=await this.sql`SELECT id AS artifact_id,sha256,media_type,size_bytes::int AS size_bytes,state,created_at FROM artifacts WHERE run_id=${runId} ORDER BY created_at`;
   run={...row,artifacts};
  }
  return {enabled:Boolean(root),root:stored?{registered:true,display:displayPath(stored.path),problem}:{registered:false,display:null,problem:null},snapshot,template,connections,run,limits:{patch_files:sourcePatchLimits.files,patch_bytes:sourcePatchLimits.bytes},note:'Approval and apply are owner-only; applying changes files only and never restarts, migrates, rebuilds or deploys.'};
 }
 private async develop(authority:MainSubagentAuthority,actor:string,input:Extract<z.infer<typeof SourceDevAction>,{action:'develop'}>,signal?:AbortSignal){
  if((input.model_connection_id===undefined)!==(input.model===undefined))throw new AppError('invalid_input','Select both model_connection_id and model, or neither',422);
  const root=await this.requireRoot(),template=await this.template();
  if(!template)throw new AppError('runtime_unavailable','The agentos-dev template has not been seeded; the owner must finish setup',503);
  const {snapshot,stats}=await this.snapshot(root);signal?.throwIfAborted();
  const location='/sandbox/library/profiles/'+snapshot.profileHash;
  const task=input.task+'\n\n--- AgentOS source development (Control) ---\nRead-only source snapshot: '+location+' (base manifest '+snapshot.profileHash+', '+stats.files+' files). Load the agentos-repo-conventions skill with skill_read first and follow it: prepare a writable copy, edit, verify, build the patch with its helper, and publish exactly one agent-os.source-patch.v1 file via artifact_publish (media_type application/json). Limits: '+sourcePatchLimits.files+' files, '+sourcePatchLimits.bytes+' bytes, UTF-8 text, create or modify only. The owner approves every patch; you cannot apply, deploy, restart or migrate.';
  const journal={action:'develop',task:input.task,model_connection_id:input.model_connection_id??null,model:input.model??null};
  const spawned=await this.deps.spawn(authority,{templateId:template.id,templateHash:template.hash,task,idempotencyKey:'source-dev:'+input.idempotency_key,...input.model_connection_id?{selection:{connectionId:input.model_connection_id,model:input.model}}:{}},journal,{
   prepare:async agentId=>{signal?.throwIfAborted();await this.deps.volumes.appendSnapshot(agentId,snapshot);},
   commit:async(sql,child)=>{
    await sql`INSERT INTO source_dev_runs(run_id,agent_id,actor,root_path,base_manifest_hash,manifest,file_count,total_bytes,excluded) VALUES(${child.run_id},${child.agent_id},${actor},${root},${snapshot.profileHash},${sql.json(Object.fromEntries(snapshot.files.map(file=>[file.path,file.sha256])))},${stats.files},${stats.bytes},${sql.json(stats.excluded)})`;
    await appendEvent(sql,{type:'source_dev.develop_started',payload:{runId:child.run_id,agentId:child.agent_id,actor,baseManifestHash:snapshot.profileHash,files:stats.files}});
   },
  }) as {agent_id:string;session_id:string;run_id:string;template_id:string;template_hash:string};
  const [recorded]=await this.sql`SELECT base_manifest_hash,file_count,total_bytes::int AS total_bytes,excluded FROM source_dev_runs WHERE run_id=${spawned.run_id} AND actor=${actor}`;
  if(!recorded)throw new AppError('operation_uncertain','The child exists but its source snapshot record is missing; do not propose patches from it',409);
  return {run_id:spawned.run_id,agent_id:spawned.agent_id,session_id:spawned.session_id,template_id:spawned.template_id,template_hash:spawned.template_hash,snapshot:{base_manifest_hash:recorded.base_manifest_hash,files:recorded.file_count,bytes:recorded.total_bytes,excluded:recorded.excluded},next:'Poll status with run_id; when the child has published its patch artifact, call propose_patch with run_id and artifact_id.'};
 }
 /** Ingests one stored artifact of the caller's own develop run as a pending owner-review patch. Idempotent per artifact. */
 private async propose(authority:MainSubagentAuthority,actor:string,runId:string,artifactId:string){
  const [run]=await this.sql`SELECT run_id,root_path,base_manifest_hash,manifest FROM source_dev_runs WHERE run_id=${runId} AND actor=${actor}`;
  // Foreign and missing runs/artifacts are indistinguishable.
  if(!run)throw new AppError('not_found','Source development run not found for this creator',404);
  const [artifact]=await this.sql`SELECT id,sha256,size_bytes,storage_path FROM artifacts WHERE id=${artifactId} AND run_id=${runId} AND state='stored'`;
  if(!artifact)throw new AppError('not_found','Stored artifact not found for this run',404);
  const [existing]=await this.sql<PatchRow[]>`SELECT * FROM source_patches WHERE artifact_id=${artifactId}`;
  if(existing){if(existing.run_id!==runId)throw new AppError('not_found','Stored artifact not found for this run',404);const {root:_root,...view}=this.view(existing);return {...view,replayed:true};}
  const loaded=await this.readArtifact(String(artifact.id),String(artifact.sha256),Number(artifact.size_bytes));
  const {patch}=loaded;
  if(patch.base_manifest_hash!==run.base_manifest_hash)throw new AppError('invalid_input','The patch base differs from the snapshot this run received',422);
  const root=await this.requireRoot();
  if(root!==run.root_path)throw new AppError('revision_conflict','The registered source root changed after this run started; start a new develop run',409);
  const migrations=await this.migrations(root),manifest=z.record(z.string(),z.string()).parse(run.manifest),files:FileSummary[]=[];
  // Policy first: a refused path is never inspected on the live tree.
  this.checkPolicy(patch,migrations);
  for(const [index,file] of patch.files.entries()){
   if(file.op==='modify'?manifest[file.path]!==file.before_sha256:Object.hasOwn(manifest,file.path))throw new AppError('invalid_input',file.path+': before_sha256 does not match the base snapshot',422);
   const live=await this.inspect(root,file.path),after=decodeText(loaded.contents[index]!)!;
   const before=file.op==='modify'&&live.state==='file'&&live.sha===file.before_sha256?decodeText(live.bytes):file.op==='create'?'':null;
   const diff=before===null?null:unifiedDiff(before,after,file.path,0);
   files.push({path:file.path,op:file.op,before_sha256:file.before_sha256,after_sha256:file.after_sha256,after_bytes:loaded.contents[index]!.length,lines_added:diff?.added??null,lines_removed:diff?.removed??null});
  }
  await authority.assertCurrent();
  const id=randomUUID(),hash=sourcePatchHash(patch),proposer={kind:'main' as const,id:authority.actor.id};
  const row=await this.deps.db.tx(async sql=>{
   const [inserted]=await sql<PatchRow[]>`INSERT INTO source_patches(id,run_id,artifact_id,proposer,root_path,base_manifest_hash,patch_hash,files,summary) VALUES(${id},${runId},${artifactId},${sql.json(proposer)},${root},${patch.base_manifest_hash},${hash},${sql.json(files)},${patch.summary??null}) ON CONFLICT(artifact_id) DO NOTHING RETURNING *`;
   if(!inserted)return (await sql<PatchRow[]>`SELECT * FROM source_patches WHERE artifact_id=${artifactId}`)[0]!;
   await appendEvent(sql,{type:'source_dev.patch_proposed',payload:{id,runId,artifactId,actor:proposer,patchHash:hash,files:files.map(({path,op,after_sha256,after_bytes})=>({path,op,after_sha256,after_bytes}))}});
   return inserted;
  });
  const {root:_root,...view}=this.view(row);return view;
 }
 private checkPolicy(patch:SourcePatch,migrations:readonly string[]){
  const problems=patch.files.map(file=>{const problem=sourcePatchPathProblem(file.path,file.op,migrations);return problem?file.path+': '+problem:null;}).filter((value):value is string=>value!==null);
  if(patch.files.filter(file=>file.path.startsWith(sourceMigrationDirectory)).length>1)problems.push('at most one new migration per patch (next is '+nextSourceMigration(migrations)+')');
  if(problems.length)throw new AppError('invalid_input','Patch refused by the source path policy',422,false,{problems});
 }
 /** Verifies stored bytes against the artifact record, then the patch schema, caps, UTF-8 and every after_sha256. */
 private async readArtifact(id:string,expectedSha:string,size:number):Promise<Loaded>{
  if(size>1024*1024)throw new AppError('invalid_input','A source patch artifact must not exceed 1 MiB',422);
  const path=join(this.deps.artifactsDir,id),file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW).catch(()=>{throw new AppError('not_found','Stored artifact bytes are unavailable',404);});
  let bytes:Buffer;try{const stat=await file.stat();if(!stat.isFile()||stat.size!==size)throw new AppError('revision_conflict','Stored artifact integrity failed',409);bytes=await file.readFile();}finally{await file.close();}
  if(sha256(bytes)!==expectedSha)throw new AppError('revision_conflict','Stored artifact integrity failed',409);
  let json:unknown;try{json=JSON.parse(bytes.toString('utf8'));}catch{throw new AppError('invalid_input','The artifact is not an '+SOURCE_PATCH_FORMAT+' JSON document',422);}
  const parsed=SourcePatch.safeParse(json);if(!parsed.success)throw new AppError('invalid_input','The artifact is not a valid '+SOURCE_PATCH_FORMAT+' patch',422,false,{issues:parsed.error.issues.slice(0,10).map(issue=>({path:issue.path.join('.'),message:issue.message}))});
  const patch=parsed.data;if(new Set(patch.files.map(file=>file.path)).size!==patch.files.length)throw new AppError('invalid_input','A patch names each path at most once',422);
  const contents=patch.files.map(file=>{
   if((file.op==='create')!==(file.before_sha256===null))throw new AppError('invalid_input',file.path+': create has a null before_sha256 and modify a non-null one',422);
   const content=Buffer.from(file.after_base64,'base64');
   if(content.toString('base64')!==file.after_base64||sha256(content)!==file.after_sha256)throw new AppError('invalid_input',file.path+': after_sha256 does not match after_base64',422);
   if(decodeText(content)===null)throw new AppError('invalid_input',file.path+': only UTF-8 text without NUL bytes is accepted',422);
   if(file.op==='modify'&&file.before_sha256===file.after_sha256)throw new AppError('invalid_input',file.path+': modify without a change',422);
   return content;
  });
  const total=contents.reduce((sum,content)=>sum+content.length,0);
  if(total>sourcePatchLimits.bytes)throw new AppError('invalid_input','Post-images exceed '+sourcePatchLimits.bytes+' bytes',422);
  return {patch,contents};
 }

 // ---- Live file access: no symlink components under the root ----
 private async inspect(root:string,rel:string):Promise<Live>{
  const parts=rel.split('/');let dir=root;
  for(const part of parts.slice(0,-1)){
   dir=join(dir,part);
   try{const stat=await lstat(dir);if(stat.isSymbolicLink()||!stat.isDirectory())return {state:'unsafe',reason:'a path component is a symlink or not a directory'};}
   catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {state:'missing'};throw error;}
  }
  const full=join(root,rel);let stat;
  try{stat=await lstat(full);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {state:'missing'};throw error;}
  if(stat.isSymbolicLink()||!stat.isFile())return {state:'unsafe',reason:'the target is a symlink or not a regular file'};
  const handle=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const opened=await handle.stat();if(opened.ino!==stat.ino||opened.dev!==stat.dev)return {state:'unsafe',reason:'the target changed while reading'};const bytes=await handle.readFile();return {state:'file',sha:sha256(bytes),mode:opened.mode&0o7777,bytes};}
  finally{await handle.close();}
 }
 /** temp file in the same directory → fsync → mode → recheck expectation → rename → fsync directory. Directories it creates are appended to created. */
 private async writeAtomic(root:string,rel:string,bytes:Buffer,mode:number,expect:string|null,created:string[]=[]):Promise<void>{
  let dir=root;
  for(const part of rel.split('/').slice(0,-1)){dir=join(dir,part);try{await mkdir(dir,{mode:0o755});created.push(dir);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}const stat=await lstat(dir);if(stat.isSymbolicLink()||!stat.isDirectory())throw new AppError('revision_conflict',rel+': a path component became a symlink or non-directory',409);}
  const target=join(root,rel),temporary=join(dirname(target),'.'+rel.split('/').at(-1)+'.agentos-'+randomUUID().slice(0,8)+'.tmp');
  const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{await file.writeFile(bytes);await file.sync();await file.chmod(mode);}finally{await file.close();}
  try{
   const live=await this.inspect(root,rel);
   if(expect===null?live.state!=='missing':live.state!=='file'||live.sha!==expect)throw new AppError('revision_conflict',rel+': the live file changed during apply',409);
   await rename(temporary,target);
  }catch(error){await unlink(temporary).catch(()=>{});throw error;}
  const handle=await open(dirname(target),'r');try{await handle.sync();}finally{await handle.close();}
 }
 private async writePrivate(path:string,content:string|Buffer){
  await mkdir(dirname(path),{recursive:true,mode:0o700});const temporary=path+'.'+randomUUID().slice(0,8)+'.tmp';
  const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await file.writeFile(content);await file.sync();}finally{await file.close();}
  await rename(temporary,path);
 }
 private journalPath(id:string){return join(this.deps.home,'source-dev','journal',z.uuid().parse(id)+'.json');}
 private backupDir(id:string){return join(this.deps.home,'source-dev','backups',z.uuid().parse(id));}
 private async readJournal(id:string):Promise<Journal|null>{try{return Journal.parse(JSON.parse(await readFile(this.journalPath(id),'utf8')));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}}

 // ---- Owner review, apply and rollback ----
 private async expire(){await this.sql`UPDATE source_patches SET state='expired' WHERE state='pending' AND expires_at<=now()`;}
 private async row(id:string){const [row]=await this.sql<PatchRow[]>`SELECT * FROM source_patches WHERE id=${z.uuid().parse(id)}`;if(!row)throw new AppError('not_found','소스 패치를 찾을 수 없습니다',404);return row;}
 private view(row:PatchRow):SourcePatchView{
  const files=z.array(FileSummary).parse(row.files);
  return {id:row.id,run_id:row.run_id,artifact_id:row.artifact_id,proposer:row.proposer,root:displayPath(row.root_path),base_manifest_hash:row.base_manifest_hash,patch_hash:row.patch_hash,confirm:sourcePatchConfirm(row.patch_hash),summary:row.summary,files,total_bytes:files.reduce((sum,file)=>sum+file.after_bytes,0),state:row.state,created_at:iso(row.created_at)!,expires_at:iso(row.expires_at)!,decided_by:row.decided_by,decided_at:iso(row.decided_at),skip_verification:row.skip_verification,result:row.result};
 }
 async list(owner:Principal,query:unknown){
  this.owner(owner);await this.expire();const {state}=z.object({state:SourcePatchState.optional()}).parse(query??{});
  const rows=await this.sql<PatchRow[]>`SELECT * FROM source_patches ${state?this.sql`WHERE state=${state}`:this.sql``} ORDER BY created_at DESC LIMIT 100`;
  return {items:rows.map(row=>this.view(row))};
 }
 /** Full bounded review: the diff against the live file when it still equals the base (or the retained backup once applied) and the exact post-image text. */
 async detail(owner:Principal,id:string){
  this.owner(owner);await this.expire();const row=await this.row(id),[artifact]=await this.sql`SELECT sha256,size_bytes FROM artifacts WHERE id=${row.artifact_id}`;
  const loaded=await this.readArtifact(row.artifact_id,String(artifact!.sha256),Number(artifact!.size_bytes));
  if(sourcePatchHash(loaded.patch)!==row.patch_hash)throw new AppError('revision_conflict','패치 artifact가 검토 기록과 다릅니다',409);
  const backups=await this.readBackupManifest(row.id).catch(()=>null);let budget=512*1024;
  const diffs=[];
  for(const [index,file] of loaded.patch.files.entries()){
   const after=decodeText(loaded.contents[index]!)!;let live:'matches_base'|'changed'|'missing'|'exists'|'applied'|'unreadable',before:string|null=null;
   const current=await this.inspect(row.root_path,file.path).catch(()=>({state:'unsafe',reason:'unreadable'}) as Live);
   if(current.state==='unsafe')live='unreadable';
   else if(current.state==='file'&&current.sha===file.after_sha256){live='applied';const entry=backups?.files.find(item=>item.path===file.path);before=file.op==='create'?'':entry?.backup?decodeText(await readFile(join(this.backupDir(row.id),entry.backup))):null;}
   else if(file.op==='create'){live=current.state==='missing'?'matches_base':'exists';before=current.state==='missing'?'':null;}
   else if(current.state==='missing')live='missing';
   else if(current.sha===file.before_sha256){live='matches_base';before=decodeText(current.bytes);}
   else live='changed';
   const diff=before===null?null:unifiedDiff(before,after,file.path,Math.max(0,Math.min(64*1024,budget)));if(diff)budget-=diff.text.length;
   diffs.push({path:file.path,live,diff:diff?.text??null,diffTruncated:diff?.truncated??false,afterText:after.slice(0,64*1024),afterTruncated:after.length>64*1024});
  }
  return {...this.view(row),diffs};
 }
 private async readBackupManifest(id:string){return BackupManifest.parse(JSON.parse(await readFile(join(this.backupDir(id),'manifest.json'),'utf8')));}
 async decide(owner:Principal,id:string,raw:unknown){
  this.owner(owner);const input=SourcePatchDecision.parse(raw);await this.expire();const row=await this.row(id);
  if(input.confirm!==sourcePatchConfirm(row.patch_hash))throw new AppError('invalid_input','검토한 패치 해시 앞 12자를 정확히 입력하세요',422);
  if(row.state!=='pending')throw new AppError('stale_approval','이미 결정되었거나 만료된 패치입니다',409);
  if(input.decision==='reject'){
   if(input.skipVerification)throw new AppError('invalid_input','거절에는 검증 생략 확인을 사용할 수 없습니다',422);
   return this.deps.db.tx(async sql=>{
    const [updated]=await sql<PatchRow[]>`UPDATE source_patches SET state='rejected',decided_by=${owner.id},decided_at=now() WHERE id=${row.id} AND state='pending' RETURNING *`;
    if(!updated)throw new AppError('stale_approval','이미 결정되었거나 만료된 패치입니다',409);
    await appendEvent(sql,{type:'source_dev.patch_rejected',payload:{id:row.id,patchHash:row.patch_hash}});return this.view(updated);
   });
  }
  return this.exclusive(()=>this.apply(owner,row,input.skipVerification===true));
 }
 private async exclusive<T>(work:()=>Promise<T>):Promise<T>{
  if(this.busy)throw new AppError('source_dev_busy','다른 패치 적용 또는 되돌리기가 진행 중입니다',409);
  this.busy=true;try{return await work();}finally{this.busy=false;}
 }
 private async claim(id:string,from:'pending'|'applied',to:'approved'|'rolling_back',set:Record<string,unknown>={}){
  try{
   return await this.deps.db.tx(async sql=>{
    const [claimed]=from==='pending'?await sql`UPDATE source_patches SET state=${to},decided_by=${String(set.by)},decided_at=now(),skip_verification=${Boolean(set.skip)} WHERE id=${id} AND state='pending' AND expires_at>now() RETURNING id`:await sql`UPDATE source_patches SET state=${to} WHERE id=${id} AND state='applied' RETURNING id`;
    if(!claimed)throw new AppError('stale_approval','이미 결정되었거나 만료된 패치입니다',409);
    await appendEvent(sql,{type:to==='approved'?'source_dev.patch_approved':'source_dev.patch_rollback_started',payload:{id,...to==='approved'?{skipVerification:Boolean(set.skip)}:{}}});
   });
  }catch(error){if(error instanceof Error&&'code' in error&&error.code==='23505')throw new AppError('source_dev_busy','다른 패치 적용 또는 되돌리기가 진행 중입니다',409);throw error;}
 }
 /** Final state is committed only from the in-progress state this process claimed; a concurrent recovery mark is never overwritten. */
 private async finish(row:PatchRow,from:'approved'|'rolling_back',state:'applied'|'failed'|'rolled_back'|'uncertain',result:Record<string,unknown>,event:Record<string,unknown>){
  const updated=await this.deps.db.tx(async sql=>{
   const [value]=await sql<PatchRow[]>`UPDATE source_patches SET state=${state},result=${sql.json(z.json().parse(result))} WHERE id=${row.id} AND state=${from} RETURNING *`;
   if(!value)throw new AppError('operation_uncertain','패치 상태가 다른 경로에서 바뀌었습니다. 소스 파일을 직접 확인하세요',409);
   await appendEvent(sql,{type:'source_dev.patch_'+state,payload:{id:row.id,patchHash:row.patch_hash,...event}});return value;
  });
  if(state!=='uncertain')await unlink(this.journalPath(row.id)).catch(()=>{});
  return this.view(updated);
 }
 private async apply(owner:Principal,row:PatchRow,skip:boolean){
  const root=await this.requireRoot();
  if(root!==row.root_path)throw new AppError('revision_conflict','등록된 소스 루트가 패치를 만든 루트와 다릅니다',409);
  if(!skip){const probe=await this.verifier.probe(root);if(!probe.available)throw new AppError('verification_unavailable','tsc 검증을 실행할 수 없어 적용하지 않았습니다: '+probe.reason+'. 검증 없이 적용하려면 위험을 확인하고 검증 생략을 선택하세요.',409,false,{reason:probe.reason});}
  const [artifact]=await this.sql`SELECT sha256,size_bytes FROM artifacts WHERE id=${row.artifact_id} AND state='stored'`;if(!artifact)throw new AppError('not_found','패치 artifact가 없습니다',404);
  const loaded=await this.readArtifact(row.artifact_id,String(artifact.sha256),Number(artifact.size_bytes));
  if(sourcePatchHash(loaded.patch)!==row.patch_hash)throw new AppError('revision_conflict','패치 artifact가 검토 기록과 다릅니다',409);
  await this.claim(row.id,'pending','approved',{by:owner.id,skip});
  let started=false;
  try{
   const migrations=await this.migrations(root);
   try{this.checkPolicy(loaded.patch,migrations);}catch(error){if(!(error instanceof AppError))throw error;return await this.finish(row,'approved','failed',{reason:'policy',problems:z.json().parse(error.details??null)},{reason:'policy'});}
   const targets:{path:string;op:'create'|'modify';before:string|null;after:string;mode:number;bytes:Buffer;original:Buffer|null}[]=[],conflicts:{path:string;expected:string|null;actual:string}[]=[];
   for(const [index,file] of loaded.patch.files.entries()){
    const live=await this.inspect(root,file.path);
    const actual=live.state==='file'?live.sha:live.state==='missing'?'missing':'unsafe: '+live.reason;
    if(file.op==='modify'?live.state!=='file'||live.sha!==file.before_sha256:live.state!=='missing')conflicts.push({path:file.path,expected:file.before_sha256,actual});
    targets.push({path:file.path,op:file.op,before:file.before_sha256,after:file.after_sha256,mode:live.state==='file'?live.mode:0o644,bytes:loaded.contents[index]!,original:live.state==='file'?live.bytes:null});
   }
   // Never merge: any live difference from the reviewed base refuses the whole patch before a single write.
   if(conflicts.length)return await this.finish(row,'approved','failed',{reason:'base_changed',conflicts},{reason:'base_changed',paths:conflicts.map(conflict=>conflict.path)});
   const backup:BackupManifest={id:row.id,root,files:targets.map((target,index)=>({path:target.path,op:target.op,before_sha256:target.before,after_sha256:target.after,mode:target.mode,backup:target.original?index+'.orig':null})),createdDirs:[]};
   for(const [index,target] of targets.entries())if(target.original)await this.writePrivate(join(this.backupDir(row.id),index+'.orig'),target.original);
   await this.writePrivate(join(this.backupDir(row.id),'manifest.json'),JSON.stringify(backup));
   const journal:Journal={id:row.id,phase:'applying',root,written:[],createdDirs:[]};
   await this.writePrivate(this.journalPath(row.id),JSON.stringify(journal));started=true;
   try{
    for(const target of targets){
     journal.written.push(target.path);await this.writePrivate(this.journalPath(row.id),JSON.stringify(journal));
     await this.writeAtomic(root,target.path,target.bytes,target.mode,target.op==='modify'?target.before:null,journal.createdDirs);
     await this.writePrivate(this.journalPath(row.id),JSON.stringify(journal));
    }
   }catch(error){return await this.restoreAndFinish(row,'approved',backup,journal,{reason:'write_failed',message:error instanceof Error?redact(error.message,root):'write failed'});}
   backup.createdDirs=journal.createdDirs.map(dir=>dir.slice(root.length+1));await this.writePrivate(join(this.backupDir(row.id),'manifest.json'),JSON.stringify(backup));
   let verification:Record<string,unknown>={skipped:true,command:null,exitCode:null,signal:null,timedOut:false,durationMs:null,outputTail:''};
   if(!skip){
    let run:SourceVerificationRun;
    try{run=await this.verifier.run(root);}catch(error){return await this.restoreAndFinish(row,'approved',backup,journal,{reason:'verification_error',message:error instanceof Error?redact(error.message,root):'verification failed'});}
    verification={skipped:false,command:run.command,exitCode:run.exitCode,signal:run.signal,timedOut:run.timedOut,durationMs:run.durationMs,outputTail:redact(run.output,root)};
    if(run.exitCode!==0||!run.settled)return await this.restoreAndFinish(row,'approved',backup,journal,{reason:run.settled?'verification_failed':'verification_unsettled',verification});
   }
   const mismatched=[];for(const target of targets){const live=await this.inspect(root,target.path);if(live.state!=='file'||live.sha!==target.after)mismatched.push(target.path);}
   if(mismatched.length)return await this.finish(row,'approved','uncertain',{reason:'post_apply_mismatch',paths:mismatched,verification,backupsRetained:true},{reason:'post_apply_mismatch',paths:mismatched});
   return await this.finish(row,'approved','applied',{files:targets.map(target=>({path:target.path,after_sha256:target.after})),verification,restartRequired:'Running services keep their loaded code until the owner restarts them; migrations, images and deployment are unchanged.'},{files:targets.map(target=>({path:target.path,after_sha256:target.after})),verification:verification.skipped?'skipped':'passed'});
  }catch(error){
   if(error instanceof AppError&&error.code==='operation_uncertain')throw error;
   // Before the journal exists no source byte was written; afterwards the outcome is unknown and stays uncertain.
   return this.finish(row,'approved',started?'uncertain':'failed',{reason:started?'apply_interrupted':'apply_failed',message:error instanceof Error?redact(error.message,root):'apply failed',backupsRetained:started},{reason:started?'apply_interrupted':'apply_failed'});
  }
 }
 /** Byte-for-byte restore of every written path, verified by hash; anything unverifiable leaves the patch uncertain with backups retained. */
 private async restore(root:string,backup:BackupManifest,paths:readonly string[],createdDirs:readonly string[]){
  const unrestored:string[]=[];
  for(const entry of [...backup.files].reverse()){
   if(!paths.includes(entry.path))continue;
   try{
    const live=await this.inspect(root,entry.path);
    if(entry.op==='create'){
     if(live.state==='missing')continue;
     if(live.state!=='file'||live.sha!==entry.after_sha256){unrestored.push(entry.path);continue;}
     await unlink(join(root,entry.path));
    }else{
     const original=await readFile(join(this.backupDir(backup.id),entry.backup!));
     if(sha256(original)!==entry.before_sha256){unrestored.push(entry.path);continue;}
     if(live.state==='file'&&live.sha===entry.before_sha256)continue;
     if(live.state!=='file'||live.sha!==entry.after_sha256){unrestored.push(entry.path);continue;}
     await this.writeAtomic(root,entry.path,original,entry.mode,entry.after_sha256);
    }
    const check=await this.inspect(root,entry.path);
    if(entry.op==='create'?check.state!=='missing':check.state!=='file'||check.sha!==entry.before_sha256)unrestored.push(entry.path);
   }catch{unrestored.push(entry.path);}
  }
  for(const dir of [...createdDirs].sort((a,b)=>b.length-a.length))await rmdir(dir).catch(()=>{});
  return unrestored;
 }
 private async restoreAndFinish(row:PatchRow,from:'approved'|'rolling_back',backup:BackupManifest,journal:Journal,result:Record<string,unknown>){
  const unrestored=await this.restore(backup.root,backup,journal.written,journal.createdDirs);
  if(unrestored.length)return this.finish(row,from,'uncertain',{...result,unrestored,backupsRetained:true},{reason:result.reason,unrestored});
  return this.finish(row,from,'rolled_back',{...result,restored:journal.written},{reason:result.reason,restored:journal.written});
 }
 async rollback(owner:Principal,id:string,raw:unknown){
  this.owner(owner);const input=SourcePatchRollback.parse(raw),row=await this.row(id);
  if(input.confirm!==sourcePatchConfirm(row.patch_hash))throw new AppError('invalid_input','패치 해시 앞 12자를 정확히 입력하세요',422);
  if(row.state!=='applied')throw new AppError('stale_approval','적용 완료 상태의 패치만 되돌릴 수 있습니다',409);
  return this.exclusive(async()=>{
   const root=await this.requireRoot();if(root!==row.root_path)throw new AppError('revision_conflict','등록된 소스 루트가 패치를 적용한 루트와 다릅니다',409);
   const backup=await this.readBackupManifest(row.id);
   const conflicts:{path:string;expected:string;actual:string}[]=[];
   for(const entry of backup.files){
    if(entry.backup&&sha256(await readFile(join(this.backupDir(row.id),entry.backup)))!==entry.before_sha256)throw new AppError('revision_conflict','보관된 백업이 손상되어 되돌릴 수 없습니다',409);
    const live=await this.inspect(root,entry.path);if(live.state!=='file'||live.sha!==entry.after_sha256)conflicts.push({path:entry.path,expected:entry.after_sha256,actual:live.state==='file'?live.sha:live.state});
   }
   // CAS: only an untouched applied tree is restored; later edits are never overwritten.
   if(conflicts.length)throw new AppError('revision_conflict','적용 후 파일이 바뀌어 되돌리지 않았습니다',409,false,{conflicts});
   await this.claim(row.id,'applied','rolling_back');
   const journal:Journal={id:row.id,phase:'rolling_back',root,written:backup.files.map(entry=>entry.path),createdDirs:[]};
   try{await this.writePrivate(this.journalPath(row.id),JSON.stringify(journal));}
   catch(error){await this.sql`UPDATE source_patches SET state='applied' WHERE id=${row.id} AND state='rolling_back'`;throw error;}
   const unrestored=await this.restore(root,backup,journal.written,backup.createdDirs.map(dir=>join(root,dir)));
   const rollback={by:owner.id,at:new Date().toISOString(),files:backup.files.map(entry=>({path:entry.path,restored_sha256:entry.before_sha256}))};
   if(unrestored.length)return this.finish(row,'rolling_back','uncertain',{...row.result,rollback:{...rollback,unrestored},backupsRetained:true},{reason:'rollback_incomplete',unrestored});
   return this.finish(row,'rolling_back','rolled_back',{...row.result,rollback},{reason:'owner_rollback',restored:journal.written});
  });
 }
 /** Startup: an interrupted apply or rollback is reported, never replayed. Without a journal no source write had started. */
 async recover(){
  const rows=await this.sql<PatchRow[]>`SELECT * FROM source_patches WHERE state IN ('approved','rolling_back')`;
  for(const row of rows){
   // Only a positively absent journal (ENOENT) proves no write started; an unreadable one leaves the outcome unknown.
   let journal:Journal|null=null,unreadable=false;try{journal=await this.readJournal(row.id);}catch{unreadable=true;}
   const [state,result]:[string,Record<string,unknown>]=unreadable?['uncertain',{...row.result,reason:'journal_unreadable',phase:row.state==='approved'?'applying':'rolling_back',backupsRetained:true}]:journal?['uncertain',{...row.result,reason:'interrupted',phase:journal.phase,possiblyWritten:journal.written,backupsRetained:true}]:row.state==='approved'?['failed',{reason:'interrupted_before_write'}]:['applied',{...row.result,rollbackInterrupted:'before any restore write'}];
   await this.deps.db.tx(async sql=>{
    const [updated]=await sql`UPDATE source_patches SET state=${state},result=${sql.json(z.json().parse(result))} WHERE id=${row.id} AND state=${row.state} RETURNING id`;
    if(updated)await appendEvent(sql,{type:'source_dev.patch_'+(state==='applied'?'rollback_interrupted':state),payload:{id:row.id,patchHash:row.patch_hash,reason:result.reason??'rollback_interrupted',...journal?{possiblyWritten:journal.written}:{}}});
   });
  }
 }
}

export function registerSourceDevRoutes(app:FastifyInstance,{sourceDev,auth}:{sourceDev:SourceDevService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','AgentOS 소스 개발은 실제 소유자만 관리할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 AgentOS 소스 개발을 보거나 승인할 수 없습니다',403);return principal;
 };
 const id=(request:FastifyRequest)=>z.object({id:z.uuid()}).parse(request.params).id;
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/source-dev/'))reply.header('cache-control','no-store');});
 app.get('/api/source-dev/root',async request=>sourceDev.rootView(await owner(request)));
 app.put('/api/source-dev/root',async request=>sourceDev.registerRoot(await owner(request,true),request.body));
 app.delete('/api/source-dev/root',async request=>sourceDev.clearRoot(await owner(request,true)));
 app.get('/api/source-dev/patches',async request=>sourceDev.list(await owner(request),request.query));
 app.get('/api/source-dev/patches/:id',async request=>sourceDev.detail(await owner(request),id(request)));
 app.post('/api/source-dev/patches/:id/decision',async request=>sourceDev.decide(await owner(request,true),id(request),request.body));
 app.post('/api/source-dev/patches/:id/rollback',async request=>sourceDev.rollback(await owner(request,true),id(request),request.body));
}
