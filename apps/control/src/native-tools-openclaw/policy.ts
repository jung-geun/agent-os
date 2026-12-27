import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {agentToolsProtected} from '@agent-os/contracts/agent-tools';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from '../agent-principal.ts';
import type {AuthService} from '../auth.ts';
import {requestHeaders} from '../settings.ts';
import {rowInvalid,rowList,type SettingRow} from '../settings-rows-common.ts';
import {allowCovers,entryCovers,openClawNewTools,openClawTools,ownerMainTools,profileIncludes,toolProfiles,validEntry,type ToolProfile} from './catalog.ts';

/*
 * Which tools a new run is offered, OpenClaw style (docs/openclaw-tool-parity.md §설정): one rule over every tool of the run, applied
 * by NativeAgentService.toolHidden before the role policy, the permission mode and tool_search.
 *
 *   hidden(name) = 도구·스킬 app's switch (tools.disabled, said to the model as "switched off")
 *               ∨ agent.toolsDeny covers it                      (deny wins, as in OpenClaw)
 *               ∨ ¬(agent.toolProfile includes it ∨ agent.toolsAllow covers it)
 *               ∨ it needs a provider that is not connected     (tts, image_generate)
 *
 * One exception to the third line: a run the owner started in their fixed "메인" conversation gets ownerMainTools with the default profile.
 *
 * The default profile `agentos` is the behaviour before this file: every AgentOS tool, and the tools added for OpenClaw parity
 * (catalog.ts openClawNewTools) off until allowed. A tool that is on and optional (native-prompt.ts optionalTools) still waits behind
 * tool_search; agent.eagerTools loads it from the start. ask_user and todo_write are never hidden. Entries take OpenClaw names
 * (`read`, `bash`, `process`, `cron`), groups (`group:runtime`, `group:plugins`), `bundle-mcp` and `*` patterns as well as AgentOS names.
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export const toolRulesFile='agent-tool-profile.json';
export const toolRuleLimits={entries:100} as const;
const Stored=z.object({profile:z.enum(toolProfiles).catch('agentos').default('agentos'),allow:z.array(z.string()).catch([]).default([]),deny:z.array(z.string()).catch([]).default([])});
export type ToolRules=z.infer<typeof Stored>;
const neverHidden=new Set<string>(agentToolsProtected);

/** The pure rule (no state): whether `name` is left out of a run under `rules`; `unavailable`: tools whose provider is missing; `ownerMain`: the owner's own run in \"메인\". */
export function ruleHides(rules:ToolRules,name:string,unavailable:ReadonlySet<string>=new Set(),ownerMain=false):boolean{
 if(neverHidden.has(name))return false;
 if(unavailable.has(name))return true;
 if(rules.deny.some(entry=>entryCovers(entry,name)))return true;
 return !(profileIncludes(rules.profile,name)||rules.allow.some(entry=>allowCovers(entry,name))||ownerMain&&rules.profile==='agentos'&&ownerMainTools.has(name));
}
/** Why a tool is hidden, in Korean (도구·스킬 app), or null when it is offered. */
export function hiddenReason(rules:ToolRules,name:string,unavailable:ReadonlyMap<string,string>=new Map()):string|null{
 if(neverHidden.has(name))return null;
 if(unavailable.has(name))return unavailable.get(name)!;
 const deny=rules.deny.find(entry=>entryCovers(entry,name));
 if(deny)return 'agent.toolsDeny "'+deny+'"로 꺼짐';
 if(profileIncludes(rules.profile,name)||rules.allow.some(entry=>allowCovers(entry,name)))return null;
 return rules.profile==='agentos'&&openClawNewTools.includes(name)?(ownerMainTools.has(name)?'기본 꺼짐 · 메인 대화에서만 켜짐':'기본 꺼짐 (OpenClaw 호환 도구)'):'도구 프로필 '+rules.profile+'에 없음';
}

