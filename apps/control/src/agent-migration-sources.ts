import {constants} from 'node:fs';
import {copyFile,lstat,mkdtemp,open,readdir,realpath,rm,stat} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {basename,isAbsolute,join,relative,resolve,sep} from 'node:path';
import JSON5 from 'json5';
import {parse as parseYaml} from 'yaml';
import type {MigrationCategory,MigrationSource} from '@agent-os/contracts/agent-migration';
import {expandCron,parseCron,validTimezone,type AutomationInput} from '@agent-os/contracts/automation';

/*
 * Readers of an OpenClaw (~/.openclaw) and a Hermes Agent (~/.hermes) installation for the settings migration (agent-migration.ts).
 * READ ONLY: nothing here writes, renames, locks or opens a source file for writing. SQLite stores (OpenClaw keeps auth profiles,
 * cron jobs and pairing allow lists in SQLite since 2026.9) are cloned into a private temporary folder first (APFS clone, else a
 * copy) and only the clone is opened, so the source database, its WAL and its shared-memory file are never touched.
 *
 * Formats (see the report for the URLs):
 *  OpenClaw: openclaw.json (JSON5) — channels.discord|telegram|slack, mcp.servers, models.providers.*.apiKey, agents.defaults/entries
 *            (workspace, model); <agentDir>/auth-profiles.json or <agentDir>/openclaw-agent.sqlite auth_profile_store; .env;
 *            cron/jobs.json or state/openclaw.sqlite cron_jobs; state/openclaw.sqlite channel_pairing_allow_entries;
 *            <workspace>/{AGENTS,SOUL,USER,IDENTITY,TOOLS,MEMORY}.md and memory/*.md; skills/ and <workspace>/skills/.
 *  Hermes:   config.yaml (model, mcp_servers, telegram/slack/discord), .env (API keys, *_BOT_TOKEN, *_ALLOWED_USERS), auth.json
 *            (OAuth pools: not copied), SOUL.md, memories/*.md, skills/, cron/jobs.json.
 */

export type ChatChannel='discord'|'telegram'|'slack';
export interface CredentialPayload {kind:'credential';providerId:string;profileId:string;label:string;record:Record<string,unknown>}
export interface ChannelPayload {
 kind:'channel';channel:ChatChannel;
 /** discord token / telegram token / slack botToken+appToken. */
 tokens:{token?:string;botToken?:string;appToken?:string};
 allowedUserIds:string[];
 discordChannels:{guildId:string;channelId:string;requireMention:boolean}[];
 telegramChats:{chatId:string;requireMention:boolean}[];
 slackChannels:{channelId:string;requireMention:boolean}[];
}
export interface DocumentPayload {kind:'document';title:string;content:string;docType:'reference'|'concept'}
export interface AutomationPayload {kind:'automation';input:AutomationInput}
export interface McpPayload {kind:'mcp';name:string;input:Record<string,unknown>;omittedWithoutSecrets:number}
export type Payload=CredentialPayload|ChannelPayload|DocumentPayload|AutomationPayload|McpPayload;

/** One thing found in a source. `unsupported` items carry no payload. Secrets live only in `payload`, never in label/detail. */
export interface Candidate {
 id:string;source:MigrationSource;category:MigrationCategory;label:string;detail:string;sourcePath:string;target:string;
 secret:boolean;unsupported?:string;payload?:Payload;
}
export interface SkillRoot {source:MigrationSource;key:string;label:string;path:string}
export interface SourceReading {
 source:MigrationSource;label:string;detected:boolean;root:string;paths:string[];warnings:string[];
 candidates:Candidate[];skillRoots:SkillRoot[];
}
export interface ReadOptions {
 /** Canonical directories never read (AgentOS private state). */
 protectedRoots:readonly string[];
 /** Home folder for ~ in paths found in the source (default os.homedir()). */
 home?:string;
}

type Row=Record<string,unknown>;
const maxConfigBytes=4*1024*1024,maxDocBytes=256*1024,maxDocs=200;
const record=(value:unknown):Row|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Row:undefined;
const list=(value:unknown):unknown[]=>Array.isArray(value)?value:[];
const text=(value:unknown):string|undefined=>typeof value==='string'&&value.trim()?value.trim():undefined;
const inside=(base:string,path:string)=>{const rel=relative(base,path);return rel===''||!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel);};
const unique=<T>(values:T[])=>[...new Set(values)];
const message=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/\s+/g,' ').slice(0,200);

class Reader {
 readonly paths=new Set<string>();readonly warnings:string[]=[];
 constructor(readonly options:ReadOptions){}
 private async allowed(path:string):Promise<string|undefined>{
  let real:string;try{real=await realpath(path);}catch{return undefined;}
  if(this.options.protectedRoots.some(base=>inside(base,real))){this.warnings.push('AgentOS 비공개 상태 경로는 읽지 않습니다: '+path);return undefined;}
  return real;
 }
 async exists(path:string){return !!await this.allowed(path);}
 async isDir(path:string){const real=await this.allowed(path);if(!real)return false;try{return (await stat(real)).isDirectory();}catch{return false;}}
 /** A regular file's text (read-only, O_NOFOLLOW on the resolved path), undefined when missing, too big or not a file. */
 async read(path:string,max=maxConfigBytes):Promise<string|undefined>{
  const real=await this.allowed(path);if(!real)return undefined;
  const file=await open(real,constants.O_RDONLY|constants.O_NOFOLLOW).catch(()=>null);if(!file)return undefined;
  try{
   const info=await file.stat();
   if(!info.isFile())return undefined;
   if(info.size>max){this.warnings.push(basename(path)+' 파일이 너무 커서 읽지 않았습니다 ('+Math.round(info.size/1024)+'KB).');return undefined;}
   this.paths.add(path);return await file.readFile('utf8');
  }finally{await file.close();}
 }
 async dir(path:string):Promise<string[]>{const real=await this.allowed(path);if(!real)return [];try{return (await readdir(real)).sort();}catch{return [];}}
 /**
  * Runs `work` on a private clone of an SQLite database (with its -wal and -shm), never on the source. The clone is opened
  * read-write so SQLite can apply the cloned WAL to it; the source stays byte-for-byte unchanged.
  */
 async sqlite<T>(path:string,work:(db:import('node:sqlite').DatabaseSync)=>T):Promise<T|undefined>{
  const real=await this.allowed(path);if(!real)return undefined;
  const info=await lstat(real).catch(()=>null);if(!info?.isFile())return undefined;
  const dir=await mkdtemp(join(tmpdir(),'agentos-migration-'));
  try{
   const target=join(dir,'clone.sqlite');
   for(const suffix of ['','-wal','-shm']){
    try{await copyFile(real+suffix,target+suffix,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);}
    catch(error){if(suffix==='')throw error;}
   }
   const {DatabaseSync}=await import('node:sqlite');
   const db=new DatabaseSync(target);
   try{this.paths.add(path);return work(db);}finally{db.close();}
  }catch(error){this.warnings.push(basename(path)+'을(를) 읽지 못했습니다 (원본 에이전트가 쓰는 중일 수 있습니다): '+message(error));return undefined;}
  finally{await rm(dir,{recursive:true,force:true});}
 }
 expand(path:string){const home=this.options.home??homedir();return path==='~'?home:path.startsWith('~/')?join(home,path.slice(2)):path;}
}

