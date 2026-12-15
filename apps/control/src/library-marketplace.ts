import {constants} from 'node:fs';
import {publish as publishAutomationEvent} from './automation-events.ts';
import {open,readdir,realpath,stat,lstat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute,posix,resolve} from 'node:path';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {request as httpsRequest} from 'node:https';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {parse as parseYaml} from 'yaml';
import {AppError,type Principal} from '@agent-os/contracts';
import {assertPublicEndpointAddresses} from '@agent-os/contracts/public-network';
import {canonical,sha256} from '@agent-os/contracts/security';
import {
 MarketplaceSourceInput,MarketplaceNetworkConfirmation,MarketplaceItemQuery,MarketplaceInstallInput,LibraryResourceQuery,MARKETPLACE_STALE_DAYS,
 ClaudeMarketplaceManifest,ClaudeMarketplaceEntry,ClaudePluginManifest,ClaudeCommandEntry,CodexMarketplaceManifest,CodexMarketplaceEntry,CodexPluginManifest,PiPackageManifest,NpmSearchResponse,SkillFrontmatter,MarkdownFrontmatter,
 type MarketplaceKind,type CatalogItemKind,type MarketplaceHealth,type MarketplaceSource,type MarketplaceItem,type MarketplaceFacet,type LibraryResourceEntry,
} from '@agent-os/contracts/library-marketplace';
import type {Database} from '@agent-os/db';
import type {AppConfig} from './config.ts';
import type {LibraryService} from './library.ts';

