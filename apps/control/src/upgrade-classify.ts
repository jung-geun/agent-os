import {readFile} from 'node:fs/promises';
import {join,posix} from 'node:path';
import {sourceMigrationDirectory} from '@agent-os/contracts/source-dev';
import type {UpgradeFile,UpgradeReload,UpgradeReloadMode} from '@agent-os/contracts/upgrade';

/**
 * Which way an upgrade can reach the running AgentOS without more disruption than it needs. A file decides by what loads it:
 *
 * - code reachable (by import, re-export, dynamic import, `new URL(…, import.meta.url)` or require) from a long-lived process —
 *   Control and the supervisor — is in memory and only a restart replaces it;
 * - the web app (apps/web) is never imported by those processes; it reaches users as a built bundle, which can be swapped;
 * - code reachable only from a per-request worker (forked from its source file for every operation) is read afresh by the next one;
 * - documentation and tests are read by nothing that runs.
 *
 * Anything that cannot be placed with certainty (an unknown file, a migration, a tree without the expected entry points) is a restart:
 * the light modes are only ever chosen when every changed file is known to qualify.
 */
export const longLivedEntries=['apps/control/src/main.ts','scripts/agent-os.ts'] as const;
/** Programs started afresh from their source file for each operation (packages/providers/src/index.ts forks worker.ts per call). */
export const perRequestWorkers=['packages/providers/src/worker.ts'] as const;
const documentation=new Set(['README.md','CHANGELOG.md','DEPLOYMENT.md']);
const sourceExtensions=/\.(?:[cm]?[jt]sx?)$/;
/** The owner's off switch for the live modes (`AGENTOS_LIVE_UPGRADE=off`); every upgrade is then a full restart, as before. */
export const liveUpgradeEnabled=(env:NodeJS.ProcessEnv=process.env)=>!['off','0','false','no'].includes((env.AGENTOS_LIVE_UPGRADE??'').trim().toLowerCase());
/** Seconds a full restart is expected to keep AgentOS from answering when there is no history yet (backup + stop + start + health). */
export const defaultRestartSeconds=60;