/** KEY=VALUE lines (optional `export`, quotes, trailing comments). */
export function parseDotenv(source:string):Record<string,string>{
 const out:Record<string,string>={};
 for(const raw of source.split(/\r?\n/)){
  const line=raw.trim();if(!line||line.startsWith('#'))continue;
  const match=/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);if(!match)continue;
  let value=match[2]!;
  if(/^"[^]*"$/.test(value)||/^'[^]*'$/.test(value))value=value.slice(1,-1);else value=value.replace(/\s+#.*$/,'').trim();
  out[match[1]!]=value;
 }
 return out;
}

/** A secret field: a literal, `${NAME}` from the source's .env, or an OpenClaw SecretRef {source:'env',id}. Other references are not resolved. */
interface Secret {value?:string;reference?:string}
export function secretOf(value:unknown,env:Record<string,string>):Secret{
 if(typeof value==='string'){
  const trimmed=value.trim();if(!trimmed)return {};
  const ref=/^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if(ref)return env[ref[1]!]?{value:env[ref[1]!]!}:{reference:'환경 변수 '+ref[1]+' (원본 .env에 없음)'};
  if(trimmed.includes('${'))return {reference:'템플릿 값'};
  if(/^(?:env:|file:|exec:|keychain:|op:\/\/)/.test(trimmed))return {reference:trimmed.slice(0,trimmed.indexOf(':'))+' 참조'};
  return {value:trimmed};
 }
 const ref=record(value);
 if(ref&&typeof ref.source==='string'){
  if(ref.source==='env'&&typeof ref.id==='string')return env[ref.id]?{value:env[ref.id]!}:{reference:'환경 변수 '+ref.id+' (원본 .env에 없음)'};
  return {reference:ref.source+' SecretRef'};
 }
 return {};
}