/** Read/fetch budgets. Every bound fails closed as an invalid source instead of truncating silently. */
export const MARKETPLACE_LIMITS={fileBytes:1<<20,totalBytes:16<<20,entries:5000,walkDepth:6,items:1000,skillFiles:64,skillFileBytes:256<<10,skillBytes:1<<20,remoteBytes:2<<20,timeoutMs:10_000,redirects:3};
const STALE_MS=MARKETPLACE_STALE_DAYS*24*60*60*1000;
const AgentName=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SCRIPT_EXTENSIONS=new Set(['.sh','.bash','.zsh','.py','.js','.mjs','.cjs','.ts','.mts','.cts','.rb','.pl','.php','.ps1','.bat','.cmd','.exe']);
// Credential stores, including those beside the agent roots this feature scans (~/.claude, ~/.codex, ~/.pi/agent).
const SECRET_DIRECTORIES=['.ssh','.gnupg','.aws','.azure','.kube','.docker','.config/gcloud','.config/gh','.netrc','.npmrc','.git-credentials','Library/Keychains','.codex/auth.json','.pi/agent/auth.json','.claude/.credentials.json','.claude.json','.openclaw','.hermes'];
/** Bundle files that look like credentials are never copied into immutable (agent-readable) library versions. */
const CREDENTIAL_FILE=/(^|\/)(\.env(\..*)?|auth\.json|[^/]*credentials?[^/]*|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.netrc|\.npmrc|[^/]*\.(pem|key|p12|pfx))$/i;
const SHELL_INJECTION=/!`[^`\n]+`/;
/** Redundant declarations (a manifest path that also falls under a default directory) must not duplicate a component. */
const uniqueItems=(items:ParsedItem[])=>[...new Map(items.map(entry=>[entry.itemKey,entry])).values()];
const SANDBOX_NOTE='Pi 서브에이전트는 격리된 OpenShell 샌드박스에서 주변 플러그인 탐색 없이 실행되므로 AgentOS는 이 항목을 가져오지 않습니다.';
const executableBlocker=(what:string)=>`${what}: 코드를 실행하는 구성 요소라 설치할 수 없습니다. ${SANDBOX_NOTE}`;
const NAME_BLOCKER='이름이 AgentOS 자원 이름 규칙(소문자 kebab-case, 64자 이하)과 달라 가져올 수 없습니다.';

type Plan={kind:'skill'|'prompt'|'agent_template';name:string;content:string;manifest:Record<string,unknown>};
/** One normalized catalog entry. `plan` is the exact immutable library publish input for content-only items. */
export interface ParsedItem {itemKey:string;name:string;kind:CatalogItemKind;plugin:string|null;version:string|null;digest:string;category:string|null;description:string|null;requiredPermissions:string[];installBlocker:string|null;health:'ok'|'invalid'|'unsupported';healthDetail:string|null;plan?:Plan}
export interface ParsedCatalog {marketplaceName:string|null;items:ParsedItem[]}
interface Ctx {source:MarketplaceKind;prefix:string;plugin:string|null;version:string|null;category:string|null;policyBlocker:string|null}
type Entry={name:string;type:'file'|'dir'|'unsafe';link:boolean;mode:number;size:number};

const digestOf=(value:unknown)=>sha256(canonical(value));
const inside=(root:string,path:string)=>path===root||path.startsWith(root==='/'?'/':root+'/');
const clip=(value:string|undefined|null,max=4000)=>{const text=value?.trim();return text?text.slice(0,max):null;};
const fail=(code:string,message:string,status=422)=>new AppError(code,message,status);
const invalid=(message:string)=>fail('marketplace_invalid',message);
const utf8Decoder=new TextDecoder('utf-8',{fatal:true});
function utf8(bytes:Buffer,label:string):string{let text:string;try{text=utf8Decoder.decode(bytes);}catch{throw invalid(label+'은(는) UTF-8 텍스트가 아닙니다');}if(text.includes('\0'))throw invalid(label+'에 NUL 바이트가 있습니다');return text;}
function json(bytes:Buffer,label:string):unknown{const text=utf8(bytes,label);try{return JSON.parse(text);}catch{throw invalid(label+' JSON을 해석할 수 없습니다');}}
type Frontmatter={data:Record<string,unknown>;body:string};
function frontmatter(text:string):Frontmatter|null{
 const match=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);if(!match)return null;
 let data:unknown;try{data=parseYaml(match[1]!);}catch{throw invalid('frontmatter YAML을 해석할 수 없습니다');}
 const parsed=z.record(z.string(),z.unknown()).safeParse(data);
 return {data:parsed.success?parsed.data:{},body:text.slice(match[0].length)};
}
const entryName=(raw:unknown,index:number)=>raw&&typeof raw==='object'&&'name' in raw&&typeof raw.name==='string'?raw.name:'entry-'+index;
const RemoteEntry=z.looseObject({name:z.string(),description:z.string().optional(),category:z.string().optional(),version:z.string().optional()});
const ServerMap=z.record(z.string(),z.unknown());
/** Resolve a manifest component path relative to `base`; `..`, absolute paths and backslashes never resolve. */
export function componentPath(base:string,value:string):string{
 if(!value||value.includes('\0')||value.includes('\\')||posix.isAbsolute(value))throw invalid('허용되지 않는 구성 요소 경로: '+value);
 const cleaned=value==='.'||value==='./'?'':value.replace(/^\.\//,'').replace(/\/+$/,'');
 if(cleaned.split('/').some(part=>part==='..'||(part===''&&cleaned!=='')))throw invalid('경로가 소스 밖을 가리킵니다: '+value);
 return cleaned?posix.join(base,cleaned):base;
}
const paths=(value:string|string[]|undefined)=>value===undefined?[]:Array.isArray(value)?value:[value];
const base=(path:string)=>posix.basename(path)||'.';

/** Read-only, realpath-confined view of an owner-supplied local directory. */
export class LocalTree {
 private entries=0;private bytes=0;
 constructor(readonly root:string,readonly denied:readonly string[]=[]){}
 private async real(path:string):Promise<string|null>{
  const target=resolve(this.root,path||'.');if(!inside(this.root,target))throw fail('unsafe_path','경로가 소스 밖을 가리킵니다: '+path);
  let real:string;try{real=await realpath(target);}catch(error){if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))return null;throw error;}
  if(!inside(this.root,real)||this.denied.some(root=>inside(root,real)))throw fail('unsafe_path','심볼릭 링크 또는 경로가 허용 범위 밖을 가리킵니다: '+path);
  return real;
 }
 async read(path:string,limit=MARKETPLACE_LIMITS.fileBytes):Promise<Buffer|null>{
  const real=await this.real(path);if(!real)return null;
  const file=await open(real,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
   const info=await file.stat();if(!info.isFile())throw invalid(path+'은(는) 일반 파일이 아닙니다');
   if(info.size>limit)throw invalid('파일 크기 상한을 넘었습니다: '+path);
   this.bytes+=info.size;if(this.bytes>MARKETPLACE_LIMITS.totalBytes)throw invalid('소스 전체 읽기 상한을 넘었습니다');
   const content=await file.readFile();if(content.length!==info.size)throw invalid('읽는 동안 파일이 바뀌었습니다: '+path);return content;
  }finally{await file.close();}
 }
 async kind(path:string):Promise<'file'|'dir'|null>{const real=await this.real(path);if(!real)return null;const info=await stat(real);return info.isDirectory()?'dir':info.isFile()?'file':null;}
 async list(path:string):Promise<Entry[]|null>{
  const real=await this.real(path);if(!real||!(await stat(real)).isDirectory())return null;
  const children=await readdir(real,{withFileTypes:true});this.entries+=children.length;if(this.entries>MARKETPLACE_LIMITS.entries)throw invalid('소스 항목 수 상한을 넘었습니다');
  const result:Entry[]=[];
  for(const child of children.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
   const childPath=posix.join(path,child.name);
   try{const target=await this.real(childPath);if(!target)continue;const info=await stat(target);result.push({name:child.name,type:info.isDirectory()?'dir':info.isFile()?'file':'unsafe',link:child.isSymbolicLink(),mode:info.mode,size:info.size});}
   catch(error){if(error instanceof AppError&&error.code==='unsafe_path'){result.push({name:child.name,type:'unsafe',link:true,mode:0,size:0});continue;}throw error;}
  }
  return result;
 }
}

/** Absolute, existing, canonical directory outside AgentOS private state and credential directories. */
export async function canonicalLocalRoot(input:string,agentHome:string):Promise<{root:string;denied:string[]}>{
 if(!isAbsolute(input)||input.includes('\0'))throw fail('invalid_input','로컬 소스는 절대 경로여야 합니다');
 let root:string;try{root=await realpath(input);}catch{throw fail('invalid_input','로컬 경로를 찾을 수 없습니다');}
 if(!(await stat(root)).isDirectory())throw fail('invalid_input','로컬 소스는 디렉터리여야 합니다');
 const denied=await deniedRoots(agentHome);
 if(root==='/'||denied.some(path=>inside(path,root)))throw fail('forbidden','AgentOS 내부 상태나 자격 증명 디렉터리는 마켓플레이스 소스가 될 수 없습니다',403);
 return {root,denied};
}
async function deniedRoots(agentHome:string):Promise<string[]>{
 const user=homedir(),candidates=[resolve(agentHome),...SECRET_DIRECTORIES.map(path=>resolve(user,path))];
 return Promise.all(candidates.map(async path=>{try{return await realpath(path);}catch{return path;}}));
}

// ---------------------------------------------------------------- remote indexes
export interface MarketplaceNetwork {
 resolve(hostname:string):Promise<string[]>;
 /** One HTTPS GET pinned to an already-vetted address. Redirects are returned, never followed. */
 get(url:URL,address:string,signal:AbortSignal):Promise<{status:number;location:string|null;body:Buffer}>;
}
export function validateRemoteUrl(input:string):URL{
 let url:URL;try{url=new URL(input);}catch{throw fail('invalid_input','원격 색인 URL 형식이 올바르지 않습니다');}
 if(url.protocol!=='https:')throw fail('invalid_input','원격 색인은 https URL만 허용합니다');
 if(url.username||url.password)throw fail('invalid_input','원격 색인 URL에 자격 증명을 넣을 수 없습니다');
 if(url.hash||(url.port&&url.port!=='443'))throw fail('invalid_input','원격 색인 URL에는 fragment나 비표준 포트를 쓸 수 없습니다');
 const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
 if(!host||host==='localhost'||/\.(localhost|local|internal|home\.arpa)$/.test(host))throw fail('forbidden_target','로컬 네트워크 이름은 원격 색인이 될 수 없습니다',403);
 return url;
}
type RemoteResponse={status:number;location:string|null;body:Buffer};
function pinnedGet(url:URL,address:string,signal:AbortSignal):Promise<RemoteResponse>{
 const {promise,resolve:settle,reject}=Promise.withResolvers<RemoteResponse>(),family=isIP(address);
 // The connection uses only the vetted address; TLS still verifies the original hostname.
 const pinnedLookup=((_hostname:string,options:{all?:boolean},callback:(error:Error|null,value:string|{address:string;family:number}[],family?:number)=>void)=>options.all?callback(null,[{address,family}]):callback(null,address,family)) as never;
 const request=httpsRequest({hostname:url.hostname.replace(/^\[|\]$/g,''),port:443,path:url.pathname+url.search,method:'GET',agent:false,signal,lookup:pinnedLookup,headers:{accept:'application/json','user-agent':'AgentOS-library-marketplace'}},response=>{
  const status=response.statusCode??0,location=typeof response.headers.location==='string'?response.headers.location:null;
  if(status>=300&&status<400){response.resume();settle({status,location,body:Buffer.alloc(0)});return;}
  const chunks:Buffer[]=[];let size=0;
  response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>MARKETPLACE_LIMITS.remoteBytes){request.destroy(invalid('원격 색인 크기 상한을 넘었습니다'));return;}chunks.push(chunk);});
  response.on('end',()=>settle({status,location,body:Buffer.concat(chunks)}));response.on('error',reject);
 });
 request.on('error',reject);request.end();
 return promise;
}
export const defaultMarketplaceNetwork:MarketplaceNetwork={resolve:async hostname=>(await lookup(hostname,{all:true,verbatim:true})).map(entry=>entry.address),get:pinnedGet};
/** SSRF posture: https only, no credentials, every hop re-resolved and required to be exclusively public, bounded redirects/size/time. */
export async function fetchRemoteIndex(input:string,network:MarketplaceNetwork):Promise<Buffer>{
 let url=validateRemoteUrl(input);const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),MARKETPLACE_LIMITS.timeoutMs);
 try{
  for(let hop=0;;hop++){
   const host=url.hostname.replace(/^\[|\]$/g,'');let addresses:string[];
   try{addresses=isIP(host)?[host]:await network.resolve(host);}catch{throw fail('marketplace_unreachable','원격 색인 이름을 확인할 수 없습니다',502);}
   try{assertPublicEndpointAddresses(addresses);}catch{throw fail('forbidden_target','원격 색인이 공개되지 않은(사설·루프백·링크 로컬) 주소로 해석되어 차단했습니다',403);}
   let response;try{response=await network.get(url,addresses[0]!,controller.signal);}catch(error){if(error instanceof AppError)throw error;throw fail('marketplace_unreachable','원격 색인에 연결할 수 없습니다',502);}
   if([301,302,303,307,308].includes(response.status)){
    if(hop>=MARKETPLACE_LIMITS.redirects||!response.location)throw fail('marketplace_unreachable','원격 색인 리다이렉트가 허용 범위를 넘었습니다',502);
    url=validateRemoteUrl(new URL(response.location,url).href);continue;
   }
   if(response.status!==200)throw fail('marketplace_unreachable','원격 색인이 HTTP '+response.status+'을(를) 반환했습니다',502);
   if(response.body.length>MARKETPLACE_LIMITS.remoteBytes)throw invalid('원격 색인 크기 상한을 넘었습니다');
   return response.body;
  }
 }finally{clearTimeout(timer);}
}

// ---------------------------------------------------------------- catalog parsing
/** A content item keeps its publish plan only when nothing (own blocker or marketplace policy) blocks installation. */
function item(ctx:Ctx,kind:CatalogItemKind,path:string,name:string,fields:Partial<ParsedItem>&{digest:string}):ParsedItem{
 const installBlocker=fields.installBlocker??ctx.policyBlocker??(fields.plan?null:'설치할 수 없는 항목입니다');
 const key=ctx.prefix+kind+':'+(path||'.'),itemKey=key.length<=512?key:key.slice(0,440)+'#'+sha256(key).slice(0,64);
 return {name,kind,plugin:ctx.plugin,version:ctx.version,category:ctx.category,description:null,requiredPermissions:[],health:'ok',healthDetail:null,...fields,itemKey,installBlocker,plan:installBlocker===null?fields.plan:undefined};
}
function brokenItem(ctx:Ctx,kind:CatalogItemKind,path:string,name:string,error:unknown):ParsedItem{
 const detail=error instanceof AppError?error.message:error instanceof z.ZodError?'매니페스트 필드가 올바르지 않습니다':'항목을 읽을 수 없습니다';
 return item(ctx,kind,path,name,{digest:digestOf({kind,path,error:detail}),health:'invalid',healthDetail:detail,installBlocker:detail});
}
async function skillItem(tree:LocalTree,ctx:Ctx,dir:string):Promise<ParsedItem>{
 const fallback=base(dir||tree.root);
 try{
  const raw=await tree.read(posix.join(dir,'SKILL.md'));if(!raw)throw invalid('SKILL.md 파일이 없습니다');
  const content=utf8(raw,'SKILL.md'),matter=frontmatter(content),parsed=SkillFrontmatter.safeParse(matter?.data);
  const files:Record<string,string>={},hashes:Record<string,string>={},scripts:string[]=[],binary:string[]=[],secrets:string[]=[];let total=0,count=0;
  async function walk(path:string,depth:number):Promise<void>{
   const entries=await tree.list(posix.join(dir,path));if(!entries)return;
   for(const entry of entries){
    const child=path?posix.join(path,entry.name):entry.name,full=posix.join(dir,child);
    if(entry.name==='.DS_Store'||entry.name==='.git'||(!path&&entry.name==='SKILL.md'))continue;
    if(entry.type==='unsafe')throw invalid('허용 범위 밖을 가리키는 파일이 있습니다: '+child);
    if(entry.type==='dir'){if(depth>=4)throw invalid('스킬 디렉터리 깊이 상한을 넘었습니다');await walk(child,depth+1);continue;}
    if(++count>MARKETPLACE_LIMITS.skillFiles)throw invalid('스킬 보조 파일 수 상한을 넘었습니다');
    // Credential-like files are never read: only their presence and size enter the digest.
    if(CREDENTIAL_FILE.test(child)){secrets.push(child);hashes[child]='credential-file:'+entry.size;continue;}
    const bytes=await tree.read(full,MARKETPLACE_LIMITS.skillFileBytes);if(!bytes)continue;total+=bytes.length;if(total>MARKETPLACE_LIMITS.skillBytes)throw invalid('스킬 보조 파일 크기 상한을 넘었습니다');
    hashes[child]=sha256(bytes);
    if(child.split('/').includes('scripts')||SCRIPT_EXTENSIONS.has(posix.extname(child).toLowerCase())||(entry.mode&0o111)!==0){scripts.push(child);continue;}
    try{files[child]=utf8(bytes,child);}catch{binary.push(child);}
   }
  }
  await walk('',0);
  const name=parsed.success?parsed.data.name:fallback,description=parsed.success?parsed.data.description:clip(typeof matter?.data.description==='string'?matter.data.description:null);
  // Claude Code expands `!`command`` in skill content before it reaches the model: that is code execution.
  const injected=ctx.source==='claude-code'&&[content,...Object.values(files)].some(text=>SHELL_INJECTION.test(text));
  const blocker=secrets.length?'자격 증명으로 보이는 파일('+secrets.slice(0,3).join(', ')+')이 있어 가져오지 않습니다. 가져온 버전은 에이전트가 읽을 수 있고 삭제할 수 없습니다.':!parsed.success?'SKILL.md frontmatter에 name과 description이 있어야 가져올 수 있습니다.':!AgentName.test(name)||name.length>64?NAME_BLOCKER:description!.length>1024?'스킬 설명이 1024자를 넘어 가져올 수 없습니다.':scripts.length?executableBlocker('스크립트를 포함한 스킬('+scripts.slice(0,3).join(', ')+')'):injected?executableBlocker('셸 실행 구문(!`…`)이 있는 스킬'):binary.length?'텍스트가 아닌 보조 파일('+binary.slice(0,3).join(', ')+')이 있어 가져올 수 없습니다.':Object.keys(files).some(path=>path.length>200)?'보조 파일 경로가 너무 깁니다.':null;
  const plan:Plan|undefined=blocker?undefined:{kind:'skill',name,content,manifest:{description:description!,requiredPermissions:[],files}};
  return item(ctx,'skill',dir,name,{digest:digestOf({kind:'skill',content:sha256(raw),files:hashes}),description:clip(description),installBlocker:blocker,plan});
 }catch(error){return brokenItem(ctx,'skill',dir,fallback,error);}
}
async function skillsUnder(tree:LocalTree,ctx:Ctx,root:string):Promise<ParsedItem[]>{
 if(await tree.kind(posix.join(root,'SKILL.md'))==='file')return [await skillItem(tree,ctx,root)];
 const entries=await tree.list(root);if(!entries)return [];const result:ParsedItem[]=[];
 for(const entry of entries){const path=posix.join(root,entry.name);if(entry.type==='unsafe')result.push(brokenItem(ctx,'skill',path,entry.name,invalid('허용 범위 밖을 가리키는 링크입니다')));else if(entry.type==='dir'&&await tree.kind(posix.join(path,'SKILL.md'))==='file')result.push(await skillItem(tree,ctx,path));}
 return result;
}
function markdownDescription(text:string,matter:Frontmatter|null,fallback:string):string{
 const parsed=MarkdownFrontmatter.safeParse(matter?.data??{}),declared=parsed.success?clip(parsed.data.description):null;
 if(declared)return declared;
 const line=(matter?.body??text).split(/\r?\n/).map(value=>value.replace(/^#+\s*/,'').trim()).find(Boolean);return clip(line,300)??fallback;
}
async function promptItem(tree:LocalTree,ctx:Ctx,path:string,name:string,inline?:{content:string;description?:string}):Promise<ParsedItem>{
 try{
  const raw=inline?Buffer.from(inline.content):await tree.read(path);if(!raw)throw invalid('명령 파일이 없습니다: '+path);
  const content=utf8(raw,path||name),matter=frontmatter(content),description=clip(inline?.description)??markdownDescription(content,matter,name+' 프롬프트');
  // Claude Code command/skill bodies run `!`command`` before the prompt is sent: that is code execution, not content.
  const blocker=!AgentName.test(name)?NAME_BLOCKER:ctx.source==='claude-code'&&/!`[^`\n]+`/.test(content)?executableBlocker('셸 실행 구문(!`…`)이 있는 명령'):null;
  return item(ctx,'prompt',path||'inline:'+name,name,{digest:digestOf({kind:'prompt',content:sha256(raw)}),description,installBlocker:blocker,plan:blocker?undefined:{kind:'prompt',name,content,manifest:{description,requiredPermissions:[]}}});
 }catch(error){return brokenItem(ctx,'prompt',path||'inline:'+name,name,error);}
}
async function markdownFiles(tree:LocalTree,root:string,recursive:boolean,depth=0):Promise<string[]>{
 const kind=await tree.kind(root);if(kind==='file')return root.endsWith('.md')?[root]:[];
 const entries=await tree.list(root);if(!entries)return [];const result:string[]=[];
 for(const entry of entries){const path=posix.join(root,entry.name);if(entry.type==='file'&&entry.name.endsWith('.md'))result.push(path);else if(recursive&&entry.type==='dir'&&depth<3)result.push(...await markdownFiles(tree,path,true,depth+1));}
 return result;
}
async function agentItem(tree:LocalTree,ctx:Ctx,path:string,name:string):Promise<ParsedItem>{
 try{
  const raw=await tree.read(path);if(!raw)throw invalid('에이전트 파일이 없습니다: '+path);
  const text=utf8(raw,path),matter=frontmatter(text),parsed=MarkdownFrontmatter.safeParse(matter?.data??{});
  const finalName=parsed.success&&parsed.data.name?parsed.data.name:name,body=(matter?.body??text).trim(),description=markdownDescription(text,matter,finalName+' 에이전트 정의');
  // Upstream tool/model declarations are Claude-specific and are never translated into AgentOS permissions.
  const blocker=!AgentName.test(finalName)?NAME_BLOCKER:!body?'에이전트 본문(시스템 프롬프트)이 비어 있습니다.':null;
  const manifest={description,requiredPermissions:[],harness:'pi',tools:[],skills:[],prompts:[],permissions:[],delegablePermissions:[],delegateTargets:[]};
  return item(ctx,'agent_template',path,finalName,{digest:digestOf({kind:'agent_template',content:sha256(raw)}),description,installBlocker:blocker,plan:blocker?undefined:{kind:'agent_template',name:finalName,content:body,manifest}});
 }catch(error){return brokenItem(ctx,'agent_template',path,name,error);}
}
async function executable(tree:LocalTree,ctx:Ctx,kind:'tool'|'extension',path:string,name:string,what:string,declared?:unknown):Promise<ParsedItem>{
 try{
  const type=path?await tree.kind(path):null;
  const bytes=type==='file'?await tree.read(path):null,listing=type==='dir'?(await tree.list(path))?.map(entry=>[entry.name,entry.type,entry.size]):null;
  return item(ctx,kind,path||'declared:'+name,name,{digest:digestOf({kind,path,file:bytes?sha256(bytes):null,listing,declared:declared===undefined?null:declared}),installBlocker:executableBlocker(what)});
 }catch(error){return brokenItem(ctx,kind,path||'declared:'+name,name,error);}
}
async function mcpItems(tree:LocalTree,ctx:Ctx,path:string,what='MCP 서버',field='mcpServers'):Promise<ParsedItem[]>{
 try{
  const raw=await tree.read(path);if(!raw)return [];const value=json(raw,path);
  const wrapped=z.looseObject({[field]:ServerMap}).safeParse(value),flat=ServerMap.safeParse(value);
  const servers=wrapped.success?ServerMap.parse(wrapped.data[field]):flat.success?flat.data:{};
  if(!Object.keys(servers).length)return [await executable(tree,ctx,'tool',path,base(path),what)];
  return Object.entries(servers).map(([name,config])=>item(ctx,'tool',path+'#'+name,name,{digest:digestOf({path,name,config}),installBlocker:executableBlocker(what+' '+name)}));
 }catch(error){return [brokenItem(ctx,'tool',path,base(path),error)];}
}
function declaredMcp(ctx:Ctx,value:unknown,what:string):ParsedItem[]{
 if(value&&typeof value==='object'&&!Array.isArray(value))return Object.entries(value).map(([name,config])=>item(ctx,'tool','declared:'+name,name,{digest:digestOf({name,config}),installBlocker:executableBlocker(what+' '+name)}));
 return [item(ctx,'tool','declared:'+what,what,{digest:digestOf({value}),installBlocker:executableBlocker(what)})];
}
function pluginItem(ctx:Ctx,path:string,name:string,description:string|null,components:ParsedItem[],identity:unknown,extraBlocker?:string):ParsedItem{
 const runs=[...new Set(components.filter(component=>component.kind==='tool'||component.kind==='extension').map(component=>component.kind==='tool'?'MCP/도구':'실행 확장'))];
 const blocker=(runs.length?`실행 구성 요소(${runs.join(', ')})가 포함되어 플러그인을 통째로 설치하지 않습니다. 스킬·프롬프트·에이전트 정의는 개별 항목으로 가져올 수 있습니다.`:'플러그인은 구성 요소 단위로 가져옵니다. 스킬·프롬프트·에이전트 정의 항목을 개별 설치하세요.')+(extraBlocker?' '+extraBlocker:'');
 return item({...ctx,policyBlocker:null},'plugin',path,name,{digest:digestOf({identity,components:components.map(component=>[component.itemKey,component.digest])}),description,installBlocker:blocker});
}
async function readManifest<T>(tree:LocalTree,path:string,schema:z.ZodType<T>):Promise<T|null>{const raw=await tree.read(path);return raw?schema.parse(json(raw,path)):null;}

