import {createHash} from 'node:crypto';
import {stat} from 'node:fs/promises';
import {dirname,isAbsolute,resolve} from 'node:path';
import {homedir} from 'node:os';
import type {Database} from '@agent-os/db';
import type {Principal} from '@agent-os/contracts';
import {SkillDraft} from '@agent-os/contracts/skill-workshop';
import {McpServerStored} from '@agent-os/contracts/mcp-servers';
import {Automation} from '@agent-os/contracts/automation';
import {z} from 'zod';
import type {AutomationService} from './automation.ts';
import {builtinSkills,type SkillWorkshop} from './skill-workshop.ts';
import type {McpServerService} from './mcp-servers.ts';
import type {LibraryService} from './library.ts';
import {isOptional} from './native-prompt.ts';
import type {LifecycleHooks} from './lifecycle-hooks.ts';
import {DEV_HOSTS_FILE} from './dev-hosts.ts';
import {Housekeeping,conflict,type Entry,type Store,type Archived} from './housekeeping.ts';
import {UsageJournal} from './housekeeping-usage.ts';
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(_k,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value)).digest('hex');
const owner:Principal={id:'housekeeping',kind:'owner',permissions:[],prefixes:[]}; // Internal adapter only; never used to authenticate a request.
async function missing(path:string|undefined){if(!path||!isAbsolute(path))return false;try{await stat(path);return false;}catch(e){return ['ENOENT','ENOTDIR'].includes((e as NodeJS.ErrnoException).code??'');}}
/** Recognize literal script paths only. Never parse/evaluate a shell expression or contact a remote computer. */
async function scriptMissing(command:string,cwd?:string){
 const match=/^(?:(?:bash|sh|python3|node)\s+)?((?:\/|\.\/)[\w./-]+)(?:\s|$)/.exec(command.trim());
 const path=match?.[1];if(!path||(!isAbsolute(path)&&!cwd))return false;
 return missing(isAbsolute(path)?path:resolve(cwd!,path));
}
/** Only file references relative to an imported SKILL.md have an authoritative base directory. Skip URLs, templates and upward traversal. */
async function skillReferenceProblem(s:SkillDraft){
 if(!s.origin||!isAbsolute(s.origin))return;
 if(await missing(s.origin))return '가져온 SKILL.md 원본이 없습니다. 저장된 본문은 유지됩니다.';
 const base=dirname(s.origin),paths=new Set<string>();
 for(const match of s.content.matchAll(/\]\(((?:\.\/)?[\w.-]+(?:\/[\w.-]+)*)(?:#[^ )]*)?\)/g)){
  const path=match[1]!;if(path.split('/').includes('..'))continue;
  paths.add(resolve(base,path));if(paths.size>=32)break;
 }
 for(const path of paths)if(await missing(path))return '가져온 스킬 본문의 로컬 파일 링크가 끊어졌습니다.';
}
interface Deps {store:Store;db:Database;automations:AutomationService;skills:SkillWorkshop;mcp:McpServerService;catalog:()=>{name:string}[];hooks:LifecycleHooks;library?:LibraryService;accounts:()=>Promise<string[]>;hostAliases?:()=>Promise<ReadonlySet<string>|null>;onError:(e:unknown)=>void}
const McpArchive=z.object({server:McpServerStored,always:z.boolean(),fingerprint:z.string()});
const HookArchive=z.object({id:z.string(),event:z.string(),disabled:z.boolean(),file:z.string(),matcher:z.string(),command:z.string(),timeoutSec:z.number()});
const ToolArchive=z.object({id:z.string(),tool:z.string(),policy:z.enum(['approval','block','allow']).nullable()});
export function createHousekeeping(d:Deps){
 const {automations,skills,mcp,hooks}=d,journal=new UsageJournal(d.store,d.onError);hooks.usageObserver=journal.recordHook;
 async function entries(){const now=new Date().toISOString(),rows:Entry[]=[],known=new Set<string>(),aliases=new Map<string,[string,string]>();
  const native=d.catalog().filter(t=>isOptional(t.name)),servers=mcp.configured(),mtools=mcp.catalog().tools,hostText=await d.store.get(DEV_HOSTS_FILE),hosts=hostText?z.object({hosts:z.record(z.string(),z.object({label:z.string(),addedAt:z.string(),enabled:z.boolean()}))}).parse(JSON.parse(hostText)).hosts:{};
  const hostAliases=Object.keys(hosts).length?await d.hostAliases?.():null;
  const hookFiles=await hooks.listing(),activeHooks=[...new Map(hookFiles.files.filter(f=>f.status==='active').flatMap(f=>f.handlers).map(h=>[h.id,h])).values()];
  for(const t of native)known.add('tool:'+t.name);for(const s of servers)known.add('mcp:'+s.id);for(const h of Object.keys(hosts))known.add('host:'+h);for(const h of activeHooks)known.add('lifecycle:'+h.id);
  for(const t of mtools){const key=`mtool:${t.serverId}:${t.tool}`;known.add(key);if(t.agentName)aliases.set(t.agentName,['mcp:'+t.serverId,key]);}
  const usage=await journal.collect(d.db,known,aliases,now);
  const meta=(key:string)=>{const u=usage.usage[key];return {created:usage.first[key]??now,lastUsed:u?.last??null,lastSuccess:u?.success??null,failures:u?.failures??0};};
  const automationsList=automations.list().items,accounts=automationsList.some(a=>'connectionId' in a.action&&a.action.connectionId)?await d.accounts():[];
  const shipped=builtinSkills('main'),skillNames=new Set([...shipped,...skills.approved()].map(s=>s.name));
  for(const a of automationsList){const def=automations.definition(a.id),runs=automations.historyOf(a.id).items.filter(h=>h.status==='ok'||h.status==='failed'),success=runs.findIndex(h=>h.status==='ok'),act=a.action;
   let dangling:string|undefined;if(act.type==='skill'&&!skillNames.has(act.skill))dangling='대상 스킬이 없거나 꺼져 있습니다.';
   if('connectionId' in act&&act.connectionId&&!accounts.includes(act.connectionId))dangling='지정한 모델 연결이 없습니다.';
   if(a.projectId&&automations.options.projects&&!a.project)dangling='지정한 프로젝트가 없습니다.';
   if(act.type==='command'&&(await missing(act.cwd)||await scriptMissing(act.command,act.cwd??homedir())))dangling='명령의 폴더 또는 스크립트가 없습니다.';
   const inbound=a.trigger.type==='email'||a.trigger.type==='webhook';
   rows.push({key:'automation:'+a.id,name:a.name,kind:a.trigger.type==='cron'?'cron':'hook',created:a.createdAt,builtin:!!a.builtin||a.createdBy==='builtin',inactive:!a.enabled||a.running,revision:hash(def),signature:hash([a.trigger,act]),lastUsed:runs[0]?.startedAt??null,lastSuccess:runs.find(h=>h.status==='ok')?.endedAt,failures:success<0?runs.length:success,dangling,snapshot:def,actions:inbound?['disable','keep']:['disable','delete','keep'],change:action=>action==='delete'?automations.remove(a.id):automations.update(a.id,{enabled:false})});
  }
  for(const s of skills.approved()){const latest=d.library&&s.library?await d.library.latestSkill(owner,s.library.id):null;
   rows.push({key:'skill:'+s.id,name:s.name,kind:'skill',created:s.createdAt,revision:hash([s,latest?.version]),signature:s.hash,lastUsed:s.lastUsedAt,builtin:shipped.some(v=>v.name===s.name),dangling:await skillReferenceProblem(s)??(s.library&&d.library&&!latest?'연결된 라이브러리 스킬이 없습니다.':undefined),outdated:latest&&s.library&&latest.version>s.library.version?`라이브러리 v${s.library.version} → v${latest.version}`:undefined,manualOnly:!!s.origin,snapshot:s,actions:['disable','delete','keep','update'],change:action=>action==='update'&&latest?skills.useLibraryVersion(s.id,latest):action==='delete'?skills.remove(owner,s.id):skills.setEnabled(owner,s.id,false)});
  }
  for(const s of servers){const key='mcp:'+s.id,stdio=s.transport==='stdio',sensitive=stdio?Object.keys(s.env).length>0||s.args.length>0:Object.keys(s.headers).length>0||s.oauth||/[?#]/.test(s.url)||!['/','/mcp','/sse'].includes(new URL(s.url).pathname);
   const server=stdio?{...s,env:{},args:[]}: {...s,headers:{},url:sensitive?new URL(s.url).origin:s.url},always=mcp.alwaysLoaded().has(s.id);
   rows.push({key,kind:'mcp',name:s.label??s.name,...meta(key),created:s.createdAt,inactive:!s.enabled,revision:hash([s,always,mcp.reviewNeeded(s.id)]),signature:hash(stdio?[s.command,s.args,s.cwd]:s.url),snapshot:{server,always,fingerprint:hash({...s,enabled:false,updatedAt:''})},dangling:stdio&&(await missing(s.cwd)||await missing(s.command))?'서버 실행 파일 또는 폴더가 없습니다.':undefined,outdated:mcp.reviewNeeded(s.id)?'도구 목록이 없거나 바뀌어 연결 시험이 필요합니다.':undefined,actions:sensitive?['disable','keep','update']:['disable','delete','keep','update'],change:async action=>{if(action==='update'){const r=await mcp.test(s.id);if(!r.ok)throw conflict('MCP 연결 시험에 실패했습니다. MCP 서버 설정을 확인하세요.');}else if(action==='delete')await mcp.remove(s.id);else await mcp.setEnabled(s.id,false);}});
  }
  for(const t of mtools){const s=servers.find(v=>v.id===t.serverId)!;const key=`mtool:${s.id}:${t.tool}`,u=meta(key);rows.push({key,...u,kind:'tool',name:s.name+' / '+t.tool,inactive:!t.agentName||!s.enabled,group:'mcp:'+s.id,revision:hash([s.updatedAt,t.tool,t.policy]),snapshot:{id:s.id,tool:t.tool,policy:s.toolPolicies[t.tool]??null},actions:['disable','keep'],change:()=>mcp.toolPolicy(s.id,t.tool,'block')});}
  for(const {name} of native){const key='tool:'+name;rows.push({key,...meta(key),kind:'tool',name,builtin:true,revision:name,actions:['keep']});}
  for(const [id,h] of Object.entries(hosts)){const key='host:'+id;rows.push({key,...meta(key),created:h.addedAt,kind:'host',name:h.label||id,dangling:hostAliases&&!hostAliases.has(id)?'등록할 때의 SSH Host 별칭이 설정에서 사라졌습니다.':undefined,inactive:!h.enabled,revision:hash(h),actions:['keep']});}
  const projectServers=new Set(mcp.projects.list().items.flatMap(f=>f.servers.map(v=>v.name)));
  for(const h of activeHooks){const server=/^mcp__([-a-z0-9]+)__[a-z0-9_-]+$/i.exec(h.matcher)?.[1],configured=servers.find(s=>s.name===server);
   const targetMissing=server&&!aliases.has(h.matcher)&&!projectServers.has(server)&&(!configured||!configured.enabled||mcp.cachedTools(configured.id)!==null);
   const key='lifecycle:'+h.id,last=hookFiles.recent.find(r=>r.hookId===h.id);rows.push({key,...meta(key),kind:'hook',name:`${h.event} · ${h.matcher||'전체'}`,lastUsed:last?.at??meta(key).lastUsed,inactive:hookFiles.off||h.disabled,revision:hash(h),syntheticName:true,signature:hash([h.source,h.file,h.event,h.matcher,h.command]),dangling:targetMissing?'대상 MCP 서버 또는 도구가 없거나 꺼져 있습니다.':await scriptMissing(h.command,h.source==='project'?dirname(dirname(h.file)):undefined)?'지정한 스크립트가 없습니다.':undefined,snapshot:h,manualOnly:true,actions:['keep','disable'],change:()=>hooks.setDisabled(h.id,true)});}
  return rows;
 }
 async function restore(a:Archived){const id=a.key.split(':')[1]!;
  if(a.key.startsWith('automation:')){const x=Automation.parse(a.definition);if(a.action==='delete')await automations.restoreDefinition(x);else {const v=automations.definition(id);if(v.enabled||hash({...v,enabled:x.enabled,updatedAt:x.updatedAt})!==hash(x))throw conflict('보관 뒤 자동화가 변경되었습니다.');await automations.update(id,{enabled:x.enabled});}}
  else if(a.key.startsWith('skill:')){const x=SkillDraft.parse(a.definition);if(a.action==='delete')await skills.restoreDefinition(x);else {const v=await skills.named(x.name);if(!v||v.id!==id||v.enabled||hash({...v,enabled:x.enabled})!==hash(x))throw conflict('보관 뒤 스킬이 변경되었습니다.');await skills.setEnabled(owner,id,true);}}
  else if(a.key.startsWith('mcp:')){const {server,always,fingerprint}=McpArchive.parse(a.definition);if(a.action==='delete'){await mcp.restoreDefinition(server);if(always)await mcp.setAlwaysLoad(id,true);}else {const current=mcp.configured().find(s=>s.id===id);if(!current||current.enabled||hash({...current,enabled:false,updatedAt:''})!==fingerprint)throw conflict('꺼진 서버가 없거나 설정이 바뀌었습니다.');await mcp.setEnabled(id,true);}}
  else if(a.key.startsWith('lifecycle:')){const h=HookArchive.parse(a.definition),v=(await hooks.listing()).files.filter(f=>f.status==='active').flatMap(f=>f.handlers).find(v=>v.id===h.id);if(!v?.disabled||hash(HookArchive.parse({...v,disabled:h.disabled}))!==hash(h))throw conflict('훅이 바뀌었거나 승인된 파일이 아닙니다.');await hooks.setDisabled(h.id,false);}
  else if(a.key.startsWith('mtool:')){const x=ToolArchive.parse(a.definition);if(mcp.configured().find(s=>s.id===x.id)?.toolPolicies[x.tool]!=='block')throw conflict('도구 정책이 변경되었습니다.');await mcp.toolPolicy(x.id,x.tool,x.policy);}
  else throw conflict('복원할 수 없는 종류입니다.');
 }
 return new Housekeeping({store:d.store,entries,restore,onClose:async()=>{hooks.usageObserver=undefined;await journal.close();},onError:d.onError});
}