/** Provider API-key environment variables both agents read, mapped to AgentOS (pi-ai) provider ids. */
export const providerEnv:Record<string,string>={
 OPENAI_API_KEY:'openai',ANTHROPIC_API_KEY:'anthropic',GEMINI_API_KEY:'google',GOOGLE_API_KEY:'google',OPENROUTER_API_KEY:'openrouter',
 XAI_API_KEY:'xai',GROQ_API_KEY:'groq',MISTRAL_API_KEY:'mistral',DEEPSEEK_API_KEY:'deepseek',CEREBRAS_API_KEY:'cerebras',
 TOGETHER_API_KEY:'together',FIREWORKS_API_KEY:'fireworks',MOONSHOT_API_KEY:'moonshotai',ZAI_API_KEY:'zai',NVIDIA_API_KEY:'nvidia',MINIMAX_API_KEY:'minimax',
};
const providerLabel=(id:string)=>({openai:'OpenAI',anthropic:'Anthropic',google:'Google Gemini',openrouter:'OpenRouter',xai:'xAI'} as Record<string,string>)[id]??id;
const slug=(value:string)=>value.toLowerCase().replace(/[^a-z0-9._:@+-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80)||'item';

/* ------------------------------------------------------------------ credentials */
const oauthFields=['access','refresh','expires','idToken','clientId','authorizationScope','grantedScope','projectId','accountId','chatgptPlanType','subscriptionType','rateLimitTier','authFlow'];
/** An OpenClaw auth profile as the credential import takes it (only the fields its strict schema allows), or why it cannot be copied. */
function profileRecord(profile:Row,provider:string):{record?:Record<string,unknown>;reason?:string;kind:string}{
 const type=text(profile.type)??text(profile.mode)??'';
 const meta={provider,...text(profile.email)?{email:text(profile.email)}:{},...text(profile.displayName)?{displayName:text(profile.displayName)}:{}};
 if(type==='api_key'){
  if(profile.keyRef!==undefined&&profile.key===undefined)return {kind:'API 키',reason:'키가 SecretRef(keyRef)로만 저장되어 있습니다. AgentOS 모델 연결에서 같은 참조로 직접 연결하세요.'};
  const key=text(profile.key);if(!key)return {kind:'API 키',reason:'키 값이 없습니다.'};
  return {kind:'API 키',record:{...meta,type:'api_key',key}};
 }
 if(type==='token'){
  if(profile.tokenRef!==undefined&&profile.token===undefined)return {kind:'토큰',reason:'토큰이 SecretRef(tokenRef)로만 저장되어 있습니다.'};
  const token=text(profile.token);if(!token)return {kind:'토큰',reason:'토큰 값이 없습니다.'};
  const expires=typeof profile.expires==='number'?profile.expires:undefined;
  if(expires!==undefined&&expires<=Date.now())return {kind:'토큰',reason:'토큰이 만료되었습니다. AgentOS에서 다시 로그인하세요.'};
  return {kind:'토큰',record:{...meta,type:'token',token,...expires!==undefined?{expires}:{}}};
 }
 if(type==='oauth'){
  if(!text(profile.access)||!text(profile.refresh)||typeof profile.expires!=='number')return {kind:'OAuth',reason:'OAuth 기록에 access/refresh/expires가 없습니다 (설정 파일의 프로필 이름만 있음).'};
  const out:Record<string,unknown>={...meta,type:'oauth'};
  for(const field of oauthFields)if(profile[field]!==undefined&&(typeof profile[field]==='string'||typeof profile[field]==='number'))out[field]=profile[field];
  return {kind:'OAuth',record:out};
 }
 return {kind:type||'알 수 없음',reason:'지원하지 않는 자격 증명 형식입니다 ('+(type||'type 없음')+').'};
}
function profilesOf(store:unknown):[string,Row][]{
 const value=record(store);if(!value)return [];
 const profiles=record(value.profiles);
 if(profiles)return Object.entries(profiles).flatMap(([id,item])=>record(item)?[[id,record(item)!] as [string,Row]]:[]);
 // Legacy flat map {provider:{apiKey}} (openclaw doctor --fix rewrites it to provider:default).
 return Object.entries(value).flatMap(([provider,item])=>{const row=record(item);return row&&typeof row.apiKey==='string'?[[provider+':default',{type:'api_key',provider,key:row.apiKey}] as [string,Row]]:[];});
}
function credentialCandidate(source:MigrationSource,origin:string,profileId:string,provider:string,profile:Row,path:string):Candidate{
 const {record:value,reason,kind}=profileRecord(profile,provider);
 const label=providerLabel(provider)+' '+kind+' ('+profileId+')';
 const base={id:source+':credential:'+slug(provider)+':'+slug(profileId)+(origin?':'+slug(origin):''),source,category:'credential' as const,label,sourcePath:path,target:'모델 연결 (자격 증명 가져오기)',secret:true};
 if(!value)return {...base,detail:kind+' · '+provider,unsupported:reason!};
 return {...base,detail:kind+' 있음 · 공급자 '+provider,payload:{kind:'credential',providerId:provider,profileId:(profileId.includes(':')?profileId:provider+':'+profileId).slice(0,256).replace(/[^a-zA-Z0-9._:@+-]/g,'-'),label:(source==='openclaw'?'OpenClaw':'Hermes')+' · '+label,record:value}};
}
function envCredentials(source:MigrationSource,env:Record<string,string>,path:string):Candidate[]{
 const out:Candidate[]=[],seen=new Set<string>();
 for(const [name,provider] of Object.entries(providerEnv)){
  const value=env[name]?.trim();if(!value||seen.has(provider+value))continue;seen.add(provider+value);
  out.push({id:source+':credential:'+provider+':env-'+name.toLowerCase(),source,category:'credential',label:providerLabel(provider)+' API 키 ('+name+')',detail:'.env의 '+name+' · 공급자 '+provider,sourcePath:path,target:'모델 연결 (자격 증명 가져오기)',secret:true,
   payload:{kind:'credential',providerId:provider,profileId:provider+':'+source+'-env',label:(source==='openclaw'?'OpenClaw':'Hermes')+' · '+providerLabel(provider)+' API 키',record:{type:'api_key',provider,key:value}}});
 }
 for(const name of Object.keys(env))if(/_API_KEY$/.test(name)&&!providerEnv[name]&&env[name]?.trim())
  out.push({id:source+':credential:env-'+name.toLowerCase(),source,category:'credential',label:name,detail:'.env의 API 키',sourcePath:path,target:'모델 연결',secret:false,unsupported:'어느 AgentOS 모델 공급자의 키인지 정할 수 없습니다. 모델 연결에서 공급자를 골라 직접 입력하세요.'});
 return out;
}

/* ------------------------------------------------------------------ channels */
const discordId=(value:unknown)=>{const raw=String(value??'').trim().replace(/^(?:discord|user|member):/i,'').replace(/^<@!?/,'').replace(/>$/,'');return /^\d{5,25}$/.test(raw)?raw:undefined;};
const telegramId=(value:unknown)=>{const raw=String(value??'').trim().replace(/^(?:telegram|tg|user):/i,'');return /^\d{1,16}$/.test(raw)?raw:undefined;};
const slackId=(value:unknown)=>{const raw=String(value??'').trim().replace(/^(?:slack|user):/i,'').replace(/^<@/,'').replace(/>$/,'');return /^[UW][A-Z0-9]{2,20}$/.test(raw)?raw:undefined;};
const idsOf=(values:unknown[],parse:(value:unknown)=>string|undefined)=>unique(values.flatMap(value=>Array.isArray(value)?value:typeof value==='string'?value.split(','):value===undefined||value===null?[]:[value]).map(parse).filter((id):id is string=>!!id));
const wildcard=(values:unknown[])=>values.flatMap(value=>Array.isArray(value)?value:typeof value==='string'?value.split(','):[]).some(value=>String(value).trim()==='*');

function channelCandidate(source:MigrationSource,channel:ChatChannel,path:string,payload:ChannelPayload,notes:string[],tokenProblem?:string):Candidate|undefined{
 const tokenCount=Object.values(payload.tokens).filter(Boolean).length;
 if(!tokenCount&&!payload.allowedUserIds.length&&!payload.discordChannels.length&&!payload.telegramChats.length&&!payload.slackChannels.length&&!tokenProblem)return undefined;
 if(payload.allowedUserIds.length>20){notes.push('허용 사용자 '+payload.allowedUserIds.length+'명 중 20명만 옮깁니다');payload.allowedUserIds=payload.allowedUserIds.slice(0,20);}
 const places=payload.discordChannels.length||payload.telegramChats.length||payload.slackChannels.length;
 const name={discord:'Discord',telegram:'Telegram',slack:'Slack'}[channel];
 const detail=[tokenCount?(channel==='slack'?'토큰 '+tokenCount+'개 있음':'봇 토큰 있음'):'봇 토큰 없음',tokenProblem,'허용 사용자 '+payload.allowedUserIds.length+'명',places?(channel==='telegram'?'그룹 ':'채널 ')+places+'개':null,...notes].filter(Boolean).join(' · ');
 return {id:source+':channel:'+channel,source,category:'channel',label:name+' 봇',detail:detail.slice(0,500),sourcePath:path,target:name+' 연결 설정 (꺼진 상태로 저장)',secret:tokenCount>0,payload};
}
const emptyChannel=(channel:ChatChannel):ChannelPayload=>({kind:'channel',channel,tokens:{},allowedUserIds:[],discordChannels:[],telegramChats:[],slackChannels:[]});

/* ------------------------------------------------------------------ automations */
const clampTimeout=(seconds:unknown)=>typeof seconds==='number'&&Number.isFinite(seconds)?Math.min(1800,Math.max(1,Math.round(seconds))):undefined;
const shellQuote=(value:string)=>/^[A-Za-z0-9_./:=@%+,-]+$/.test(value)?value:"'"+value.replaceAll("'","'\\''")+"'";
function cronTrigger(expr:string,zone:string|undefined,fallbackZone:string):{trigger?:AutomationInput['trigger'];reason?:string}{
 try{parseCron(expandCron(expr));}catch(error){return {reason:'AgentOS 크론으로 옮길 수 없는 일정입니다: '+message(error)};}
 const timezone=zone&&validTimezone(zone)?zone:fallbackZone;
 return {trigger:{type:'cron',expr,timezone,missed:'skip'}};
}
function everyTrigger(ms:number,fallbackZone:string){
 const minutes=ms/60_000;
 if(!Number.isInteger(minutes)||minutes<1)return {reason:'간격('+ms+'ms)을 분 단위로 나타낼 수 없습니다.'};
 const expr=minutes%60===0?'@every '+minutes/60+'h':'@every '+minutes+'m';
 return cronTrigger(expr,undefined,fallbackZone);
}
const automationName=(name:string,source:MigrationSource)=>(name.trim()||'이름 없는 작업').slice(0,100)+' ('+(source==='openclaw'?'OpenClaw':'Hermes')+')';

function openClawJob(job:Row,path:string,zone:string):Candidate{
 const id=text(job.id)??text(job.name)??'job',name=text(job.name)??text(job.displayName)??id;
 const base={id:'openclaw:automation:'+slug(id),source:'openclaw' as const,category:'automation' as const,label:name.slice(0,200),sourcePath:path,target:'자동화 (꺼진 상태로 생성)',secret:false};
 const schedule=record(job.schedule)??{},payload=record(job.payload)??{},kind=text(payload.kind)??'';
 const when=schedule.kind==='cron'?'크론 '+String(schedule.expr??'')+(schedule.tz?' ('+schedule.tz+')':''):schedule.kind==='every'?'매 '+Math.round(Number(schedule.everyMs)/60000)+'분':schedule.kind==='at'?'한 번 ('+String(schedule.at??'')+')':'일정 없음';
 const detail=[when,kind==='agentTurn'?'에이전트 지시':kind==='command'?'명령 실행':kind==='systemEvent'?'시스템 이벤트':kind,job.enabled===false?'원본에서 꺼짐':'원본에서 켜짐'].join(' · ').slice(0,500);
 const out={...base,detail};
 if(kind==='heartbeat')return {...out,unsupported:'하트비트 작업입니다. AgentOS에는 같은 개념이 없습니다 (필요하면 자동화로 직접 만드세요).'};
 const trigger=schedule.kind==='cron'&&typeof schedule.expr==='string'?cronTrigger(schedule.expr,text(schedule.tz),zone):schedule.kind==='every'&&typeof schedule.everyMs==='number'?everyTrigger(schedule.everyMs,zone):{reason:schedule.kind==='at'?'한 번만 실행하는 예약은 옮기지 않습니다.':'일정 형식을 알 수 없습니다.'};
 if(!trigger.trigger)return {...out,unsupported:trigger.reason!};
 let action:AutomationInput['action'];
 if(kind==='agentTurn'||kind==='systemEvent'){
  const prompt=text(payload.message)??text(payload.text);
  if(!prompt)return {...out,unsupported:'지시문이 비어 있습니다.'};
  if(prompt.length>8000)return {...out,unsupported:'지시문이 8000자를 넘습니다.'};
  action={type:'agent',prompt,sessionMode:'dedicated'};
 }else if(kind==='command'){
  const argv=list(payload.argv).filter((item):item is string=>typeof item==='string');
  if(!argv.length)return {...out,unsupported:'명령(argv)이 비어 있습니다.'};
  const command=argv.map(shellQuote).join(' ');if(command.length>4000)return {...out,unsupported:'명령이 4000자를 넘습니다.'};
  const timeoutSec=clampTimeout(payload.timeoutSeconds);
  action={type:'command',command,...text(payload.cwd)?{cwd:text(payload.cwd)!}:{},...timeoutSec?{timeoutSec}:{}};
 }else return {...out,unsupported:'작업 종류('+(kind||'없음')+')를 옮길 수 없습니다.'};
 const delivery=record(job.delivery),notify=delivery?.mode==='announce'&&(delivery.channel===undefined||delivery.channel==='discord'||delivery.channel==='last')?{when:'always' as const,target:'dm' as const}:undefined;
 return {...out,payload:{kind:'automation',input:{name:automationName(name,'openclaw'),enabled:false,trigger:trigger.trigger,action,...notify?{notify}:{},overlap:'skip'}}};
}
function hermesJob(job:Row,path:string,zone:string):Candidate{
 const id=text(job.id)??text(job.name)??'job',name=text(job.name)??id;
 const base={id:'hermes:automation:'+slug(id),source:'hermes' as const,category:'automation' as const,label:name.slice(0,200),sourcePath:path,target:'자동화 (꺼진 상태로 생성)',secret:false};
 const schedule=record(job.schedule)??{},skills=unique([...list(job.skills),job.skill].filter((item):item is string=>typeof item==='string'&&!!item.trim()));
 const detail=[String(job.schedule_display??schedule.display??schedule.expr??''),skills.length?'스킬 '+skills.join(', '):null,job.enabled===false?'원본에서 꺼짐':'원본에서 켜짐'].filter(Boolean).join(' · ').slice(0,500);
 const out={...base,detail};
 if(job.no_agent===true||text(job.script))return {...out,unsupported:'스크립트 작업입니다. 스크립트 경로·인터프리터를 확인해야 해서 자동으로 옮기지 않습니다.'};
 const trigger=schedule.kind==='cron'&&typeof schedule.expr==='string'?cronTrigger(schedule.expr,text(job.timezone),zone):schedule.kind==='interval'&&typeof schedule.minutes==='number'?everyTrigger(schedule.minutes*60_000,zone):{reason:schedule.kind==='once'?'한 번만 실행하는 예약은 옮기지 않습니다.':'일정 형식을 알 수 없습니다.'};
 if(!trigger.trigger)return {...out,unsupported:trigger.reason!};
 const prompt=text(job.prompt);
 let action:AutomationInput['action'];
 if(skills.length===1&&/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(skills[0]!)&&skills[0]!.length<=120)action={type:'skill',skill:skills[0]!,task:(prompt??'스킬의 절차를 실행하세요.').slice(0,8000),sessionMode:'dedicated'};
 else{
  const text_=(skills.length?'다음 스킬을 차례로 사용하세요: '+skills.join(', ')+'\n\n':'')+(prompt??'');
  if(!text_.trim())return {...out,unsupported:'지시문이 비어 있습니다.'};
  if(text_.length>8000)return {...out,unsupported:'지시문이 8000자를 넘습니다.'};
  action={type:'agent',prompt:text_.trim(),sessionMode:'dedicated'};
 }
 const deliver=String(job.deliver??''),notify=/discord/.test(deliver)?{when:'always' as const,target:'dm' as const}:undefined;
 return {...out,payload:{kind:'automation',input:{name:automationName(name,'hermes'),enabled:false,trigger:trigger.trigger,action,...notify?{notify}:{},overlap:'skip'}}};
}

/* ------------------------------------------------------------------ MCP */
const mcpName=(name:string)=>name.toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'').slice(0,24).replace(/-$/,'')||'server';
function mcpCandidate(source:MigrationSource,name:string,server:Row,env:Record<string,string>,path:string):Candidate{
 const base={id:source+':mcp:'+slug(name),source,category:'mcp' as const,label:name.slice(0,200),sourcePath:path,target:'MCP 서버 (꺼짐 · 승인 필요)'};
 const command=text(server.command),url=text(server.url)??text(server.baseUrl);
 const args=list(server.args).filter((item):item is string=>typeof item==='string');
 if([command,...args].some(item=>item&&/agentos-computer-mcp|agent-os-standalone-control/.test(item)))return {...base,detail:'AgentOS 도구 브리지',secret:false,unsupported:'원본 에이전트가 AgentOS 도구를 쓰던 연결입니다. AgentOS에는 필요 없습니다.'};
 if(server.auth==='oauth'||record(server.oauth))return {...base,detail:url??'',secret:false,unsupported:'OAuth로 로그인하는 MCP 서버는 AgentOS에서 다시 등록해야 합니다.'};
 const secrets=(value:unknown)=>Object.entries(record(value)??{}).map(([key,item])=>({key,...secretOf(item,env)}));
 const timeout=typeof server.requestTimeoutMs==='number'?server.requestTimeoutMs:typeof server.timeout==='number'?server.timeout*1000:undefined;
 const common={label:name.slice(0,80),enabled:false,requireApproval:true,...timeout?{timeoutMs:Math.min(600_000,Math.max(1000,Math.round(timeout)))}:{}};
 const notes:string[]=[];
 if(command){
  const env=secrets(server.env),kept=env.filter(item=>item.value!==undefined),dropped=env.length-kept.length;
  if(dropped)notes.push('환경 변수 '+dropped+'개는 참조를 풀 수 없어 빼고 옮깁니다');
  const input={transport:'stdio',command,args,...text(server.cwd)?{cwd:text(server.cwd)}:{},env:kept.map(item=>({name:item.key,value:item.value!})),...common};
  return {...base,detail:['stdio · '+basename(command),kept.length?'환경 변수 '+kept.length+'개(값 비공개)':null,...notes].filter(Boolean).join(' · '),secret:kept.length>0,payload:{kind:'mcp',name:mcpName(name),input,omittedWithoutSecrets:kept.length}};
 }
 if(url){
  const headers=secrets(server.headers),kept=headers.filter(item=>item.value!==undefined),dropped=headers.length-kept.length;
  if(dropped)notes.push('헤더 '+dropped+'개는 참조를 풀 수 없어 빼고 옮깁니다');
  const transport=server.transport==='sse'||server.type==='sse'?'sse':'http';
  let host='';try{host=new URL(url).host;}catch{return {...base,detail:'주소 형식 오류',secret:false,unsupported:'MCP 서버 주소를 해석할 수 없습니다.'};}
  return {...base,detail:[transport+' · '+host,kept.length?'헤더 '+kept.length+'개(값 비공개)':null,...notes].filter(Boolean).join(' · '),secret:kept.length>0,payload:{kind:'mcp',name:mcpName(name),input:{transport,url,headers:kept.map(item=>({name:item.key,value:item.value!})),...common},omittedWithoutSecrets:kept.length}};
 }
 return {...base,detail:'',secret:false,unsupported:'command나 url이 없는 MCP 정의입니다.'};
}

