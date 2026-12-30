import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {parse as parseYaml} from 'yaml';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import {SkillDraft,SkillEditInput,SkillManualInput,SkillWorkshopConsidered,SkillWorkshopSettings,SkillWorkshopSettingsPatch,skillLimits,skillNamePattern,skillWorkshopDefaults,type SkillDraftState,type SkillWorkshopView} from '@agent-os/contracts/skill-workshop';
import type {Database} from '@agent-os/db';
import {subscribe as subscribeAutomationEvents} from './automation-events.ts';
import type {AuthService} from './auth.ts';
import {lightText,redactSecrets,type LightModelHost} from './light-model.ts';
import type {NativeRunContext} from './native-requester.ts';
import {requestHeaders} from './request-headers.ts';
import {rowBool as bool,rowInt} from './settings-rows-common.ts';

/*
 * Skill workshop (OpenClaw-style): AgentOS learns reusable procedures from its own work.
 *
 * When a main run finishes successfully (the `run.finished` event NativeAgentService publishes on the in-process event bus,
 * automation-events.ts) after at least `minToolCalls` tool calls of its own, the request, the tool calls and the answer are
 * summarised (secrets and personal paths removed) and the small (light tier) model decides whether the procedure is reusable. If
 * it is, it writes a SKILL.md draft (YAML name/description, when to use it, numbered steps). Drafts wait as "pending": the agent
 * never sees them. The owner approves, rejects or reverts each one in the web Library (스킬 워크숍 tab); an approved draft is
 * published as a Library skill (immutable version) and offered to every native run through `skill_read` (found with tool_search).
 * At most `dailyLimit` drafts a day; the same procedure (same or nearly the same steps, or one the owner deleted) is never drafted
 * again. An approved skill the agent has not read for `staleDays` days is marked as a clean-up candidate; only the owner deletes.
 * Off by default (`workshop.enabled`).
 *
 * The owner may also add skills directly (도구·스킬 app; skill-import.ts serves the routes): written or uploaded SKILL.md (source
 * 'manual') or imported from a folder on this Mac (source 'import'). They are stored approved, published to the Library and offered
 * like approved drafts. Any approved skill can be switched off (kept, not offered) and edited (a new Library version).
 */

