import {commandSummary,localCommands} from './exec-observation.ts';
import {lateDeliveryMs} from './channel-delivery.ts';
import {readFile,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,sep} from 'node:path';
import {z} from 'zod';
import {UpdateSettings,UpdateState,updateSettingsFile} from '@agent-os/contracts/npm-package';
import {redactSecretText} from './secret-patterns.ts';
import {compareSemver} from './package-registry.ts';

/*
 * What AgentOS knows about itself, for the agent (agentos-status-tool.ts `agentos_status`) — docs/agentos-status.md.
 * The operating data lives in <home>/private, which the agent's exec cannot read (protected root), so Control reads it here and
 * hands back a summary only: versions, generations, services, channels, counts. Never a secret, a token, a path under the owner's
 * home or an e-mail address (`scrub`). Every item is read on its own: one that fails says "알 수 없음 (이유)", the rest still shows.
 *
 * Tracking (AgentOSVersionTracker): the leader Control remembers the version it last saw and the last `agentos update` result
 * (<home>/update/state.json `last`); a change is journaled as the event `agentos.updated` (events table, read by `history`),
 * published on the automation bus (trigger `agentos.updated`, fields in packages/contracts/src/automation.ts) and told to the
 * main runs working in this process as a one-line system note before their next step.
 */

// ---- scrubbing ------------------------------------------------------------------------------------------------------------------