/** A read-only view of a source tree: the text of a file, or null when it does not exist there. */
export type TreeView=(path:string)=>Promise<string|null>;
const fileText=async(path:string)=>{try{return await readFile(path,'utf8');}catch(error){if(['ENOENT','EISDIR','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))return null;throw error;}};
export const liveView=(root:string):TreeView=>path=>fileText(join(root,path));
/** The tree as it will be after the upgrade: changed files from the frozen stage, deleted ones gone, everything else from live. */
export function upgradedView(live:string,stage:string,files:readonly Pick<UpgradeFile,'path'|'op'>[]):TreeView{
 const changed=new Map(files.map(file=>[file.path,file.op]));
 return async path=>{const op=changed.get(path);if(op==='delete')return null;return fileText(join(op?stage:live,path));};
}

/** Import specifiers in a source file. Over-matching (a `from '…'` inside a comment) only makes the graph larger, i.e. more cautious. */
export function specifiersOf(text:string):string[]{
 const found=new Set<string>();
 const patterns=[
  /\bfrom\s*['"]([^'"\n]+)['"]/g,
  /\bimport\s*['"]([^'"\n]+)['"]/g,
  /\bimport\s*\(\s*['"`]([^'"`\n$]+)['"`]\s*[,)]/g,
  /\bnew\s+URL\(\s*['"`]([^'"`\n$]+)['"`]\s*,\s*import\.meta\.url\s*\)/g,
  /\brequire(?:\.resolve)?\(\s*['"]([^'"\n]+)['"]\s*\)/g,
 ];
 for(const pattern of patterns)for(const match of text.matchAll(pattern))found.add(match[1]!);
 return [...found];
}

type Resolved={file:string}|{prefix:string}|null;
const exportTarget=(value:unknown):string|undefined=>typeof value==='string'?value:value&&typeof value==='object'?exportTarget((value as Record<string,unknown>).import??(value as Record<string,unknown>).default):undefined;
async function firstExisting(view:TreeView,candidates:string[]):Promise<string|undefined>{for(const candidate of candidates)if(await view(candidate)!==null)return candidate;return undefined;}
const withExtensions=(base:string)=>[base,base.replace(/\.js$/,'.ts'),base.replace(/\.jsx$/,'.tsx'),base.replace(/\.mjs$/,'.mts'),...['.ts','.tsx','.mts','.js','.mjs','.json'].map(ext=>base+ext),...['index.ts','index.tsx','index.js'].map(name=>base+'/'+name)];

/** Where a specifier leads inside the tree: a file, a whole package (when it cannot be pinned down), or nowhere we manage. */
export async function resolveSpecifier(view:TreeView,from:string,specifier:string):Promise<Resolved>{
 if(specifier.startsWith('.')){
  // A directory reference (`new URL('../../web/dist/', …)`, the install root) names a place, not code to load.
  if(specifier.endsWith('/')||specifier==='.'||specifier==='..')return null;
  const base=posix.normalize(posix.join(posix.dirname(from),specifier));
  if(base.startsWith('../')||base==='..')return null;
  const file=await firstExisting(view,withExtensions(base));
  return file?{file}:null;
 }
 const workspace=/^@agent-os\/([a-z0-9-]+)(?:\/(.+))?$/.exec(specifier);
 if(!workspace)return null;
 const [,name,sub]=workspace,root='packages/'+name+'/',whole={prefix:root};
 const manifest=await view(root+'package.json');
 if(manifest===null)return whole;
 let exports:unknown;
 try{exports=(JSON.parse(manifest) as {exports?:unknown}).exports;}catch{return whole;}
 if(!exports||typeof exports!=='object')return whole;
 const table=exports as Record<string,unknown>,key=sub?'./'+sub:'.';
 let target=exportTarget(table[key]);
 if(!target&&sub)for(const [pattern,value] of Object.entries(table)){
  const star=pattern.indexOf('*');
  if(star<0)continue;
  const head=pattern.slice(0,star),tail=pattern.slice(star+1);
  if(key.startsWith(head)&&key.endsWith(tail)&&key.length>=head.length+tail.length){const mapped=exportTarget(value);if(mapped){target=mapped.replace('*',key.slice(head.length,key.length-tail.length));break;}}
 }
 if(!target)return whole;
 const file=await firstExisting(view,withExtensions(posix.normalize(posix.join(root,target))));
 return file?{file}:whole;
}

export interface ModuleGraph {files:Set<string>;prefixes:Set<string>}
export const inGraph=(graph:ModuleGraph,path:string)=>graph.files.has(path)||[...graph.prefixes].some(prefix=>path.startsWith(prefix));
/** Every file the entries load, following the tree. Files in `separate` start their own process and are not followed into. */
export async function moduleGraph(view:TreeView,entries:readonly string[],separate:readonly string[]=[]):Promise<ModuleGraph>{
 const files=new Set<string>(),prefixes=new Set<string>(),queue=[...entries],skip=new Set(separate);
 while(queue.length){
  const path=queue.shift()!;
  if(files.has(path)||skip.has(path)&&!entries.includes(path))continue;
  const text=await view(path);
  if(text===null)continue;
  files.add(path);
  if(!sourceExtensions.test(path))continue;
  for(const specifier of specifiersOf(text)){
   const resolved=await resolveSpecifier(view,path,specifier);
   if(!resolved)continue;
   if('prefix' in resolved)prefixes.add(resolved.prefix);
   else if(!files.has(resolved.file))queue.push(resolved.file);
  }
 }
 return {files,prefixes};
}
const union=(a:ModuleGraph,b:ModuleGraph):ModuleGraph=>({files:new Set([...a.files,...b.files]),prefixes:new Set([...a.prefixes,...b.prefixes])});

export type FileReload='none'|'web'|'worker'|'restart';
export interface Classification extends UpgradeReload {files:{path:string;reload:FileReload;reason:string}[]}
const order:UpgradeReloadMode[]=['none','worker','web','restart'];

/**
 * The reload mode for a set of changed files. Both the tree before and after the upgrade are read, so a file counts as loaded by
 * Control if either version of Control loads it (a deleted import, a new one). `restartSeconds` is what a full restart has taken.
 */
export async function classifyUpgrade(input:{live:string;stage:string;files:readonly Pick<UpgradeFile,'path'|'op'>[];enabled?:boolean;restartSeconds?:number}):Promise<Classification>{
 const restartSeconds=Math.max(1,Math.round(input.restartSeconds??defaultRestartSeconds));
 const restart=(reasons:string[],files:Classification['files']=[]):Classification=>({mode:'restart',reasons:reasons.slice(0,20).map(reason=>reason.slice(0,400)),downtimeSeconds:restartSeconds,files});
 if(input.enabled===false)return restart(['라이브 반영이 꺼져 있습니다(AGENTOS_LIVE_UPGRADE=off).']);
 if(!input.files.length)return restart(['바뀌는 파일이 없습니다.']);
 const migrations=input.files.filter(file=>file.path.startsWith(sourceMigrationDirectory));
 if(migrations.length)return restart(['데이터베이스 마이그레이션은 Control을 다시 시작해야 적용됩니다: '+migrations.map(file=>file.path).slice(0,3).join(', ')]);
 const before=liveView(input.live),after=upgradedView(input.live,input.stage,input.files);
 // Without the entry points the tree is not one this classification understands; never guess a lighter mode then.
 for(const entry of [...longLivedEntries,...perRequestWorkers])if(await before(entry)===null||await after(entry)===null)return restart(['실행 진입점('+entry+')을 찾지 못해 반영 방식을 확신할 수 없습니다.']);
 const [liveBefore,liveAfter,workerBefore,workerAfter]=await Promise.all([moduleGraph(before,longLivedEntries,perRequestWorkers),moduleGraph(after,longLivedEntries,perRequestWorkers),moduleGraph(before,perRequestWorkers),moduleGraph(after,perRequestWorkers)]);
 const longLived=union(liveBefore,liveAfter),workers=union(workerBefore,workerAfter);
 const files:Classification['files']=input.files.map(({path})=>{
  if(inGraph(longLived,path))return {path,reload:'restart',reason:path+': 실행 중인 Control 또는 감독 프로세스가 불러온 코드입니다.'};
  if(documentation.has(path)||path.startsWith('tests/'))return {path,reload:'none',reason:path+': 실행 중인 프로세스가 읽지 않는 문서·테스트입니다.'};
  if(path.startsWith('apps/web/')&&!path.startsWith('apps/web/dist/'))return {path,reload:'web',reason:path+': 웹 화면 코드입니다(새 번들로 교체).'};
  if(inGraph(workers,path))return {path,reload:'worker',reason:path+': 요청마다 새로 시작하는 프로바이더 워커만 불러옵니다.'};
  return {path,reload:'restart',reason:path+': 실행 중인 프로세스와의 관계를 확신할 수 없어 다시 시작합니다.'};
 });
 const restarts=files.filter(file=>file.reload==='restart');
 if(restarts.length)return restart(restarts.map(file=>file.reason),files);
 const mode=files.reduce<UpgradeReloadMode>((worst,file)=>order.indexOf(file.reload)>order.indexOf(worst)?file.reload:worst,'none');
 const counts=(['web','worker','none'] as const).map(kind=>[kind,files.filter(file=>file.reload===kind).length] as const).filter(([,count])=>count>0);
 const label={web:'웹 화면',worker:'프로바이더 워커',none:'문서·테스트'} as const;
 return {mode,reasons:[counts.map(([kind,count])=>label[kind]+' '+count+'개').join(', ')+' — Control을 다시 시작하지 않습니다.'],downtimeSeconds:0,files};
}
