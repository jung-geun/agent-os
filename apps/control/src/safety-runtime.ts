import {AppError} from '@agent-os/contracts';
import {defaultRolePolicies,resolveRolePolicies,RolePolicyOverride,SafetyOutputGuard,SafetyRolesOverrides,SafetyTaintConfirm,safetySettingDefaults,type RolePolicy,type RunRole} from '@agent-os/contracts/run-policy';
import {homedir} from 'node:os';
import {GuestCooldown,guestDecision,guestSettingRows,type GuestAccess} from './channel-guest.ts';
import {createOutputGuard,type BlockedRule,type GuardMode,type GuardRole,type OutputGuard} from './output-guard.ts';

/*
 * The live state of the guest-safety features (docs/guest-safety.md §3-§6) that the agent, the chat channels and the API share:
 * the owner's safety.* / <channel>.guest* settings (PrivateStore file safety-settings.json, read once and cached so channel
 * decisions stay synchronous), the known secret values for exact-match masking (in memory only), the guest cooldowns and the
 * sinks for the owner notification and the event journal. Bound like the exec sandbox settings: AgentOSSettings binds the store,
 * installAgentOSSettings the notification path, so main.ts needs no change.
 */

export const guestPlatforms=['discord','telegram','slack'] as const;
export type GuestPlatform=typeof guestPlatforms[number];
export interface GuestChannelState {access:GuestAccess;cooldownMinutes:number}
export interface SafetyState {
 guestChatOnly:boolean;
 taintConfirm:SafetyTaintConfirm;
 /** An owner's or manager's run that read untrusted content runs obviously read-only commands (ls, git log …) without a card (tool-permissions.ts). */
 readOnlyCommands:boolean;
 outputGuard:SafetyOutputGuard;
 roles:SafetyRolesOverrides;
 guest:Record<GuestPlatform,GuestChannelState>;
 /**
  * The owner's trusted sites: what web_fetch read from one of them over https (every hop, see trustedFetch) does not taint the run.
  * Exact hosts or `*.example.com`; changed only in the web console by the owner (PUT /api/safety/trusted-sites), never by a run.
  */
 trustedSites:string[];
}
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const settingsFile='safety-settings.json';
const guestDefaults:GuestChannelState={access:'off',cooldownMinutes:30};
const accesses:readonly GuestAccess[]=['off','mention','open'];

export function defaultSafetyState():SafetyState{
 return {guestChatOnly:safetySettingDefaults.guestChatOnly,taintConfirm:safetySettingDefaults.taintConfirm,readOnlyCommands:true,outputGuard:safetySettingDefaults.outputGuard,roles:{},
  guest:{discord:{...guestDefaults},telegram:{...guestDefaults},slack:{...guestDefaults}},trustedSites:[]};
}
/** A stored state, part by part: what is unreadable falls back to its default (never to something more open). */
export function readSafetyState(raw:unknown):SafetyState{
 const state=defaultSafetyState();
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return state;
 const value=raw as Record<string,unknown>;
 if(typeof value.guestChatOnly==='boolean')state.guestChatOnly=value.guestChatOnly;
 if(typeof value.readOnlyCommands==='boolean')state.readOnlyCommands=value.readOnlyCommands;
 const taint=SafetyTaintConfirm.safeParse(value.taintConfirm);if(taint.success)state.taintConfirm=taint.data;
 const guard=SafetyOutputGuard.safeParse(value.outputGuard);if(guard.success)state.outputGuard=guard.data;
 const roles=SafetyRolesOverrides.safeParse(value.roles);
 if(roles.success){try{resolveRolePolicies(roles.data);state.roles=roles.data;}catch{/* an override that breaks the policy schema is ignored */}}
 if(Array.isArray(value.trustedSites))state.trustedSites=[...new Set(value.trustedSites.map(trustedSiteEntry).filter((item):item is string=>item!==null))].slice(0,trustedSiteLimits.max);
 const guest=value.guest&&typeof value.guest==='object'?value.guest as Record<string,unknown>:{};
 for(const platform of guestPlatforms){
  const item=guest[platform]&&typeof guest[platform]==='object'?guest[platform] as Record<string,unknown>:{};
  if(typeof item.access==='string'&&(accesses as readonly string[]).includes(item.access))state.guest[platform].access=item.access as GuestAccess;
  if(typeof item.cooldownMinutes==='number'&&Number.isInteger(item.cooldownMinutes)&&item.cooldownMinutes>=0&&item.cooldownMinutes<=1440)state.guest[platform].cooldownMinutes=item.cooldownMinutes;
 }
 return state;
}

