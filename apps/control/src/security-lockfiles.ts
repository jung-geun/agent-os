import {parseAllDocuments} from 'yaml';
import {isTable,parseToml,type TomlTable,type TomlValue} from './security-toml.ts';

/*
 * Lockfiles of the 보안 점검 (docs/security-check.md), read as text only: nothing is installed, no package manager runs. Each parser
 * returns the packages of one file with whether the project asks for them itself (direct) and whether only development needs them
 * (dev); null means the file does not say. A file that cannot be read whole throws and is listed as not checked, never as clean.
 * Runs in a worker thread (security-parse-worker.ts), so a huge or hostile file costs at most its time limit.
 */
export type Ecosystem='npm'|'PyPI'|'crates.io'|'Go';
export interface LockedPackage {ecosystem:Ecosystem;name:string;version:string;direct:boolean|null;dev:boolean|null}
export interface ParsedLockfile {path:string;ecosystem:Ecosystem;format:string;packages:LockedPackage[];/** Entries no public registry version stands for (git, folder, unpinned). */skipped:{name:string;reason:string}[]}
export interface LockfileInput {path:string;text:string}
export interface ParseOutcome {files:ParsedLockfile[];failed:{path:string;reason:string}[]}

const base=(path:string)=>path.slice(path.lastIndexOf('/')+1);
const dir=(path:string)=>path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
const beside=(path:string,name:string)=>(dir(path)?dir(path)+'/':'')+name;
type Parser=(path:string,text:string,siblings:Siblings)=>ParsedLockfile;
/** The manifests that belong to a lockfile: in its folder or below, unless a nearer lockfile of the same kind has them. */
interface Siblings {read(path:string):string|null;manifests(lockfile:string,name:string):LockfileInput[]}
const lockNames=['package-lock.json','pnpm-lock.yaml','yarn.lock','uv.lock','poetry.lock','Cargo.lock','go.mod'];
const requirementsName=/^(?:requirements|constraints)[^/]*\.txt$|^[^/]*requirements\.txt$/i;
export function lockfileKind(path:string):string|null{
 const name=base(path);
 if(name==='npm-shrinkwrap.json')return 'package-lock.json';
 if(lockNames.includes(name))return name;
 return requirementsName.test(name)||/(?:^|\/)requirements\/[^/]+\.txt$/i.test(path)?'requirements.txt':null;
}
/** Lockfiles of package managers this version cannot read: named, so that nobody takes them as checked. */
export const unsupportedLockfiles:Readonly<Record<string,string>>={
 'Gemfile.lock':'Ruby','composer.lock':'PHP','Pipfile.lock':'Pipenv','pdm.lock':'PDM','bun.lock':'Bun','bun.lockb':'Bun','deno.lock':'Deno','pubspec.lock':'Dart','gradle.lockfile':'Gradle','mix.lock':'Elixir',
 'packages.lock.json':'NuGet','Podfile.lock':'CocoaPods','Package.resolved':'Swift','conan.lock':'Conan','flake.lock':'Nix','pom.xml':'Maven',
};
export const manifestNames=['package.json','pyproject.toml','Cargo.toml','go.sum'] as const;

const npmName=/^(?:@[a-z0-9~*!'()._-]+\/)?[a-z0-9~*!'()._-]+$/i;
const semver=/^v?\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.+-]*)?$/;
type Rec=Record<string,unknown>;
const isRecord=(value:unknown):value is Rec=>!!value&&typeof value==='object'&&!Array.isArray(value);
const record=(value:unknown):Rec=>isRecord(value)?value:{};
const str=(value:unknown)=>typeof value==='string'?value:'';
const own=(value:Rec,key:string):unknown=>Object.hasOwn(value,key)?value[key]:null;
export const pypiName=(name:string)=>name.toLowerCase().replace(/[-_.]+/g,'-');

