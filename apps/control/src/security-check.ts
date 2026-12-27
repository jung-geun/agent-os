import {randomUUID} from 'node:crypto';
import {realpath,stat} from 'node:fs/promises';
import {basename,isAbsolute,parse as parsePath} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {parseGitRemote} from '@agent-os/contracts/git-sources';
import {osvNotice,SecurityAccept,securityLimits,SecurityOptions,SecurityScan,SecurityTarget,SecurityTargetCreate,SecurityTargetUpdate,securitySeverityLabels,type SecurityChanges,type SecurityDetail,type SecurityFinding,type SecurityTargetList} from '@agent-os/contracts/security-check';
import type {Database} from '@agent-os/db';
import {runGit,type GitRun} from './git-repos.ts';
import type {RepositoryApi} from './git-sources.ts';
import {pathInside} from './path-inside.ts';
import {coverKey,FindingStore,type FindingInput} from './security-findings.ts';
import {readRepositoryAlerts} from './security-github.ts';
import {OsvClient,type OsvOptions,type OsvResult} from './security-osv.ts';
import {codeAlertFindings,mergeDependabot,missingLockfiles,packageFindings,packageGaps,secretAlertFindings} from './security-packages.ts';
import {reviewPlace} from './security-review.ts';
import {parseInWorker,takeSnapshot,type NotChecked,type Snapshot} from './security-snapshot.ts';
import {workflowCheck} from './security-workflow-findings.ts';

/*
 * 보안 점검 (docs/security-check.md): checks the user's own code for known weaknesses. Nothing is checked until the owner (or a manager)
 * picked a folder or project. A scan reads one snapshot of the folder (security-snapshot.ts), never runs anything in it, asks osv.dev about package
 * names and versions unless that is switched off, reads the alerts GitHub already has when a registered Git source may, and records
 * what changed since the last scan (security-findings.ts). What it could not look at is said, never taken as clean.
 */
export interface SecurityCheckOptions {
 db:Database;
 /** AgentOS private folders: never a target, nor a folder that contains one. */
 protectedRoots:readonly string[];
 home:string;
 projects?():Promise<{id:string;name:string;workDir:string}[]>;
 /** Refuses a folder the agent may not work in (native-agent.ts checkProjectSessionFolder). */
 checkFolder?(path:string):Promise<unknown>;
 osv?:Omit<OsvOptions,'db'>;
 repositoryApi?(remote:string):Promise<RepositoryApi|null>;
 git?:GitRun;
 audit?(type:string,payload:Record<string,unknown>):Promise<void>;
 notifyOwner?(text:string):Promise<void>;
 now?():number;
 onError?(error:unknown):void;
}
type Row=Record<string,unknown>;
const text=(value:unknown)=>value===null||typeof value==='undefined'?null:value instanceof Date?value.toISOString():String(value);
const parsed=(value:unknown,fallback:unknown):unknown=>{if(typeof value!=='string')return value??fallback;try{return JSON.parse(value);}catch{return fallback;}};
/** A scan that has run longer than this lost its process; its row must not block the next one for ever. */
const staleMs=30*60_000;
export interface TargetRepo {remote:string;host:string;path:string;kind:string;public:boolean|null}
/** More checks of the same snapshot (workflows, ...): their findings and the keys they covered. */
export type SnapshotCheck=(snapshot:Snapshot,context:{repo:TargetRepo|null})=>Promise<{found:FindingInput[];covered:{path:string;kind:string;packages?:number}[];keys:string[];notChecked:NotChecked[]}>;

export class SecurityCheck {
 readonly findings:FindingStore;
 private readonly osv:OsvClient;
 private readonly running=new Map<string,{done:Promise<SecurityScan>;stop:AbortController}>();
 private readonly checks:readonly SnapshotCheck[]=[workflowCheck];
 constructor(readonly options:SecurityCheckOptions){
  this.findings=new FindingStore(options.db);
  this.osv=new OsvClient({db:options.db,now:()=>this.now(),...options.osv});
 }
 get db(){return this.options.db;}
 now(){return this.options.now?.()??Date.now();}
 stamp(){return new Date(this.now()).toISOString();}
 async audit(type:string,payload:Record<string,unknown>){await this.options.audit?.(type,payload).catch(()=>undefined);}