const emailPattern=/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** Telegram bot tokens (<bot id>:<35 characters>), which the shared secret patterns do not know. */
const telegramToken=/(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g;
/** Absolute paths of three or more parts outside the home (temporary folders, /private/var/…): their last part only. */
const longPath=/(?<![\w<>.~])\/(?:[^\s/'"()<>]+\/){2,}([^\s/'"()<>]*)/g;
/** Text fit for the agent: secret shapes redacted, the owner's home and user name replaced, e-mail addresses removed, one line, capped. */
export function scrub(text:unknown,max=200,homes:readonly string[]=[]):string{
 let value=redactSecretText(String(text??'')).replace(telegramToken,'[redacted: token]').replace(/\s+/g,' ').trim();
 const roots=[...homes,homedir()].filter(item=>item&&item.length>1);
 // macOS temporary and private folders are reached both as /var/… and /private/var/….
 for(const home of [...roots,...roots.filter(item=>item.startsWith('/var/')).map(item=>'/private'+item),...roots.filter(item=>item.startsWith('/private/')).map(item=>item.slice(8))].sort((a,b)=>b.length-a.length))value=value.split(home).join('<홈>');
 value=value.replace(/\/(Users|home)\/[^/\s'"]+/g,'/$1/<사용자>').replace(longPath,(_match,last:string)=>'…/'+last).replace(emailPattern,'<이메일>');
 return value.length>max?value.slice(0,max-1)+'…':value;
}

// ---- inputs ---------------------------------------------------------------------------------------------------------------------

type Sql=(strings:TemplateStringsArray,...values:unknown[])=>Promise<Record<string,unknown>[]>;
export interface ChannelView {enabled:boolean;state:string;error?:string|null}
export interface CollectorView {enabled:boolean;phase:string;running:boolean}
export interface ReleaseView {auto:boolean;installedVersion:string|null;latestTag:string|null;lastCheckAt:string|null;lastResult?:{message?:string;state?:string;at?:string}|null;notApplicable?:string}
export interface UpgradeView {id:string;state:string;summary:string;createdAt:string;proposer?:string;version?:string|undefined}
/** This process in generation mode (control-generation.ts). */
export interface GenerationSelf {id:string;state:string;leader:boolean}

export interface AgentOSStatusDeps {
 latency?:()=>string;
 storageBudget?:()=>Promise<{used:number;limit:number;exceeded:boolean}|null>;
 /** The running Control's own version (its package.json). */
 version:string;
 /** The running Control's install root (CHANGELOG.md). */
 root:string;
 /** <home>: update/state.json, update/check.json, current. */
 home:string;
 /** <home>/private (PrivateStore): process records, supervisor and generation files, update settings. */
 store:{get(name:string):Promise<string|undefined>};
 db?:{sql:Sql}|undefined;
 installMethod:()=>string;
 edition?:()=>string;
 /** When this Control process started (ms). */
 startedAt:number;
 pid?:number;
 generation?:()=>GenerationSelf|null;
 releases?:()=>Promise<ReleaseView|null>;
 upgrades?:()=>Promise<readonly UpgradeView[]>;
 channels?:()=>Partial<Record<'discord'|'telegram'|'slack'|'googlechat',ChannelView>>;
 agent?:{liveRuns():number;openQuestions():{questions:number;confirmCards:number};toolRules():Promise<number>;/** Conversations in 전체 권한 now and whether the owner's default is full (NativeAgentService.fullAccessCount). */fullAccess?():Promise<{sessions:number;byDefault:boolean}>};
 collector?:()=>Promise<CollectorView>;
 now?:()=>number;
 /** Whether a pid is alive (tests). */
 alive?:(pid:number)=>boolean;
}

export const agentosUpdatedEvent='agentos.updated';
export const controlStartedRecord='agentos.control_started';

// ---- helpers --------------------------------------------------------------------------------------------------------------------

type Item<T>={ok:true;value:T}|{ok:false;reason:string};
/** Runs one item; a failure becomes its reason (scrubbed: the raw error text may name paths). */
async function item<T>(work:()=>Promise<T>|T,homes:readonly string[]=[]):Promise<Item<T>>{try{return {ok:true,value:await work()};}catch(error){return {ok:false,reason:scrub(error instanceof Error?error.message:String(error),120,homes)};}}
const unknown=(why:string)=>'알 수 없음 ('+why+')';
const seoul=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
/** "2026-12-18 00:54" (Asia/Seoul, as the owner reads it). */
export const when=(iso:string|null|undefined)=>{
 if(!iso)return '?';const ms=Date.parse(iso);if(!Number.isFinite(ms))return scrub(iso,30);
 const part=Object.fromEntries(seoul.formatToParts(new Date(ms)).map(item=>[item.type,item.value]));
 return part.year+'-'+part.month+'-'+part.day+' '+(part.hour==='24'?'00':part.hour)+':'+part.minute;
};
export function duration(ms:number):string{
 const minutes=Math.max(0,Math.floor(ms/60_000)),days=Math.floor(minutes/1440),hours=Math.floor(minutes%1440/60),rest=minutes%60;
 return days?days+'일 '+hours+'시간':hours?hours+'시간 '+rest+'분':rest+'분';
}
const json=async(store:AgentOSStatusDeps['store'],name:string)=>{const raw=await store.get(name);return raw===undefined?undefined:JSON.parse(raw) as unknown;};
const defaultAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
const outcomeWord:Record<string,string>={succeeded:'성공',rolled_back:'실패 → 되돌림',failed:'실패',up_to_date:'최신(변경 없음)',checked:'확인만 함',downgraded:'이전 버전으로 바뀜',promoted:'전환 성공',refused:'거절됨'};
const word=(outcome:string)=>outcomeWord[outcome]??scrub(outcome,30);

const UpdateLast=z.object({at:z.string(),from:z.string().nullable(),to:z.string().nullable(),outcome:z.string(),error:z.string().nullable()});
export type UpdateLast=z.infer<typeof UpdateLast>;
const CheckFile=z.object({at:z.string().optional(),latest:z.string().nullable().optional(),available:z.boolean().optional(),error:z.string().nullable().optional(),source:z.string().optional(),current:z.string().nullable().optional()}).loose();
const ProcessRecord=z.object({pid:z.number().int().positive(),started:z.string().optional(),command:z.string().optional()}).loose();
const SupervisorState=z.object({generations:z.unknown().optional(),paused:z.unknown().optional(),lastError:z.object({message:z.string(),at:z.string(),count:z.number()}).optional()}).loose();
const GenerationsFile=z.object({active:z.object({id:z.string(),version:z.string()}).loose().nullable(),draining:z.array(z.object({id:z.string(),version:z.string(),drainStartedAt:z.string().optional()}).loose()).default([]),updatedAt:z.string().optional()}).loose();
const SwitchResult=z.object({id:z.string(),outcome:z.string(),reason:z.string().nullable().optional(),active:z.string().nullable().optional(),draining:z.string().nullable().optional(),ownedByDraining:z.number().optional()}).loose();
const LastRestart=z.object({state:z.string(),source:z.string(),reason:z.string(),by:z.string().nullable().optional(),mode:z.string().optional(),resume:z.boolean().optional(),requestedAt:z.string(),finishedAt:z.string().nullable().optional(),durationMs:z.number().nullable().optional(),suspended:z.number().optional(),children:z.number().optional(),queued:z.number().optional(),resumed:z.number().optional(),error:z.string().nullable().optional()}).loose();
const UpdatedPayload=z.object({from:z.string().nullable(),to:z.string().nullable(),outcome:z.string(),mode:z.string().nullable().optional(),error:z.string().nullable().optional(),at:z.string().optional()}).loose();

export async function readUpdateState(home:string):Promise<UpdateState|null>{
 const raw=await readFile(join(home,'update','state.json'),'utf8').catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return null;throw error;});
 return raw===null?null:UpdateState.parse(JSON.parse(raw));
}

// ---- the collector --------------------------------------------------------------------------------------------------------------

export class AgentOSStatus {
 constructor(private readonly deps:AgentOSStatusDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 private item<T>(work:()=>Promise<T>|T){return item(work,[this.deps.home,this.deps.root]);}
 private s(text:unknown,max=200){return scrub(text,max,[this.deps.home,this.deps.root]);}
 private async sql(strings:TemplateStringsArray,...values:unknown[]){if(!this.deps.db)throw new Error('데이터베이스 없음');return this.deps.db.sql(strings,...values);}

 /** The release <home>/current points at (release-bundle / npm installs), from the link itself. */
 private async currentVersion():Promise<string|null>{
  const target=await realpath(join(this.deps.home,'current')).catch(()=>null);
  if(!target)return null;
  const parts=target.split(sep),at=parts.lastIndexOf('releases');
  return at>=0&&parts[at+1]?this.s(parts[at+1],40):null;
 }
 private async generations(){
  const rows=await this.sql`SELECT g.id,g.version,g.state,g.heartbeat_at,g.started_at,g.promoted_at,g.drain_started_at,
   (SELECT count(*) FROM native_runs r WHERE r.owner_generation=g.id AND r.state IN ('queued','running')) AS runs
   FROM control_generations g WHERE g.state IN ('starting','standby','active','draining') ORDER BY g.started_at DESC LIMIT 8`;
  const now=this.now();
  return rows.map(row=>({id:String(row.id),version:String(row.version),state:String(row.state),runs:Number(row.runs??0),alive:now-Date.parse(String(row.heartbeat_at))<30_000,
   since:String((row.state==='draining'?row.drain_started_at:row.state==='active'?row.promoted_at??row.started_at:row.started_at)??row.started_at)}));
 }
 private async service(name:'supervisor'|'host-bridge'){
  const raw=await json(this.deps.store,name+'-process.json');
  if(raw===undefined)return '기록 없음 (실행 중이 아님)';
  const record=ProcessRecord.parse(raw);
  const alive=(this.deps.alive??defaultAlive)(record.pid);
  return (alive?'실행 중':'멈춤 (기록의 프로세스가 없음)')+(alive&&name==='supervisor'?' · '+(/\.build\/supervisor\/supervisor up /.test(record.command??'')?'Rust':'TypeScript'):'')+(record.started?' · 시작 '+when(record.started):'');
 }

 async summary(ownerCommands=false):Promise<string>{
  const d=this.deps,now=this.now();
  const [current,state,check,settings,supervisor,genFile,gens,bridge,sup,migrations,runs,failures,rules,collector,releases,delivery]=await Promise.all([
   this.item(()=>this.currentVersion()),this.item(()=>readUpdateState(d.home)),
   this.item(async()=>{const raw=await readFile(join(d.home,'update','check.json'),'utf8').catch(()=>null);return raw===null?null:CheckFile.parse(JSON.parse(raw));}),
   this.item(async()=>{const raw=await d.store.get(updateSettingsFile);return UpdateSettings.parse(raw?JSON.parse(raw):{});}),
   this.item(async()=>{const raw=await json(d.store,'supervisor-state.json');return raw===undefined?null:SupervisorState.parse(raw);}),
   this.item(async()=>{const raw=await json(d.store,'generations.json');return raw===undefined?null:GenerationsFile.parse(raw);}),
   this.item(()=>this.generations()),this.item(()=>this.service('host-bridge')),this.item(()=>this.service('supervisor')),
   this.item(async()=>{const [row]=await this.sql`SELECT count(*) AS n,max(name) AS last FROM aos_migrations`;return {count:Number(row?.n??0),last:row?.last?String(row.last).replace(/\.sql$/,''):null};}),
   this.item(async()=>{const rows=await this.sql`SELECT state,count(*) AS n FROM native_runs WHERE state IN ('queued','running') GROUP BY state`;const of=(name:string)=>Number(rows.find(row=>row.state===name)?.n??0);return {running:of('running'),queued:of('queued')};}),
   this.item(async()=>{const since=new Date(now-24*3600_000).toISOString();const rows=await this.sql`SELECT state,count(*) AS n FROM native_runs WHERE state IN ('failed','interrupted') AND coalesce(finished_at,created_at)>=${since} GROUP BY state`;const of=(name:string)=>Number(rows.find(row=>row.state===name)?.n??0);return {failed:of('failed'),interrupted:of('interrupted')};}),
   this.item(async()=>d.agent?await d.agent.toolRules():null),
   this.item(async()=>d.collector?await d.collector():null),
   this.item(async()=>d.releases?await d.releases():null),
   this.item(async()=>{
    const since=new Date(now-24*3600_000).toISOString(),late=new Date(now-lateDeliveryMs).toISOString();
    const [row]=await this.sql`SELECT count(*) FILTER (WHERE posted_at IS NULL) AS pending,
     count(*) FILTER (WHERE (posted_at IS NULL AND finished_at<=${late}) OR posted_at-cast(strftime('%s',finished_at) AS INTEGER)*1000>${lateDeliveryMs}) AS late FROM native_channel_deliveries WHERE finished_at>=${since}`;
    return {pending:Number(row?.pending??0),late:Number(row?.late??0)};
   }),
  ]);
  const full=await this.item(async()=>d.agent?.fullAccess?await d.agent.fullAccess():null);
  const lines:string[]=[];
  const method=d.installMethod();
  lines.push('AgentOS (실행 중인 Control): '+this.s(d.version,40)+' · 설치 방식 '+this.s(method,20)+(d.edition?' · '+this.s(d.edition(),60):''));
  if(d.latency)lines.push(d.latency());
  if(d.storageBudget){
   const budget=await this.item(d.storageBudget);
   if(budget.ok&&budget.value){const {used,limit,exceeded}=budget.value;const gib=(n:number)=>(n/1024**3).toFixed(1)+' GiB';lines.push('저장 공간: '+gib(used)+' / '+gib(limit)+(exceeded?' · ⚠️ AgentOS 저장 공간 예산 초과':'')+' (추정 상한)');}
  }
  lines.push(commandSummary(await localCommands(),ownerCommands?value=>this.s(value,120):undefined));
  // Installed release and what is newest.
  if(method==='source'){
   if(!releases.ok)lines.push('릴리스 태그: '+unknown(releases.reason));
   else if(!releases.value)lines.push('릴리스 태그: 감시 안 함 (이 설치에는 릴리스 감시기가 없음)');
   else{const r=releases.value;lines.push('릴리스 태그: 설치 '+this.s(r.installedVersion??'?',40)+' · 최신 태그 '+this.s(r.latestTag??'아직 확인 안 함',40)+' · 자동 적용(upgrade.autoRelease) '+(r.auto?'켜짐':'꺼짐')+(r.lastCheckAt?' · 마지막 확인 '+when(r.lastCheckAt):'')+(r.lastResult?.message?' · 결과: '+this.s(r.lastResult.message,140):'')+(r.notApplicable?' · '+this.s(r.notApplicable,100):''));}
  }
  {
   const parts:string[]=[];
   parts.push('current '+(current.ok?current.value??'링크 없음':unknown(current.reason)));
   if(state.ok&&state.value){if(state.value.current&&state.value.current!==(current.ok?current.value:null))parts.push('update 기록상 '+this.s(state.value.current,40));if(state.value.previous)parts.push('이전 '+this.s(state.value.previous,40));}
   if(current.ok&&current.value&&current.value!==d.version)parts.push('⚠️ 실행 중인 Control('+this.s(d.version,40)+')과 다름 — 전환 중이거나 재시작 전');
   if(method!=='source'||(current.ok&&current.value))lines.push('설치된 릴리스: '+parts.join(' · '));
  }
  if(method!=='source'){
   const latest=check.ok&&check.value?check.value:null,st=state.ok?state.value:null;
   const latestVersion=latest?.latest??st?.latest?.version??null,checkedAt=latest?.at??st?.lastCheckAt??null;
   const newer=latestVersion&&d.version?(()=>{try{return compareSemver(latestVersion,d.version)>0;}catch{return false;}})():false;
   lines.push('최신 릴리스: '+(!check.ok?unknown(check.reason):latestVersion?this.s(latestVersion,40)+(newer?' — 새 버전 있음':' — 최신'):'아직 확인 안 함')+(checkedAt?' (확인 '+when(checkedAt)+(latest?.source==='github'?', GitHub 릴리스':'')+')':'')+(latest?.error?' · 확인 실패: '+this.s(latest.error,120):''));
   lines.push('업데이트 설정: '+(settings.ok?'update.auto='+settings.value.auto+' · 채널 '+settings.value.channel+' · 무중단 '+(settings.value.zeroDowntime??'auto'):unknown(settings.reason)));
  }
  const last=state.ok?state.value?.last??null:null;
  lines.push('마지막 agentos update: '+(!state.ok?unknown(state.reason):last?when(last.at)+' '+this.s(last.from??'?',40)+' → '+this.s(last.to??'?',40)+' '+word(last.outcome)+(last.error?' ('+this.s(last.error.split('\n')[0],160)+')':''):'기록 없음'));
  // Zero-downtime mode and generations.
  {
   const self=d.generation?.()??null;
   const reasons:string[]=[];
   if(!supervisor.ok)reasons.push('supervisor 상태 '+unknown(supervisor.reason));
   else if(!supervisor.value)reasons.push('supervisor 상태 기록 없음');
   else{if(supervisor.value.generations!==1)reasons.push('supervisor가 세대 모드가 아님');if(supervisor.value.paused===true)reasons.push('supervisor 일시 정지');}
   if(genFile.ok&&!genFile.value?.active&&!reasons.length)reasons.push('활성 세대 기록 없음');
   lines.push('무중단 업데이트: '+(reasons.length?'불가 ('+reasons.join(', ')+')':'가능')+' · 이 Control '+(self?'세대 '+this.s(self.id,64)+' ('+self.state+(self.leader?', 리더':', 리더 아님')+')':'세대 모드 아님'));
   if(!gens.ok)lines.push('세대: '+unknown(gens.reason));
   else if(gens.value.length){
    const words:Record<string,string>={active:'▶ 활성',draining:'⏳ drain 중',standby:'· 대기',starting:'· 시작 중'};
    for(const row of gens.value)lines.push('  '+(words[row.state]??row.state)+' '+this.s(row.version,40)+' ('+this.s(row.id,64)+') · '+(row.state==='draining'?'남은 실행 ':'실행 ')+row.runs+'개 · '+when(row.since)+(row.alive?'':' · ⚠️ 응답 없음'));
   }else lines.push('세대: 없음 (세대 모드로 실행 중이 아님)');
  }
  // Services.
  {
   const uptime=now-d.startedAt;
   const sv=sup.ok?sup.value:unknown(sup.reason);
   const lastError=supervisor.ok&&supervisor.value?.lastError?' · 최근 오류 '+when(supervisor.value.lastError.at)+(supervisor.value.lastError.count>1?' ('+supervisor.value.lastError.count+'회)':'')+': '+this.s(supervisor.value.lastError.message,140):'';
   lines.push('서비스: Control 실행 중 (가동 '+duration(uptime)+', 시작 '+when(new Date(d.startedAt).toISOString())+') · supervisor '+sv+lastError+' · host-bridge '+(bridge.ok?bridge.value:unknown(bridge.reason)));
  }
  // The latest forced restart (agentos-restart.ts, private/last-restart.json): when, why, by whom, and what was continued.
  {
   const restart=await this.item(async()=>{const raw=await json(d.store,'last-restart.json');return raw===undefined?null:LastRestart.parse(raw);});
   const r=restart.ok?restart.value:null,states:Record<string,string>={requested:'요청됨',prepared:'작업 저장됨',restarting:'재시작 중',done:'완료',failed:'실패',cancelled:'취소됨'};
   lines.push('마지막 재시작(agentos restart): '+(!restart.ok?unknown(restart.reason):!r?'기록 없음':when(r.finishedAt??r.requestedAt)+' · '+(states[r.state]??this.s(r.state,20))+' · 사유 '+this.s(r.reason,100)+' ('+this.s(r.source,10)+(r.by?', '+this.s(r.by,60):'')+(r.mode==='graceful'?', 작업 끝나길 기다림':'')+')'
    +(r.durationMs!=null?' · '+Math.round(r.durationMs/100)/10+'초':'')+(r.suspended!=null?' · 저장한 작업 '+r.suspended+'개(하위 '+(r.children??0)+'개) · 대기 메시지 '+(r.queued??0)+'개':'')+(r.resume?'':' · 자동 재개 끔')+(r.resumed!=null?' · 이어서 실행 '+r.resumed+'개':'')+(r.error?' · 오류: '+this.s(r.error,160):'')));
  }
  lines.push('DB 마이그레이션: '+(migrations.ok?(migrations.value.last?this.s(migrations.value.last,80)+' (적용 '+migrations.value.count+'개)':'기록 없음'):unknown(migrations.reason)));
  // Channels.
  if(delivery.ok)lines.push('채널 답변 (24시간): 미전송 '+delivery.value.pending+'개 · 지연 '+delivery.value.late+'개');
  {
   const self=d.generation?.()??null;
   const channels=d.channels?.()??{};
   const names:Record<string,string>={discord:'Discord',telegram:'Telegram',slack:'Slack',googlechat:'Google Chat'};
   const parts=(['discord','telegram','slack',...channels.googlechat?['googlechat' as const]:[]] as const).map(name=>{const c=channels[name];if(!c)return names[name]+' 없음';return names[name]+' '+(c.enabled?this.s(c.state,30):'꺼짐')+(c.enabled&&c.error?' ('+this.s(c.error,100)+')':'');});
   lines.push('채널: '+parts.join(' · ')+(self&&!self.leader?' (이 세대는 리더가 아니라 채널은 리더 세대가 실행)':''));
  }
  {
   const live=d.agent?.liveRuns()??null,questions=d.agent?.openQuestions()??null;
   lines.push('실행: '+(runs.ok?'진행 중 '+runs.value.running+'개 · 대기열 '+runs.value.queued+'개':unknown(runs.reason))+(live!==null?' (이 프로세스 '+live+'개)':'')+(questions?' · 열린 질문 '+questions.questions+'개 · 열린 확인 카드 '+questions.confirmCards+'개':'')+(full.ok&&full.value&&(full.value.sessions||full.value.byDefault)?' · ⚠ 전체 권한: '+[full.value.sessions?'대화 '+full.value.sessions+'개':'',full.value.byDefault?'새 대화 기본값':''].filter(Boolean).join(', '):''));
  }
  lines.push('허용 규칙(항상 허용/거절): '+(rules.ok?rules.value===null?'알 수 없음 (연결 안 됨)':rules.value+'개':unknown(rules.reason)));
  lines.push('수집기(Prometheus): '+(!collector.ok?unknown(collector.reason):!collector.value?'알 수 없음 (연결 안 됨)':(collector.value.enabled?'켜짐':'꺼짐')+' · 상태 '+this.s(collector.value.phase,30)+(collector.value.enabled?(collector.value.running?' · 실행 중':' · 프로세스 없음'):'')));
  lines.push('최근 24시간 오류: '+(failures.ok?'실패한 실행 '+failures.value.failed+'개 · 중단된 실행 '+failures.value.interrupted+'개':unknown(failures.reason)));
  return lines.join('\n');
 }

 async history():Promise<string>{
  const d=this.deps;
  const [updates,starts,state,gens,result,upgrades]=await Promise.all([
   this.item(async()=>(await this.sql`SELECT created_at,payload FROM events WHERE type=${agentosUpdatedEvent} ORDER BY seq DESC LIMIT 15`).map(row=>({at:String(row.created_at),payload:UpdatedPayload.parse(typeof row.payload==='string'?JSON.parse(row.payload):row.payload)}))),
   this.item(async()=>(await this.sql`SELECT created_at,payload FROM events WHERE type=${controlStartedRecord} ORDER BY seq DESC LIMIT 10`).map(row=>({at:String(row.created_at),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as {version?:string;generation?:string|null;mode?:string}}))),
   this.item(()=>readUpdateState(d.home)),
   this.item(async()=>(await this.sql`SELECT id,version,state,started_at,promoted_at,drain_started_at,ended_at FROM control_generations ORDER BY started_at DESC LIMIT 10`)),
   this.item(async()=>{const raw=await json(d.store,'generation-result.json');return raw===undefined?null:SwitchResult.parse(raw);}),
   this.item(async()=>d.upgrades?[...await d.upgrades()].slice(0,5):null),
  ]);
  const lines:string[]=['AgentOS 이력 (지금 '+this.s(d.version,40)+')'];
  lines.push('','업데이트 감지 기록 (agentos.updated, 최신순):');
  if(!updates.ok)lines.push('  '+unknown(updates.reason));
  else if(!updates.value.length)lines.push('  아직 없음 (이 기능이 들어간 뒤의 업데이트부터 기록됩니다)');
  else for(const row of updates.value){const p=row.payload;lines.push('  '+when(p.at??row.at)+' '+this.s(p.from??'?',40)+' → '+this.s(p.to??'?',40)+' '+word(p.outcome)+(p.mode?' ('+(p.mode==='zero_downtime'?'무중단':p.mode==='restart'?'재시작':this.s(p.mode,20))+')':'')+(p.error?' — '+this.s(p.error.split('\n')[0],160):''));}
  lines.push('','agentos update 기록 (<홈>/update/state.json):');
  if(!state.ok)lines.push('  '+unknown(state.reason));
  else if(!state.value)lines.push('  없음 (npm/릴리스 번들 설치가 아니거나 아직 업데이트한 적 없음)');
  else{
   const st=state.value;
   lines.push('  마지막 결과: '+(st.last?when(st.last.at)+' '+this.s(st.last.from??'?',40)+' → '+this.s(st.last.to??'?',40)+' '+word(st.last.outcome)+(st.last.error?' ('+this.s(st.last.error.split('\n')[0],200)+')':''):'없음'));
   if(st.releases.length)lines.push('  설치한 릴리스(최근순): '+st.releases.slice(0,10).map(r=>this.s(r.version,40)+' '+when(r.installedAt)).join(', '));
   const rolled=Object.entries(st.rolledBack);
   if(rolled.length)lines.push('  되돌려진 버전: '+rolled.map(([version,count])=>this.s(version,40)+' '+count+'회').join(', '));
  }
  lines.push('','세대 전환 (최근 세대, 최신순):');
  if(!gens.ok)lines.push('  '+unknown(gens.reason));
  else if(!gens.value.length)lines.push('  없음 (세대 모드로 실행한 적 없음)');
  else for(const row of gens.value)lines.push('  '+this.s(row.version,40)+' ('+this.s(row.id,64)+') '+String(row.state)+' · 시작 '+when(String(row.started_at))+(row.promoted_at?' · 활성 '+when(String(row.promoted_at)):'')+(row.drain_started_at?' · drain '+when(String(row.drain_started_at)):'')+(row.ended_at?' · 종료 '+when(String(row.ended_at)):''));
  if(result.ok&&result.value){const r=result.value;lines.push('  supervisor 마지막 전환 결과: '+word(r.outcome)+(r.reason?' ('+this.s(r.reason,160)+')':'')+(r.active?' · 활성 '+this.s(r.active,64):'')+(r.draining?' · drain '+this.s(r.draining,64)+(r.ownedByDraining?' (남은 실행 '+r.ownedByDraining+')':''):''));}
  else if(!result.ok)lines.push('  supervisor 마지막 전환 결과: '+unknown(result.reason));
  lines.push('','Control 시작 기록 (재시작 포함, 최신순):');
  if(!starts.ok)lines.push('  '+unknown(starts.reason));
  else if(!starts.value.length)lines.push('  아직 없음');
  else for(const row of starts.value)lines.push('  '+when(row.at)+' '+this.s(row.payload.version??'?',40)+(row.payload.generation?' (세대 '+this.s(row.payload.generation,64)+(row.payload.mode==='zero_downtime'?', 무중단 전환':'')+')':''));
  if(upgrades.ok&&upgrades.value?.length){
   lines.push('','소스 업그레이드·릴리스 적용 (최근):');
   for(const u of upgrades.value)lines.push('  '+when(u.createdAt)+' '+this.s(u.state,20)+(u.version?' '+this.s(u.version,40):'')+' · '+this.s(u.summary.replace(/^#+\s*/gm,'').split('\n').find(line=>line.trim())??'',120));
  }
  return lines.join('\n');
 }

 /** CHANGELOG.md sections after `from` up to the running version (default: the version before the last update), capped. */
 async changes(from?:string,max=6000):Promise<string>{
  const d=this.deps;
  let since=from?.trim()||null;
  if(!since){
   const state=await readUpdateState(d.home).catch(()=>null);
   if(state?.last&&state.last.to===d.version&&state.last.from&&state.last.from!==d.version)since=state.last.from;
   else if(state?.previous&&state.previous!==d.version)since=state.previous;
   if(!since&&d.db){const [row]=await d.db.sql`SELECT payload FROM events WHERE type=${agentosUpdatedEvent} ORDER BY seq DESC LIMIT 1`.catch(()=>[]);const p=row?UpdatedPayload.safeParse(typeof row.payload==='string'?JSON.parse(row.payload):row.payload):null;if(p?.success&&p.data.to===d.version&&p.data.from)since=p.data.from;}
  }
  const text=await readFile(join(d.root,'CHANGELOG.md'),'utf8').catch(()=>null);
  if(text===null)return '변경 내역: 알 수 없음 (설치본에 CHANGELOG.md가 없음)';
  const sections=parseChangelog(text);
  const order=(version:string)=>{try{return compareSemver(version,d.version);}catch{return 0;}};
  const after=(version:string)=>{if(!since)return true;try{return compareSemver(version,since)>0;}catch{return version!==since;}};
  const picked=sections.filter(section=>section.version!=='Unreleased'&&order(section.version)<=0&&after(section.version));
  const chosen=since?picked:picked.slice(0,1);
  if(!chosen.length)return '변경 내역: '+(since?this.s(since,40)+' 이후 '+this.s(d.version,40)+'까지 CHANGELOG 항목이 없습니다.':'CHANGELOG에서 '+this.s(d.version,40)+' 항목을 찾지 못했습니다.');
  let out='AgentOS 변경 내역 ('+(since?this.s(since,40)+' → ':'')+this.s(d.version,40)+', CHANGELOG.md 발췌)';
  for(const section of chosen){
   const block='\n\n## '+section.version+(section.date?' ('+section.date+')':'')+'\n'+section.lines.filter(line=>line.trim()).map(line=>{const clean=this.s(line,500);return clean;}).join('\n');
   if(out.length+block.length>max){out+=block.slice(0,Math.max(0,max-out.length-60))+'\n… (길이 상한에서 잘림. from으로 범위를 좁히세요)';break;}
   out+=block;
  }
  return out;
 }
}

export interface ChangelogSection {version:string;date:string|null;lines:string[]}
export function parseChangelog(text:string):ChangelogSection[]{
 const sections:ChangelogSection[]=[];let current:ChangelogSection|null=null;
 for(const line of text.split('\n')){
  const head=/^## \[?([^\]\s]+)\]?(?:\s*-\s*(\S+))?/.exec(line);
  if(head){current={version:head[1]!,date:head[2]??null,lines:[]};sections.push(current);continue;}
  if(current&&!/^# /.test(line))current.lines.push(line);
 }
 return sections;
}

// ---- tracking -------------------------------------------------------------------------------------------------------------------

export interface UpdateNotice {from:string|null;to:string|null;outcome:string;mode:string|null;error:string|null;at:string}
export interface TrackerDeps {
 version:string;
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 readUpdateState:()=>Promise<{last:UpdateLast|null}|null>;
 /** Journals an event (events table). */
 record:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 /** The automation bus (automation-events.ts publish). */
 publish:(event:string,data:Record<string,unknown>)=>void;
 /** Tells the main runs working in this process (NativeAgentService.noticeLiveRuns). */
 notify:(text:string)=>unknown;
 isLeader:()=>boolean;
 /** How this process came up: beside another generation (a zero-downtime switch) or alone. */
 mode:()=>'zero_downtime'|'restart';
 generation?:()=>string|null;
 now?:()=>number;
 onError?:(error:unknown)=>void;
}
export const versionSeenFile='agentos-version-seen.json';
const Seen=z.object({version:z.string(),lastAt:z.string().nullable(),key:z.string().nullable()});
const keyOf=(notice:Pick<UpdateNotice,'from'|'to'|'outcome'>)=>notice.from+'→'+notice.to+':'+notice.outcome;

/** The one-line note a working main run reads before its next step. */
export function updateNote(notice:UpdateNotice):string{
 if(notice.outcome==='rolled_back')return '[AgentOS] AgentOS '+(notice.to??'?')+' 업데이트가 실패해 '+(notice.from??'이전 버전')+'(으)로 되돌려졌습니다'+(notice.error?' ('+scrub(notice.error.split('\n')[0],120)+')':'')+'. 버전·상태는 agentos_status로 확인하세요.';
 if(notice.outcome==='downgraded')return '[AgentOS] AgentOS가 '+(notice.from??'?')+'에서 이전 버전 '+(notice.to??'?')+'(으)로 바뀌었습니다. 버전·상태는 agentos_status로 확인하세요.';
 return '[AgentOS] AgentOS가 '+(notice.from??'?')+' → '+(notice.to??'?')+'(으)로 업데이트되었습니다'+(notice.mode==='zero_downtime'?' (무중단 전환)':'')+'. 버전·상태·변경 내역은 agentos_status로 확인하세요.';
}
/** A draining generation's note to its runs: they finish on the old version, new messages go to the new one. */
export function drainNote(oldVersion:string,newVersion:string|null):string{
 return '[AgentOS] AgentOS '+(newVersion?newVersion+'이(가)':'새 버전이')+' 활성화되었습니다 (무중단 업데이트 '+oldVersion+' → '+(newVersion??'?')+'). 지금 이 작업은 이전 버전 '+oldVersion+'에서 끝까지 진행되고, 새 메시지부터 새 버전이 처리합니다.';
}

/**
 * Notices AgentOS updates (docs/agentos-status.md §추적). The leader checks at start (after a short delay, so a release that is rolled
 * back before it ever became healthy is not announced) and every `intervalMs`: its own version against the one it saw last, and the
 * `last` result of `agentos update` against the one it saw last. Each new change is journaled, published and told once.
 */
export class AgentOSVersionTracker {
 #timers:NodeJS.Timeout[]=[];#closed=false;#checking:Promise<UpdateNotice[]>|undefined;
 constructor(private readonly deps:TrackerDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 /** Journals this Control's start (history: restarts and switches). */
 async started(){
  await this.deps.record(controlStartedRecord,{version:this.deps.version,generation:this.deps.generation?.()??null,mode:this.deps.mode(),at:new Date(this.now()).toISOString()});
 }
 start(options:{firstMs?:number;intervalMs?:number}={}){
  if(this.#closed||this.#timers.length)return;
  const run=()=>{if(this.#closed)return;void this.check().catch(error=>this.deps.onError?.(error));};
  const first=setTimeout(run,options.firstMs??45_000);first.unref();
  const every=setInterval(run,options.intervalMs??30_000);every.unref();
  this.#timers.push(first,every);
 }
 close(){this.#closed=true;for(const timer of this.#timers.splice(0)){clearTimeout(timer);clearInterval(timer);}}
 check():Promise<UpdateNotice[]>{this.#checking??=this.#check().finally(()=>{this.#checking=undefined;});return this.#checking;}
 async #check():Promise<UpdateNotice[]>{
  if(!this.deps.isLeader())return [];
  const {version}=this.deps,now=this.now();
  let seen:z.infer<typeof Seen>|null=null;
  try{const raw=await this.deps.store.get(versionSeenFile);seen=raw?Seen.parse(JSON.parse(raw)):null;}catch{seen=null;}
  const last=await this.deps.readUpdateState().then(state=>state?.last??null,()=>null);
  const found:UpdateNotice[]=[];
  let key=seen?.key??null;
  const add=(notice:UpdateNotice)=>{if(keyOf(notice)===key)return;found.push(notice);key=keyOf(notice);};
  const lastNotice=(entry:UpdateLast,mode:string|null):UpdateNotice=>({from:entry.from,to:entry.to,outcome:entry.outcome,mode,error:entry.error,at:entry.at});
  const recent=(entry:UpdateLast|null)=>!!entry&&now-Date.parse(entry.at)<3600_000;
  if(!seen){
   // First run with this feature: only an update that just put this very version in place is told.
   if(last&&last.outcome==='succeeded'&&last.to===version&&last.from!==version&&recent(last))add(lastNotice(last,this.deps.mode()));
  }else{
   if(seen.version!==version){
    const matching=last&&last.to===version&&last.from===seen.version&&recent(last)?last:null;
    let downgrade=false;try{downgrade=compareSemver(version,seen.version)<0;}catch{/* not semver */}
    add(matching?lastNotice(matching,this.deps.mode()):{from:seen.version,to:version,outcome:downgrade?'downgraded':'succeeded',mode:this.deps.mode(),error:null,at:new Date(now).toISOString()});
   }
   if(last&&last.at!==seen.lastAt&&last.outcome!=='up_to_date'&&last.outcome!=='checked'&&last.from!==last.to)add(lastNotice(last,null));
  }
  const next={version,lastAt:last?.at??seen?.lastAt??null,key};
  if(!seen||seen.version!==next.version||seen.lastAt!==next.lastAt||seen.key!==next.key)await this.deps.store.set(versionSeenFile,JSON.stringify(next));
  for(const notice of found){
   const data={from:notice.from,to:notice.to,outcome:notice.outcome,mode:notice.mode,error:notice.error?scrub(notice.error,300):null,at:notice.at,version};
   await this.deps.record(agentosUpdatedEvent,data).catch(error=>this.deps.onError?.(error));
   this.deps.publish(agentosUpdatedEvent,data);
   if(notice.outcome==='succeeded'||notice.outcome==='rolled_back'||notice.outcome==='downgraded'){try{this.deps.notify(updateNote(notice));}catch(error){this.deps.onError?.(error);}}
  }
  return found;
 }
}