type ClaudeEntry=z.infer<typeof ClaudeMarketplaceEntry>;
/** Claude Code plugin layout and manifest/entry combination rules (plugins-reference "Marketplace entries and the manifest"). */
async function claudePlugin(tree:LocalTree,parent:Ctx,dir:string,entry:ClaudeEntry|null,rootSource=false):Promise<ParsedItem[]>{
 const fallback=entry?.name??base(dir||tree.root);let ctx:Ctx={...parent,prefix:parent.prefix+fallback+'/',plugin:fallback,category:entry?.category??null,version:entry?.version??null};
 try{
  if(await tree.kind(dir)!=='dir')throw invalid('플러그인 경로가 없습니다: '+(dir||'.'));
  const at=(path:string)=>posix.join(dir,path),file=async(path:string)=>await tree.kind(at(path))==='file',folder=async(path:string)=>await tree.kind(at(path))==='dir';
  const manifest=await readManifest(tree,at('.claude-plugin/plugin.json'),ClaudePluginManifest);
  const name=entry?.name??manifest?.name??fallback;
  ctx={...ctx,prefix:parent.prefix+name+'/',plugin:name,version:manifest?.version??entry?.version??null};
  const declares=entry!==null&&(['skills','commands','agents','hooks','outputStyles'] as const).some(key=>entry[key]!==undefined);
  if(manifest&&entry?.strict===false&&declares)throw invalid(`Plugin ${fallback} has conflicting manifests: both plugin.json and marketplace entry specify components`);
  // Without plugin.json the entry is the manifest; with plugin.json (strict) entry components are appended.
  const primary=manifest??entry,extra=manifest&&entry?.strict!==false?entry:null;
  const components:ParsedItem[]=[];
  // Skills: default skills/ plus declared roots. A root-source entry that lists skills loads only those.
  const skillRoots=new Set<string>();if(await folder('skills')&&!(rootSource&&entry?.skills!==undefined))skillRoots.add(at('skills'));
  for(const path of [...paths(primary?.skills),...paths(extra?.skills)])skillRoots.add(componentPath(dir,path));
  if(!skillRoots.size&&await file('SKILL.md'))components.push(await skillItem(tree,ctx,dir));
  for(const root of skillRoots)components.push(...await skillsUnder(tree,ctx,root));
  // Commands: a declaration replaces the default commands/ scan; object maps name a source or inline content.
  for(const spec of [primary?.commands??'./commands',...(extra?.commands!==undefined?[extra.commands]:[])]){
   const map=z.record(z.string(),z.unknown()).safeParse(spec);
   if(map.success&&!Array.isArray(spec))for(const [name,raw] of Object.entries(map.data)){
    const command=ClaudeCommandEntry.safeParse(raw);
    components.push(!command.success?brokenItem(ctx,'prompt','command:'+name,name,command.error):command.data.content!==undefined?await promptItem(tree,ctx,'',name,{content:command.data.content,description:command.data.description}):await promptItem(tree,ctx,componentPath(dir,command.data.source!),name));
   }
   else for(const path of paths(z.union([z.string(),z.array(z.string())]).parse(spec)))for(const markdown of await markdownFiles(tree,componentPath(dir,path),false))components.push(await promptItem(tree,ctx,markdown,base(markdown).replace(/\.md$/,'')));
  }
  // Agents: declared .md files replace the default agents/ scan, whose subfolders are part of the agent name.
  const agentPaths=[...paths(primary?.agents),...paths(extra?.agents)];
  if(agentPaths.length)for(const path of agentPaths){const markdown=componentPath(dir,path);components.push(await agentItem(tree,ctx,markdown,base(markdown).replace(/\.md$/,'')));}
  else for(const markdown of await markdownFiles(tree,at('agents'),true))components.push(await agentItem(tree,ctx,markdown,markdown.slice(at('agents').length+1).replace(/\.md$/,'').replaceAll('/',':')));
  // Executable components are catalogued for review only.
  if(await file('hooks/hooks.json'))components.push(await executable(tree,ctx,'extension',at('hooks/hooks.json'),'hooks','hooks'));
  if(primary?.hooks!==undefined||extra?.hooks!==undefined)components.push(await executable(tree,ctx,'extension','','declared-hooks','선언된 hooks',[primary?.hooks,extra?.hooks]));
  components.push(...await mcpItems(tree,ctx,at('.mcp.json')));
  if(primary?.mcpServers!==undefined)components.push(...declaredMcp(ctx,primary.mcpServers,'MCP 서버'));
  if(await file('.lsp.json')||primary?.lspServers!==undefined)components.push(await executable(tree,ctx,'extension',await file('.lsp.json')?at('.lsp.json'):'','lsp','LSP 서버',primary?.lspServers));
  if(await folder('bin'))components.push(await executable(tree,ctx,'extension',at('bin'),'bin','bin 실행 파일'));
  if(await file('monitors/monitors.json')||manifest?.experimental?.monitors!==undefined)components.push(await executable(tree,ctx,'extension',await file('monitors/monitors.json')?at('monitors/monitors.json'):'','monitors','모니터',manifest?.experimental?.monitors));
  if(await folder('workflows')||manifest?.workflows!==undefined)components.push(await executable(tree,ctx,'extension',await folder('workflows')?at('workflows'):'','workflows','워크플로 스크립트',manifest?.workflows));
  const unique=uniqueItems(components);
  return [pluginItem(ctx,dir,name,clip(entry?.description)??clip(manifest?.description),unique,{entry,manifest}),...unique];
 }catch(error){return [brokenItem(ctx,'plugin',dir,fallback,error)];}
}
const remoteSourceBlocker=(type:string)=>`원격 플러그인 소스(${type})는 AgentOS가 가져오지 않습니다. 플러그인을 로컬에 받은 경로를 소스로 추가하세요.`;
async function claudeMarketplace(tree:LocalTree,ctx:Ctx,root:string):Promise<{name:string;items:ParsedItem[]}>{
 const manifest=await readManifest(tree,posix.join(root,'.claude-plugin/marketplace.json'),ClaudeMarketplaceManifest);if(!manifest)throw invalid('marketplace.json이 없습니다');
 const items:ParsedItem[]=[];
 for(const [index,raw] of manifest.plugins.entries()){
  const entry=ClaudeMarketplaceEntry.safeParse(raw);
  if(!entry.success){items.push(brokenItem(ctx,'plugin','entry:'+index,entryName(raw,index),entry.error));continue;}
  const source=entry.data.source,entryCtx={...ctx,plugin:entry.data.name,category:entry.data.category??null,version:entry.data.version??null};
  if(typeof source!=='string'){items.push(item(entryCtx,'plugin','remote:'+entry.data.name,entry.data.name,{digest:digestOf(entry.data),description:clip(entry.data.description),health:'unsupported',healthDetail:'원격 플러그인 소스('+source.source+')',installBlocker:remoteSourceBlocker(source.source)}));continue;}
  try{
   // Relative sources start with ./ (or are "."); a bare name resolves under metadata.pluginRoot.
   const pluginRoot=manifest.metadata?.pluginRoot;let dir:string;
   if(source==='.'||source.startsWith('./'))dir=componentPath(root,source);
   else if(pluginRoot&&!source.includes('/'))dir=componentPath(componentPath(root,pluginRoot),source);
   else throw invalid('상대 경로 소스는 ./로 시작해야 합니다: '+source);
   items.push(...await claudePlugin(tree,ctx,dir,entry.data,dir===root));
  }catch(error){items.push(brokenItem(entryCtx,'plugin',source,entry.data.name,error));}
 }
 return {name:manifest.name,items};
}
/** Codex plugin: portable root plugin.json (+ extensions["com.openai"]) or the .codex-plugin/plugin.json compatibility overlay. */
async function codexPlugin(tree:LocalTree,parent:Ctx,dir:string,entry:z.infer<typeof CodexMarketplaceEntry>|null):Promise<ParsedItem[]>{
 const fallback=entry?.name??base(dir||tree.root),policy=entry?.policy?.installation==='NOT_AVAILABLE'?'marketplace 설치 정책이 NOT_AVAILABLE이라 가져오지 않습니다.':null;
 let ctx:Ctx={...parent,prefix:parent.prefix+fallback+'/',plugin:fallback,category:entry?.category??null,version:null,policyBlocker:policy};
 try{
  if(await tree.kind(dir)!=='dir')throw invalid('플러그인 경로가 없습니다: '+(dir||'.'));
  const at=(path:string)=>posix.join(dir,path),file=async(path:string)=>await tree.kind(at(path))==='file';
  const portable=await readManifest(tree,at('plugin.json'),CodexPluginManifest),overlay=await readManifest(tree,at('.codex-plugin/plugin.json'),CodexPluginManifest);
  // An inline extensions["com.openai"] object replaces the overlay entirely; the two are not merged.
  const manifest=portable??overlay,openai=portable?.extensions?.['com.openai']??overlay;
  const name=entry?.name??manifest?.name??fallback;
  ctx={...ctx,prefix:parent.prefix+name+'/',plugin:name,version:manifest?.version??null,category:entry?.category??openai?.interface?.category??null};
  const components:ParsedItem[]=[],skillRoots=new Set<string>();
  if(await tree.kind(at('skills'))==='dir')skillRoots.add(at('skills'));
  for(const path of paths(overlay?.skills))skillRoots.add(componentPath(dir,path));
  for(const root of skillRoots)components.push(...await skillsUnder(tree,ctx,root));
  for(const name of ['mcp.json','.mcp.json'])components.push(...await mcpItems(tree,ctx,at(name)));
  if(overlay?.mcpServers!==undefined)components.push(...declaredMcp(ctx,overlay.mcpServers,'MCP 서버'));
  const hooks=openai?.hooks;
  if(typeof hooks==='string')components.push(await executable(tree,ctx,'extension',componentPath(dir,hooks),'hooks','hooks'));
  else if(hooks!==undefined)components.push(await executable(tree,ctx,'extension','','declared-hooks','선언된 hooks',hooks));
  else if(await file('hooks/hooks.json'))components.push(await executable(tree,ctx,'extension',at('hooks/hooks.json'),'hooks','hooks'));
  const apps=typeof openai?.apps==='string'?componentPath(dir,openai.apps):await file('.app.json')?at('.app.json'):null;
  if(apps)components.push(...await mcpItems(tree,ctx,apps,'Codex 앱(MCP 연결)','apps'));
  const unique=uniqueItems(components);
  return [pluginItem(ctx,dir,name,clip(manifest?.description)??clip(openai?.interface?.shortDescription),unique,{entry,portable,overlay},policy??undefined),...unique];
 }catch(error){return [brokenItem(ctx,'plugin',dir,fallback,error)];}
}
async function codexMarketplace(tree:LocalTree,ctx:Ctx,root:string):Promise<{name:string;items:ParsedItem[]}>{
 const manifest=await readManifest(tree,posix.join(root,'.agents/plugins/marketplace.json'),CodexMarketplaceManifest);if(!manifest)throw invalid('marketplace.json이 없습니다');
 const items:ParsedItem[]=[];
 for(const [index,raw] of manifest.plugins.entries()){
  const entry=CodexMarketplaceEntry.safeParse(raw);
  if(!entry.success){items.push(brokenItem(ctx,'plugin','entry:'+index,entryName(raw,index),entry.error));continue;}
  const source=entry.data.source,entryCtx={...ctx,plugin:entry.data.name,category:entry.data.category??null};
  if(typeof source!=='string'&&source.source!=='local'){items.push(item(entryCtx,'plugin','remote:'+entry.data.name,entry.data.name,{digest:digestOf(entry.data),health:'unsupported',healthDetail:'원격 플러그인 소스('+source.source+')',installBlocker:remoteSourceBlocker(source.source)}));continue;}
  const local=typeof source==='string'?source:source.path??'';
  try{if(!local.startsWith('./'))throw invalid('source.path는 ./로 시작해야 합니다: '+local);items.push(...await codexPlugin(tree,ctx,componentPath(root,local),entry.data));}
  catch(error){items.push(brokenItem(entryCtx,'plugin',local,entry.data.name,error));}
 }
 return {name:manifest.name,items};
}
function globRegex(pattern:string):RegExp{
 let source='';for(let index=0;index<pattern.length;index++){const char=pattern[index]!;
  if(char==='*'&&pattern[index+1]==='*'){index++;if(pattern[index+1]==='/'){index++;source+='(?:.*/)?';}else source+='.*';}
  else if(char==='*')source+='[^/]*';else if(char==='?')source+='[^/]';else source+=char.replace(/[.+^${}()|[\]\\]/g,'\\$&');}
 return new RegExp('^'+source+'$');
}
/** Pi manifest arrays accept globs and `!` exclusions; traversal skips dot-prefixed entries and symlinks as Pi does. */
async function expand(tree:LocalTree,root:string,patterns:string[]):Promise<string[]>{
 const excludes=patterns.filter(value=>value.startsWith('!')).map(value=>globRegex(componentPath('',value.slice(1)))),found=new Set<string>();
 for(const pattern of patterns.filter(value=>!value.startsWith('!'))){
  const clean=componentPath('',pattern);
  if(!/[*?]/.test(clean)){if(await tree.kind(posix.join(root,clean)))found.add(clean);continue;}
  const fixed=clean.split('/').filter((_part,index,parts)=>!parts.slice(0,index+1).some(part=>/[*?]/.test(part))).join('/'),regex=globRegex(clean);
  async function walk(path:string,depth:number):Promise<void>{
   const entries=await tree.list(posix.join(root,path));if(!entries)return;
   for(const entry of entries){if(entry.name.startsWith('.')||entry.link||entry.type==='unsafe')continue;const child=path?posix.join(path,entry.name):entry.name;if(regex.test(child))found.add(child);if(entry.type==='dir'&&depth<MARKETPLACE_LIMITS.walkDepth)await walk(child,depth+1);}
  }
  await walk(fixed,0);
 }
 return [...found].filter(path=>!excludes.some(regex=>regex.test(path))).sort();
}
async function piPackage(tree:LocalTree,parent:Ctx,dir:string):Promise<ParsedItem[]>{
 let ctx:Ctx={...parent,prefix:parent.prefix,plugin:base(dir)};
 try{
  const manifest=await readManifest(tree,posix.join(dir,'package.json'),PiPackageManifest);if(!manifest)throw invalid('package.json이 없습니다');
  ctx={...ctx,prefix:parent.prefix+manifest.name+'/',plugin:manifest.name,version:manifest.version??null};
  const pi=manifest.pi,components:ParsedItem[]=[];
  const extensions=pi?.extensions?await expand(tree,dir,pi.extensions):((await tree.list(posix.join(dir,'extensions')))??[]).filter(entry=>entry.type==='file'?/\.(ts|js|mjs|cjs)$/.test(entry.name):entry.type==='dir').map(entry=>'extensions/'+entry.name);
  for(const path of extensions)components.push(await executable(tree,ctx,'extension',posix.join(dir,path),base(path).replace(/\.(ts|js|mjs|cjs)$/,''),'Pi 확장(TypeScript/JavaScript)'));
  const skillRoots=pi?.skills?await expand(tree,dir,pi.skills):await tree.kind(posix.join(dir,'skills'))==='dir'?['skills']:[];
  for(const path of skillRoots){const full=posix.join(dir,path);components.push(...await skillsUnder(tree,ctx,base(full)==='SKILL.md'?posix.dirname(full):full));}
  const prompts=pi?.prompts?(await expand(tree,dir,pi.prompts)).filter(path=>path.endsWith('.md')):(await markdownFiles(tree,posix.join(dir,'prompts'),false)).map(path=>dir?path.slice(dir.length+1):path);
  for(const path of prompts)components.push(await promptItem(tree,ctx,posix.join(dir,path),base(path).replace(/\.md$/,'')));
  const themes=pi?.themes?(await expand(tree,dir,pi.themes)).length:((await tree.list(posix.join(dir,'themes')))??[]).filter(entry=>entry.name.endsWith('.json')).length;
  const unique=uniqueItems(components);
  return [pluginItem(ctx,dir,manifest.name,clip(manifest.description),unique,{manifest},themes?`테마 ${themes}개는 AgentOS에 대응 기능이 없어 표시만 합니다.`:undefined),...unique];
 }catch(error){return [brokenItem(ctx,'plugin',dir,ctx.plugin??base(dir),error)];}
}
// A child whose package.json is unreadable is still reported (as a broken package) rather than silently skipped.
async function isPiPackage(tree:LocalTree,dir:string):Promise<boolean>{
 const raw=await tree.read(posix.join(dir,'package.json'));if(!raw)return false;
 let value:unknown;try{value=json(raw,'package.json');}catch{return true;}
 const parsed=PiPackageManifest.safeParse(value);return !parsed.success||parsed.data.pi!==undefined||(parsed.data.keywords??[]).includes('pi-package');
}