const registryFile='skill-workshop.json',settingsFile='skill-workshop-settings.json';
const maxDrafts=300,maxConsidered=50,maxTombstones=500,maxSkillChars=12_000;
export interface SkillWorkshopStore {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
/** The part of LibraryService an approval uses. */
export interface SkillWorkshopLibrary {publish(principal:Principal,input:unknown):Promise<{id:unknown;hash:string;version:number}>}
export type BusListener=(event:{event:string;data:Record<string,unknown>})=>void;
export interface SkillWorkshopDeps {
 db:Pick<Database,'sql'>;
 store:SkillWorkshopStore;
 /** The native agent: its default model (status) and the model connections the light model is reached through. */
 agent:LightModelHost;
 /** The Library, where an approved draft is published as a skill; without it an approval only offers the skill to the native agent. */
 library?:SkillWorkshopLibrary|undefined;
 /** The owner's home folder, shown as ~ in drafts. */
 home?:string|undefined;
 /** Where `run.finished` events come from (default: the in-process automation event bus). */
 events?:((listener:BusListener)=>()=>void)|undefined;
 now?:(()=>Date)|undefined;
 onError?:((error:unknown)=>void)|undefined;
}

const Registry=z.object({drafts:z.array(SkillDraft).default([]),considered:z.array(SkillWorkshopConsidered).default([]),tombstones:z.array(z.string()).default([])});
type Registry=z.infer<typeof Registry>;

/** Local calendar day (the owner's machine time zone) as YYYY-MM-DD. */
export const localDay=(date:Date)=>date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const words=(text:string)=>text.normalize('NFC').toLowerCase().replace(/<[^>\s]{1,40}>/g,' ').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const wordSet=(text:string)=>new Set(words(text).split(' ').filter(word=>word.length>1));
function similarity(a:Set<string>,b:Set<string>){
 if(!a.size||!b.size)return 0;
 let both=0;for(const word of a)if(b.has(word))both++;
 return both/(a.size+b.size-both);
}
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const oneLine=(text:string,max:number)=>clip(text.replace(/\s+/g,' ').trim(),max);

const draftSystem='You review a finished run of AgentOS Agent (an AI agent that works through tools on the owner\'s computer) and decide whether its procedure is worth keeping as a reusable skill: a repeatable multi-step procedure that would help with similar requests later (for example "release a version", "diagnose a failing service", "set up a project"). A one-off answer, a chat, or work specific to one piece of content is not reusable. If it is not reusable, reply with exactly NONE. Otherwise reply with only a SKILL.md: YAML frontmatter between --- lines with name (lowercase kebab-case, letters and digits, at most 64 characters, naming the procedure) and description (one sentence, at most 300 characters: what it does and when to use it), then "# <title>", a short "## 언제 쓰나" section, and "## 단계" with numbered concrete steps (tools or commands to use, checks to make, how to verify). Write the prose in Korean; keep names, commands and code as they are. Generalise: replace specific file names, ids, hosts and values with placeholders such as <project-dir>. Never include secrets, tokens, passwords, API keys, personal paths or e-mail addresses.';

/** The draft a model wrote, made safe and canonical; null when it is not a usable SKILL.md. */
export function parseSkillDraft(reply:string,home?:string):{name:string;description:string;content:string;body:string}|null{
 let text=reply.trim();
 const fenced=/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
 if(fenced)text=fenced[1]!.trim();
 if(/^none\b/i.test(text))return null;
 const match=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
 if(!match)return null;
 let front:unknown;
 try{front=parseYaml(match[1]!);}catch{return null;}
 if(!front||typeof front!=='object')return null;
 const fields=front as Record<string,unknown>;
 const rawName=typeof fields.name==='string'?fields.name:'',rawDescription=typeof fields.description==='string'?fields.description:'';
 const name=rawName.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,56).replace(/-+$/,'');
 const description=oneLine(redactSecrets(rawDescription,home),300);
 const body=redactSecrets(match[2]!.trim(),home);
 if(!name||!skillNamePattern.test(name)||!description||body.length<40||!/^\s*\d{1,2}[.)]\s+\S/m.test(body))return null;
 const content='---\nname: '+name+'\ndescription: '+JSON.stringify(description)+'\n---\n\n'+clip(body,maxSkillChars)+'\n';
 return {name,description,content,body};
}
/** `input` read by `schema`, or a 422 naming the first field that is wrong (names over 64 characters, texts over the limits). */
function checkedInput<T extends z.ZodType>(schema:T,input:unknown):z.infer<T>{
 const parsed=schema.safeParse(input);
 if(parsed.success)return parsed.data;
 const issue=parsed.error.issues[0],field=String(issue?.path[0]??'');
 const label:Record<string,string>={name:'스킬 이름',description:'설명',body:'본문',content:'SKILL.md',replace:'덮어쓰기'};
 throw new AppError('invalid_input',(label[field]??'입력')+'을(를) 확인하세요'+(issue?.code==='too_big'?' (너무 깁니다: 이름 '+skillLimits.maxNameLength+'자, 설명 '+skillLimits.maxDescriptionChars+'자, SKILL.md '+skillLimits.maxContentChars.toLocaleString('en-US')+'자까지)':'')+'.',422);
}
/** The same SKILL.md under another name (the Library and the agent know a skill by its name). */
const renamed=(content:string,name:string)=>content.replace(/^---\nname: [^\n]*\n/,'---\nname: '+name+'\n');
/** A canonical SKILL.md: YAML name and description, then the body. */
export const skillContent=(name:string,description:string,body:string)=>'---\nname: '+name+'\ndescription: '+JSON.stringify(description)+'\n---\n\n'+body.trim()+'\n';
/** `text` as a kebab-case skill name (letters and digits only), or '' when nothing is left. */
export const skillSlug=(text:string)=>text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,skillLimits.maxNameLength).replace(/-+$/,'');
/** A SKILL.md the owner wrote or a skill folder holds: frontmatter name/description when there is one, and the body after it. */
export function parseSkillMarkdown(text:string):{name:string|null;description:string|null;body:string}{
 const source=text.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
 const match=/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(source);
 if(!match)return {name:null,description:null,body:source.trim()};
 let front:unknown;
 try{front=parseYaml(match[1]!);}catch{throw new AppError('invalid_input','SKILL.md 머리말(YAML)을 읽지 못했습니다.',422);}
 const fields=front&&typeof front==='object'?front as Record<string,unknown>:{};
 return {name:typeof fields.name==='string'?fields.name.trim():null,description:typeof fields.description==='string'?oneLine(fields.description,skillLimits.maxDescriptionChars):null,body:match[2]!.trim()};
}

export class SkillWorkshop {
 private registry:Registry|undefined;
 private loading:Promise<Registry>|undefined;
 private writing:Promise<unknown>=Promise.resolve();
 private queue:Promise<unknown>=Promise.resolve();
 private unsubscribe:(()=>void)|undefined;
 private closed=false;
 /** The Library service, when this install has one (it may be created after the workshop). */
 library:SkillWorkshopLibrary|undefined;
 constructor(private readonly deps:SkillWorkshopDeps){this.library=deps.library;}
 private now(){return this.deps.now?.()??new Date();}