const local='로컬 폴더',remote='Git·주소에서 설치',unreadable='버전을 읽을 수 없음';
/** One entry per name and version: direct when any use is, development only when every use is. */
class Collected {
 private readonly map=new Map<string,LockedPackage>();readonly skipped:{name:string;reason:string}[]=[];
 // A plain field: the worker thread runs this file with types stripped only (no parameter properties).
 private readonly ecosystem:Ecosystem;
 constructor(ecosystem:Ecosystem){this.ecosystem=ecosystem;}
 add(name:string,version:string,direct:boolean|null,dev:boolean|null){
  const key=name+'\0'+version,before=this.map.get(key);
  if(!before){this.map.set(key,{ecosystem:this.ecosystem,name,version,direct,dev});return;}
  if(direct===true||before.direct===null)before.direct=direct;
  if(dev===false||before.dev===null)before.dev=dev;
 }
 skip(name:string,reason:string){
  if(this.skipped.length<500&&!this.skipped.some(item=>item.name===name&&item.reason===reason))this.skipped.push({name:name.slice(0,200),reason});
 }
 result(path:string,format:string):ParsedLockfile{return {path,ecosystem:this.ecosystem,format,packages:[...this.map.values()],skipped:this.skipped};}
}
/** Everything reachable from `roots`, the roots included. */
function reach(roots:Iterable<string>,edges:(node:string)=>Iterable<string>):Set<string>{
 const seen=new Set<string>(roots),queue=[...seen];
 for(let node=queue.pop();typeof node==='string';node=queue.pop())for(const next of edges(node))if(!seen.has(next)){seen.add(next);queue.push(next);}
 return seen;
}
function json(text:string):Rec{
 const value:unknown=JSON.parse(text.charCodeAt(0)===0xfeff?text.slice(1):text);
 if(!isRecord(value))throw new Error('JSON 객체가 아닙니다');
 return value;
}
function npmDeps(manifest:Rec):{runtime:[string,string][];dev:[string,string][]}{
 const list=(key:string)=>Object.entries(record(own(manifest,key))).map(([name,range])=>[name,str(range)] as [string,string]);
 return {runtime:['dependencies','optionalDependencies','peerDependencies'].flatMap(list),dev:list('devDependencies')};
}