/** Parse an owner-supplied local directory for one marketplace kind. */
export async function parseLocalCatalog(kind:MarketplaceKind,tree:LocalTree):Promise<ParsedCatalog>{
 const ctx:Ctx={source:kind,prefix:'',plugin:null,version:null,category:null,policyBlocker:null};
 const has=async(path:string,type:'file'|'dir'='file')=>await tree.kind(path)===type;
 let result:ParsedCatalog;
 if(kind==='claude-code'){
  if(await has('.claude-plugin/marketplace.json')){const parsed=await claudeMarketplace(tree,ctx,'');result={marketplaceName:parsed.name,items:parsed.items};}
  else if(await has('.claude-plugin/plugin.json')||await has('skills','dir')||await has('commands','dir')||await has('agents','dir'))result={marketplaceName:null,items:await claudePlugin(tree,ctx,'',null)};
  else{
   // A directory of marketplace checkouts such as ~/.claude/plugins/marketplaces.
   const items:ParsedItem[]=[];for(const entry of (await tree.list(''))??[])if(entry.type==='dir'&&await has(posix.join(entry.name,'.claude-plugin/marketplace.json')))items.push(...(await claudeMarketplace(tree,{...ctx,prefix:entry.name+'/'},entry.name)).items);
   if(!items.length)throw fail('marketplace_unsupported','.claude-plugin/marketplace.json, 플러그인 또는 마켓플레이스 체크아웃 디렉터리를 찾지 못했습니다');
   result={marketplaceName:null,items};
  }
 }else if(kind==='codex'){
  if(await has('.agents/plugins/marketplace.json')){const parsed=await codexMarketplace(tree,ctx,'');result={marketplaceName:parsed.name,items:parsed.items};}
  else if(await has('.claude-plugin/marketplace.json')){const parsed=await claudeMarketplace(tree,ctx,'');result={marketplaceName:parsed.name,items:parsed.items};}
  else if(await has('plugin.json')||await has('.codex-plugin/plugin.json'))result={marketplaceName:null,items:await codexPlugin(tree,ctx,'',null)};
  else{const items=await skillsUnder(tree,ctx,'');if(!items.length)throw fail('marketplace_unsupported','Codex marketplace.json, 플러그인 또는 스킬 디렉터리(<이름>/SKILL.md)를 찾지 못했습니다');result={marketplaceName:null,items};}
 }else{
  if(await has('package.json'))result={marketplaceName:null,items:await piPackage(tree,ctx,'')};
  else{
   const items:ParsedItem[]=[];
   for(const entry of (await tree.list(''))??[]){
    if(entry.type!=='dir')continue;
    const children=entry.name.startsWith('@')?((await tree.list(entry.name))??[]).filter(child=>child.type==='dir').map(child=>posix.join(entry.name,child.name)):[entry.name];
    for(const dir of children)if(await isPiPackage(tree,dir))items.push(...await piPackage(tree,ctx,dir));
   }
   if(!items.length)throw fail('marketplace_unsupported','Pi 패키지(package.json의 pi 매니페스트 또는 pi-package 키워드)를 찾지 못했습니다');
   result={marketplaceName:null,items};
  }
 }
 return bounded(result);
}
/** Parse a fetched remote index. Remote entries are browse-only: their files are never fetched or installed. */
export function parseRemoteCatalog(kind:MarketplaceKind,body:Buffer):ParsedCatalog{
 const ctx:Ctx={source:kind,prefix:'',plugin:null,version:null,category:null,policyBlocker:null},value=json(body,'원격 색인'),items:ParsedItem[]=[];
 const blocker='원격 색인은 목록만 제공합니다. 파일을 읽을 수 없으므로 로컬에 받은 경로를 소스로 추가해야 구성 요소를 가져올 수 있습니다.';
 if(kind==='pi'){
  const index=NpmSearchResponse.parse(value);
  for(const {package:pkg} of index.objects){if(!(pkg.keywords??[]).includes('pi-package'))continue;items.push(item({...ctx,plugin:pkg.name,version:pkg.version??null},'plugin','npm:'+pkg.name,pkg.name,{digest:digestOf(pkg),description:clip(pkg.description),installBlocker:blocker}));}
  return bounded({marketplaceName:null,items});
 }
 const manifest=kind==='claude-code'?ClaudeMarketplaceManifest.parse(value):CodexMarketplaceManifest.parse(value),Entry=kind==='claude-code'?ClaudeMarketplaceEntry:CodexMarketplaceEntry;
 for(const [index,raw] of manifest.plugins.entries()){
  const entry=Entry.safeParse(raw);if(!entry.success){items.push(brokenItem(ctx,'plugin','entry:'+index,entryName(raw,index),entry.error));continue;}
  const data=RemoteEntry.parse(raw);
  items.push(item({...ctx,plugin:data.name,category:data.category??null,version:data.version??null},'plugin','remote:'+data.name,data.name,{digest:digestOf(data),description:clip(data.description),installBlocker:blocker}));
 }
 return bounded({marketplaceName:manifest.name,items});
}
function bounded(result:ParsedCatalog):ParsedCatalog{
 if(result.items.length>MARKETPLACE_LIMITS.items)throw invalid('카탈로그 항목 수 상한('+MARKETPLACE_LIMITS.items+')을 넘었습니다');
 const seen=new Set<string>();for(const entry of result.items){if(seen.has(entry.itemKey))throw invalid('중복된 카탈로그 항목: '+entry.itemKey);seen.add(entry.itemKey);}
 return result;
}
export const catalogDigest=(items:readonly Pick<ParsedItem,'itemKey'|'digest'>[])=>digestOf(items.map(entry=>[entry.itemKey,entry.digest]).sort((a,b)=>a[0]!<b[0]!?-1:1));
function classify(error:unknown):{health:MarketplaceHealth;detail:string}{
 const code=error instanceof AppError?error.code:error instanceof Error&&'code' in error?String(error.code):undefined;
 const detail=error instanceof AppError?error.message:error instanceof z.ZodError?'매니페스트 필드가 스키마와 맞지 않습니다':'소스를 읽을 수 없습니다';
 if(code==='marketplace_unsupported')return {health:'unsupported',detail};
 if(code==='marketplace_invalid'||code==='unsafe_path'||error instanceof z.ZodError)return {health:'invalid',detail};
 return {health:'unreachable',detail:code==='ENOENT'?'로컬 경로가 더 이상 없습니다':detail};
}