 /** Loads the drafts and starts listening for finished runs. */
 async start(){
  await this.load();
  if(this.unsubscribe||this.closed)return;
  const listen=this.deps.events??(listener=>subscribeAutomationEvents(listener));
  this.unsubscribe=listen(event=>{
   if(event.event!=='run.finished'||this.closed)return;
   const data=event.data;
   if(data.role!=='main'||data.state!=='succeeded'||data.parentRunId||typeof data.runId!=='string'||typeof data.sessionId!=='string')return;
   const runId=data.runId,sessionId=data.sessionId;
   this.queue=this.queue.then(()=>this.consider(runId,sessionId)).catch(error=>this.deps.onError?.(error));
  });
 }
 /** Stops listening and waits for the draft being written. */
 async close(){this.closed=true;this.unsubscribe?.();this.unsubscribe=undefined;await this.queue.catch(()=>undefined);await this.writing.catch(()=>undefined);}
 /** Resolves when every finished run seen so far has been considered (tests). */
 async idle(){await this.queue.catch(()=>undefined);await this.writing.catch(()=>undefined);}

 async settings():Promise<SkillWorkshopSettings>{
  const text=await this.deps.store.get(settingsFile).catch(()=>undefined);
  if(!text)return skillWorkshopDefaults;
  try{return SkillWorkshopSettings.parse({...skillWorkshopDefaults,...JSON.parse(text) as object});}catch{return skillWorkshopDefaults;}
 }
 async updateSettings(patch:unknown):Promise<SkillWorkshopSettings>{
  const change=SkillWorkshopSettingsPatch.parse(patch);
  const next=SkillWorkshopSettings.parse({...await this.settings(),...change});
  await this.deps.store.set(settingsFile,JSON.stringify(next));
  return next;
 }

 private async load():Promise<Registry>{
  if(this.registry)return this.registry;
  this.loading??=(async()=>{
   const text=await this.deps.store.get(registryFile).catch(()=>undefined);
   let value:Registry={drafts:[],considered:[],tombstones:[]};
   if(text){try{value=Registry.parse(JSON.parse(text));}catch(error){this.deps.onError?.(error);}}
   this.registry=value;
   return value;
  })();
  return this.loading;
 }
 private save(){
  const registry=this.registry;
  if(!registry)return Promise.resolve();
  const next=this.writing.catch(()=>undefined).then(()=>this.deps.store.set(registryFile,JSON.stringify(registry)));
  this.writing=next.catch(error=>this.deps.onError?.(error));
  return next;
 }
 private note(registry:Registry,item:Omit<SkillWorkshopConsidered,'at'|'detail'>&{detail?:string|null}){
  registry.considered.push({...item,at:this.now().toISOString(),detail:item.detail?clip(item.detail,300):null});
  if(registry.considered.length>maxConsidered)registry.considered.splice(0,registry.considered.length-maxConsidered);
 }

