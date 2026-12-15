import {createHmac,randomBytes} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {MigrationApplyInput,type MigrationApplyResult,type MigrationConflictMode,type MigrationCounts,type MigrationItem,type MigrationItemResult,type MigrationItemStatus,type MigrationOutcome,type MigrationScan,type MigrationSourceScan} from '@agent-os/contracts/agent-migration';
import {AgentVaultImporter} from './agent-vault-import.ts';
import {readHermes,readOpenClaw,type Candidate,type ChannelPayload,type ChatChannel,type SourceReading} from './agent-migration-sources.ts';
import {findSkillFiles,importSkills,resolveSkillFolder,scanSkills} from './skill-import.ts';
import type {SkillWorkshop} from './skill-workshop.ts';

/*
 * OpenClaw / Hermes Agent → AgentOS settings migration (owner only; routes in agent-migration-routes.ts, readers in
 * agent-migration-sources.ts, contracts in packages/contracts/src/agent-migration.ts).
 *
 * Every write goes through the service the owner's own screens use, so the same validation and audit apply:
 *   credentials → ModelConnectionService.importCredential (format openclaw-auth-profiles) · channels → Discord/Telegram/Slack
 *   ChannelService.update (saved switched off) · documents → AgentVaultImporter (Agent Vault notes, credential-looking text refused)
 *   · cron jobs → AutomationService.create (switched off) · skills → importSkills (도구·스킬 app) · MCP → McpServerService.create
 *   (switched off, every tool "승인 필요").
 * Things are saved switched off on purpose: the source agent may still be running with the same bot token or schedule.
 *
 * Idempotency: a private ledger (`agent-migration.json` in Control's private store) keeps, per item, an HMAC fingerprint of what
 * was copied (salt generated once, stored with it) and the AgentOS id it became. An unchanged item shows as 이미 가져옴 and is not
 * copied again; a changed one shows as a conflict. Secret values are never returned, logged or written outside the target service.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
type LoginAuthority={signal?:AbortSignal;assertCurrent:()=>Promise<void>};
interface DiscordStatusLike {enabled:boolean;tokenSet:boolean;allowedUserIds:string[];allowedChannels:{guildId:string;channelId:string;requireMention:boolean}[]}
interface TelegramStatusLike {enabled:boolean;tokenSet:boolean;allowedUserIds:string[];allowedChats:{chatId:string;requireMention:boolean}[]}
interface SlackStatusLike {enabled:boolean;botTokenSet:boolean;appTokenSet:boolean;allowedUserIds:string[];allowedChannels:{channelId:string;requireMention:boolean}[]}
interface ChannelDep<S> {status():S;update(input:unknown):Promise<unknown>}

export interface AgentMigrationDeps {
 /** Control's private store (0600): the ledger lives here. */
 store:Store;
 /** Canonical AgentOS private directories: never read as a source. */
 protectedRoots:readonly string[];
 /** Source homes; fixed in production (~/.openclaw, ~/.hermes), temporary folders in tests. Never taken from HTTP. */
 homes?:{openclaw?:string;hermes?:string};
 home?:string;
 models?:{connections():Promise<{items:readonly {id:string;providerId?:string;label?:string}[]}>;importCredential(input:unknown,authority:LoginAuthority):Promise<{id:string}>};
 discord?:ChannelDep<DiscordStatusLike>|undefined;
 telegram?:ChannelDep<TelegramStatusLike>|undefined;
 slack?:ChannelDep<SlackStatusLike>|undefined;
 automations?:{list():{items:readonly {id:string;name:string}[];timezone:string};create(input:unknown,createdBy:'owner'):Promise<{id:string}>;update(id:string,input:unknown,by:'owner'):Promise<unknown>}|undefined;
 skills?:Pick<SkillWorkshop,'add'|'named'>|undefined;
 vault?:{tool(name:string,args:Record<string,unknown>):Promise<Record<string,unknown>>;bundle?:string|undefined}|undefined;
 vaultProject?:string;
 mcp?:{list():{items:readonly {id:string;name:string}[]};create(input:unknown):Promise<{id:string}>;update(id:string,input:unknown):Promise<{id:string}>}|undefined;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
}