// ---------------------------------------------------------------- service
interface SourceRow {id:string;kind:MarketplaceKind;label:string;local_path:string|null;remote_url:string|null;marketplace_name:string|null;health:MarketplaceHealth;health_detail:string|null;catalog_digest:string|null;last_synced_at:Date|null;last_checked_at:Date|null;created_at:Date;item_count:number|null;installed_count:number}
const iso=(value:Date|string|null)=>value===null?null:new Date(value).toISOString();
function facets<T>(rows:readonly T[],pick:(row:T)=>string|null,label:(value:string|null,row:T)=>string):MarketplaceFacet[]{
 const map=new Map<string|null,MarketplaceFacet>();for(const row of rows){const value=pick(row),entry=map.get(value)??{value,label:label(value,row),count:0};entry.count++;map.set(value,entry);}
 return [...map.values()].sort((a,b)=>a.value===null?1:b.value===null?-1:a.label.localeCompare(b.label,'ko'));
}
const KIND_LABELS:Record<string,string>={skill:'스킬',prompt:'프롬프트',tool:'도구',agent_template:'에이전트 템플릿',extension:'확장',plugin:'플러그인'};
const matches=(query:string|undefined,...fields:(string|null)[])=>!query?.trim()||fields.some(field=>field?.toLocaleLowerCase('ko').includes(query.trim().toLocaleLowerCase('ko')));