 // ---- targets ----
 private async folder(path:string):Promise<string>{
  if(!isAbsolute(path))throw new AppError('invalid_input','폴더의 절대 경로를 입력하세요.',422);
  const root=await realpath(path).catch(()=>null);
  if(!root||!(await stat(root)).isDirectory())throw new AppError('invalid_input','이 컴퓨터에 없는 폴더입니다.',422);
  const home=await realpath(this.options.home).catch(()=>this.options.home);
  if(root===parsePath(root).root||root===home||pathInside(root,home))throw new AppError('invalid_input','홈 폴더나 루트 전체는 점검할 수 없습니다. 프로젝트 폴더를 고르세요.',422);
  for(const guarded of this.options.protectedRoots)if(pathInside(guarded,root)||pathInside(root,guarded))throw new AppError('invalid_input','AgentOS 비공개 폴더는 점검할 수 없습니다.',422);
  await this.options.checkFolder?.(root);
  return root;
 }
 async targetRow(id:string):Promise<Row>{
  const [row]=await this.db.sql`SELECT * FROM security_targets WHERE id=${id}`;
  if(!row)throw new AppError('not_found','점검 대상을 찾을 수 없습니다.',404);
  return row;
 }
 repoOf(row:Row):TargetRepo|null{return parsed(row.repo,null) as TargetRepo|null;}
 scanView(row:Row):SecurityScan{
  return SecurityScan.parse({id:row.id,targetId:row.target_id,kind:row.kind,state:row.state,trigger:row.trigger,startedAt:text(row.started_at),finishedAt:text(row.finished_at),commit:text(row.commit_sha),
   covered:parsed(row.covered,[]),notChecked:parsed(row.not_checked,[]),notCheckedTotal:Number(row.not_checked_total),changes:parsed(row.changes,null),error:text(row.error),sessionId:text(row.session_id)});
 }
 async view(row:Row):Promise<SecurityTarget>{
  const id=String(row.id),[last]=await this.db.sql`SELECT * FROM security_scans WHERE target_id=${id} AND kind='scan' ORDER BY started_at DESC,rowid DESC LIMIT 1`,[review]=await this.db.sql`SELECT * FROM security_scans WHERE target_id=${id} AND kind='review' ORDER BY started_at DESC,rowid DESC LIMIT 1`,{counts,total}=await this.findings.counts(id),repo=this.repoOf(row);
  return SecurityTarget.parse({id,name:row.name,root:row.root,projectId:text(row.project_id),repo:repo?{kind:repo.kind,host:repo.host,path:repo.path,public:repo.public}:null,
   options:SecurityOptions.parse(parsed(row.options,{})),counts,openTotal:total,lastScan:last?this.scanView(last):null,lastReview:review?this.scanView(review):null,createdAt:text(row.created_at)});
 }
 async list():Promise<SecurityTargetList>{
  const rows=await this.db.sql`SELECT * FROM security_targets ORDER BY name`,items=await Promise.all(rows.map(row=>this.view(row)));
  const taken=new Set(items.map(item=>item.root)),projects=(await this.options.projects?.().catch(()=>[])??[]).filter(item=>!taken.has(item.workDir));
  return {items,projects,notice:osvNotice};
 }
 async detail(id:string):Promise<SecurityDetail>{return {target:await this.view(await this.targetRow(id)),findings:await this.findings.list(id)};}
 async add(input:unknown,by:string):Promise<SecurityTarget>{
  const value=SecurityTargetCreate.parse(input),project=value.projectId?(await this.options.projects?.()??[]).find(item=>item.id===value.projectId):null;
  if(value.projectId&&!project)throw new AppError('not_found','프로젝트를 찾을 수 없습니다.',404);
  const root=await this.folder(project?.workDir??value.path!),[known]=await this.db.sql`SELECT * FROM security_targets WHERE root=${root}`;
  if(known)return this.view(known);
  const [count]=await this.db.sql`SELECT count(*) AS n FROM security_targets`;
  if(Number(count?.n)>=securityLimits.targets)throw new AppError('conflict','점검 대상은 '+securityLimits.targets+'개까지입니다.',409);
  const id=randomUUID(),at=this.stamp(),options=SecurityOptions.parse({...typeof value.osv==='boolean'?{osv:value.osv}:{},...typeof value.github==='boolean'?{github:value.github}:{}});
  await this.db.sql`INSERT INTO security_targets(id,project_id,name,root,options,repo,created_at,updated_at) VALUES(${id},${project?.id??null},${value.name??project?.name??basename(root)},${root},${JSON.stringify(options)},NULL,${at},${at}) ON CONFLICT(root) DO NOTHING`;
  await this.audit('security.target_added',{root,by});
  const [row]=await this.db.sql`SELECT * FROM security_targets WHERE root=${root}`;
  return this.view(row!);
 }
 async update(id:string,input:unknown):Promise<SecurityTarget>{
  const value=SecurityTargetUpdate.parse(input),row=await this.targetRow(id),options=SecurityOptions.parse(parsed(row.options,{}));
  if(typeof value.osv==='boolean')options.osv=value.osv;
  if(typeof value.github==='boolean')options.github=value.github;
  await this.db.sql`UPDATE security_targets SET name=${value.name??String(row.name)},options=${JSON.stringify(options)},updated_at=${this.stamp()} WHERE id=${id}`;
  return this.view(await this.targetRow(id));
 }
 async saveOptions(id:string,options:SecurityOptions){await this.db.sql`UPDATE security_targets SET options=${JSON.stringify(options)},updated_at=${this.stamp()} WHERE id=${id}`;}
 /** Forgets a target with its scans and findings; the folder itself is never touched. */
 async remove(id:string,by:string):Promise<{removed:true}>{
  const row=await this.targetRow(id);
  const [busy]=await this.db.sql`SELECT id FROM security_scans WHERE target_id=${id} AND kind='review' AND state='running'`;
  if(busy)throw new AppError('conflict','코드 검토가 진행 중입니다. 먼저 중단하세요.',409);
  const [fix]=await this.db.sql`SELECT id FROM security_fixes WHERE target_id=${id} AND state IN ('preparing','ready','publishing')`;
  if(fix)throw new AppError('conflict','고친 변경이 남아 있습니다. 먼저 PR을 만들거나 버리세요.',409);
  this.running.get(id)?.stop.abort();await this.running.get(id)?.done.catch(()=>undefined);
  await this.db.tx(async sql=>{await sql`DELETE FROM security_fixes WHERE target_id=${id}`;await sql`DELETE FROM security_findings WHERE target_id=${id}`;await sql`DELETE FROM security_scans WHERE target_id=${id}`;await sql`DELETE FROM security_targets WHERE id=${id}`;});
  await this.audit('security.target_removed',{root:String(row.root),by});
  return {removed:true};
 }
 async accept(id:string,input:unknown,by:string):Promise<SecurityFinding>{
  const value=SecurityAccept.parse(input),finding=await this.findings.accept(id,{reason:value.reason,until:new Date(this.now()+value.days*86_400_000).toISOString(),by});
  await this.audit('security.finding_accepted',{finding:id,until:finding.accepted?.until??null,by});
  return finding;
 }
 async reopen(id:string,by:string):Promise<SecurityFinding>{await this.audit('security.finding_reopened',{finding:id,by});return this.findings.reopen(id);}