const ledgerKey='agent-migration.json';
const LedgerEntry=z.object({fingerprint:z.string(),ref:z.string().nullable(),at:z.string(),secretsOmitted:z.boolean().optional()}).strict();
const Ledger=z.object({version:z.literal(1),salt:z.string().regex(/^[a-f0-9]{64}$/),entries:z.record(z.string(),LedgerEntry)}).strict();
type Ledger=z.infer<typeof Ledger>;
type LedgerEntry=z.infer<typeof LedgerEntry>;

interface SkillCandidate extends Candidate {skill:{root:string;rel:string;name:string;existingOrigin:string|null;existingSource:string|null;exists:boolean}}
interface Evaluated {candidate:Candidate|SkillCandidate;item:MigrationItem;existingId:string|null}

const allModes:MigrationConflictMode[]=['skip','overwrite','both'];
const union=<T>(left:readonly T[],right:readonly T[],key:(value:T)=>string)=>{const seen=new Set(left.map(key));return [...left,...right.filter(value=>{const id=key(value);if(seen.has(id))return false;seen.add(id);return true;})];};
const errorText=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/\s+/g,' ').slice(0,300);

export class AgentMigrationService {
 private ledger:Ledger|undefined;
 private running=false;
 constructor(private readonly deps:AgentMigrationDeps){}
 private owner(principal:Principal){requireOwner(principal);if(principal.delegated)throw new AppError('forbidden','설정 마이그레이션은 소유자만 실행할 수 있습니다.',403);}
 private get homes(){const home=this.deps.home??homedir();return {openclaw:this.deps.homes?.openclaw??join(home,'.openclaw'),hermes:this.deps.homes?.hermes??join(home,'.hermes')};}
 private timezone(){try{return this.deps.automations?.list().timezone??Intl.DateTimeFormat().resolvedOptions().timeZone;}catch{return 'UTC';}}

 private async loadLedger():Promise<Ledger>{
  if(this.ledger)return this.ledger;
  const text=await this.deps.store.get(ledgerKey);
  if(text){try{this.ledger=Ledger.parse(JSON.parse(text));return this.ledger;}catch{/* unreadable: start a new one, items show as not imported */}}
  this.ledger={version:1,salt:randomBytes(32).toString('hex'),entries:{}};
  return this.ledger;
 }
 private async record(id:string,entry:LedgerEntry){const ledger=await this.loadLedger();ledger.entries[id]=entry;await this.deps.store.set(ledgerKey,JSON.stringify(ledger));}
 private fingerprint(ledger:Ledger,candidate:Candidate|SkillCandidate){
  const body='skill' in candidate?{skill:{root:candidate.skill.root,rel:candidate.skill.rel,name:candidate.skill.name},detail:candidate.detail}:candidate.payload??{label:candidate.label,detail:candidate.detail,unsupported:candidate.unsupported};
  return createHmac('sha256',Buffer.from(ledger.salt,'hex')).update(candidate.id+'\n'+JSON.stringify(body)).digest('hex').slice(0,16);
 }