/* ------------------------------------------------------------------ documents */
const ruleFiles=['AGENTS.md','SOUL.md','USER.md','IDENTITY.md','TOOLS.md','MEMORY.md'];
async function documents(reader:Reader,source:MigrationSource,origin:string,dir:string,files:readonly string[],memoryDir:string|undefined,out:Candidate[],sourceLabel:string){
 const add=async(path:string,name:string,docType:'reference'|'concept')=>{
  if(out.filter(item=>item.category==='document').length>=maxDocs)return;
  const real=await reader.read(path,maxDocBytes);
  const label=sourceLabel+(origin?' '+origin:'')+' · '+name;
  const base={id:source+':document:'+slug(origin||'root')+':'+slug(name),source,category:'document' as const,label:label.slice(0,200),sourcePath:path,target:'Agent Vault 노트',secret:false};
  if(real===undefined){if(await reader.exists(path))out.push({...base,detail:'',unsupported:'파일이 너무 크거나 읽을 수 없습니다 (최대 '+maxDocBytes/1024+'KB).'});return;}
  if(!real.trim())return;
  out.push({...base,detail:Math.max(1,Math.round(Buffer.byteLength(real)/1024))+'KB · '+(docType==='reference'?'에이전트 지침':'메모리'),payload:{kind:'document',title:label.slice(0,200),content:real,docType}});
 };
 for(const name of files)await add(join(dir,name),name,name==='MEMORY.md'?'concept':'reference');
 if(memoryDir)for(const name of await reader.dir(memoryDir))if(/\.md$/i.test(name))await add(join(memoryDir,name),(basename(memoryDir)+'/'+name),'concept');
}