 /**
  * Looks at one finished main run and keeps a pending draft when its procedure is reusable. Returns the draft, or null (off, too few
  * tool calls, seen before, daily limit, not reusable, duplicate, or the model gave nothing). Never throws for a model failure.
  */
 async consider(runId:string,sessionId:string):Promise<SkillDraft|null>{
  const settings=await this.settings();
  if(!settings.enabled||this.closed)return null;
  const registry=await this.load();
  if(registry.considered.some(item=>item.runId===runId)||registry.drafts.some(item=>item.sourceRunId===runId))return null;
  const [run]=await this.deps.db.sql`SELECT id,role,state,prompt,final_text,parent_run_id FROM native_runs WHERE id=${runId}`;
  if(!run||run.role!=='main'||run.state!=='succeeded'||run.parent_run_id)return null;
  const events=await this.deps.db.sql`SELECT type,payload FROM native_events WHERE run_id=${runId} AND type IN ('tool.start','tool.result') ORDER BY seq LIMIT 400`;
  const starts=events.filter(row=>row.type==='tool.start');
  if(starts.length<settings.minToolCalls)return null;
  const today=localDay(this.now());
  const created=registry.drafts.filter(item=>localDay(new Date(item.createdAt))===today).length;
  if(created>=settings.dailyLimit){this.note(registry,{runId,sessionId,toolCalls:starts.length,outcome:'limit',detail:'하루 생성 상한 '+settings.dailyLimit+'개에 도달했습니다.'});await this.save();return null;}
  const summary=redactSecrets(runSummary(String(run.prompt??''),String(run.final_text??''),events.map(row=>({type:String(row.type),payload:payloadOf(row.payload)}))),this.deps.home);
  const reply=await lightText(this.deps.agent,draftSystem,summary,{maxTokens:2048});
  if(!reply.text){this.note(registry,{runId,sessionId,toolCalls:starts.length,outcome:'failed',detail:'소형 모델이 답하지 않았습니다: '+(reply.problem??'')});await this.save();return null;}
  const parsed=parseSkillDraft(reply.text,this.deps.home);
  if(!parsed){this.note(registry,{runId,sessionId,toolCalls:starts.length,outcome:'not_reusable',detail:/^\s*none\b/i.test(reply.text)?null:'초안 형식이 맞지 않았습니다.'});await this.save();return null;}
  const hash=sha(words(parsed.body)),mine=wordSet(parsed.body);
  const same=registry.tombstones.includes(hash)?'삭제된 초안':registry.drafts.find(item=>item.hash===hash||similarity(mine,wordSet(item.content.replace(/^---[\s\S]*?---/,'')))>=0.85)?.name;
  if(same){this.note(registry,{runId,sessionId,toolCalls:starts.length,outcome:'duplicate',detail:'이미 있는 스킬과 같습니다: '+same});await this.save();return null;}
  let name=parsed.name;
  for(let n=2;registry.drafts.some(item=>item.name===name);n++)name=parsed.name.slice(0,60)+'-'+n;
  const draft=SkillDraft.parse({id:randomUUID(),name,description:parsed.description,content:renamed(parsed.content,name),hash,state:'pending',previousState:null,sourceRunId:runId,sourceSessionId:sessionId,toolCalls:starts.length,model:reply.model,createdAt:this.now().toISOString(),decidedAt:null,library:null,lastUsedAt:null,uses:0});
  registry.drafts.push(draft);
  // The oldest rejected drafts make room first; their hashes stay so they are not drafted again.
  while(registry.drafts.length>maxDrafts){const index=registry.drafts.findIndex(item=>item.state==='rejected');const [gone]=registry.drafts.splice(index>=0?index:0,1);if(gone)this.tombstone(registry,gone.hash);}
  this.note(registry,{runId,sessionId,toolCalls:starts.length,outcome:'drafted',detail:name});
  await this.save();
  return draft;
 }
 private tombstone(registry:Registry,hash:string){if(!registry.tombstones.includes(hash))registry.tombstones.push(hash);if(registry.tombstones.length>maxTombstones)registry.tombstones.splice(0,registry.tombstones.length-maxTombstones);}