 /** Skills of every skill folder of the sources, as scanned by the 도구·스킬 app's folder import. */
 private async skillCandidates(readings:SourceReading[]):Promise<SkillCandidate[]>{
  const out:SkillCandidate[]=[];
  for(const reading of readings)for(const root of reading.skillRoots){
   let resolved:string;
   try{resolved=await resolveSkillFolder(root.path,{protectedRoots:this.deps.protectedRoots,home:this.deps.home});}catch{continue;}
   if(!this.deps.skills){
    const {paths}=await findSkillFiles(resolved,{protectedRoots:this.deps.protectedRoots});
    if(paths.length)out.push({id:root.source+':skill:'+root.key+':*',source:root.source,category:'skill',label:root.label+'의 스킬 '+paths.length+'개',detail:'',sourcePath:resolved,target:'도구·스킬',secret:false,unsupported:'스킬 기능을 쓸 수 없습니다.',skill:{root:resolved,rel:'',name:'',existingOrigin:null,existingSource:null,exists:false}});
    continue;
   }
   const scan=await scanSkills(this.deps.skills,{path:resolved},{protectedRoots:this.deps.protectedRoots,home:this.deps.home});
   reading.paths.push(scan.root);
   if(scan.truncated)reading.warnings.push(root.label+': 스킬이 많아 일부만 보여 줍니다.');
   for(const found of scan.items){
    const existing=found.name?await this.deps.skills.named(found.name):undefined;
    out.push({id:root.source+':skill:'+root.key+':'+found.path,source:root.source,category:'skill',label:found.name||found.path,detail:(found.description||'').slice(0,300),sourcePath:join(scan.root,found.path),target:'도구·스킬 (스킬 라이브러리)',secret:false,
     ...found.problem?{unsupported:found.problem}:{},
     skill:{root:scan.root,rel:found.path,name:found.name,exists:!!existing,existingOrigin:existing?.origin??null,existingSource:existing?.source??null}});
   }
  }
  return out;
 }