/* ================================================================== OpenClaw */
export async function readOpenClaw(root:string,options:ReadOptions,timezone:string):Promise<SourceReading>{
 const reader=new Reader(options),candidates:Candidate[]=[],skillRoots:SkillRoot[]=[];
 const reading=(detected:boolean):SourceReading=>({source:'openclaw',label:'OpenClaw',detected,root,paths:[...reader.paths],warnings:reader.warnings,candidates,skillRoots});
 if(!await reader.isDir(root))return reading(false);
 const configPath=join(root,'openclaw.json');
 let config:Row={};
 const configText=await reader.read(configPath);
 if(configText!==undefined){
  try{config=record(JSON5.parse(configText))??{};}catch(error){reader.warnings.push('openclaw.json을 해석하지 못했습니다: '+message(error));}
  if(configText.includes('$include'))reader.warnings.push('openclaw.json의 $include 파일은 해석하지 않습니다. 포함된 설정은 목록에 없을 수 있습니다.');
 }else reader.warnings.push('openclaw.json이 없습니다.');
 const envPath=join(root,'.env'),envText=await reader.read(envPath),env=envText?parseDotenv(envText):{};

 // Credentials: per-agent auth profile stores (JSON or SQLite), configured provider keys, provider keys in .env.
 const agentIds=unique([...(await reader.dir(join(root,'agents'))).filter(name=>!name.startsWith('.'))]);
 const seen=new Set<string>(),storeProfileIds=new Set<string>();
 for(const agent of agentIds){
  const dir=join(root,'agents',agent,'agent');
  const stores:{path:string;profiles:[string,Row][]}[]=[];
  const jsonPath=join(dir,'auth-profiles.json'),json=await reader.read(jsonPath);
  if(json!==undefined){try{stores.push({path:jsonPath,profiles:profilesOf(JSON.parse(json))});}catch(error){reader.warnings.push(jsonPath+'을(를) 해석하지 못했습니다: '+message(error));}}
  const sqlitePath=join(dir,'openclaw-agent.sqlite');
  const rows=await reader.sqlite(sqlitePath,db=>{
   const exists=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_profile_store'").get();
   return exists?db.prepare('SELECT store_json FROM auth_profile_store').all() as {store_json:string}[]:[];
  });
  for(const row of rows??[]){try{stores.push({path:sqlitePath,profiles:profilesOf(JSON.parse(row.store_json))});}catch{reader.warnings.push(sqlitePath+'의 자격 증명 기록을 해석하지 못했습니다.');}}
  for(const store of stores)for(const [profileId,profile] of store.profiles){
   const provider=text(profile.provider)??profileId.split(':')[0]!;
   storeProfileIds.add(profileId);
   const key=provider+'|'+profileId+'|'+JSON.stringify(profile);if(seen.has(key))continue;seen.add(key);
   candidates.push(credentialCandidate('openclaw',agent,profileId,provider,profile,store.path));
  }
 }
 const providers=record(record(config.models)?.providers)??{};
 for(const [provider,value] of Object.entries(providers)){
  const apiKey=record(value)?.apiKey;if(apiKey===undefined)continue;
  // An auth profile id ("openai:manual") names a profile listed on its own, not a key.
  if(typeof apiKey==='string'&&(Object.hasOwn(record(record(config.auth)?.profiles)??{},apiKey.trim())||/^[a-z0-9][a-z0-9-]*:[A-Za-z0-9._@+-]+$/.test(apiKey.trim())))continue;
  const secret=secretOf(apiKey,env);
  if(secret.value&&Object.values(providerEnv).includes(provider)&&Object.entries(env).some(([name,item])=>providerEnv[name]===provider&&item===secret.value))continue;
  candidates.push(secret.value
   ?credentialCandidate('openclaw','config',provider+':config',provider,{type:'api_key',provider,key:secret.value},configPath)
   :{id:'openclaw:credential:'+slug(provider)+':config',source:'openclaw',category:'credential',label:providerLabel(provider)+' API 키 (models.providers)',detail:'공급자 '+provider,sourcePath:configPath,target:'모델 연결',secret:true,unsupported:'키가 '+(secret.reference??'빈 값')+'이라 값을 읽을 수 없습니다.'});
 }
 candidates.push(...envCredentials('openclaw',env,envPath));
 const configured=record(record(config.auth)?.profiles)??{};
 for(const [profileId,meta] of Object.entries(configured)){
  if(storeProfileIds.has(profileId))continue;
  const row=record(meta)??{};
  candidates.push({id:'openclaw:credential:'+slug(profileId)+':profile',source:'openclaw',category:'credential',label:providerLabel(text(row.provider)??profileId.split(':')[0]!)+' ('+profileId+')',detail:'openclaw.json의 auth.profiles 항목 · '+(text(row.mode)??''),sourcePath:configPath,target:'모델 연결',secret:false,
   unsupported:text(row.mode)==='oauth'?'OAuth 자격 증명 본문이 프로필 저장소에 없습니다 (macOS 키체인 또는 CLI 저장소). AgentOS 모델 연결에서 다시 로그인하세요.':'자격 증명 본문이 프로필 저장소에 없습니다. AgentOS 모델 연결에서 다시 입력하세요.'});
 }

 // Chat channels (+ pairing allow lists kept in state/openclaw.sqlite or legacy credentials/<channel>-allowFrom.json).
 const statePath=join(root,'state','openclaw.sqlite');
 const pairing=await reader.sqlite(statePath,db=>{
  const has=(table:string)=>!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return {
   allow:has('channel_pairing_allow_entries')?db.prepare('SELECT channel_key,entry FROM channel_pairing_allow_entries ORDER BY sort_order').all() as {channel_key:string;entry:string}[]:[],
   jobs:has('cron_jobs')?db.prepare('SELECT job_id,job_json FROM cron_jobs ORDER BY sort_order').all() as {job_id:string;job_json:string}[]:[],
  };
 });
 const paired=async(channel:ChatChannel)=>{
  const values:unknown[]=(pairing?.allow??[]).filter(row=>row.channel_key===channel).map(row=>row.entry);
  for(const name of await reader.dir(join(root,'credentials')))if(name.startsWith(channel+'-')&&name.endsWith('-allowFrom.json')||name===channel+'-allowFrom.json'){
   const body=await reader.read(join(root,'credentials',name),256*1024);
   try{const parsed=body?JSON.parse(body):undefined;values.push(...list(record(parsed)?.allowFrom),...list(parsed));}catch{/* unreadable list: skipped */}
  }
  return values;
 };
 const channels=record(config.channels)??{};
 const accountOf=(value:Row)=>{const accounts=record(value.accounts);return record(accounts?.default)??(accounts?record(Object.values(accounts)[0]):undefined)??{};};
 {
  const value=record(channels.discord);
  if(value){
   const account=accountOf(value),payload=emptyChannel('discord'),notes:string[]=[];
   const token=secretOf(value.token??account.token,env);if(token.value)payload.tokens.token=token.value;
   const allowSources=[value.allowFrom,record(value.dm)?.allowFrom,account.allowFrom,record(account.dm)?.allowFrom,...await paired('discord')];
   if(wildcard(allowSources))notes.push('모든 사용자 허용(*)은 옮기지 않습니다');
   const guildUsers:unknown[]=[];
   for(const [guildId,guild] of Object.entries(record(value.guilds)??record(account.guilds)??{})){
    const row=record(guild)??{};guildUsers.push(row.users);
    if(!/^\d{5,25}$/.test(guildId))continue;
    for(const [channelId,item] of Object.entries(record(row.channels)??{})){
     const channel=record(item)??{};
     if(channel.allow===false||channel.enabled===false||!/^\d{5,25}$/.test(channelId))continue;
     payload.discordChannels.push({guildId,channelId,requireMention:typeof channel.requireMention==='boolean'?channel.requireMention:row.requireMention===true});
    }
   }
   payload.allowedUserIds=idsOf([...allowSources,...guildUsers],discordId);
   if(payload.discordChannels.length>50){notes.push('채널 50개까지만 옮깁니다');payload.discordChannels=payload.discordChannels.slice(0,50);}
   const item=channelCandidate('openclaw','discord',configPath,payload,notes,token.reference?'토큰이 '+token.reference+'이라 옮길 수 없음':undefined);if(item)candidates.push(item);
  }
 }
 {
  const value=record(channels.telegram);
  if(value){
   const account=accountOf(value),payload=emptyChannel('telegram'),notes:string[]=[];
   const token=secretOf(value.botToken??account.botToken??value.token,env);if(token.value)payload.tokens.token=token.value;
   if(!token.value&&(text(value.tokenFile)||text(account.tokenFile)))notes.push('tokenFile로 지정된 토큰은 옮기지 않습니다');
   const allowSources=[value.allowFrom,value.groupAllowFrom,account.allowFrom,account.groupAllowFrom,...await paired('telegram')];
   if(wildcard(allowSources))notes.push('모든 사용자 허용(*)은 옮기지 않습니다');
   payload.allowedUserIds=idsOf(allowSources,telegramId);
   for(const [chatId,group] of Object.entries(record(value.groups)??record(account.groups)??{})){
    const row=record(group)??{};if(!/^-?\d{1,20}$/.test(chatId)||row.enabled===false)continue;
    payload.telegramChats.push({chatId,requireMention:typeof row.requireMention==='boolean'?row.requireMention:true});
   }
   payload.telegramChats=payload.telegramChats.slice(0,50);
   const item=channelCandidate('openclaw','telegram',configPath,payload,notes,token.reference?'토큰이 '+token.reference+'이라 옮길 수 없음':undefined);if(item)candidates.push(item);
  }
 }
 {
  const value=record(channels.slack);
  if(value){
   const account=accountOf(value),payload=emptyChannel('slack'),notes:string[]=[];
   const bot=secretOf(value.botToken??account.botToken,env),app=secretOf(value.appToken??account.appToken,env);
   if(bot.value)payload.tokens.botToken=bot.value;if(app.value)payload.tokens.appToken=app.value;
   const allowSources=[value.allowFrom,record(value.dm)?.allowFrom,account.allowFrom,...await paired('slack')];
   if(wildcard(allowSources))notes.push('모든 사용자 허용(*)은 옮기지 않습니다');
   payload.allowedUserIds=idsOf(allowSources,slackId);
   for(const [channelId,item] of Object.entries(record(value.channels)??record(account.channels)??{})){
    const row=record(item)??{};if(!/^[CGD][A-Z0-9]{2,20}$/.test(channelId)||row.allow===false||row.enabled===false)continue;
    payload.slackChannels.push({channelId,requireMention:typeof row.requireMention==='boolean'?row.requireMention:true});
   }
   payload.slackChannels=payload.slackChannels.slice(0,50);
   const problem=bot.reference||app.reference?'토큰이 참조형이라 옮길 수 없음':undefined;
   const item=channelCandidate('openclaw','slack',configPath,payload,notes,problem);if(item)candidates.push(item);
  }
 }
 for(const name of Object.keys(channels))if(!['discord','telegram','slack','defaults','modelByChannel'].includes(name))
  candidates.push({id:'openclaw:channel:'+slug(name),source:'openclaw',category:'channel',label:name+' 채널',detail:'channels.'+name,sourcePath:configPath,target:'—',secret:false,unsupported:'AgentOS는 Discord·Telegram·Slack만 연결합니다.'});

 // Workspace documents (instructions and memory) of every configured agent.
 const agents=record(config.agents)??{},defaults=record(agents.defaults)??{};
 const workspaces=new Map<string,string>();
 const addWorkspace=(name:string,path:unknown)=>{const value=text(path);if(!value)return;const full=resolve(reader.expand(value));if(![...workspaces.values()].includes(full))workspaces.set(name,full);};
 addWorkspace('main',defaults.workspace??join(root,'workspace'));
 for(const [id,entry] of Object.entries(record(agents.entries)??{}))addWorkspace(id,record(entry)?.workspace);
 for(const entry of list(agents.list)){const row=record(entry);if(row&&text(row.id))addWorkspace(text(row.id)!,row.workspace);}
 for(const [name,dir] of workspaces){
  if(!await reader.isDir(dir))continue;
  await documents(reader,'openclaw',name,dir,ruleFiles,join(dir,'memory'),candidates,'OpenClaw');
  skillRoots.push({source:'openclaw',key:'workspace-'+slug(name),label:'워크스페이스 '+name,path:join(dir,'skills')});
 }
 skillRoots.unshift({source:'openclaw',key:'managed',label:'~/.openclaw/skills',path:join(root,'skills')});

 // Cron jobs: legacy cron/jobs.json and the SQLite store; the same id once.
 const jobs=new Map<string,{job:Row;path:string}>();
 const legacyPath=join(root,'cron','jobs.json'),legacy=await reader.read(legacyPath);
 if(legacy!==undefined){try{const parsed=JSON5.parse(legacy);for(const job of Array.isArray(parsed)?parsed:list(record(parsed)?.jobs)){const row=record(job);if(row)jobs.set(text(row.id)??String(jobs.size),{job:row,path:legacyPath});}}catch(error){reader.warnings.push('cron/jobs.json을 해석하지 못했습니다: '+message(error));}}
 for(const row of pairing?.jobs??[]){try{const job=record(JSON.parse(row.job_json));if(job&&!jobs.has(row.job_id))jobs.set(row.job_id,{job,path:statePath});}catch{reader.warnings.push('예약 작업 '+row.job_id.slice(0,8)+'을(를) 해석하지 못했습니다.');}}
 for(const {job,path} of jobs.values())candidates.push(openClawJob(job,path,timezone));

 // MCP servers.
 for(const [name,server] of Object.entries(record(record(config.mcp)?.servers)??{})){const row=record(server);if(row)candidates.push(mcpCandidate('openclaw',name,row,env,configPath));}

 // Settings that do not map one to one (listed so the owner knows).
 const model=record(defaults.model)?.primary??defaults.model;
 if(typeof model==='string')candidates.push({id:'openclaw:setting:default-model',source:'openclaw',category:'setting',label:'기본 모델 '+model,detail:'agents.defaults.model',sourcePath:configPath,target:'에이전트 기본 모델',secret:false,unsupported:'AgentOS 기본 모델은 모델 연결 단위로 고릅니다. 자격 증명을 가져온 뒤 설정 → 에이전트에서 직접 고르세요.'});
 candidates.push({id:'openclaw:setting:sessions',source:'openclaw',category:'setting',label:'대화 기록·세션',detail:'agents/*/sessions, openclaw-agent.sqlite',sourcePath:join(root,'agents'),target:'—',secret:false,unsupported:'대화 기록은 형식이 달라 옮기지 않습니다. 원본은 그대로 남습니다.'});
 return reading(true);
}