 // ---- scanning ----
 async git(root:string,args:readonly string[]):Promise<string>{const out=await (this.options.git??runGit)(args,{cwd:root,timeoutMs:15_000,maxBytes:1024*1024});return out.code===0?out.stdout.trim():'';}
 async readRepo(root:string):Promise<{remote:string;host:string;path:string}|null>{
  // `config --get` reads a value; no hook, filter or remote is involved.
  const place=parseGitRemote(await this.git(root,['-c','core.fsmonitor=false','config','--get','remote.origin.url']));
  // The address without a user name or token someone may have put into it.
  return place&&/^[A-Za-z0-9._~/-]+$/.test(place.path)?{remote:place.transport==='http'?place.origin+'/'+place.path:'ssh://git@'+place.hostname+'/'+place.path,host:place.hostname,path:place.path.replace(/\.git$/,'')}:null;
 }
 /** Starts a scan and returns its row at once; `wait` follows it to the end. One scan of a target at a time. */
 async scan(id:string,trigger:string):Promise<{scan:SecurityScan;wait:Promise<SecurityScan>}>{
  const row=await this.targetRow(id);
  await this.db.sql`UPDATE security_scans SET state='failed',finished_at=${this.stamp()},error='점검이 끝나기 전에 중단됨' WHERE target_id=${id} AND state='running' AND kind='scan' AND started_at<${new Date(this.now()-staleMs).toISOString()}`;
  const scanId=randomUUID(),at=this.stamp();
  const [made]=await this.db.sql`INSERT INTO security_scans(id,target_id,kind,state,trigger,started_at) VALUES(${scanId},${id},'scan','running',${trigger.slice(0,80)},${at}) ON CONFLICT DO NOTHING RETURNING *`;
  if(!made)throw new AppError('conflict','이미 점검하고 있습니다.',409);
  const stop=new AbortController(),done=this.work(row,scanId,stop.signal).catch(async error=>{
   this.options.onError?.(error);
   await this.db.sql`UPDATE security_scans SET state='failed',finished_at=${this.stamp()},error=${stop.signal.aborted?'중단됨':error instanceof AppError?error.message:'점검하지 못했습니다.'} WHERE id=${scanId}`.catch(()=>undefined);
  }).then(()=>this.scanById(scanId)).finally(()=>{this.running.delete(id);});
  this.running.set(id,{done,stop});done.catch(()=>undefined);
  return {scan:this.scanView(made),wait:done};
 }
 async scanById(id:string):Promise<SecurityScan>{
  const [row]=await this.db.sql`SELECT * FROM security_scans WHERE id=${id}`;
  if(!row)throw new AppError('not_found','점검 기록을 찾을 수 없습니다.',404);
  return this.scanView(row);
 }
 private async work(row:Row,scanId:string,signal:AbortSignal){
  const targetId=String(row.id),options=SecurityOptions.parse(parsed(row.options,{})),root=String(row.root);
  if(await realpath(root).catch(()=>null)!==root)throw new AppError('not_found','점검할 폴더가 없거나 다른 곳으로 바뀌었습니다.',404);
  const place=await this.readRepo(root),commit=await this.git(root,['rev-parse','HEAD']),old=this.repoOf(row);
  let repo:TargetRepo|null=place?{...place,kind:place.host==='github.com'?'github':'git',public:old?.path===place.path&&old.host===place.host?old.public:null}:null;
  const snapshot=await takeSnapshot(root,signal),files=await parseInWorker(snapshot.files.filter(file=>file.kind!=='workflow'));
  signal.throwIfAborted();
  let osv:OsvResult|null=null;
  if(options.osv)osv=await this.osv.query(files.files.flatMap(file=>file.packages),signal);
  const gaps=packageGaps(files,osv),covered:{path:string;kind:string;packages?:number}[]=[...gaps.covered],keys=new Set([...gaps.coveredPaths].map(path=>coverKey('package',path)));
  const notChecked:NotChecked[]=[...gaps.notChecked,...missingLockfiles(snapshot),...snapshot.notChecked];
  let found=osv?packageFindings(files,osv):[];
  if(repo&&options.github){
   const api=await this.options.repositoryApi?.(repo.remote)??null;
   if(api){
    const alerts=await readRepositoryAlerts(api,signal);
    repo={...repo,kind:api.api,public:alerts.public??repo.public};
    notChecked.push(...alerts.notChecked);
    if(alerts.dependabot){found=mergeDependabot(found,alerts.dependabot);keys.add('@github/dependabot');covered.push({path:'GitHub 패키지 경고',kind:'github'});}
    if(alerts.code){found.push(...codeAlertFindings(alerts.code));keys.add('@github/code');covered.push({path:'GitHub 코드 검사 경고',kind:'github'});}
    if(alerts.secrets){found.push(...secretAlertFindings(alerts.secrets));keys.add('@github/secrets');covered.push({path:'GitHub 비밀값 경고',kind:'github'});}
   }else if(repo.kind==='github')notChecked.push({path:'GitHub 경고',reason:'이 저장소를 읽을 Git 소스(토큰)가 없음',kind:'github'});
  }
  for(const check of this.checks){const more=await check(snapshot,{repo});found.push(...more.found);covered.push(...more.covered);notChecked.push(...more.notChecked);for(const key of more.keys)keys.add(key);}
  signal.throwIfAborted();
  // A file that is gone from a tree seen whole is covered: what was in it is not there any more.
  const isCovered=(key:string)=>{
   if(keys.has(key))return true;
   const cut=key.indexOf(':'),path=reviewPlace(key)?.path??key.slice(cut+1);
   return snapshot.complete&&cut>0&&!key.startsWith('@')&&!snapshot.paths.has(path)&&!snapshot.notChecked.some(item=>item.path===path);
  };
  const at=this.stamp();
  const changes=await this.db.tx(async sql=>{
   const result=await this.findings.apply(sql,{targetId,scanId,found,covered:isCovered,at});
   await sql`UPDATE security_scans SET state=${notChecked.length?'partial':'succeeded'},finished_at=${at},commit_sha=${commit||null},covered=${JSON.stringify(covered.slice(0,2000))},not_checked=${JSON.stringify(notChecked.slice(0,securityLimits.notCheckedShown))},not_checked_total=${notChecked.length},changes=${JSON.stringify(result)} WHERE id=${scanId}`;
   await sql`UPDATE security_targets SET repo=${repo?JSON.stringify(repo):null},updated_at=${at} WHERE id=${targetId}`;
   // Only the newest scans are kept: findings carry their own history.
   await sql`DELETE FROM security_scans WHERE target_id=${targetId} AND state<>'running' AND id NOT IN (SELECT id FROM security_scans WHERE target_id=${targetId} ORDER BY started_at DESC,rowid DESC LIMIT 50)`;
   return result;
  });
  await this.audit('security.scanned',{target:targetId,scan:scanId,new:changes.new.length,fixed:changes.fixed.length,notChecked:notChecked.length});
 }
 async close(){for(const item of this.running.values())item.stop.abort();await Promise.allSettled([...this.running.values()].map(item=>item.done));}
}

/** What changed, in one short message; null when nothing new or reopened is high or critical. */
export async function changeNotice(service:SecurityCheck,targetId:string,changes:SecurityChanges|null):Promise<string|null>{
 if(!changes)return null;
 const ids=new Set([...changes.new,...changes.reopened]),{target,findings}=await service.detail(targetId);
 const grave=findings.filter(item=>ids.has(item.id)&&(item.severity==='critical'||item.severity==='high'));
 if(!grave.length)return null;
 return '🔒 보안 점검 "'+target.name+'": 새로 발견 '+grave.length+'건\n'+grave.slice(0,5).map(item=>'- ['+securitySeverityLabels[item.severity]+'] '+item.title.slice(0,160)).join('\n')+(grave.length>5?'\n- 외 '+(grave.length-5)+'건':'')+'\n공격에 쓸 수 있는지는 확인하지 않았습니다. 웹의 보안 점검에서 볼 수 있습니다.';
}