 /** Statuses of every candidate against the ledger and the AgentOS services. */
 private async evaluate(candidates:(Candidate|SkillCandidate)[]):Promise<Evaluated[]>{
  const ledger=await this.loadLedger(),out:Evaluated[]=[];
  const connections=this.deps.models&&candidates.some(item=>item.category==='credential')?(await this.deps.models.connections()).items:[];
  const automations=this.deps.automations?.list().items??[],servers=this.deps.mcp?.list().items??[];
  // Documents: what the Agent Vault importer would do with each (duplicate by content hash, credential-looking text refused).
  const documentActions=new Map<string,{action:string;reason:string|null;ref:string|null}>();
  const documents=candidates.filter(item=>item.category==='document'&&item.payload?.kind==='document');
  if(documents.length&&this.deps.vault){
   try{
    const plan=await this.importer(documents).preview({id:'agent-migration',kind:'owner',permissions:['*'],prefixes:[]});
    for(const item of plan.items)documentActions.set(item.sourceId,{action:item.action,reason:item.reason,ref:item.ref});
   }catch(error){for(const item of documents)documentActions.set(item.id,{action:'error',reason:'Agent Vault를 확인하지 못했습니다: '+errorText(error),ref:null});}
  }
  for(const candidate of candidates){
   const fingerprint=this.fingerprint(ledger,candidate),entry=ledger.entries[candidate.id];
   let status:MigrationItemStatus='ready',reason:string|null=candidate.unsupported??null,modes:MigrationConflictMode[]=[],existingId:string|null=null,ref:string|null=entry?.ref??null;
   const same=entry?.fingerprint===fingerprint;
   const conflict=(why:string,allowed:MigrationConflictMode[]=allModes)=>{status='conflict';reason=why;modes=allowed;};
   if(candidate.unsupported)status='unsupported';
   else switch(candidate.category){
    case 'credential':{
     if(!this.deps.models){status='unsupported';reason='모델 연결 기능을 쓸 수 없습니다.';break;}
     const label=candidate.payload?.kind==='credential'?candidate.payload.label:'';
     const byRef=entry?.ref?connections.find(item=>item.id===entry.ref):undefined,byLabel=connections.find(item=>item.label===label);
     existingId=byRef?.id??byLabel?.id??null;
     if(byRef&&same){status='imported';reason='모델 연결 "'+(byRef.label??byRef.id)+'"로 가져왔습니다.';}
     else if(byRef)conflict('가져온 뒤 원본 자격 증명이 바뀌었습니다.');
     else if(byLabel)conflict('같은 이름의 모델 연결이 이미 있습니다.');
     break;
    }
    case 'channel':{
     const channel=candidate.payload?.kind==='channel'?candidate.payload.channel:undefined,dep=channel?this.channel(channel):undefined;
     if(!channel||!dep){status='unsupported';reason='이 채널 연결 기능을 쓸 수 없습니다.';break;}
     const summary=this.channelSummary(channel);
     if(entry&&same&&!entry.secretsOmitted){status='imported';reason='채널 설정에 저장했습니다 (켜기는 채널 설정에서).';}
     else if(entry?.secretsOmitted&&same)conflict('토큰 없이 가져왔습니다. 덮어쓰기로 토큰까지 옮길 수 있습니다.');
     else if(summary.configured)conflict('AgentOS에 이미 설정된 연결이 있습니다 ('+summary.text+'). 둘 다: 허용 목록을 합치고 AgentOS의 토큰을 유지합니다.');
     break;
    }
    case 'document':{
     if(!this.deps.vault){status='unsupported';reason='Agent Vault가 이 컴퓨터에 없습니다.';break;}
     const action=documentActions.get(candidate.id);
     if(!action||action.action==='error'){status='unsupported';reason=action?.reason??'Agent Vault를 확인하지 못했습니다.';}
     else if(action.action==='duplicate'){status='imported';reason=action.reason;ref=action.ref??ref;}
     else if(action.action==='credential'||action.action==='skipped'){status='unsupported';reason=action.reason;}
     else if(entry&&!same)reason='가져온 뒤 원본이 바뀌었습니다. 바뀐 내용이 새 노트로 추가됩니다.';
     break;
    }
    case 'automation':{
     if(!this.deps.automations){status='unsupported';reason='자동화 기능을 쓸 수 없습니다.';break;}
     const name=candidate.payload?.kind==='automation'?candidate.payload.input.name:'';
     const byRef=entry?.ref?automations.find(item=>item.id===entry.ref):undefined,byName=automations.find(item=>item.name===name);
     existingId=byRef?.id??byName?.id??null;
     if(byRef&&same){status='imported';reason='자동화 "'+byRef.name+'"로 가져왔습니다 (꺼진 상태로 만들어졌습니다).';}
     else if(byRef)conflict('가져온 뒤 원본 작업이 바뀌었습니다.');
     else if(byName)conflict('같은 이름의 자동화가 이미 있습니다.');
     break;
    }
    case 'mcp':{
     if(!this.deps.mcp){status='unsupported';reason='MCP 서버 기능을 쓸 수 없습니다.';break;}
     const name=candidate.payload?.kind==='mcp'?candidate.payload.name:'';
     const byRef=entry?.ref?servers.find(item=>item.id===entry.ref):undefined,byName=servers.find(item=>item.name===name);
     existingId=byRef?.id??byName?.id??null;
     if(byRef&&same&&!entry?.secretsOmitted){status='imported';reason='MCP 서버 "'+byRef.name+'"로 가져왔습니다.';}
     else if(byRef)conflict(entry?.secretsOmitted?'비밀값 없이 가져왔습니다. 덮어쓰기로 값까지 옮길 수 있습니다.':'가져온 뒤 원본 정의가 바뀌었습니다.');
     else if(byName)conflict('같은 이름의 MCP 서버가 이미 있습니다.');
     break;
    }
    case 'skill':{
     const skill=(candidate as SkillCandidate).skill;
     if(!skill.exists)break;
     // Imported from this very file before (by the migration or the 도구·스킬 app's folder import) and unchanged since.
     if(skill.existingOrigin===join(skill.root,skill.rel)&&(!entry||same)){status='imported';reason='스킬 "'+skill.name+'"로 가져왔습니다.';ref=skill.name;}
     else if(skill.existingSource==='workshop')conflict('스킬 워크숍이 만든 같은 이름의 스킬이 있어 덮어쓸 수 없습니다.',['skip']);
     else conflict(skill.existingOrigin===join(skill.root,skill.rel)?'가져온 뒤 원본 스킬이 바뀌었습니다.':'같은 이름의 스킬이 이미 있습니다.',['skip','overwrite']);
     break;
    }
    default:status='unsupported';reason=reason??'옮길 수 없는 항목입니다.';
   }
   const item:MigrationItem={id:candidate.id,source:candidate.source,category:candidate.category,label:candidate.label.slice(0,200),detail:candidate.detail.slice(0,500),sourcePath:candidate.sourcePath.slice(0,1000),target:candidate.target,
    status,reason:reason?String(reason).slice(0,500):null,conflictModes:modes,secret:candidate.secret,fingerprint,importedAt:entry?.at??null,ref:ref?ref.slice(0,500):null};
   out.push({candidate,item,existingId});
  }
  return out;
 }
 private channel(channel:ChatChannel):ChannelDep<unknown>|undefined{return channel==='discord'?this.deps.discord:channel==='telegram'?this.deps.telegram:this.deps.slack;}
 private channelSummary(channel:ChatChannel):{configured:boolean;text:string}{
  if(channel==='slack'){const status=this.deps.slack!.status();const tokens=status.botTokenSet||status.appTokenSet;return {configured:tokens||status.allowedUserIds.length>0,text:(tokens?'토큰 있음':'토큰 없음')+' · 허용 사용자 '+status.allowedUserIds.length+'명'};}
  const status=channel==='discord'?this.deps.discord!.status():this.deps.telegram!.status();
  return {configured:status.tokenSet||status.allowedUserIds.length>0,text:(status.tokenSet?'토큰 있음':'토큰 없음')+' · 허용 사용자 '+status.allowedUserIds.length+'명'};
 }
 private importer(documents:Candidate[]){
  return new AgentVaultImporter(this.deps.vault!,{sources:{knowledge:async()=>({items:documents.flatMap(item=>item.payload?.kind==='document'?[{sourceId:item.id,title:item.payload.title,content:item.payload.content,type:item.payload.docType}]:[])})},...this.deps.vault!.bundle?{bundle:this.deps.vault!.bundle}:{},...this.deps.vaultProject?{project:this.deps.vaultProject}:{}});
 }