export class LibraryMarketplaceService {
 constructor(readonly db:Database,readonly config:Pick<AppConfig,'home'>,readonly library:Pick<LibraryService,'publish'>,readonly network:MarketplaceNetwork=defaultMarketplaceNetwork,readonly now:()=>Date=()=>new Date()){}
 private owner(principal:Principal):void{if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Library marketplace management requires the owner',403);}
 private async sources(id?:string):Promise<SourceRow[]>{
  const sql=this.db.sql;
  return sql<SourceRow[]>`SELECT s.*,(SELECT CASE WHEN s.last_synced_at IS NULL THEN NULL ELSE count(*)::int END FROM library_marketplace_items WHERE source_id=s.id) AS item_count,(SELECT count(*)::int FROM library_marketplace_installs WHERE source_id=s.id AND state='installed') AS installed_count FROM library_marketplace_sources s ${id===undefined?sql``:sql`WHERE s.id=${z.uuid().parse(id)}`} ORDER BY s.kind,s.label,s.id`;
 }
 private async row(id:string):Promise<SourceRow>{const [row]=await this.sources(id);if(!row)throw new AppError('not_found','Marketplace source not found',404);return row;}
 private view(row:SourceRow):MarketplaceSource{
  return {id:row.id,kind:row.kind,label:row.label,location:row.local_path?{type:'local',path:row.local_path}:{type:'remote',url:row.remote_url!},marketplaceName:row.marketplace_name,health:row.health,healthDetail:row.health_detail,lastSyncedAt:iso(row.last_synced_at),lastCheckedAt:iso(row.last_checked_at),catalogDigest:row.catalog_digest,itemCount:row.item_count,installedCount:row.installed_count,createdAt:iso(row.created_at)!};
 }
 async listSources(principal:Principal){this.owner(principal);return {items:(await this.sources()).map(row=>this.view(row))};}
 async addSource(principal:Principal,input:unknown){
  this.owner(principal);const value=MarketplaceSourceInput.parse(input),id=randomUUID();
  let localPath:string|null=null,remoteUrl:string|null=null;
  if(value.location.type==='local')localPath=(await canonicalLocalRoot(value.location.path,this.config.home)).root;
  else remoteUrl=validateRemoteUrl(value.location.url).href;
  const label=value.label??(localPath?posix.basename(localPath)||localPath:new URL(remoteUrl!).host+new URL(remoteUrl!).pathname).slice(0,100);
  try{await this.db.sql`INSERT INTO library_marketplace_sources(id,kind,label,local_path,remote_url,created_by) VALUES(${id},${value.kind},${label},${localPath},${remoteUrl},${principal.id})`;}
  catch(error){if(error instanceof Error&&'code' in error&&error.code==='23505')throw new AppError('conflict','같은 위치의 마켓플레이스 소스가 이미 있습니다',409);throw error;}
  return {source:this.view(await this.row(id))};
 }
 async removeSource(principal:Principal,id:string){
  this.owner(principal);const sourceId=z.uuid().parse(id);
  // Imported immutable resources and their provenance remain; management is explicitly detached so
  // re-adding the same location can reinstall them through the provenance match.
  const row=await this.db.tx(async sql=>{await sql`UPDATE library_marketplace_installs SET state='detached',updated_by=${principal.id},updated_at=now() WHERE source_id=${sourceId}`;const [deleted]=await sql`DELETE FROM library_marketplace_sources WHERE id=${sourceId} RETURNING id`;if(!deleted)throw new AppError('not_found','Marketplace source not found',404);return deleted;});
  return {id:row.id,removed:true};
 }
 private async parse(row:SourceRow):Promise<ParsedCatalog>{
  if(row.remote_url)return parseRemoteCatalog(row.kind,await fetchRemoteIndex(row.remote_url,this.network));
  const root=row.local_path!;let current:string;
  try{current=await realpath(root);}catch{throw fail('marketplace_unreachable','로컬 경로가 더 이상 없습니다',502);}
  if(current!==root||!(await lstat(root)).isDirectory())throw fail('marketplace_unreachable','로컬 경로가 다른 위치로 바뀌었거나 디렉터리가 아닙니다. 소스를 다시 추가하세요.',502);
  return parseLocalCatalog(row.kind,new LocalTree(root,await deniedRoots(this.config.home)));
 }
 private confirm(row:SourceRow,input:unknown):void{if(row.remote_url&&!MarketplaceNetworkConfirmation.parse(input??{}).confirmRemote)throw new AppError('confirmation_required','원격 색인에 접속하려면 owner 확인이 필요합니다',428);}
 async sync(principal:Principal,id:string,input:unknown={}){
  this.owner(principal);const row=await this.row(id);this.confirm(row,input);const now=this.now();
  let parsed:ParsedCatalog;
  try{parsed=await this.parse(row);}
  catch(error){const {health,detail}=classify(error);await this.db.sql`UPDATE library_marketplace_sources SET health=${health},health_detail=${detail},last_checked_at=${now} WHERE id=${row.id}`;return {source:this.view(await this.row(row.id)),synced:false};}
  const digest=catalogDigest(parsed.items),broken=parsed.items.filter(entry=>entry.health!=='ok').length;
  await this.db.tx(async sql=>{
   const [locked]=await sql`SELECT id FROM library_marketplace_sources WHERE id=${row.id} FOR UPDATE`;if(!locked)throw new AppError('not_found','Marketplace source not found',404);
   await sql`DELETE FROM library_marketplace_items WHERE source_id=${row.id}`;
   for(const entry of parsed.items)await sql`INSERT INTO library_marketplace_items(source_id,item_key,name,kind,plugin,version,digest,category,description,required_permissions,installable,install_blocker,health,health_detail,last_checked_at,synced_at) VALUES(${row.id},${entry.itemKey},${entry.name},${entry.kind},${entry.plugin},${entry.version},${entry.digest},${entry.category},${entry.description},${entry.requiredPermissions},${entry.installBlocker===null},${entry.installBlocker},${entry.health},${entry.healthDetail},${now},${now})`;
   await sql`UPDATE library_marketplace_sources SET marketplace_name=${parsed.marketplaceName},health='ok',health_detail=${broken?`항목 ${broken}개는 읽지 못했거나 지원하지 않는 형식입니다`:null},catalog_digest=${digest},last_synced_at=${now},last_checked_at=${now} WHERE id=${row.id}`;
  });
  return {source:this.view(await this.row(row.id)),synced:true};
 }
 /** Re-read the source and compare against the last synced snapshot without changing the catalog. */
 async check(principal:Principal,id:string,input:unknown={}){
  this.owner(principal);const row=await this.row(id);this.confirm(row,input);const now=this.now();
  const stored=await this.db.sql<{item_key:string;digest:string}[]>`SELECT item_key,digest FROM library_marketplace_items WHERE source_id=${row.id}`;
  let parsed:ParsedCatalog;
  try{parsed=await this.parse(row);}
  catch(error){
   const {health,detail}=classify(error);
   await this.db.tx(async sql=>{await sql`UPDATE library_marketplace_sources SET health=${health},health_detail=${detail},last_checked_at=${now} WHERE id=${row.id}`;await sql`UPDATE library_marketplace_items SET health=${health},health_detail=${detail},last_checked_at=${now} WHERE source_id=${row.id}`;});
   return {source:this.view(await this.row(row.id))};
  }
  const fresh=new Map(parsed.items.map(entry=>[entry.itemKey,entry])),stale=row.last_synced_at!==null&&now.getTime()-new Date(row.last_synced_at).getTime()>STALE_MS;
  const staleDetail=`마지막 동기화 후 ${MARKETPLACE_STALE_DAYS}일이 지났습니다`;let changed=0,removed=0;
  await this.db.tx(async sql=>{
   for(const entry of stored){
    const next=fresh.get(entry.item_key);let health:MarketplaceHealth='ok',detail:string|null=null;
    if(!next){removed++;health='invalid';detail='상류 카탈로그에서 사라졌거나 파일이 없습니다';}
    else if(next.digest!==entry.digest){changed++;health='digest_changed';detail='마지막 동기화 이후 내용이 바뀌었습니다';}
    else if(next.health!=='ok'){health=next.health;detail=next.healthDetail;}
    else if(stale){health='stale';detail=staleDetail;}
    await sql`UPDATE library_marketplace_items SET health=${health},health_detail=${detail},last_checked_at=${now} WHERE source_id=${row.id} AND item_key=${entry.item_key}`;
   }
   const known=new Set(stored.map(entry=>entry.item_key)),added=parsed.items.filter(entry=>!known.has(entry.itemKey)).length;
   let health:MarketplaceHealth='ok',detail:string|null=null;
   if(row.last_synced_at===null){health='stale';detail=`아직 동기화하지 않았습니다 (발견 ${parsed.items.length}개)`;}
   else if(catalogDigest(parsed.items)!==row.catalog_digest){health='digest_changed';detail=`변경 ${changed}개 · 추가 ${added}개 · 제거 ${removed}개 — 다시 동기화해 검토하세요`;}
   else if(stale){health='stale';detail=staleDetail;}
   await sql`UPDATE library_marketplace_sources SET health=${health},health_detail=${detail},last_checked_at=${now} WHERE id=${row.id}`;
  });
  return {source:this.view(await this.row(row.id))};
 }
 async items(principal:Principal,input:unknown={}){
  this.owner(principal);const query=MarketplaceItemQuery.parse(input);
  const rows=await this.db.sql`SELECT i.*,s.kind AS source_kind,s.label AS source_label,inst.resource_id,inst.state AS install_state,pv.content_hash,pv.upstream_digest,pv.upstream_version FROM library_marketplace_items i JOIN library_marketplace_sources s ON s.id=i.source_id LEFT JOIN library_marketplace_installs inst ON inst.source_id=i.source_id AND inst.item_key=i.item_key LEFT JOIN LATERAL (SELECT content_hash,upstream_digest,upstream_version FROM library_marketplace_provenance WHERE resource_id=inst.resource_id ORDER BY installed_at DESC LIMIT 1) pv ON true ORDER BY s.kind,s.label,i.plugin NULLS FIRST,i.kind,i.name,i.item_key`;
  const all:MarketplaceItem[]=rows.map(row=>({sourceId:row.source_id,sourceKind:row.source_kind,sourceLabel:row.source_label,itemKey:row.item_key,name:row.name,kind:row.kind,plugin:row.plugin,version:row.version,digest:row.digest,category:row.category,description:row.description,requiredPermissions:row.required_permissions,installable:row.installable,installBlocker:row.install_blocker,health:row.health,healthDetail:row.health_detail,lastCheckedAt:iso(row.last_checked_at),syncedAt:iso(row.synced_at)!,installed:row.resource_id&&row.content_hash?{resourceId:row.resource_id,contentHash:row.content_hash,upstreamDigest:row.upstream_digest,installedVersion:row.upstream_version,state:row.install_state}:null}));
  const searched=all.filter(entry=>matches(query.q,entry.name,entry.description,entry.plugin,entry.category));
  const bySource=(entry:MarketplaceItem)=>!query.source||entry.sourceId===query.source,byKind=(entry:MarketplaceItem)=>!query.kind||entry.kind===query.kind,byCategory=(entry:MarketplaceItem)=>query.category===undefined||(entry.category??'')===query.category;
  const selected=searched.filter(entry=>bySource(entry)&&byKind(entry)&&byCategory(entry));
  return {items:selected.slice(0,2000),truncated:selected.length>2000,facets:{
   category:facets(searched.filter(entry=>bySource(entry)&&byKind(entry)),entry=>entry.category,value=>value??'미분류'),
   kind:facets(searched.filter(entry=>bySource(entry)&&byCategory(entry)),entry=>entry.kind,value=>KIND_LABELS[value!]??value!),
   source:facets(searched.filter(entry=>byKind(entry)&&byCategory(entry)),entry=>entry.sourceId,(_value,entry)=>entry.sourceLabel),
  }};
 }
 /** Import one content-only item as an immutable library version. Never binds to profiles or grants permissions. */
 async install(principal:Principal,input:unknown){
  this.owner(principal);const value=MarketplaceInstallInput.parse(input),row=await this.row(value.sourceId);
  const [stored]=await this.db.sql`SELECT digest,installable,install_blocker,category FROM library_marketplace_items WHERE source_id=${row.id} AND item_key=${value.itemKey}`;
  if(!stored)throw new AppError('not_found','Catalog item not found; sync the source first',404);
  if(!stored.installable)throw new AppError('not_installable',stored.install_blocker??'설치할 수 없는 항목입니다',409);
  if(row.remote_url)throw new AppError('not_installable','원격 색인 항목은 설치할 수 없습니다',409);
  const fresh=(await this.parse(row)).items.find(entry=>entry.itemKey===value.itemKey);
  if(!fresh||fresh.digest!==stored.digest)throw new AppError('digest_changed','마지막 동기화 이후 상류 내용이 바뀌었습니다. 다시 동기화해 검토한 뒤 설치하세요.',409);
  if(!fresh.plan)throw new AppError('not_installable',fresh.installBlocker??'설치할 수 없는 항목입니다',409);
  const plan=fresh.plan,location=row.local_path!;
  const [existing]=await this.db.sql`SELECT r.id,v.content_hash,inst.source_id,inst.item_key,pv.source_kind,pv.source_location,pv.item_key AS provenance_key,pd.source_id AS pending_source,pd.item_key AS pending_key FROM resources r JOIN LATERAL (SELECT content_hash FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true LEFT JOIN library_marketplace_installs inst ON inst.resource_id=r.id LEFT JOIN LATERAL (SELECT source_kind,source_location,item_key FROM library_marketplace_provenance WHERE resource_id=r.id ORDER BY installed_at DESC LIMIT 1) pv ON true LEFT JOIN library_marketplace_pending pd ON pd.kind=r.kind AND pd.name=r.name WHERE r.kind=${plan.kind} AND r.name=${plan.name}`;
  if(existing){
   const managed=existing.item_key===value.itemKey&&(existing.source_id===row.id||(existing.source_id===null&&existing.source_kind===row.kind&&existing.source_location===location&&existing.provenance_key===value.itemKey));
   // An earlier attempt of this exact item published but was interrupted before recording provenance.
   const interrupted=existing.item_key===null&&existing.pending_source===row.id&&existing.pending_key===value.itemKey;
   if(!managed&&!interrupted)throw new AppError('revision_conflict',`같은 이름의 ${KIND_LABELS[plan.kind]} 자원(${plan.name})이 이미 있어 덮어쓰지 않습니다`,409);
  }
  await this.db.sql`INSERT INTO library_marketplace_pending(kind,name,source_id,item_key,created_by) VALUES(${plan.kind},${plan.name},${row.id},${value.itemKey},${principal.id}) ON CONFLICT(kind,name) DO UPDATE SET source_id=excluded.source_id,item_key=excluded.item_key,created_by=excluded.created_by,created_at=now()`;
  const published=await this.library.publish(principal,{...(existing?{id:existing.id}:{}),kind:plan.kind,name:plan.name,expectedHash:existing?.content_hash??null,content:plan.content,manifest:plan.manifest});
  await this.db.tx(async sql=>{
   await sql`INSERT INTO library_marketplace_provenance(resource_id,content_hash,source_kind,source_label,source_location,item_key,category,upstream_digest,upstream_version,installed_by) VALUES(${published.id},${published.hash},${row.kind},${row.label},${location},${value.itemKey},${stored.category},${fresh.digest},${fresh.version},${principal.id}) ON CONFLICT(resource_id,content_hash) DO NOTHING`;
   await sql`INSERT INTO library_marketplace_installs(resource_id,source_id,item_key,state,updated_by) VALUES(${published.id},${row.id},${value.itemKey},'installed',${principal.id}) ON CONFLICT(resource_id) DO UPDATE SET source_id=excluded.source_id,item_key=excluded.item_key,state='installed',updated_by=excluded.updated_by,updated_at=now()`;
   await sql`DELETE FROM library_marketplace_pending WHERE kind=${plan.kind} AND name=${plan.name}`;
  });
  if(plan.kind==='skill'&&!published.unchanged)publishAutomationEvent('skill.installed',{name:plan.name,source:row.label,path:location,resourceId:published.id});
  return {resourceId:published.id,contentHash:published.hash,version:published.version,unchanged:published.unchanged,itemKey:value.itemKey,upstreamDigest:fresh.digest};
 }
 /** Detach marketplace management. Immutable versions stay because profiles may pin them. */
 async detach(principal:Principal,resourceId:string){
  this.owner(principal);const id=z.uuid().parse(resourceId);
  const [row]=await this.db.sql`UPDATE library_marketplace_installs SET state='detached',updated_by=${principal.id},updated_at=now() WHERE resource_id=${id} RETURNING resource_id`;
  if(!row)throw new AppError('not_found','Marketplace-installed resource not found',404);
  const [bound]=await this.db.sql`SELECT count(*)::int AS count FROM agent_bindings WHERE resource_id=${id}`;
  return {resourceId:id,state:'detached' as const,retained:true as const,boundProfiles:Number(bound?.count??0)};
 }
 async resources(principal:Principal,input:unknown={}){
  this.owner(principal);const query=LibraryResourceQuery.parse(input);
  const rows=await this.db.sql`SELECT r.id,r.name,r.kind,v.version,v.content_hash,v.location,v.required_permissions,v.metadata->>'description' AS description,v.created_at,inst.source_id,inst.state AS install_state,pv.source_kind,pv.source_label,pv.item_key,pv.upstream_digest,pv.upstream_version,pv.installed_at,pv.category,it.digest AS current_digest FROM resources r JOIN LATERAL (SELECT * FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true LEFT JOIN library_marketplace_installs inst ON inst.resource_id=r.id LEFT JOIN LATERAL (SELECT * FROM library_marketplace_provenance WHERE resource_id=r.id ORDER BY installed_at DESC LIMIT 1) pv ON true LEFT JOIN library_marketplace_items it ON it.source_id=inst.source_id AND it.item_key=inst.item_key ORDER BY r.name,r.kind,r.id`;
  const all:(LibraryResourceEntry&{sourceKey:string})[]=rows.map(row=>({id:row.id,name:row.name,kind:row.kind,version:row.version,contentHash:row.content_hash,location:row.location,requiredPermissions:row.required_permissions,description:row.description,category:row.category??null,updatedAt:iso(row.created_at)!,sourceKey:row.upstream_digest?row.source_id??'removed':'owner',
   provenance:row.upstream_digest?{sourceId:row.source_id,sourceKind:row.source_kind,sourceLabel:row.source_label,itemKey:row.item_key,upstreamDigest:row.upstream_digest,upstreamVersion:row.upstream_version,installedAt:iso(row.installed_at)!,state:row.install_state??'detached',updateAvailable:row.source_id&&row.current_digest?row.current_digest!==row.upstream_digest:null}:null}));
  const searched=all.filter(entry=>matches(query.q,entry.name,entry.description,entry.category,entry.provenance?.sourceLabel??null));
  const bySource=(entry:typeof all[number])=>!query.source||entry.sourceKey===query.source,byKind=(entry:typeof all[number])=>!query.kind||entry.kind===query.kind,byCategory=(entry:typeof all[number])=>query.category===undefined||(entry.category??'')===query.category;
  const selected=searched.filter(entry=>bySource(entry)&&byKind(entry)&&byCategory(entry));
  return {items:selected.slice(0,2000).map(({sourceKey:_sourceKey,...entry})=>entry),truncated:selected.length>2000,facets:{
   category:facets(searched.filter(entry=>bySource(entry)&&byKind(entry)),entry=>entry.category,value=>value??'미분류'),
   kind:facets(searched.filter(entry=>bySource(entry)&&byCategory(entry)),entry=>entry.kind,value=>KIND_LABELS[value!]??value!),
   source:facets(searched.filter(entry=>byKind(entry)&&byCategory(entry)),entry=>entry.sourceKey,(value,entry)=>value==='owner'?'직접 등록':value==='removed'?entry.provenance!.sourceLabel+' (소스 삭제됨)':entry.provenance!.sourceLabel),
  }};
 }
}