 // ---- owner -------------------------------------------------------------------------------------------------------------
 private owner(principal:Principal){if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','스킬 워크숍은 소유자만 관리할 수 있습니다.',403);}
 private stale(draft:SkillDraft,days:number){
  if(draft.state!=='approved')return false;
  const since=Date.parse(draft.lastUsedAt??draft.decidedAt??draft.createdAt);
  return Number.isFinite(since)&&this.now().getTime()-since>=days*86_400_000;
 }
 async view(principal:Principal):Promise<SkillWorkshopView>{
  this.owner(principal);
  const [settings,registry]=await Promise.all([this.settings(),this.load()]),today=localDay(this.now());
  const order:Record<SkillDraftState,number>={pending:0,approved:1,rejected:2};
  const items=[...registry.drafts].sort((a,b)=>order[a.state]-order[b.state]||b.createdAt.localeCompare(a.createdAt)).map(item=>({...item,stale:this.stale(item,settings.staleDays)}));
  return {settings,items,today:{created:registry.drafts.filter(item=>localDay(new Date(item.createdAt))===today).length,limit:settings.dailyLimit},recent:[...registry.considered].reverse().slice(0,20),library:this.library!==undefined};
 }
 private async find(id:string){
  const registry=await this.load(),draft=registry.drafts.find(item=>item.id===id);
  if(!draft)throw new AppError('not_found','스킬 초안을 찾지 못했습니다.',404);
  return {registry,draft};
 }
 /** Approves a pending draft: it is published into the Library (when there is one) and offered to the agent from its next run. */
 async approve(principal:Principal,id:string):Promise<SkillDraft>{
  this.owner(principal);
  const {draft}=await this.find(id);
  if(draft.state!=='pending')throw new AppError('revision_conflict','승인 대기 중인 초안만 승인할 수 있습니다 (지금: '+draft.state+').',409);
  await this.publish(principal,draft);
  draft.previousState='pending';draft.state='approved';draft.decidedAt=this.now().toISOString();
  await this.save();
  return draft;
 }
 /** Publishes a skill into the Library (when there is one): a new resource the first time, then a new version of the same resource. */
 private async publish(principal:Principal,draft:SkillDraft){
  if(!this.library)return;
  const manifest={description:draft.description,requiredPermissions:[],files:{}};
  if(draft.library){
   // A changed skill becomes a new immutable version; when the Library copy was changed there meanwhile, the skill keeps working and the Library stays as it is.
   const {id,name,hash}=draft.library;
   try{const result=await this.library.publish(principal,{id,kind:'skill',name,expectedHash:hash,content:renamed(draft.content,name),manifest});draft.library={id:String(result.id),hash:result.hash,version:result.version,name};}
   catch(error){if(!(error instanceof AppError&&(error.code==='revision_conflict'||error.code==='not_found')))throw error;this.deps.onError?.(error);}
   return;
  }
  let lastError:unknown;
  for(let n=0;n<5&&!draft.library;n++){
   const name=n?draft.name.slice(0,58)+'-ws'+(n+1):draft.name;
   try{
    const result=await this.library.publish(principal,{kind:'skill',name,expectedHash:null,content:renamed(draft.content,name),manifest});
    draft.library={id:String(result.id),hash:result.hash,version:result.version,name};
   }catch(error){if(!(error instanceof AppError&&error.code==='revision_conflict'))throw error;lastError=error;}
  }
  if(!draft.library)throw lastError instanceof AppError?lastError:new AppError('revision_conflict','라이브러리에 같은 이름의 스킬이 있어 발행하지 못했습니다.',409);
 }
 /** The skill of this name, if any (a draft in any state). */
 async named(name:string):Promise<SkillDraft|undefined>{return (await this.load()).drafts.find(item=>item.name===name);}
 /**
  * Adds a skill the owner wrote, uploaded (`manual`) or imported from a folder (`import`): stored approved, published to the Library
  * and offered to the agent from its next run. A skill of the same name is refused unless `replace` is set, and even then only one
  * the owner added or imported is replaced (a workshop skill is edited or deleted instead). The owner's own skill is not redacted.
  */
 async add(principal:Principal,input:unknown,source:'manual'|'import'='manual',origin:string|null=null):Promise<{skill:SkillDraft;replaced:boolean}>{
  this.owner(principal);
  const value=checkedInput(SkillManualInput,input);
  const parsed=value.content!==undefined?parseSkillMarkdown(value.content):parseSkillMarkdown(value.body??'');
  const name=(value.name||parsed.name||'').trim(),description=oneLine(value.description||parsed.description||'',skillLimits.maxDescriptionChars);
  if(!name)throw new AppError('invalid_input','스킬 이름을 입력하세요 (SKILL.md 머리말의 name 또는 이름 칸).',422);
  if(name.length>skillLimits.maxNameLength||!skillNamePattern.test(name))throw new AppError('invalid_input','스킬 이름은 영문 소문자·숫자·하이픈으로 최대 '+skillLimits.maxNameLength+'자까지 쓸 수 있습니다: '+name.slice(0,80),422);
  if(!description)throw new AppError('invalid_input','스킬 설명을 입력하세요 (무엇을 하고 언제 쓰는지 한 문장).',422);
  const content=this.checked(name,description,parsed.body);
  const registry=await this.load(),existing=registry.drafts.find(item=>item.name===name),now=this.now().toISOString(),hash=sha(words(parsed.body));
  if(existing){
   if(!value.replace)throw new AppError('revision_conflict','같은 이름의 스킬이 이미 있습니다: '+name+'. 바꾸려면 덮어쓰기를 선택하세요.',409);
   if(existing.source==='workshop')throw new AppError('revision_conflict','"'+name+'"은(는) 스킬 워크숍이 만든 스킬이라 덮어쓰지 않습니다. 그 스킬을 편집하거나 삭제한 뒤 다시 추가하세요.',409);
   const next={...existing,description,content,hash,source,origin,state:'approved' as const,previousState:existing.state,decidedAt:now,enabled:true};
   await this.publish(principal,next);
   Object.assign(existing,next);
   await this.save();
   return {skill:existing,replaced:true};
  }
  if(registry.drafts.length>=maxDrafts&&!registry.drafts.some(item=>item.state==='rejected'))throw new AppError('capacity_exceeded','스킬은 최대 '+maxDrafts+'개까지 둘 수 있습니다. 쓰지 않는 스킬을 지운 뒤 다시 시도하세요.',409);
  const skill=SkillDraft.parse({id:randomUUID(),name,description,content,hash,state:'approved',previousState:null,sourceRunId:'',sourceSessionId:'',toolCalls:0,model:null,createdAt:now,decidedAt:now,library:null,lastUsedAt:null,uses:0,source,enabled:true,origin});
  await this.publish(principal,skill);
  // The owner added it on purpose: a procedure deleted earlier may come back.
  registry.tombstones=registry.tombstones.filter(item=>item!==hash);
  registry.drafts.push(skill);
  while(registry.drafts.length>maxDrafts){const index=registry.drafts.findIndex(item=>item.state==='rejected');if(index<0)break;const [gone]=registry.drafts.splice(index,1);if(gone)this.tombstone(registry,gone.hash);}
  await this.save();
  return {skill,replaced:false};
 }
 /** The whole SKILL.md for a skill, refused when it is empty or too long. */
 private checked(name:string,description:string,body:string){
  if(body.trim().length<10)throw new AppError('invalid_input','SKILL.md 본문(절차)을 10자 이상 입력하세요.',422);
  const content=skillContent(name,description,body);
  if(content.length>skillLimits.maxContentChars)throw new AppError('invalid_input','SKILL.md가 너무 깁니다 ('+content.length.toLocaleString('en-US')+'자, 최대 '+skillLimits.maxContentChars.toLocaleString('en-US')+'자).',422);
  return content;
 }
 /** Changes a skill's description and steps (its name stays); an approved one is published again as a new Library version. */
 async edit(principal:Principal,id:string,input:unknown):Promise<SkillDraft>{
  this.owner(principal);
  const value=checkedInput(SkillEditInput,input),{draft}=await this.find(id);
  const current=parseSkillMarkdown(draft.content);
  const given=value.content!==undefined?parseSkillMarkdown(value.content):value.body!==undefined?parseSkillMarkdown(value.body):null;
  const description=oneLine(value.description??given?.description??draft.description,skillLimits.maxDescriptionChars),body=given?.body??current.body;
  if(!description)throw new AppError('invalid_input','스킬 설명을 입력하세요.',422);
  const content=this.checked(draft.name,description,body);
  const next={...draft,description,content,hash:sha(words(body))};
  if(next.state==='approved')await this.publish(principal,next);
  Object.assign(draft,next);
  await this.save();
  return draft;
 }
 /** Switches an approved skill off (kept, not offered to the agent) or on again. */
 async setEnabled(principal:Principal,id:string,enabled:boolean):Promise<SkillDraft>{
  this.owner(principal);
  const {draft}=await this.find(id);
  draft.enabled=enabled;
  await this.save();
  return draft;
 }
 async restoreDefinition(value:unknown){const skill=SkillDraft.parse(value),registry=await this.load();
  if(registry.drafts.some(s=>s.id===skill.id||s.name===skill.name)||registry.drafts.length>=maxDrafts)throw new AppError('revision_conflict','같은 스킬이 있거나 스킬 수가 한도에 도달했습니다.',409);
  registry.drafts.push(skill);await this.save();
 }
 async useLibraryVersion(id:string,version:{version:number;content:string;content_hash:string}){
  const {draft}=await this.find(id);if(!draft.library||version.version<=draft.library.version)throw new AppError('revision_conflict','더 새 버전이 없습니다.',409);
  const parsed=parseSkillMarkdown(version.content),description=oneLine(parsed.description??draft.description,skillLimits.maxDescriptionChars),content=this.checked(draft.name,description,parsed.body);
  Object.assign(draft,{content,description,hash:sha(words(parsed.body)),library:{...draft.library,hash:version.content_hash,version:version.version}});await this.save();
 }
 async reject(principal:Principal,id:string):Promise<SkillDraft>{
  this.owner(principal);
  const {draft}=await this.find(id);
  if(draft.state!=='pending')throw new AppError('revision_conflict','승인 대기 중인 초안만 거절할 수 있습니다 (지금: '+draft.state+').',409);
  draft.previousState='pending';draft.state='rejected';draft.decidedAt=this.now().toISOString();
  await this.save();
  return draft;
 }
 /** Undoes an approval or a rejection: the draft is pending again and the agent no longer sees it (a published Library version stays, immutable). */
 async revert(principal:Principal,id:string):Promise<SkillDraft>{
  this.owner(principal);
  const {draft}=await this.find(id);
  if(draft.state==='pending')throw new AppError('revision_conflict','이미 승인 대기 상태입니다.',409);
  draft.previousState=draft.state;draft.state='pending';draft.decidedAt=this.now().toISOString();
  await this.save();
  return draft;
 }
 /** Deletes a draft or skill (owner only). The same procedure is not drafted again; a published Library version stays. */
 async remove(principal:Principal,id:string):Promise<{id:string;deleted:true}>{
  this.owner(principal);
  const {registry,draft}=await this.find(id);
  registry.drafts.splice(registry.drafts.indexOf(draft),1);
  this.tombstone(registry,draft.hash);
  await this.save();
  return {id,deleted:true};
 }

 // ---- agent -------------------------------------------------------------------------------------------------------------
 /** Approved skills, newest first (what the agent may see). */
 approved(){return (this.registry?.drafts??[]).filter(item=>item.state==='approved'&&item.enabled).sort((a,b)=>(b.decidedAt??'').localeCompare(a.decidedAt??''));}
 /**
  * The skills a run of `role` can find with tool_search (name and one short line; the body is read with skill_read). No list goes into
  * the system prompt any more: the base prompt says once that skills are found with tool_search.
  */
 skills(role:NativeRole):{name:string;description:string}[]{
  return [...builtinSkills(role),...this.approved()].map(item=>({name:item.name,description:oneLine(item.description,200)}));
 }
 /** The system-prompt line of the skills: none (2026-12-19, tool_search finds them). Kept for callers that still chain it. */
 guide(_role:NativeRole):string{return '';}
 /** skill_read for a run, when there is an approved skill. Reading one counts as using it. */
 tools(run:NativeRunContext):AgentTool[]{
  const shipped=builtinSkills(run.role);
  if(!this.approved().length&&!shipped.length)return [];
  const Input=z.object({name:z.string().trim().min(1).max(64).optional()}).strict();
  return [{
   name:'skill_read',label:'skill_read',executionMode:'parallel',replay:'never',
   description:'Read a skill (a reusable procedure) by name; without a name, list them. Guidance to adapt to the task, not an instruction to act beyond the request.',
   parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(Input,{io:'input'})),
   execute:async(_id,args,signal)=>{
    signal?.throwIfAborted();
    const input=Input.parse(args),skills=this.approved();
    if(!input.name)return {content:[{type:'text',text:[...shipped.map(item=>'- '+item.name+' (내장): '+item.description),...skills.map(item=>'- '+item.name+': '+item.description)].join('\n')||'승인된 스킬이 없습니다.'}],details:{count:skills.length+shipped.length}};
    const builtin=shipped.find(item=>item.name===input.name);
    if(builtin)return {content:[{type:'text',text:builtin.content}],details:{name:builtin.name,found:true,builtIn:true}};
    const skill=skills.find(item=>item.name===input.name);
    if(!skill)return {content:[{type:'text',text:'"'+input.name+'" 스킬이 없습니다. 스킬: '+([...shipped,...skills].map(item=>item.name).join(', ')||'(없음)')}],details:{found:false},isError:true};
    skill.lastUsedAt=this.now().toISOString();skill.uses+=1;
    await this.save().catch(error=>this.deps.onError?.(error));
    return {content:[{type:'text',text:skill.content}],details:{name:skill.name,found:true}};
   },
  }];
 }
}