 private async collect():Promise<{readings:SourceReading[];evaluated:Evaluated[]}>{
  const options={protectedRoots:this.deps.protectedRoots,...this.deps.home?{home:this.deps.home}:{}},zone=this.timezone();
  const readings=await Promise.all([readOpenClaw(this.homes.openclaw,options,zone),readHermes(this.homes.hermes,options,zone)]);
  const skills=await this.skillCandidates(readings);
  const evaluated=await this.evaluate([...readings.flatMap(reading=>reading.candidates),...skills]);
  return {readings,evaluated};
 }

 /** Read-only preview of both sources. */
 async scan(principal:Principal):Promise<MigrationScan>{
  this.owner(principal);
  const {readings,evaluated}=await this.collect();
  const counts:MigrationCounts={ready:0,imported:0,conflict:0,unsupported:0};
  for(const {item} of evaluated)counts[item.status]++;
  const sources:MigrationSourceScan[]=readings.map(reading=>({source:reading.source,label:reading.label,detected:reading.detected,root:reading.root,paths:[...new Set(reading.paths)].slice(0,200),
   items:evaluated.filter(entry=>entry.item.source===reading.source).map(entry=>entry.item),warnings:[...new Set(reading.warnings)].slice(0,50).map(text=>text.slice(0,500))}));
  return {generatedAt:new Date().toISOString(),sources,counts};
 }