// ---- npm ----
const packageLock:Parser=(path,text,siblings)=>{
 const lock=json(text),out=new Collected('npm');
 const take=(name:string,entry:Rec,direct:boolean|null)=>{
  const version=str(own(entry,'version')),resolved=str(own(entry,'resolved'));
  if(own(entry,'link')===true||resolved.startsWith('file:')||version.startsWith('file:')){out.skip(name,local);return;}
  if(/^git(?:\+|:)|^github:/.test(resolved)||/^git(?:\+|:)|^github:|^https?:/.test(version)){out.skip(name,remote);return;}
  if(!npmName.test(name)||!semver.test(version)){out.skip(name,unreadable);return;}
  out.add(name,version,direct,own(entry,'dev')===true);
 };
 const packages=own(lock,'packages');
 if(isRecord(packages)){
  const direct=new Set<string>();
  for(const [at,entry] of Object.entries(packages)){
   if(/(?:^|\/)node_modules\//.test(at))continue;
   const deps=npmDeps(record(entry));
   for(const [name] of [...deps.runtime,...deps.dev]){
    // Node's own look-up: the nearest node_modules, from the package's folder up to the root.
    for(let from=at;;from=dir(from)){
     const place=(from?from+'/':'')+'node_modules/'+name;
     if(Object.hasOwn(packages,place)){direct.add(place);break;}
     if(!from)break;
    }
   }
  }
  for(const [at,entry] of Object.entries(packages)){
   const cut=at.lastIndexOf('node_modules/');
   if(cut<0||!isRecord(entry))continue;
   take(str(own(entry,'name'))||at.slice(cut+13),entry,direct.has(at));
  }
  return out.result(path,'package-lock');
 }
 const tree=own(lock,'dependencies');
 if(!isRecord(tree)&&own(lock,'lockfileVersion')===null)throw new Error('package-lock.json 형식이 아닙니다');
 const manifest=siblings.read(beside(path,'package.json')),deps=manifest?npmDeps(json(manifest)):null;
 const named=deps?new Set([...deps.runtime,...deps.dev].map(([name])=>name)):null;
 const walk=(level:Rec,depth:number)=>{
  if(depth>200)throw new Error('너무 깊습니다');
  for(const [name,entry] of Object.entries(level)){
   if(!isRecord(entry))continue;
   // An alias of version 1: "version": "npm:real@1.0.0".
   const alias=/^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(str(own(entry,'version')));
   take(alias?alias[1]!:name,alias?{...entry,version:alias[2]}:entry,named?depth===0&&named.has(name):null);
   walk(record(own(entry,'dependencies')),depth+1);
  }
 };
 walk(record(tree),0);
 return out.result(path,'package-lock v1');
};

// ---- YAML (every scalar stays text) ----
function yamlDocuments(text:string):Rec[]{
 const documents=parseAllDocuments(text,{schema:'failsafe',uniqueKeys:true,logLevel:'silent'});
 return [...documents].map(document=>{
  if(document.errors.length)throw new Error('YAML: '+document.errors[0]!.message.split('\n')[0]!.slice(0,160));
  return record(document.toJS({maxAliasCount:0}));
 });
}
/** The package of a pnpm `packages` key: `name@1.2.3(peer)`, `/name@1.2.3`, `/name/1.2.3_peer`. */
export function pnpmKey(key:string):{name:string;version:string}|null{
 const plain=key.replace(/\(.*$/s,'');
 const at=/^\/?((?:@[^/@]+\/)?[^/@]+)@(.+)$/.exec(plain);
 if(at)return {name:at[1]!,version:at[2]!};
 const old=/^(?:[^/@]*)\/((?:@[^/]+\/)?[^/]+)\/([^/_]+)(?:_.*)?$/.exec(plain);
 return old?{name:old[1]!,version:old[2]!}:null;
}
const pnpmLock:Parser=(path,text)=>{
 const out=new Collected('npm');let format='';
 // pnpm 11 and later may put its own tools in a document of their own before the project's.
 for(const lock of yamlDocuments(text)){
  const lockVersion=str(own(lock,'lockfileVersion'));
  if(!lockVersion)continue;
  format='pnpm-lock '+lockVersion;
  const packages=record(own(lock,'packages')),snapshotsRaw=own(lock,'snapshots'),snapshots=isRecord(snapshotsRaw)?snapshotsRaw:null,graph=snapshots??packages;
  const importersRaw=own(lock,'importers'),importers=isRecord(importersRaw)?Object.values(importersRaw).map(record):[lock];
  /** The entry a dependency's version names (an alias names the whole key). */
  const keyOf=(name:string,value:unknown):string|null=>{
   const version=typeof value==='string'?value:str(own(record(value),'version'));
   return [name+'@'+version,'/'+name+'@'+version,'/'+name+'/'+version,version,'/'+version].find(key=>Object.hasOwn(graph,key))??null;
  };
  const runtime=new Set<string>(),dev=new Set<string>();
  for(const importer of importers)for(const [group,into] of [['dependencies',runtime],['optionalDependencies',runtime],['devDependencies',dev],['configDependencies',dev],['packageManagerDependencies',dev]] as const)
   for(const [name,value] of Object.entries(record(own(importer,group)))){const key=keyOf(name,value);if(key)into.add(key);}
  const edges=(key:string)=>{
   const entry=record(own(graph,key));
   return ['dependencies','optionalDependencies'].flatMap(group=>Object.entries(record(own(entry,group))).flatMap(([name,value])=>keyOf(name,value)??[]));
  };
  const used=reach(runtime,edges);
  for(const [key,raw] of Object.entries(graph)){
   const entry=record(raw),body=snapshots?record(own(packages,key.replace(/\(.*$/s,''))):entry,resolution=record(own(body,'resolution')),parsed=pnpmKey(key);
   const name=str(own(body,'name'))||(parsed?.name??key),version=str(own(body,'version'))||(parsed?.version??''),spec=parsed?.version??key;
   if(own(resolution,'type')==='git'||own(resolution,'repo')||/^(?:https?:|git[+:])|codeload\.github/.test(spec)){out.skip(name,remote);continue;}
   if(own(resolution,'directory')||own(resolution,'type')==='directory'||/^(?:file|link):/.test(spec)){out.skip(name,local);continue;}
   if(!npmName.test(name)||!semver.test(version)){out.skip(name,unreadable);continue;}
   const flag=str(own(entry,'dev'));
   out.add(name,version,runtime.has(key)||dev.has(key),flag==='true'?true:flag==='false'?false:!used.has(key));
  }
 }
 if(!format)throw new Error('pnpm-lock.yaml 형식이 아닙니다');
 return out.result(path,format);
};

interface YarnEntry {keys:string[];version:string;resolved:string;name:string;deps:[string,string][];local:boolean}
/** yarn 1: `"a@^1", a@^2:` followed by indented `key "value"` lines. */
function yarnClassic(text:string):YarnEntry[]{
 const entries:YarnEntry[]=[];let current:YarnEntry|null=null,inDeps=false,number=0;
 const word=(value:string)=>value.startsWith('"')?JSON.parse(value) as string:value;
 const bad=()=>new Error('yarn.lock '+number+'행을 읽을 수 없습니다');
 for(const line of text.split(/\r?\n/)){
  number++;
  if(!line.trim()||line.startsWith('#'))continue;
  if(!/^\s/.test(line)){
   const keys=(line.slice(0,-1).match(/"(?:[^"\\]|\\.)*"|[^,\s][^,]*/g)??[]).map(item=>word(item.trim()));
   if(!line.endsWith(':')||!keys.length)throw bad();
   current={keys,version:'',resolved:'',name:'',deps:[],local:false};entries.push(current);inDeps=false;continue;
  }
  const match=/^\s+("(?:[^"\\]|\\.)*"|\S+?)(?::$|\s+(.+)$)/.exec(line);
  if(!current||!match)throw bad();
  const key=word(match[1]!),value=match[2]?word(match[2].trim()):null;
  if(/^ {4}\S/.test(line)){if(inDeps&&value!==null)current.deps.push([key,value]);continue;}
  inDeps=value===null&&(key==='dependencies'||key==='optionalDependencies');
  if(key==='version')current.version=value??'';else if(key==='resolved')current.resolved=value??'';
 }
 return entries;
}
function yarnBerry(text:string):YarnEntry[]{
 const [lock={}]=yamlDocuments(text),entries:YarnEntry[]=[];
 for(const [key,raw] of Object.entries(lock)){
  if(key==='__metadata'||!isRecord(raw))continue;
  const resolution=str(own(raw,'resolution')),at=resolution.indexOf('@',1);
  const deps=['dependencies','optionalDependencies'].flatMap(group=>Object.entries(record(own(raw,group))).map(([name,range])=>[name,str(range)] as [string,string]));
  entries.push({keys:key.split(/,\s*/),version:str(own(raw,'version')),resolved:resolution.slice(at+1),name:resolution.slice(0,at),deps,local:/@(?:workspace|portal|link|file):/.test(resolution)});
 }
 return entries;
}
const yarnLock:Parser=(path,text,siblings)=>{
 const berry=/^__metadata:/m.test(text);
 if(!berry&&text.trim()&&!/^# yarn lockfile v1/m.test(text))throw new Error('yarn.lock 형식이 아닙니다');
 const entries=berry?yarnBerry(text):yarnClassic(text),out=new Collected('npm'),byKey=new Map<string,string>();
 entries.forEach((entry,index)=>{for(const key of entry.keys)byKey.set(key,String(index));});
 const find=(name:string,range:string)=>{const id=byKey.get(name+'@'+range)??byKey.get(name+'@npm:'+range);return id?[id]:[];};
 const runtime=new Set<string>(),dev=new Set<string>(),manifests=siblings.manifests(path,'package.json');
 for(const manifest of manifests){
  const deps=npmDeps(json(manifest.text));
  for(const [name,range] of deps.runtime)for(const id of find(name,range))runtime.add(id);
  for(const [name,range] of deps.dev)for(const id of find(name,range))dev.add(id);
 }
 const edges=(id:string)=>entries[Number(id)]!.deps.flatMap(([name,range])=>find(name,range)),used=reach(runtime,edges),known=reach(dev,edges);
 entries.forEach((entry,index)=>{
  const id=String(index),first=entry.keys[0]!,alias=/@npm:((?:@[^/]+\/)?[^@]+)@/.exec(first),name=entry.name||(alias?.[1]??first.slice(0,first.indexOf('@',1)));
  if(entry.local){if(!entry.resolved.startsWith('workspace:'))out.skip(name,local);return;}
  if(entry.resolved.startsWith('file:')||/@(?:file|link):/.test(first)){out.skip(name,local);return;}
  if(/^git(?:\+|:|@)|codeload\.github|\.git(?:#|$)/.test(entry.resolved)||berry&&!/^(?:npm|patch|virtual):/.test(entry.resolved)){out.skip(name,remote);return;}
  if(!npmName.test(name)||!semver.test(entry.version)){out.skip(name,unreadable);return;}
  out.add(name,entry.version,manifests.length?runtime.has(id)||dev.has(id):null,used.has(id)?false:known.has(id)?true:null);
 });
 return out.result(path,berry?'yarn berry':'yarn 1');
};

// ---- Python ----
const tables=(value:TomlValue|undefined):TomlTable[]=>Array.isArray(value)?value.filter(isTable):[];
const tomlTable=(value:TomlValue|undefined):TomlTable=>isTable(value)?value:Object.create(null) as TomlTable;
const list=(value:TomlValue|undefined):TomlValue[]=>Array.isArray(value)?value:[];
/** The package a PEP 508 requirement names. */
const requirementName=(value:unknown)=>pypiName(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(str(value))?.[1]??'');
const pypiVersion=/^[0-9][0-9A-Za-z.!+_-]*$/;
const uvLock:Parser=(path,text)=>{
 const lock=parseToml(text),out=new Collected('PyPI'),packages=tables(lock.package);
 if(!('version' in lock))throw new Error('uv.lock 형식이 아닙니다');
 const id=(item:TomlTable)=>pypiName(str(item.name))+'\0'+str(item.version),byName=new Map<string,string[]>(),byId=new Map<string,TomlTable>();
 for(const item of packages){const name=pypiName(str(item.name));byId.set(id(item),item);byName.set(name,[...byName.get(name)??[],id(item)]);}
 const targets=(value:TomlValue|undefined)=>tables(value).flatMap(item=>{
  const all=byName.get(pypiName(str(item.name)))??[],exact=str(item.version);
  return exact?all.filter(key=>key.endsWith('\0'+exact)):all;
 });
 const isRoot=(item:TomlTable)=>['editable','virtual','directory'].some(key=>key in tomlTable(item.source));
 const optional=(item:TomlTable)=>Object.values(tomlTable(item['optional-dependencies'])).flatMap(targets);
 const runtime=new Set<string>(),dev=new Set<string>();
 for(const item of packages)if(isRoot(item)){
  for(const key of [...targets(item.dependencies),...optional(item)])runtime.add(key);
  for(const group of Object.values(tomlTable(item['dev-dependencies'])))for(const key of targets(group))dev.add(key);
 }
 // A project of the workspace is a root of its own: what it needs was added above.
 const used=reach(runtime,key=>{const item=byId.get(key)!;return isRoot(item)?[]:[...targets(item.dependencies),...optional(item)];});
 for(const item of packages){
  const name=pypiName(str(item.name)),version=str(item.version),source=tomlTable(item.source);
  if(isRoot(item))continue;
  if('git' in source||'url' in source||'path' in source){out.skip(name,remote);continue;}
  if(!name||!pypiVersion.test(version)){out.skip(name||'?',unreadable);continue;}
  out.add(name,version,runtime.has(id(item))||dev.has(id(item)),!used.has(id(item)));
 }
 return out.result(path,'uv.lock');
};
/** Names a pyproject.toml asks for: for running, and only for development. */
export function pyprojectDeps(text:string):{runtime:Set<string>;dev:Set<string>}{
 const project=parseToml(text),runtime=new Set<string>(),dev=new Set<string>(),main=tomlTable(project.project),poetry=tomlTable(tomlTable(project.tool).poetry);
 for(const item of list(main.dependencies))runtime.add(requirementName(item));
 for(const group of Object.values(tomlTable(main['optional-dependencies'])))for(const item of list(group))runtime.add(requirementName(item));
 for(const name of Object.keys(tomlTable(poetry.dependencies)))if(name.toLowerCase()!=='python')runtime.add(pypiName(name));
 for(const name of Object.keys(tomlTable(poetry['dev-dependencies'])))dev.add(pypiName(name));
 for(const [group,value] of Object.entries(tomlTable(poetry.group)))for(const name of Object.keys(tomlTable(tomlTable(value).dependencies)))(group==='main'?runtime:dev).add(pypiName(name));
 for(const group of Object.values(tomlTable(project['dependency-groups'])))for(const item of list(group))if(typeof item==='string')dev.add(requirementName(item));
 runtime.delete('');dev.delete('');
 return {runtime,dev};
}
const poetryLock:Parser=(path,text,siblings)=>{
 const lock=parseToml(text),out=new Collected('PyPI'),packages=tables(lock.package);
 if(!isTable(lock.metadata))throw new Error('poetry.lock 형식이 아닙니다');
 const manifest=siblings.read(beside(path,'pyproject.toml')),asked=manifest?pyprojectDeps(manifest):null,deps=new Map<string,string[]>();
 for(const item of packages){const name=pypiName(str(item.name));deps.set(name,[...deps.get(name)??[],...Object.keys(tomlTable(item.dependencies)).map(pypiName)]);}
 const used=asked?reach(asked.runtime,name=>deps.get(name)??[]):null;
 for(const item of packages){
  const name=pypiName(str(item.name)),version=str(item.version),type=str(tomlTable(item.source).type);
  if(type==='directory'||type==='file'){out.skip(name,local);continue;}
  if(type==='git'||type==='url'){out.skip(name,remote);continue;}
  if(!name||!pypiVersion.test(version)){out.skip(name||'?',unreadable);continue;}
  const groups=Array.isArray(item.groups)?item.groups.map(String):str(item.category)?[str(item.category)]:null;
  out.add(name,version,asked?asked.runtime.has(name)||asked.dev.has(name):null,groups?!groups.includes('main'):used?!used.has(name):null);
 }
 return out.result(path,'poetry.lock');
};
const requirementOptions=/^(?:-r|-c|-i|-f|--(?:requirement|constraint|index-url|extra-index-url|find-links|no-index|no-binary|only-binary|pre|trusted-host|prefer-binary|use-feature|require-hashes))(?:[\s=]|$)/;
const requirements:Parser=(path,text)=>{
 const out=new Collected('PyPI'),dev=/(?:^|[^a-z])(?:dev|tests?|testing|lint|docs?|ci)(?:[^a-z]|$)/i.test(base(path))?true:null;let lines=0;
 for(const raw of text.replace(/^\uFEFF/,'').replace(/\\\r?\n/g,' ').split(/\r?\n/)){
  const line=raw.replace(/(?:^|\s)#.*$/,'').trim();
  if(!line||requirementOptions.test(line))continue;
  lines++;
  if(/^(?:-e|--editable)(?:[\s=]|$)|^(?:\.{0,2}\/|file:)/.test(line)){out.skip(line.slice(0,80),local);continue;}
  const name=requirementName(line),spec=line.split(/;|\s--/)[0]!.replace(/^[A-Za-z0-9._-]+\s*(?:\[[^\]]*\])?/,'').trim();
  if(!name)throw new Error('requirements 줄을 읽을 수 없습니다: '+line.slice(0,60));
  if(spec.startsWith('@')||/^(?:git\+|https?:)/.test(line)){out.skip(name,remote);continue;}
  const pinned=/^\(?===?\s*([^\s,;*)]+)\)?$/.exec(spec)?.[1];
  if(!pinned||!pypiVersion.test(pinned)){out.skip(name,'버전이 고정되지 않음');continue;}
  out.add(name,pinned,null,dev);
 }
 const result=out.result(path,'requirements.txt');
 if(lines&&!result.packages.length)throw new Error('버전을 고정한 패키지(==)가 없습니다');
 return result;
};

// ---- Rust ----
const cargoLock:Parser=(path,text,siblings)=>{
 const lock=parseToml(text),out=new Collected('crates.io'),packages=[...tables(lock.package),...isTable(lock.root)?[lock.root]:[]];
 if(!packages.length&&!('version' in lock))throw new Error('Cargo.lock 형식이 아닙니다');
 const id=(item:TomlTable)=>str(item.name)+' '+str(item.version),byId=new Map(packages.map(item=>[id(item),item] as const)),byName=new Map<string,string[]>();
 for(const item of packages)byName.set(str(item.name),[...byName.get(str(item.name))??[],id(item)]);
 const edges=(key:string)=>list(byId.get(key)!.dependencies).flatMap(value=>{
  const [name='',version]=str(value).split(' ');
  return version?byId.has(name+' '+version)?[name+' '+version]:[]:byName.get(name)??[];
 });
 // Members of the workspace have no source. Cargo.lock does not say which of their dependencies are for development; Cargo.toml does.
 const devOf=new Map<string,Set<string>>(),runOf=new Map<string,Set<string>>();
 for(const manifest of siblings.manifests(path,'Cargo.toml')){
  const cargo=parseToml(manifest.text),name=str(tomlTable(cargo.package).name);
  if(!name)continue;
  const names=(value:TomlValue|undefined)=>Object.entries(tomlTable(value)).map(([key,item])=>str(tomlTable(item).package)||key);
  const parts=[cargo,...Object.values(tomlTable(cargo.target)).map(tomlTable)];
  devOf.set(name,new Set(parts.flatMap(item=>names(item['dev-dependencies']))));
  runOf.set(name,new Set(parts.flatMap(item=>[...names(item.dependencies),...names(item['build-dependencies'])])));
 }
 const direct=new Set<string>(),runtime=new Set<string>(),foreign=(key:string)=>'source' in byId.get(key)!;
 for(const member of packages.filter(item=>!('source' in item)))for(const key of edges(id(member))){
  const name=str(byId.get(key)!.name),owner=str(member.name);
  direct.add(key);if(!devOf.get(owner)?.has(name)||runOf.get(owner)?.has(name))runtime.add(key);
 }
 const used=reach([...runtime].filter(foreign),edges);
 for(const item of packages){
  const source=str(item.source),name=str(item.name),version=str(item.version);
  if(!source)continue;
  if(!source.startsWith('registry+')&&!source.startsWith('sparse+')){out.skip(name,remote);continue;}
  if(!/^[A-Za-z0-9_-]+$/.test(name)||!semver.test(version)){out.skip(name||'?',unreadable);continue;}
  out.add(name,version,direct.has(id(item)),devOf.size?!used.has(id(item)):null);
 }
 return out.result(path,'Cargo.lock');
};

// ---- Go ----
export function compareSemver(a:string,b:string):number{
 const parts=(value:string)=>{const plain=value.replace(/^v/,'').replace(/\+.*$/,''),cut=plain.indexOf('-');return {main:(cut<0?plain:plain.slice(0,cut)).split('.').map(Number),pre:cut<0?'':plain.slice(cut+1)};};
 const x=parts(a),y=parts(b),digits=/^\d+$/;
 for(let index=0;index<Math.max(x.main.length,y.main.length);index++){const gap=(x.main[index]??0)-(y.main[index]??0);if(gap)return Math.sign(gap);}
 if(x.pre===y.pre)return 0;
 if(!x.pre||!y.pre)return x.pre?-1:1;
 const p=x.pre.split('.'),q=y.pre.split('.');
 for(let index=0;index<Math.max(p.length,q.length);index++){
  const left=p[index]??null,right=q[index]??null;
  if(left===right)continue;
  if(left===null)return -1;
  if(right===null)return 1;
  if(digits.test(left)&&digits.test(right))return Math.sign(Number(left)-Number(right));
  if(digits.test(left)!==digits.test(right))return digits.test(left)?-1:1;
  return left<right?-1:1;
 }
 return 0;
}
const goVerbs=['exclude','retract','toolchain','tool','godebug','ignore'];
const goMod:Parser=(path,text,siblings)=>{
 const out=new Collected('Go'),required=new Map<string,{version:string;indirect:boolean}>(),replaced=new Map<string,{name:string;version:string}>();
 let block='',goVersion='',moduleName='',number=0;
 for(const raw of text.split(/\r?\n/)){
  number++;
  const comment=/\/\/(.*)$/.exec(raw)?.[1]?.trim()??'',line=raw.replace(/\/\/.*$/,'').trim(),bad=new Error('go.mod '+number+'행을 읽을 수 없습니다');
  if(!line)continue;
  if(block&&line===')'){block='';continue;}
  const open=/^(\w+)\s*\($/.exec(line);
  if(open){block=open[1]!;continue;}
  const words=line.split(/\s+/).map(value=>value.replace(/^["`]|["`]$/g,'')),verb=block||words.shift()!;
  if(verb==='module')moduleName=words[0]??'';
  else if(verb==='go')goVersion=words[0]??'';
  else if(verb==='require'){
   if(words.length<2)throw bad;
   required.set(words[0]!,{version:words[1]!,indirect:/^indirect\b/.test(comment)});
  }else if(verb==='replace'){
   const arrow=words.indexOf('=>');
   if(arrow<1||!words[arrow+1])throw bad;
   replaced.set(words[0]!+(arrow>1?'@'+words[1]!:''),{name:words[arrow+1]!,version:words[arrow+2]??''});
  }else if(!goVerbs.includes(verb))throw bad;
 }
 if(!moduleName)throw new Error('go.mod에 module이 없습니다');
 const add=(name:string,version:string,direct:boolean)=>{
  const swap=replaced.get(name+'@'+version)??replaced.get(name),used=swap??{name,version};
  if(swap&&!swap.version)out.skip(name,'로컬 폴더로 바꿈');
  else if(!/^v\d+\.\d+\.\d+/.test(used.version))out.skip(used.name,unreadable);
  else out.add(used.name,used.version.slice(1),direct,null);
 };
 for(const [name,item] of required)add(name,item.version,!item.indirect);
 // Before Go 1.17 go.mod does not list what its dependencies need; go.sum has it (the highest version is the one that is built).
 if(!goVersion||compareSemver(goVersion,'1.17')<0){
  const sum=siblings.read(beside(path,'go.sum')),highest=new Map<string,string>();
  for(const line of (sum??'').split(/\r?\n/)){
   const [name,version]=line.trim().split(/\s+/);
   if(name&&version&&!version.endsWith('/go.mod')&&(!highest.has(name)||compareSemver(version,highest.get(name)!)>0))highest.set(name,version);
  }
  for(const [name,version] of highest)if(!required.has(name))add(name,version,false);
  if(sum===null&&required.size)out.skip('간접 의존성','go.sum이 없어 목록을 알 수 없음');
 }
 return out.result(path,'go.mod');
};

const parsers:Record<string,Parser>={'package-lock.json':packageLock,'pnpm-lock.yaml':pnpmLock,'yarn.lock':yarnLock,'uv.lock':uvLock,'poetry.lock':poetryLock,'requirements.txt':requirements,'Cargo.lock':cargoLock,'go.mod':goMod};
/** Reads every lockfile among `files` (the manifests beside them only help to tell direct from transitive). */
export function parseLockfiles(files:readonly LockfileInput[]):ParseOutcome{
 const byPath=new Map(files.map(file=>[file.path,file.text] as const)),locks=files.filter(file=>lockfileKind(file.path)!==null);
 const under=(folder:string,path:string)=>!folder||path.startsWith(folder+'/');
 const siblings:Siblings={
  read:path=>byPath.get(path)??null,
  manifests:(lockfile,name)=>{
   const home=dir(lockfile),nearer=locks.filter(item=>item.path!==lockfile&&base(item.path)===base(lockfile)).map(item=>dir(item.path)).filter(folder=>folder.length>home.length);
   return files.filter(file=>base(file.path)===name&&under(home,file.path)&&!nearer.some(folder=>under(folder,file.path)));
  },
 };
 const out:ParseOutcome={files:[],failed:[]};
 for(const file of locks){
  try{out.files.push(parsers[lockfileKind(file.path)!]!(file.path,file.text,siblings));}
  catch(error){out.failed.push({path:file.path,reason:'읽을 수 없는 파일: '+(error instanceof Error?error.message:String(error)).replace(/\s+/g,' ').slice(0,200)});}
 }
 return out;
}