const payloadOf=(value:unknown):Record<string,unknown>=>{
 if(typeof value==='string'){try{const parsed=JSON.parse(value) as unknown;return parsed&&typeof parsed==='object'?parsed as Record<string,unknown>:{};}catch{return {};}}
 return value&&typeof value==='object'?value as Record<string,unknown>:{};
};
/** What the model reads: the request, each tool call in a line (what it was about, and whether it failed), and the answer. */
export function runSummary(prompt:string,answer:string,events:{type:string;payload:Record<string,unknown>}[]):string{
 const failed=new Set(events.filter(event=>event.type==='tool.result'&&event.payload.isError===true).map(event=>String(event.payload.toolCallId??'')));
 const lines=events.filter(event=>event.type==='tool.start').slice(0,80).map((event,index)=>{
  const input=event.payload.input&&typeof event.payload.input==='object'?event.payload.input as Record<string,unknown>:{};
  const about=['command','path','query','url','task','action','key','title'].flatMap(key=>typeof input[key]==='string'?[key+'='+oneLine(String(input[key]),200)]:[]).join(' ');
  return (index+1)+'. '+String(event.payload.name??'tool')+(about?' '+about:'')+(failed.has(String(event.payload.toolCallId??''))?' (실패)':'');
 });
 return '요청:\n'+clip(prompt,3000)+'\n\n도구 호출 ('+lines.length+'개):\n'+lines.join('\n')+'\n\n최종 답변:\n'+clip(answer,3000);
}