 /** Copies the chosen items; each one reports its own outcome. One run at a time. */
 async apply(principal:Principal,input:unknown):Promise<MigrationApplyResult>{
  this.owner(principal);
  const parsed=MigrationApplyInput.safeParse(input);
  if(!parsed.success)throw new AppError('invalid_input','가져올 항목 선택이 올바르지 않습니다.',422);
  if(this.running)throw new AppError('revision_conflict','다른 마이그레이션이 진행 중입니다. 끝난 뒤 다시 실행하세요.',409);
  this.running=true;
  try{return await this.run(principal,parsed.data);}finally{this.running=false;}
 }
 private async run(principal:Principal,body:z.output<typeof MigrationApplyInput>):Promise<MigrationApplyResult>{
  const {evaluated}=await this.collect(),byId=new Map(evaluated.map(entry=>[entry.item.id,entry]));
  // Every secret value seen in the sources: redacted from any message that leaves this method.
  const secrets=new Set<string>();
  for(const {candidate} of evaluated){const payload=candidate.payload;
   if(payload?.kind==='credential')for(const value of Object.values(payload.record))if(typeof value==='string'&&value.length>=8)secrets.add(value);
   if(payload?.kind==='channel')for(const value of Object.values(payload.tokens))if(value)secrets.add(value);
   if(payload?.kind==='mcp')for(const entry of [...(payload.input.env as {value:string}[]|undefined)??[],...(payload.input.headers as {value:string}[]|undefined)??[]])if(entry.value.length>=8)secrets.add(entry.value);
  }
  const redact=(text:string)=>{let out=text;for(const secret of secrets)out=out.split(secret).join('***');return out.slice(0,500);};
  const results:MigrationItemResult[]=[],documents:{entry:Evaluated;mode:MigrationConflictMode|undefined}[]=[];
  const result=(entry:Evaluated,outcome:MigrationOutcome,message:string|null,ref:string|null=null)=>{results.push({id:entry.item.id,source:entry.item.source,category:entry.item.category,label:entry.item.label,outcome,message:message?redact(message):null,ref});};
  const seen=new Set<string>();
  const order=['credential','channel','mcp','skill','automation','document','setting'];
  const selections=body.items.filter(item=>{if(seen.has(item.id))return false;seen.add(item.id);return true;})
   .sort((a,b)=>order.indexOf(byId.get(a.id)?.item.category??'setting')-order.indexOf(byId.get(b.id)?.item.category??'setting'));
  for(const selection of selections){
   const entry=byId.get(selection.id);
   if(!entry){results.push({id:selection.id.slice(0,300),source:selection.id.startsWith('hermes:')?'hermes':'openclaw',category:'setting',label:selection.id.slice(0,200),outcome:'failed',message:'원본에서 이 항목을 찾지 못했습니다. 다시 스캔하세요.',ref:null});continue;}
   const {item}=entry;
   if(selection.fingerprint&&selection.fingerprint!==item.fingerprint){result(entry,'failed','스캔 이후 원본이 바뀌었습니다. 다시 스캔해 확인한 뒤 실행하세요.');continue;}
   if(item.status==='unsupported'){result(entry,'unsupported',item.reason);continue;}
   if(item.status==='imported'){result(entry,'already',item.reason,item.ref);continue;}
   const mode=item.status==='conflict'?selection.conflict??'skip':undefined;
   if(mode==='skip'){result(entry,'skipped','AgentOS에 이미 있는 것을 유지했습니다.');continue;}
   if(mode&&!item.conflictModes.includes(mode)){result(entry,'failed','이 항목에서는 고를 수 없는 처리 방법입니다.');continue;}
   if(body.secrets==='omit'&&item.category==='credential'){result(entry,'skipped','비밀값을 옮기지 않기로 해서 건너뛰었습니다.');continue;}
   if(item.category==='document'){documents.push({entry,mode});continue;}
   try{
    const outcome=await this.applyOne(principal,entry,mode,body.secrets==='omit');
    result(entry,'imported',outcome.message,outcome.ref);
   }catch(error){result(entry,'failed',error instanceof AppError?error.message:'가져오지 못했습니다: '+errorText(error));}
  }
  if(documents.length){
   const ledger=await this.loadLedger();
   try{
    const importer=this.importer(documents.map(item=>item.entry.candidate)),plan=await importer.preview(principal),done=await importer.apply(principal,plan.planId);
    const bySource=new Map(done.items.map(item=>[item.sourceId,item]));
    for(const {entry} of documents){
     const outcome=bySource.get(entry.item.id);
     if(!outcome){result(entry,'failed','Agent Vault 결과가 없습니다.');continue;}
     if(outcome.outcome==='created'||outcome.outcome==='duplicate')await this.record(entry.item.id,{fingerprint:this.fingerprint(ledger,entry.candidate),ref:outcome.ref,at:new Date().toISOString()});
     if(outcome.outcome==='created')result(entry,'imported','Agent Vault 노트로 저장했습니다.',outcome.ref);
     else if(outcome.outcome==='duplicate')result(entry,'already',outcome.reason??'같은 내용이 이미 있습니다.',outcome.ref);
     else if(outcome.outcome==='credential')result(entry,'unsupported',outcome.reason??outcome.error);
     else if(outcome.outcome==='skipped')result(entry,'skipped',outcome.reason);
     else result(entry,'failed',outcome.error??'저장하지 못했습니다.');
    }
   }catch(error){for(const {entry} of documents)result(entry,'failed',error instanceof AppError?error.message:'Agent Vault에 저장하지 못했습니다: '+errorText(error));}
  }
  const counts:Record<MigrationOutcome,number>={imported:0,already:0,skipped:0,failed:0,unsupported:0};
  for(const item of results)counts[item.outcome]++;
  await this.deps.audit?.('agent_migration.applied',{counts,items:results.map(item=>({id:item.id,outcome:item.outcome}))}).catch(()=>undefined);
  return {finishedAt:new Date().toISOString(),results,counts};
 }