/** The rules of one store, read once and kept up to date by the writes below (settings rows, the 도구·스킬 app). */
export class ToolRuleState {
 rules:ToolRules={profile:'agentos',allow:[],deny:[]};
 /** Tools whose provider is missing now, with the reason (media-tools.ts). */
 readonly unavailable=new Map<string,string>();
 #loaded:Promise<void>|undefined;
 #writes:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Store){}
 load():Promise<void>{
  return this.#loaded??=(async()=>{
   try{const text=await this.store.get(toolRulesFile);if(text)this.rules=Stored.parse(JSON.parse(text));}catch{/* unreadable: the default rules */}
  })();
 }
 hides(name:string,ownerMain=false):boolean{return ruleHides(this.rules,name,new Set(this.unavailable.keys()),ownerMain);}
 async update(patch:Partial<ToolRules>):Promise<ToolRules>{
  await this.load();
  const next=Stored.parse({...this.rules,...patch});
  this.rules=next;
  const write=this.#writes.catch(()=>undefined).then(()=>this.store.set(toolRulesFile,JSON.stringify(next)));
  this.#writes=write;
  await write;
  return next;
 }
}
const states=new WeakMap<object,ToolRuleState>();
export function toolRulesFor(store:Store):ToolRuleState{
 let state=states.get(store);
 if(!state){state=new ToolRuleState(store);states.set(store,state);}
 return state;
}

const entryList=(input:unknown,what:string)=>{
 const items=rowList(input,what,toolRuleLimits.entries);
 const bad=items.filter(item=>!validEntry(item));
 if(bad.length)throw rowInvalid(what+'에 알 수 없는 항목이 있습니다: '+bad.join(', ')+' (도구 이름, OpenClaw 이름, group:runtime 같은 그룹, bundle-mcp, * 패턴)');
 return items;
};
const profileText='agentos(기본: 지금까지의 AgentOS 도구 전부, OpenClaw 호환 새 도구는 꺼짐) | minimal(상태·설정 보기와 실행에 필요한 도구만) | coding(파일·명령·웹·대화·기억·자동화·목표·진행 카드·이미지 보기/만들기·테마·MCP) | messaging(메시지·대화·하위 에이전트·상태·질문·테마·MCP) | full(전부, 새 도구 포함)';
/** The agentos_settings rows (spread into its list, group 에이전트). Turning tools on asks for confirm:true (risk). */
export function openClawToolSettingRows(store:Store):SettingRow[]{
 const state=toolRulesFor(store);
 const wider=(before:ToolRules,after:ToolRules)=>{
  const names=[...new Set([...openClawTools.flatMap(tool=>tool.agentos)])];
  const opened=names.filter(name=>ruleHides(before,name)&&!ruleHides(after,name));
  return opened.length?'에이전트가 새로 쓸 수 있게 되는 도구: '+opened.join(', ')+'. 에이전트(와 읽은 내용에 숨은 지시)가 이 도구를 쓸 수 있게 됩니다.':null;
 };
 return [
  {key:'agent.toolProfile',group:'에이전트',
   description:'에이전트가 받는 도구 묶음(OpenClaw tools.profile과 같은 뜻). agent.toolsAllow로 더하고 agent.toolsDeny로 빼며(빼기가 이김), 도구·스킬 앱의 끄기도 그대로 적용됩니다. ask_user·todo_write와 실행에 필요한 도구(tool_search·jobs 등)는 어느 프로필에서도 남습니다. 새 작업부터 적용.',
   values:profileText,who:'manager',
   read:async()=>{await state.load();return state.rules.profile;},
   parse:(input:unknown)=>{const value=typeof input==='string'?input.trim().toLowerCase():input;if(!toolProfiles.includes(value as ToolProfile))throw rowInvalid('도구 프로필은 '+toolProfiles.join(', ')+' 중 하나입니다.');return value;},
   risk:(value:unknown)=>wider(state.rules,{...state.rules,profile:value as ToolProfile}),
   write:async(value:unknown)=>{await state.update({profile:value as ToolProfile});}},
  {key:'agent.toolsAllow',group:'에이전트',
   description:'프로필에 더해 켤 도구(OpenClaw tools.alsoAllow). 도구 이름(apply_patch), OpenClaw 이름(read·bash·process·cron·sessions_spawn…), 그룹(group:fs, group:runtime, group:sessions, group:media …), bundle-mcp, * 패턴. 켠 도구가 선택 도구면 tool_search로 찾아 불러옵니다. OpenClaw처럼 write는 apply_patch도 켭니다.',
   values:'배열 또는 쉼표로 구분 (기본 []), 예: ["apply_patch","view_image"] 또는 group:media',who:'manager',
   read:async()=>{await state.load();return state.rules.allow;},
   parse:(input:unknown)=>entryList(input,'agent.toolsAllow'),
   risk:(value:unknown)=>wider(state.rules,{...state.rules,allow:value as string[]}),
   write:async(value:unknown)=>{await state.update({allow:value as string[]});}},
  {key:'agent.toolsDeny',group:'에이전트',
   description:'끌 도구(OpenClaw tools.deny, 항상 이김). 이름·OpenClaw 이름·그룹·* 패턴. 예: group:runtime은 exec·jobs·code_execution·secrets를 끕니다. 꺼진 도구는 모델에 보이지 않고 tool_search로도 찾거나 불러올 수 없습니다.',
   values:'배열 또는 쉼표로 구분 (기본 [])',who:'manager',
   read:async()=>{await state.load();return state.rules.deny;},
   parse:(input:unknown)=>entryList(input,'agent.toolsDeny'),
   risk:(value:unknown)=>wider(state.rules,{...state.rules,deny:value as string[]}),
   write:async(value:unknown)=>{await state.update({deny:value as string[]});}},
 ];
}