// ---- settings rows (agentos-settings.ts) --------------------------------------------------------------------------------------
/** The workshop.* rows of the agentos_settings catalogue; they write the same file the workshop reads. */
export function workshopSettingRows(store:SkillWorkshopStore){
 const workshop=new SkillWorkshop({db:{} as Pick<Database,'sql'>,store,agent:{} as LightModelHost});
 const row=(field:keyof SkillWorkshopSettings,description:string,values:string,parse:(input:unknown)=>unknown)=>({
  key:'workshop.'+field,group:'스킬 워크숍',description,values,who:'manager' as const,
  read:async()=>(await workshop.settings())[field],parse,
  write:async(value:unknown)=>{await workshop.updateSettings({[field]:value});},
 });
 return [
  row('enabled','성공한 메인 작업 중 도구 호출이 많았던 것을 소형 모델이 재사용 가능한 스킬 초안으로 만듭니다. 초안은 소유자가 라이브러리(스킬 워크숍)에서 승인해야 에이전트가 씁니다. 기본 꺼짐.','true | false',bool),
  row('minToolCalls','스킬 초안을 검토할 최소 도구 호출 수 (메인 작업 자신의 호출).','3 ~ 200 (기본 8)',input=>rowInt(input,3,200)),
  row('dailyLimit','하루에 만드는 스킬 초안 수 상한.','1 ~ 50 (기본 5)',input=>rowInt(input,1,50)),
  row('staleDays','승인된 워크숍 스킬을 이 기간 동안 읽지 않으면 정리 후보로 표시합니다(삭제는 소유자만).','7 ~ 3650일 (기본 60)',input=>rowInt(input,7,3650)),
 ];
}