 private async applyOne(principal:Principal,entry:Evaluated,mode:MigrationConflictMode|undefined,omitSecrets:boolean):Promise<{message:string;ref:string|null}>{
  const {candidate,item,existingId}=entry,ledger=await this.loadLedger(),fingerprint=this.fingerprint(ledger,candidate),at=new Date().toISOString();
  const payload=candidate.payload;
  if(candidate.category==='skill'){
   const skill=(candidate as SkillCandidate).skill;
   const outcome=await importSkills(this.deps.skills!,principal,{path:skill.root,items:[skill.rel],overwrite:mode==='overwrite'},{protectedRoots:this.deps.protectedRoots,home:this.deps.home});
   const imported=outcome.imported[0];
   if(!imported)throw new AppError('invalid_input',outcome.skipped[0]?.reason??'스킬을 가져오지 못했습니다.',422);
   await this.record(item.id,{fingerprint,ref:imported.name,at});
   return {message:imported.replaced?'기존 스킬을 바꿨습니다.':'스킬 라이브러리에 추가했습니다.',ref:imported.name};
  }
  switch(payload?.kind){
   case 'credential':{
    const models=this.deps.models!;
    const connectionId=mode==='overwrite'?existingId:null;
    const label=mode==='both'?(payload.label+' (가져옴)').slice(0,200):payload.label;
    const connection=await models.importCredential({format:'openclaw-auth-profiles',providerId:payload.providerId,profileId:payload.profileId,label,record:payload.record,...connectionId?{connectionId}:{}},{assertCurrent:async()=>{}});
    await this.record(item.id,{fingerprint,ref:connection.id,at});
    return {message:connectionId?'기존 모델 연결의 자격 증명을 바꿨습니다.':'모델 연결을 만들었습니다.',ref:connection.id};
   }
   case 'channel':{
    await this.applyChannel(payload,mode,omitSecrets);
    await this.record(item.id,{fingerprint,ref:payload.channel,at,...omitSecrets&&item.secret?{secretsOmitted:true}:{}});
    const note=omitSecrets&&item.secret?' 토큰은 옮기지 않았습니다.':'';
    return {message:(mode==='both'?'허용 목록을 합쳤습니다.':'채널 설정에 저장했습니다.')+' 연결은 채널 설정에서 켜세요.'+note,ref:payload.channel};
   }
   case 'automation':{
    const automations=this.deps.automations!;
    if(mode==='overwrite'&&existingId){
     const {enabled:_enabled,...rest}=payload.input;
     await automations.update(existingId,{...rest,notify:rest.notify??null},'owner');
     await this.record(item.id,{fingerprint,ref:existingId,at});
     return {message:'기존 자동화를 바꿨습니다 (켜짐/꺼짐은 그대로).',ref:existingId};
    }
    const name=mode==='both'?(payload.input.name+' 2').slice(0,120):payload.input.name;
    const created=await automations.create({...payload.input,name},'owner');
    await this.record(item.id,{fingerprint,ref:created.id,at});
    return {message:'꺼진 자동화로 만들었습니다. 확인한 뒤 자동화 앱에서 켜세요.',ref:created.id};
   }
   case 'mcp':{
    const mcp=this.deps.mcp!;
    const input={...payload.input,...omitSecrets?{...('env' in payload.input?{env:[]}:{}),...('headers' in payload.input?{headers:[]}:{})}:{}};
    let id:string,name=payload.name;
    if(mode==='overwrite'&&existingId)id=(await mcp.update(existingId,{name,...input})).id;
    else{
     if(mode==='both'){const taken=new Set(mcp.list().items.map(server=>server.name));const base=name.slice(0,20).replace(/-$/,'');for(let index=2;index<100&&taken.has(name);index++)name=base+'-'+index;}
     id=(await mcp.create({name,...input})).id;
    }
    await this.record(item.id,{fingerprint,ref:id,at,...omitSecrets&&item.secret?{secretsOmitted:true}:{}});
    return {message:'MCP 서버 "'+name+'"를 꺼진 상태(도구마다 승인 필요)로 등록했습니다.'+(omitSecrets&&item.secret?' 환경 변수·헤더 값은 옮기지 않았습니다.':''),ref:id};
   }
   default:throw new AppError('invalid_input','옮길 수 없는 항목입니다.',422);
  }
 }