/* ================================================================== Hermes */
export async function readHermes(root:string,options:ReadOptions,timezone:string):Promise<SourceReading>{
 const reader=new Reader(options),candidates:Candidate[]=[],skillRoots:SkillRoot[]=[];
 const reading=(detected:boolean):SourceReading=>({source:'hermes',label:'Hermes Agent',detected,root,paths:[...reader.paths],warnings:reader.warnings,candidates,skillRoots});
 if(!await reader.isDir(root))return reading(false);
 const configPath=join(root,'config.yaml'),envPath=join(root,'.env');
 let config:Row={};
 const configText=await reader.read(configPath);
 if(configText!==undefined){try{config=record(parseYaml(configText))??{};}catch(error){reader.warnings.push('config.yaml을 해석하지 못했습니다: '+message(error));}}
 else reader.warnings.push('config.yaml이 없습니다.');
 const envText=await reader.read(envPath),env=envText?parseDotenv(envText):{};

 candidates.push(...envCredentials('hermes',env,envPath));
 const authPath=join(root,'auth.json'),auth=await reader.read(authPath,1024*1024);
 if(auth!==undefined){
  try{
   const parsed=record(JSON.parse(auth))??{};
   const pools=Object.keys(record(parsed.credential_pool)??{}),providers=Object.keys(record(parsed.providers)??{});
   for(const name of unique([...providers,...pools]))candidates.push({id:'hermes:credential:'+slug(name)+':auth',source:'hermes',category:'credential',label:name+' (auth.json)',detail:'Hermes OAuth·자격 증명 풀',sourcePath:authPath,target:'모델 연결',secret:false,
    unsupported:'Hermes 전용 OAuth·토큰 풀은 갱신 방식이 달라 옮기지 않습니다. AgentOS 모델 연결에서 다시 로그인하세요.'});
  }catch{reader.warnings.push('auth.json을 해석하지 못했습니다.');}
 }

 // Channels: secrets and allow lists live in .env, a few lists in config.yaml.
 const section=(name:string)=>record(config[name])??{};
 {
  const payload=emptyChannel('discord'),notes:string[]=[];
  if(env.DISCORD_BOT_TOKEN)payload.tokens.token=env.DISCORD_BOT_TOKEN;
  if(wildcard([env.DISCORD_ALLOWED_USERS]))notes.push('모든 사용자 허용(*)은 옮기지 않습니다');
  payload.allowedUserIds=idsOf([env.DISCORD_ALLOWED_USERS],discordId);
  const channelsText=String(section('discord').allowed_channels??env.DISCORD_ALLOWED_CHANNELS??'').trim();
  if(channelsText)notes.push('채널 목록은 서버(guild) ID가 없어 옮기지 않습니다');
  const item=channelCandidate('hermes','discord',envPath,payload,notes);if(item)candidates.push(item);
 }
 {
  const payload=emptyChannel('telegram'),notes:string[]=[];
  if(env.TELEGRAM_BOT_TOKEN)payload.tokens.token=env.TELEGRAM_BOT_TOKEN;
  if(wildcard([env.TELEGRAM_ALLOWED_USERS]))notes.push('모든 사용자 허용(*)은 옮기지 않습니다');
  payload.allowedUserIds=idsOf([env.TELEGRAM_ALLOWED_USERS,env.TELEGRAM_GROUP_ALLOWED_USERS],telegramId);
  const chats=String(section('telegram').allowed_chats??env.TELEGRAM_ALLOWED_CHATS??'').split(',').map(item=>item.trim()).filter(item=>/^-?\d{1,20}$/.test(item));
  payload.telegramChats=unique(chats).slice(0,50).map(chatId=>({chatId,requireMention:section('telegram').require_mention!==false}));
  const item=channelCandidate('hermes','telegram',envPath,payload,notes);if(item)candidates.push(item);
 }
 {
  const payload=emptyChannel('slack'),notes:string[]=[];
  if(env.SLACK_BOT_TOKEN)payload.tokens.botToken=env.SLACK_BOT_TOKEN;
  if(env.SLACK_APP_TOKEN)payload.tokens.appToken=env.SLACK_APP_TOKEN;
  if(wildcard([env.SLACK_ALLOWED_USERS]))notes.push('모든 사용자 허용(*)은 옮기지 않습니다');
  payload.allowedUserIds=idsOf([env.SLACK_ALLOWED_USERS],slackId);
  const channels=String(section('slack').allowed_channels??env.SLACK_ALLOWED_CHANNELS??'').split(',').map(item=>item.trim()).filter(item=>/^[CGD][A-Z0-9]{2,20}$/.test(item));
  payload.slackChannels=unique(channels).slice(0,50).map(channelId=>({channelId,requireMention:section('slack').require_mention!==false}));
  const item=channelCandidate('hermes','slack',envPath,payload,notes);if(item)candidates.push(item);
 }

 await documents(reader,'hermes','',root,['SOUL.md','AGENTS.md'],join(root,'memories'),candidates,'Hermes');
 skillRoots.push({source:'hermes',key:'skills',label:'~/.hermes/skills',path:join(root,'skills')});

 const jobsPath=join(root,'cron','jobs.json'),jobsText=await reader.read(jobsPath);
 if(jobsText!==undefined){
  try{
   const parsed=JSON.parse(jobsText.replace(/^\uFEFF/,''));
   const jobs=Array.isArray(parsed)?parsed:Array.isArray(record(parsed)?.jobs)?list(record(parsed)!.jobs):Object.entries(record(record(parsed)?.jobs)??{}).map(([id,job])=>({id,...record(job)}));
   for(const job of jobs){const row=record(job);if(row)candidates.push(hermesJob(row,jobsPath,timezone));}
  }catch(error){reader.warnings.push('cron/jobs.json을 해석하지 못했습니다: '+message(error));}
 }

 for(const [name,server] of Object.entries(record(config.mcp_servers)??{})){const row=record(server);if(row)candidates.push(mcpCandidate('hermes',name,row,env,configPath));}

 const model=record(config.model)?.default??config.model;
 if(typeof model==='string'&&model)candidates.push({id:'hermes:setting:default-model',source:'hermes',category:'setting',label:'기본 모델 '+model,detail:'config.yaml model',sourcePath:configPath,target:'에이전트 기본 모델',secret:false,unsupported:'AgentOS 기본 모델은 모델 연결 단위로 고릅니다. 자격 증명을 가져온 뒤 설정 → 에이전트에서 직접 고르세요.'});
 candidates.push({id:'hermes:setting:sessions',source:'hermes',category:'setting',label:'대화 기록·세션',detail:'state.db, sessions/',sourcePath:join(root,'state.db'),target:'—',secret:false,unsupported:'대화 기록은 형식이 달라 옮기지 않습니다. 원본은 그대로 남습니다.'});
 return reading(true);
}