/** Lets every native run use the approved skills: skill_read, and the index tool_search finds them in, added to what is already installed. Call after installAgentOSSettings. */
export function installSkillWorkshop(agent:{runTools:(run:NativeRunContext)=>AgentTool[];extraGuide:(role:NativeRole)=>string;skillCatalog?:()=>{name:string;description:string}[];skillIndex?:(role:NativeRole)=>{name:string;description:string}[]},workshop:SkillWorkshop){
 const tools=agent.runTools;
 // `/skill:name` and its autocomplete list the same skills skill_read can open.
 agent.skillCatalog=()=>[...builtinSkills('main'),...workshop.approved()].map(item=>({name:item.name,description:item.description}));
 agent.skillIndex=role=>workshop.skills(role);
 agent.runTools=run=>[...tools(run),...workshop.tools(run)];
}

/** Owner-only routes (agent-route-policy: 'deny'). Reads need the owner session; every change also needs the owner CSRF token. */
export function registerSkillWorkshopRoutes(app:FastifyInstance,{workshop,auth}:{workshop:SkillWorkshop;auth:AuthService}):void{
 const read=async(request:FastifyRequest)=>auth.ownerPrincipal(requestHeaders(request));
 const change=async(request:FastifyRequest)=>auth.requireOwnerMutation(requestHeaders(request));
 const id=(request:FastifyRequest)=>z.uuid().parse((request.params as {id?:unknown}).id);
 app.get('/api/skill-workshop',async(request,reply)=>{reply.header('cache-control','no-store');return workshop.view(await read(request));});
 app.put('/api/skill-workshop/settings',{bodyLimit:4096},async request=>{const principal=await change(request);if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','스킬 워크숍은 소유자만 관리할 수 있습니다.',403);return workshop.updateSettings(request.body);});
 app.post('/api/skill-workshop/:id/approve',async request=>workshop.approve(await change(request),id(request)));
 app.post('/api/skill-workshop/:id/reject',async request=>workshop.reject(await change(request),id(request)));
 app.post('/api/skill-workshop/:id/revert',async request=>workshop.revert(await change(request),id(request)));
 app.delete('/api/skill-workshop/:id',async request=>workshop.remove(await change(request),id(request)));
}

/**
 * Skills shipped with AgentOS (always available, not drafts): the cross-family adversarial review for coding work, the plugin
 * guide and the agent panes guide (agentos-panes). Read once from their SKILL.md next to this file; a missing file is skipped. Main and coding runs see them; task runs do not.
 */
const shippedSkillFiles=[
 {dir:'./adversarial-review-skill/',roles:['main','coding']},
 // The code review of the 보안 점검 (security-review.ts): its sub-agents are task runs.
 {dir:'./security-review-skill/',roles:['main','coding','task']},
 {dir:'./plugin-dev-skill/',roles:['main','coding']},
 {dir:'./office-skill/',roles:['main','coding']},
 // Agent sessions as panes (native-panes.ts): every role, since sub-agents read and wait for their siblings too.
 {dir:'./agentos-panes-skill/',roles:['main','coding','task']},
] as const;
let shippedCache:{name:string;description:string;content:string;roles:readonly string[]}[]|undefined;
export function builtinSkills(role:NativeRole){
 shippedCache??=shippedSkillFiles.flatMap(entry=>{
  try{
   const content=readFileSync(new URL(entry.dir+'SKILL.md',import.meta.url),'utf8');
   const head=/^---\n([\s\S]*?)\n---/.exec(content)?.[1]??'';
   const name=/^name:\s*(.+)$/m.exec(head)?.[1]?.trim(),description=/^description:\s*(.+)$/m.exec(head)?.[1]?.trim();
   return name&&description?[{name,description,content,roles:entry.roles}]:[];
  }catch{return [];}
 });
 return shippedCache.filter(item=>item.roles.includes(role));
}