// ---- trusted sites (taint exception for web_fetch) ----
export const trustedSiteLimits={max:100,entryChars:253} as const;
const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/**
 * One trusted-site entry as stored: a lowercase (punycode) host name of two or more labels, or `*.` before one. No scheme, port, path,
 * user, IP address or bare wildcard. Null when the entry is not one.
 */
export function trustedSiteEntry(input:unknown):string|null{
 if(typeof input!=='string')return null;
 let text=input.trim().toLowerCase().replace(/\.$/,'');
 if(!text||text.length>trustedSiteLimits.entryChars||/[\s/:@?#\\[\]]/.test(text))return null;
 const wild=text.startsWith('*.');
 if(wild)text=text.slice(2);
 if(text.includes('*'))return null;
 let host:string;
 try{host=new URL('https://'+text).hostname;}catch{return null;}
 const labels=host.split('.');
 if(labels.length<2||!labels.every(part=>label.test(part))||/^\d+$/.test(labels.at(-1)!))return null;
 return (wild?'*.':'')+host;
}
/** The owner's list as entered (one per item): each checked; the problems name the entries that are not hosts. */
export function parseTrustedSites(input:unknown):string[]{
 if(!Array.isArray(input))throw invalid('신뢰 사이트는 호스트 이름 배열이어야 합니다.');
 const bad:string[]=[],sites:string[]=[];
 for(const item of input){const entry=trustedSiteEntry(item);if(entry===null)bad.push(String(item).slice(0,80));else if(!sites.includes(entry))sites.push(entry);}
 if(bad.length)throw invalid('호스트 이름(docs.example.com) 또는 *.example.com 형식만 넣을 수 있습니다(https://·경로·포트·IP 주소 제외): '+bad.slice(0,5).join(', '));
 if(sites.length>trustedSiteLimits.max)throw invalid('신뢰 사이트는 최대 '+trustedSiteLimits.max+'개입니다.');
 return sites;
}
/** Whether `raw` is an https URL without user info whose host is one of `sites` (exact, or below a `*.` entry; not the bare domain of one). */
export function trustedSiteMatch(raw:string,sites:readonly string[]):boolean{
 if(!sites.length)return false;
 let url:URL;
 try{url=new URL(raw);}catch{return false;}
 if(url.protocol!=='https:'||url.username||url.password)return false;
 const host=url.hostname.toLowerCase().replace(/\.$/,'');
 return sites.some(site=>site.startsWith('*.')?host.endsWith(site.slice(1))&&host.length>site.length-1:host===site);
}
/**
 * Whether a web_fetch result came from trusted sites only: its details (native-web-tools.ts) name every URL it requested (`chain`,
 * the first through each redirect to the final `url`), and each is a trusted https site. Anything else, or details of another shape
 * (a background call's job note), is not.
 */
export function trustedFetch(details:unknown,sites:readonly string[]):boolean{
 if(!sites.length||!details||typeof details!=='object')return false;
 const {url,chain}=details as {url?:unknown;chain?:unknown};
 if(typeof url!=='string'||!Array.isArray(chain)||!chain.length||chain.at(-1)!==url)return false;
 return chain.every(item=>typeof item==='string'&&trustedSiteMatch(item,sites));
}

export type SafetyAudit=(type:string,payload:Record<string,unknown>)=>Promise<void>;

export class SafetyRuntime {
 #store:Store|undefined;
 #state:SafetyState=defaultSafetyState();
 #policies:Record<RunRole,RolePolicy>={...defaultRolePolicies};
 #loading:Promise<void>|undefined;
 #writing:Promise<unknown>=Promise.resolve();
 readonly #secrets=new Set<string>();
 #secretList:string[]=[];
 #exact:OutputGuard|undefined;
 readonly #cooldowns=new Map<GuestPlatform,GuestCooldown>();
 /** The owner notification path (automations' notifyOwner: a Discord channel, else the allowed users' DMs). */
 notify:((text:string)=>Promise<void>)|undefined;
 /** The event journal (appendEvent), for safety.* events written outside a run (cooldowns). */
 audit:SafetyAudit|undefined;

 /** Reads the owner's settings from `store` (once; later writes go through `update`). */
 bind(store:Store|undefined){
  if(!store||store===this.#store)return;
  this.#store=store;
  this.#loading=this.reload().catch(()=>undefined);
 }
 ready():Promise<void>{return this.#loading??Promise.resolve();}
 async reload(){
  const text=await this.#store?.get(settingsFile).catch(()=>undefined);
  let raw:unknown={};
  try{raw=text?JSON.parse(text) as unknown:{};}catch{raw={};}
  this.#set(readSafetyState(raw));
 }
 #set(state:SafetyState){
  this.#state=state;
  try{this.#policies=resolveRolePolicies(state.roles);}catch{this.#policies={...defaultRolePolicies};}
 }
 state():SafetyState{return this.#state;}
 /** Role policies with the owner's safety.roles overrides. */
 policies():Record<RunRole,RolePolicy>{return this.#policies;}
 /** Applies a change on top of the newest state and saves it (one change at a time). */
 async update(change:(current:SafetyState)=>SafetyState):Promise<SafetyState>{
  const next=this.#writing.then(async()=>{
   await this.ready();
   const value=readSafetyState(JSON.parse(JSON.stringify(change(structuredClone(this.#state)))));
   if(this.#store)await this.#store.set(settingsFile,JSON.stringify(value));
   this.#set(value);
   return value;
  });
  this.#writing=next.catch(()=>undefined);
  return next;
 }
 /** Tests and a fresh install: back to the defaults, without a store. */
 reset(){this.privateDir='';this.#store=undefined;this.#loading=undefined;this.#set(defaultSafetyState());this.#secrets.clear();this.#secretList=[];this.#exact=undefined;this.#cooldowns.clear();this.notify=undefined;this.audit=undefined;}

 // ---- known secrets (exact match) ----
 /** Real secret values (channel tokens, API keys) to mask wherever they would leave; values shorter than 8 are ignored. */
 registerSecrets(values:readonly (string|null|undefined)[]){
  let added=false;
  for(const value of values)if(typeof value==='string'&&value.length>=8&&!this.#secrets.has(value)){this.#secrets.add(value);added=true;}
  if(added){this.#secretList=[...this.#secrets];this.#exact=undefined;}
 }
 knownSecrets():readonly string[]{return this.#secretList;}
 /** The text with every known secret value masked (the owner's rule: nothing else changes). */
 maskExact(text:string):string{return this.#secretList.length?this.exactRedact(text).text:text;}
 /** AgentOS private directory, for path masking (NativeAgentService sets it from its protected roots). */
 privateDir='';
 /**
  * What goes to a guest in a chat channel (a second line behind the run's own guard): secret shapes, known secret values, the private
  * directory and the home folder, without the prompt check (the run did that).
  */
 guestRedact(text:string):string{
  return createOutputGuard({role:'guest',mode:'standard',exactSecrets:this.#secretList,home:homedir(),privateDir:this.privateDir,promptText:'',canary:''})(text).text;
 }
 /** Secret shapes and known secret values: what the OpenAI-compatible API sends back (compat-api-routes.ts). */
 apiGuard():OutputGuard{
  return createOutputGuard({role:'owner',mode:'standard',exactSecrets:this.#secretList,home:'',privateDir:'',promptText:'',canary:''});
 }
 /** Masks the known secret values only (the owner's rule: nothing else changes). */
 exactRedact(text:string):{text:string;blocked:BlockedRule[]}{
  if(!this.#secretList.length)return {text,blocked:[]};
  this.#exact??=createOutputGuard({role:'owner',mode:'owner-off',exactSecrets:this.#secretList,home:'',privateDir:'',promptText:'',canary:''});
  return this.#exact(text);
 }

 // ---- guests ----
 guest(platform:GuestPlatform):GuestChannelState{return this.#state.guest[platform];}
 #cooldown(platform:GuestPlatform){
  let cooldown=this.#cooldowns.get(platform);
  if(!cooldown){
   cooldown=new GuestCooldown(()=>this.#state.guest[platform].cooldownMinutes,(key,until)=>this.#tripped(platform,key,until));
   this.#cooldowns.set(platform,cooldown);
  }
  return cooldown;
 }
 cooldownUntil(platform:GuestPlatform,userId:string,now=Date.now()):number|undefined{return this.#cooldown(platform).until(userId,now);}
 /**
  * Whether a message of someone NOT on the allow list is answered as a guest (channel-guest.ts guestDecision): only where
  * <platform>.guestAccess lets them in (off by default: never), `addressed` when they mentioned the bot or wrote in a DM, and not
  * while they cool down.
  */
 admitGuest(platform:GuestPlatform,userId:string,addressed:boolean,now=Date.now()):boolean{
  if(!userId)return false;
  const access=this.#state.guest[platform].access;
  if(access==='off')return false;
  return guestDecision({access,isAllowedUser:false,isManager:false,mentioned:addressed,cooldownUntil:this.cooldownUntil(platform,userId,now)??0,now})==='guest';
 }
 /** One refused request of a guest (a blocked tool, a leak); 3 within 10 minutes block them for guestCooldownMinutes. */
 recordGuestBlock(platform:GuestPlatform,userId:string,now=Date.now()):number|undefined{
  if(!userId)return undefined;
  return this.#cooldown(platform).recordBlock(userId,now);
 }
 #tripped(platform:GuestPlatform,userId:string,until:number){
  const minutes=Math.max(1,Math.round((until-Date.now())/60_000));
  void this.audit?.('safety.guest_cooldown',{platform,userId,until:new Date(until).toISOString(),minutes}).catch(()=>undefined);
  const name=({discord:'Discord',telegram:'Telegram',slack:'Slack'} as const)[platform];
  void this.notify?.('⚠️ '+name+' guest '+userId+'의 요청이 10분 안에 3번 차단되어 '+minutes+'분 동안 응답하지 않습니다. (설정: '+platform+'.guestCooldownMinutes)').catch(()=>undefined);
 }
}

/** The one instance Control uses. */
export const safety=new SafetyRuntime();

/** Which output guard a run role gets: the policy's output flags decide (owner and manager see everything). */
export function guardRoleOf(role:RunRole,policy:RolePolicy):GuardRole{
 if(role==='guest')return 'guest';
 return policy.output.revealPaths&&policy.output.revealSystem?'owner':'member';
}
/**
 * The guard mode for a run: owner and manager runs keep the old rule (exact-match secrets only) unless safety.outputGuard is strict;
 * automations and API runs (system) also get the secret patterns, since their output leaves AgentOS; guests and members everything.
 */
export function guardModeOf(role:RunRole,guardRole:GuardRole,setting:SafetyOutputGuard):GuardMode{
 if(guardRole==='owner')return setting==='strict'?'strict':role==='system'?'standard':'owner-off';
 return setting==='strict'?'strict':'standard';
}

// ---------------------------------------------------------------------------------------------------------------------------
// agentos_settings rows (agentos-settings.ts): safety.* and <channel>.guestAccess / guestCooldownMinutes. All owner-only (O등급);
// switching a guest door open needs confirm:true (A등급: new people reach the agent).

const invalid=(message:string)=>new AppError('invalid_input',message,422);
const json=(input:unknown)=>{if(typeof input==='string'&&/^\s*[[{]/.test(input)){try{return JSON.parse(input) as unknown;}catch{throw invalid('JSON 값을 읽지 못했습니다.');}}return input;};
function bool(input:unknown):boolean{
 if(typeof input==='boolean')return input;
 const text=typeof input==='string'?input.trim().toLowerCase():'';
 if(['true','on','yes','켜기','켬','1'].includes(text))return true;
 if(['false','off','no','끄기','끔','0'].includes(text))return false;
 throw invalid('true 또는 false여야 합니다.');
}
const word=(input:unknown)=>typeof input==='string'?input.trim().toLowerCase():input;

/** The rows, in the shape of agentos-settings.ts `Setting` (structural; that file adds them to its catalogue). */
export function safetySettingRows(store:Store|undefined,runtime:SafetyRuntime=safety){
 runtime.bind(store);
 const read=async()=>{await runtime.ready();return runtime.state();};
 const group='안전(guest·인젝션·유출)';
 const rows=[
  {key:'safety.guestChatOnly',group,description:'guest(허용 목록 밖 사람)는 도구 없이 대화만 합니다. 끄면 읽기 도구(웹 검색·읽기 등)만 씁니다. 다음 실행부터 적용.',values:'true | false (기본 true)',who:'owner' as const,
   read:async()=>(await read()).guestChatOnly,parse:bool,
   risk:(value:unknown)=>value===false?'guest에게 읽기 도구(웹 검색·페이지 읽기 등)가 열립니다. guest가 에이전트로 외부 페이지를 읽게 할 수 있습니다.':null,
   write:async(value:unknown)=>{await runtime.update(state=>({...state,guestChatOnly:value as boolean}));}},
  {key:'safety.taintConfirm',group,description:'신뢰할 수 없는 내용(웹 페이지·채팅 기록·원격·MCP 결과)을 읽은 실행이 명령 실행·작업 폴더 밖 쓰기·송신·설정 변경을 하기 전에 요청자에게 확인 카드를 띄웁니다. always는 파일·명령 출력을 읽은 뒤와 작업 폴더 안 쓰기도 포함, off는 설정 변경·비밀 경로 뒤 송신만 확인. 일반 사용자·자동화 실행은 확인 대신 거부.',values:'always | outside-workspace | off (기본 outside-workspace)',who:'owner' as const,
   read:async()=>(await read()).taintConfirm,
   parse:(input:unknown)=>{const parsed=SafetyTaintConfirm.safeParse(word(input));if(!parsed.success)throw invalid('always, outside-workspace, off 중 하나여야 합니다.');return parsed.data;},
   risk:(value:unknown)=>value==='off'?'읽은 웹 페이지 등에 숨은 지시로 명령 실행·파일 쓰기가 확인 없이 진행될 수 있습니다.':null,
   write:async(value:unknown)=>{await runtime.update(state=>({...state,taintConfirm:value as SafetyTaintConfirm}));}},
  {key:'safety.readOnlyCommands',group,description:'신뢰할 수 없는 내용을 읽은 소유자·관리자 실행도 명백한 읽기 전용 명령(ls, pwd, cat/head/tail/wc, git status/log/diff/show/branch, grep/rg, -exec·-delete 없는 find 등, 파일로 리다이렉트 없음)은 확인 카드 없이 실행합니다. 비밀 경로(~/.ssh, .env 등)를 읽는 명령은 계속 확인. 도구 허용 규칙(항상 허용·거절)은 웹 설정 "도구 허용 규칙"·/permissions에서 따로 관리. 다음 도구 호출부터 적용.',values:'true | false (기본 true)',who:'owner' as const,
   read:async()=>(await read()).readOnlyCommands,parse:bool,
   risk:(value:unknown)=>value===false?null:'외부 내용을 읽은 실행이 읽기 전용 명령을 확인 없이 실행합니다 (쓰기·송신·비밀 경로는 계속 확인).',
   write:async(value:unknown)=>{await runtime.update(state=>({...state,readOnlyCommands:value as boolean}));}},
  {key:'safety.outputGuard',group,description:'채널·API로 나가는 답에서 비밀·내부 경로·시스템 지침을 가리는 강도. standard: guest·일반 사용자는 모두 가리고 소유자·관리자는 알려진 비밀 값만, strict: 소유자도 비밀 형식 문자열을 가리고 지침 겹침 판정을 엄격하게, owner-off: standard와 같되 소유자 답은 알려진 비밀 값만.',values:'strict | standard | owner-off (기본 standard)',who:'owner' as const,
   read:async()=>(await read()).outputGuard,
   parse:(input:unknown)=>{const parsed=SafetyOutputGuard.safeParse(word(input));if(!parsed.success)throw invalid('strict, standard, owner-off 중 하나여야 합니다.');return parsed.data;},
   write:async(value:unknown)=>{await runtime.update(state=>({...state,outputGuard:value as SafetyOutputGuard}));}},
  // Read-only here: a run must never lift its own safety check (only the owner, in the web console, changes it).
  {key:'safety.trustedSites',group,description:'신뢰 사이트: 여기 있는 https 사이트에서 web_fetch로 읽은 내용은 명령 실행 전 안전 확인(taint)을 요구하지 않습니다. 읽기 전용 — 웹 콘솔 → 도구 허용 규칙에서 소유자만 바꿉니다.',values:'읽기 전용 (호스트 또는 *.example.com, 최대 '+trustedSiteLimits.max+'개)',who:'owner' as const,
   read:async()=>(await read()).trustedSites,parse:(input:unknown)=>input,
   permit:()=>'safety.trustedSites는 읽기 전용입니다. 안전 확인을 줄이는 설정이라 웹 콘솔(설정 → 도구 허용 규칙 → 신뢰 사이트)에서 소유자만 바꿀 수 있습니다.',
   write:async()=>{throw new AppError('forbidden','safety.trustedSites는 웹 콘솔에서만 바꿀 수 있습니다.',403);}},
  ...(['member','guest'] as const).map(role=>({key:'safety.roles.'+role,group,
   description:(role==='member'?'일반 사용자(허용 목록·비관리자)':'guest')+' 실행 정책의 소유자 조정값(기본값 위에 덮어씀). 예: {"tools":{"deny":["browser"]}}, {"memory":"read"}. null이면 기본값.',
   values:'RolePolicy 부분 객체 {tools?:{allow?,deny?,extraAllow?},settings?,memory?,subAgents?,remote?,vm?,upgrade?,skills?,output?} 또는 null',who:'owner' as const,
   read:async()=>(await read()).roles[role]??null,
   parse:(input:unknown)=>{
    const raw=json(input);
    if(raw===null||raw==='null'||raw==='default'||raw==='기본')return null;
    const parsed=RolePolicyOverride.safeParse(raw);
    if(!parsed.success)throw invalid('RolePolicy 부분 객체여야 합니다: '+parsed.error.issues.slice(0,3).map(issue=>issue.path.join('.')+' '+issue.message).join('; '));
    try{resolveRolePolicies({[role]:parsed.data});}catch{throw invalid('정책으로 합칠 수 없는 값입니다.');}
    return parsed.data;
   },
   risk:(value:unknown)=>value&&typeof value==='object'?(role==='guest'?'guest에게 열리는 권한이 바뀝니다. 새 사람에게 도구가 노출될 수 있습니다.':'허용 사용자(비관리자)의 권한이 바뀝니다.'):null,
   write:async(value:unknown)=>{await runtime.update(state=>{const roles={...state.roles};if(value===null)delete roles[role];else roles[role]=value as RolePolicyOverride;return {...state,roles};});}})),
  ...guestSettingRows.map(meta=>{
   const [platform,field]=meta.key.split('.') as [GuestPlatform,'guestAccess'|'guestCooldownMinutes'];
   const name=({discord:'Discord',telegram:'Telegram',slack:'Slack'} as const)[platform];
   if(field==='guestAccess')return {key:meta.key,group:name,description:meta.description,values:'off | mention | open (기본 off)',who:'owner' as const,
    read:async()=>(await read()).guest[platform].access,
    parse:(input:unknown)=>{const value=word(input);if(typeof value!=='string'||!(accesses as readonly string[]).includes(value))throw invalid('off, mention, open 중 하나여야 합니다.');return value;},
    // Opening the door to strangers is the owner's approval (confirm), closing it never needs one.
    risk:(value:unknown,_actor:unknown,current:unknown)=>value!=='off'&&value!==current?name+'에서 허용 목록 밖 사람(guest)도 에이전트와 대화할 수 있게 됩니다('+String(value)+'). guest는 '+(runtime.state().guestChatOnly?'도구 없이 대화만':'읽기 도구만')+' 하지만, 모르는 사람에게 에이전트가 노출됩니다.':null,
    write:async(value:unknown)=>{await runtime.update(state=>({...state,guest:{...state.guest,[platform]:{...state.guest[platform],access:value as GuestAccess}}}));}};
   return {key:meta.key,group:name,description:meta.description,values:'0 ~ 1440 (분, 기본 30)',who:'owner' as const,
    read:async()=>(await read()).guest[platform].cooldownMinutes,
    parse:(input:unknown)=>{const value=typeof input==='string'&&input.trim()!==''?Number(input):input;if(typeof value!=='number'||!Number.isInteger(value)||value<0||value>1440)throw invalid('0~1440 사이의 정수여야 합니다.');return value;},
    write:async(value:unknown)=>{await runtime.update(state=>({...state,guest:{...state.guest,[platform]:{...state.guest[platform],cooldownMinutes:value as number}}}));}};
  }),
 ];
 return rows;
}