 private async applyChannel(payload:ChannelPayload,mode:MigrationConflictMode|undefined,omitSecrets:boolean){
  const tokens=omitSecrets?{}:payload.tokens,merge=mode==='both';
  if(payload.channel==='discord'){
   const dep=this.deps.discord!,current=dep.status();
   const token=merge&&current.tokenSet?undefined:tokens.token;
   const allowedUserIds=(merge?union(current.allowedUserIds,payload.allowedUserIds,id=>id):payload.allowedUserIds).slice(0,20);
   const channels=(merge?union(current.allowedChannels.map(item=>({guildId:item.guildId,channelId:item.channelId,requireMention:item.requireMention})),payload.discordChannels,item=>item.channelId):payload.discordChannels).slice(0,50);
   const enabled=current.enabled&&(current.tokenSet||!!token);
   const input={enabled,...token?{token}:{},allowedUserIds,...channels.length?{allowedChannels:channels}:{}};
   try{await dep.update(input);}
   catch(error){
    // Channels are checked with Discord when saved; when that fails, save the rest and say so.
    if(!channels.length)throw error;
    await dep.update({enabled,...token?{token}:{},allowedUserIds});
    throw new AppError('partial','토큰과 허용 사용자는 저장했지만 서버 채널은 Discord에서 확인하지 못해 저장하지 않았습니다 (봇을 켠 뒤 채널 설정에서 추가하세요).',207);
   }
   return;
  }
  if(payload.channel==='telegram'){
   const dep=this.deps.telegram!,current=dep.status();
   const token=merge&&current.tokenSet?undefined:tokens.token;
   const allowedUserIds=(merge?union(current.allowedUserIds,payload.allowedUserIds,id=>id):payload.allowedUserIds).slice(0,20);
   const chats=(merge?union(current.allowedChats.map(item=>({chatId:item.chatId,requireMention:item.requireMention})),payload.telegramChats,item=>item.chatId):payload.telegramChats).slice(0,50);
   await dep.update({enabled:current.enabled&&(current.tokenSet||!!token),...token?{token}:{},allowedUserIds,...chats.length?{allowedChats:chats}:{}});
   return;
  }
  const dep=this.deps.slack!,current=dep.status();
  const keep=merge&&(current.botTokenSet||current.appTokenSet);
  const botToken=keep?undefined:tokens.botToken,appToken=keep?undefined:tokens.appToken;
  const allowedUserIds=(merge?union(current.allowedUserIds,payload.allowedUserIds,id=>id):payload.allowedUserIds).slice(0,20);
  const channels=(merge?union(current.allowedChannels.map(item=>({channelId:item.channelId,requireMention:item.requireMention})),payload.slackChannels,item=>item.channelId):payload.slackChannels).slice(0,50);
  const tokensReady=(current.botTokenSet||!!botToken)&&(current.appTokenSet||!!appToken);
  await dep.update({enabled:current.enabled&&tokensReady,...botToken?{botToken}:{},...appToken?{appToken}:{},allowedUserIds,...channels.length?{allowedChannels:channels}:{}});
 }
}
