import {existsSync} from 'node:fs';
import {readdir,readFile,realpath,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {UpdateSettings,UpdateState,updateDefaults,updateSettingsFile} from '@agent-os/contracts/npm-package';
import {classifyMigration} from './migration-compat.ts';
import {compareSemver,fetchPackument,parseSemver,pickRegistry,type FetchLike} from './package-registry.ts';
import {isBundleRelease,listBundleReleases} from './release-bundles.ts';

/*
 * What the update screen (plugins/agent-update), `agentos update list|rollback` (scripts/agentos-cli/update.ts) and the notice all
 * read, in one place and files only — nothing here stops, starts or switches anything (that stays `agentos update`):
 *  - keptReleases: the releases still under <home>/releases (what can be gone back to without a download), each with the verdict
 *    whether the running database can be read by it (switchCompat).
 *  - switchCompat: going to a release that lacks migrations the database already has is safe only when all of them are additive
 *    (`-- aos:compat expand`, migration-compat.ts — the same rule that lets two generations share the database). Anything else, or a
 *    migration whose file cannot be found, counts as incompatible: the screen disables the button and the CLI refuses without --force.
 *  - availableReleases: the newest releases of the install's source (GitHub releases for a bundle install, the npm registry otherwise)
 *    with notes (the release notes, else the installed CHANGELOG.md section).
 *  - runFailureStats: failed agent runs after an update against the same span before it (the "문제가 있나요?" notice).
 */

const exists=(path:string)=>stat(path).then(()=>true,()=>false);
const releasesDir=(home:string)=>join(home,'releases');
export const keptReleaseRoot=(home:string,version:string,name:string)=>join(releasesDir(home),version,'lib','node_modules',...name.split('/'));

// ---- read-only looks at the Control database (node:sqlite, never written) ----
/** Rows of a read-only query on private/agent-os.db; null when there is no database or it cannot be read. */
export async function readDatabase<T>(home:string,query:(db:import('node:sqlite').DatabaseSync)=>T):Promise<T|null>{
 const path=join(home,'private','agent-os.db');
 if(!await stat(path).then(info=>info.isFile(),()=>false))return null;
 const {DatabaseSync}=await import('node:sqlite');
 let db:import('node:sqlite').DatabaseSync|undefined;
 try{db=new DatabaseSync(path,{readOnly:true});return query(db);}catch{return null;}finally{try{db?.close();}catch{/* closed */}}
}
/** Migrations the database has applied (aos_migrations), or null. */
export const appliedMigrations=(home:string)=>readDatabase(home,db=>(db.prepare('SELECT name FROM aos_migrations ORDER BY name').all() as {name:string}[]).map(row=>row.name));
/** packages/db/migrations/*.sql of an install, sorted. */
export async function migrationFiles(root:string):Promise<string[]>{return (await readdir(join(root,'packages','db','migrations')).catch(()=>[] as string[])).filter(name=>name.endsWith('.sql')).sort();}

export async function readUpdateStateFile(home:string):Promise<UpdateState>{
 try{return UpdateState.parse(JSON.parse(await readFile(join(home,'update','state.json'),'utf8')));}catch{return UpdateState.parse({});}
}
export async function readUpdateSettingsFile(home:string):Promise<UpdateSettings>{
 try{return UpdateSettings.parse(JSON.parse(await readFile(join(home,'private',updateSettingsFile),'utf8')));}catch{return UpdateSettings.parse({});}
}
/** Releases kept for going back (setting `update.keepReleases`, default 2). */
export const keepReleasesOf=(settings:Pick<UpdateSettings,'keepReleases'>)=>settings.keepReleases??updateDefaults.keepReleases;

/** The release <home>/current points at. */
export async function activeRelease(home:string):Promise<{version:string;root:string;name:string}|null>{
 const root=await realpath(join(home,'current')).catch(()=>null);
 if(!root)return null;
 try{
  const value=JSON.parse(await readFile(join(root,'package.json'),'utf8')) as {name?:unknown;version?:unknown};
  return typeof value.name==='string'&&typeof value.version==='string'?{version:value.version,root,name:value.name}:null;
 }catch{return null;}
}

// ---- may the running database be used by another release? ----
export interface SwitchCompat {
 /** The target is older than the running release. */
 downgrade:boolean;
 ok:boolean;
 /** Why not, in the owner's words; null when ok. */
 reason:string|null;
 /** Migrations the database has (or the running release would apply) that the target does not know. */
 migrations:string[];
 breaking:{name:string;reasons:string[]}[];
}
export interface SwitchCompatInput {
 home:string;current:{version:string;root:string};target:{version:string;root:string};
 /** aos_migrations of the database; undefined reads it, null means unknown (then the release folders decide). */
 applied?:readonly string[]|null;
 /** Other release roots where a migration file may be found (a version newer than the running one that was installed before). */
 otherRoots?:readonly string[];
}
/**
 * Whether `target` can run on the database as it is. The migrations it does not know — those of the running release, plus any the
 * database has from a newer release installed earlier — must all be additive; a file that cannot be found is treated as incompatible.
 */
export async function switchCompat(input:SwitchCompatInput):Promise<SwitchCompat>{
 const known=new Set(await migrationFiles(input.target.root));
 const running=await migrationFiles(input.current.root);
 const applied=input.applied===undefined?await appliedMigrations(input.home):input.applied;
 // With the database readable only what was really applied counts (a release that never started has migrated nothing).
 // Going up, a migration neither release ships (one from a development tree) is no reason to refuse: the running one works beside it.
 let downgrade=false;try{downgrade=compareSemver(input.target.version,input.current.version)<0;}catch{/* not semver */}
 const unknown=[...new Set(applied?applied.filter(name=>name.endsWith('.sql')):running)].filter(name=>!known.has(name)&&(downgrade||running.includes(name))).sort();
 const roots=[input.current.root,...input.otherRoots??[]];
 const breaking:SwitchCompat['breaking']=[];
 for(const name of unknown){
  let text:string|null=null;
  for(const root of roots){text=await readFile(join(root,'packages','db','migrations',name),'utf8').catch(()=>null);if(text!==null)break;}
  if(text===null){breaking.push({name,reasons:['마이그레이션 파일을 찾을 수 없어 호환 여부를 알 수 없음']});continue;}
  const verdict=classifyMigration(name,text);
  if(verdict.compat==='breaking')breaking.push({name,reasons:verdict.reasons.slice(0,3)});
 }
 const reason=breaking.length?input.target.version+'이(가) 읽지 못할 수 있는 DB 마이그레이션 '+breaking.length+'개: '+breaking.slice(0,3).map(item=>item.name+' ('+item.reasons[0]+')').join('; ')+(breaking.length>3?' …':''):null;
 return {downgrade,ok:!breaking.length,reason,migrations:unknown,breaking};
}

/** Stepwise downgrade is an option, not a way around the migration check. */
export function downgradeGuidance(target:string):string{
 return 'DB 마이그레이션은 되돌리지 않습니다. 단계별로 내리려면:\n'
  +'1. agentos update list --limit 30 으로 현재보다 한 단계 낮은 릴리스를 찾으세요.\n'
  +'2. agentos update apply --version <중간버전> 으로 설치하고 정상 동작을 확인하세요. 보관되지 않은 버전은 내려받습니다.\n'
  +'3. '+target+'까지 반복하세요. 중간 단계도 같은 DB 호환성 검사를 통과해야 합니다. 막히면 중단하고 호환되는 DB 백업으로 복원하는 방법을 검토하세요.';
}

// ---- the releases kept on disk ----
export interface KeptRelease {
 version:string;installedAt:string|null;current:boolean;previous:boolean;
 /** How often it was taken back (twice: automatic offers skip it). */
 rolledBack:number;
 /** Installed from a GitHub release bundle. */
 bundle:boolean;
 /** Null for the running release. */
 compat:SwitchCompat|null;
}
export interface KeptReleases {name:string|null;current:string|null;previous:string|null;
 /** What `agentos update rollback` picks without --version: only the last successfully run release, when kept. */
 rollbackTarget:string|null;
 keep:number;items:KeptRelease[]}
/** Every release still under <home>/releases, newest install first. */
export async function keptReleases(home:string):Promise<KeptReleases>{
 const [active,state,settings]=await Promise.all([activeRelease(home),readUpdateStateFile(home),readUpdateSettingsFile(home)]);
 const keep=keepReleasesOf(settings);
 const previous=state.successfulRuns.find(item=>item!==active?.version)??null;
 if(!active)return {name:null,current:null,previous,rollbackTarget:null,keep,items:[]};
 const found:{version:string;root:string;at:number}[]=[];
 for(const version of await readdir(releasesDir(home)).catch(()=>[] as string[])){
  if(version.includes('.staging-')||version.startsWith('.'))continue;
  const root=keptReleaseRoot(home,version,active.name);
  const info=await stat(join(root,'manifest.json')).catch(()=>null);
  if(info)found.push({version,root,at:info.mtimeMs});
 }
 const installed=new Map(state.releases.map(item=>[item.version,item.installedAt]));
 const when=(item:{version:string;at:number})=>installed.get(item.version)??new Date(item.at).toISOString();
 found.sort((a,b)=>when(b).localeCompare(when(a)));
 const applied=await appliedMigrations(home),roots=found.map(item=>item.root);
 const items:KeptRelease[]=[];
 for(const item of found){
  const current=item.version===active.version;
  items.push({version:item.version,installedAt:when(item),current,previous:!current&&item.version===previous,rolledBack:state.rolledBack[item.version]??0,bundle:isBundleRelease(home,item.version),
   compat:current?null:await switchCompat({home,current:active,target:item,applied,otherRoots:roots})});
 }
 const rollbackTarget=items.find(item=>item.previous)?.version??null;
 return {name:active.name,current:active.version,previous,rollbackTarget,keep,items};
}

// ---- the releases that can be installed ----
export interface AvailableRelease {
 version:string;publishedAt:string|null;prerelease:boolean;
 /** The release notes (GitHub) or the CHANGELOG.md section of the installed release, shortened; null when neither has it. */
 notes:string|null;
 current:boolean;
 /** Still under <home>/releases: switching to it needs no download. */
 kept:boolean;
 newer:boolean;rolledBack:number;
 /** False when the release has no bundle for this platform (GitHub) — shown, not installable. */
 installable:boolean;
}
export interface AvailableReleases {source:'github'|'npm';from:string;items:AvailableRelease[]}

/** The body of "## [1.2.3]" / "## 1.2.3 — …" / "## v1.2.3" in a CHANGELOG, without its heading. */
export function changelogNotes(changelog:string,version:string):string|null{
 const escaped=version.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),lines=changelog.split('\n');
 const start=lines.findIndex(line=>new RegExp('^(#{1,4})\\s*\\[?v?'+escaped+'\\]?(?:\\s|$|[-–—:(])').test(line));
 if(start<0)return null;
 const level=/^#+/.exec(lines[start]!)![0].length,body:string[]=[];
 for(const line of lines.slice(start+1)){const heading=/^(#+)\s/.exec(line);if(heading&&heading[1]!.length<=level)break;body.push(line);}
 return body.join('\n').trim()||null;
}
/** Notes cut to what a list row can show: whole lines up to `max` characters. */
export function summarizeNotes(text:string|null,max=1200):string|null{
 const clean=text?.replace(/\r/g,'').trim();
 if(!clean)return null;
 if(clean.length<=max)return clean;
 const cut=clean.slice(0,max),end=cut.lastIndexOf('\n');
 return (end>max/2?cut.slice(0,end):cut).trimEnd()+'\n…';
}

export async function availableReleases(input:{home:string;env?:NodeJS.ProcessEnv;fetch?:FetchLike;limit?:number}):Promise<AvailableReleases>{
 const {home}=input,env=input.env??process.env,limit=Math.min(30,Math.max(1,Math.trunc(input.limit??8)));
 const [active,state,settings]=await Promise.all([activeRelease(home),readUpdateStateFile(home),readUpdateSettingsFile(home)]);
 if(!active)throw new Error(join(home,'current')+' 링크가 없습니다. 먼저 agentos setup 을 실행하세요.');
 const changelog=await readFile(join(active.root,'CHANGELOG.md'),'utf8').catch(()=>'');
 const row=(version:string,extra:{publishedAt:string|null;prerelease:boolean;notes:string|null;installable:boolean}):AvailableRelease=>({version,publishedAt:extra.publishedAt,prerelease:extra.prerelease,
  notes:summarizeNotes(extra.notes??changelogNotes(changelog,version)),current:version===active.version,kept:existsSync(join(keptReleaseRoot(home,version,active.name),'manifest.json')),
  newer:compareSemver(version,active.version)>0,rolledBack:state.rolledBack[version]??0,installable:extra.installable});
 if(isBundleRelease(home,active.version)){
  const {repo,items}=await listBundleReleases({env,fetch:input.fetch,limit});
  return {source:'github',from:repo,items:items.map(item=>row(item.version,{publishedAt:item.publishedAt,prerelease:item.prerelease,notes:item.notes,installable:item.hasBundle}))};
 }
 const registry=await pickRegistry({remembered:state.registry,env,askNpm:false});
 const packument=await fetchPackument(registry,active.name,input.fetch);
 const times=(packument as {time?:unknown}).time,time=times&&typeof times==='object'?times as Record<string,unknown>:{};
 // The stable channel lists releases only; beta lists pre-releases too. The running version is always listed.
 const versions=Object.keys(packument.versions).filter(version=>parseSemver(version)&&(settings.channel==='beta'||!parseSemver(version)!.pre.length||version===active.version)).sort((a,b)=>compareSemver(b,a)).slice(0,limit);
 return {source:'npm',from:registry,items:versions.map(version=>row(version,{publishedAt:typeof time[version]==='string'?time[version] as string:null,prerelease:parseSemver(version)!.pre.length>0,notes:null,installable:true}))};
}

// ---- after an update: did runs start failing? ----
export interface RunFailureStats {after:{failed:number;total:number};before:{failed:number;total:number};minutes:number;
 /** More failures than in the same span before the update, and at least two. */
 worse:boolean}
/** Agent runs that ended since `since` against those that ended in the same span before it; null without a readable database. */
export async function runFailureStats(home:string,since:string,now=Date.now()):Promise<RunFailureStats|null>{
 const start=Date.parse(since);
 if(!Number.isFinite(start)||now<=start)return null;
 const span=now-start,iso=(ms:number)=>new Date(ms).toISOString();
 return readDatabase(home,db=>{
  const count=(from:string,to:string)=>{
   const row=db.prepare("SELECT coalesce(sum(state='failed'),0) AS failed,count(*) AS total FROM native_runs WHERE finished_at>=? AND finished_at<? AND state IN ('succeeded','failed','interrupted')").get(from,to) as {failed?:number;total?:number}|undefined;
   return {failed:Number(row?.failed??0),total:Number(row?.total??0)};
  };
  const after=count(iso(start),iso(now+1)),before=count(iso(start-span),iso(start));
  return {after,before,minutes:Math.max(1,Math.round(span/60_000)),worse:after.failed>=2&&after.failed>before.failed};
 });
}