// ---- 도구·스킬 app: GET/PUT /api/tools/profile (owner only; agent-route-policy 'deny') -------------------------------------------

export const ToolProfileInput=z.object({profile:z.enum(toolProfiles).optional(),allow:z.array(z.string().max(80)).max(toolRuleLimits.entries).optional(),deny:z.array(z.string().max(80)).max(toolRuleLimits.entries).optional()}).strict();
export interface ToolProfileView {
 profile:ToolProfile;allow:string[];deny:string[];profiles:readonly string[];
 /** Every tool the catalogue lists: hidden (with the reason) or offered; and its OpenClaw names. */
 tools:{name:string;hidden:string|null;openclaw:string[]}[];
}
export function toolProfileView(state:ToolRuleState,names:readonly string[]):ToolProfileView{
 const openclaw=(name:string)=>openClawTools.filter(tool=>tool.agentos.includes(name)&&tool.name!==name).map(tool=>tool.name);
 return {...state.rules,profiles:toolProfiles,tools:names.map(name=>({name,hidden:hiddenReason(state.rules,name,state.unavailable),openclaw:openclaw(name)}))};
}
export function registerToolProfileRoutes(app:FastifyInstance,{auth,state,names}:{auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;state:ToolRuleState;names:()=>string[]}){
 const owner=async(request:FastifyRequest,mutation=false):Promise<Principal>=>{
  const denied=()=>new AppError('forbidden','에이전트 도구는 소유자만 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal;
 };
 app.get('/api/tools/profile',async(request,reply)=>{await owner(request);await state.load();reply.header('cache-control','no-store');return toolProfileView(state,names());});
 app.put('/api/tools/profile',{bodyLimit:16*1024},async request=>{
  await owner(request,true);
  const parsed=ToolProfileInput.safeParse(request.body);
  if(!parsed.success)throw new AppError('invalid_input','도구 프로필 값을 확인하세요.',422);
  const bad=[...parsed.data.allow??[],...parsed.data.deny??[]].filter(item=>!validEntry(item));
  if(bad.length)throw new AppError('invalid_input','알 수 없는 항목: '+bad.join(', '),422);
  await state.update({...parsed.data.profile?{profile:parsed.data.profile}:{},...parsed.data.allow?{allow:[...new Set(parsed.data.allow)]}:{},...parsed.data.deny?{deny:[...new Set(parsed.data.deny)]}:{}});
  return toolProfileView(state,names());
 });
}

/** Wires the rule into the agent (main.ts, after the tools that may be hidden are installed). */
export async function installToolRules(agent:{toolHidden:(name:string,ownerMain?:boolean)=>boolean;toolCatalog():{name:string}[]},{app,auth,store}:{app?:FastifyInstance;auth?:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;store:Store}):Promise<ToolRuleState>{
 const state=toolRulesFor(store);
 await state.load();
 agent.toolHidden=(name,ownerMain)=>state.hides(name,ownerMain);
 if(app&&auth)registerToolProfileRoutes(app,{auth,state,names:()=>agent.toolCatalog().map(tool=>tool.name)});
 return state;
}
