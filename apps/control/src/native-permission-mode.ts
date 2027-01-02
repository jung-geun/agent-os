import {AppError} from '@agent-os/contracts';
import {defaultPermissionMode,fullAccessDefaultHours,fullAccessDurations,fullAccessLeft,fullAccessUntilText,modeDecision,PermissionMode,permissionModeArg,permissionModeInfo,permissionModeLabel,permissionModes,type ModeDecision} from '@agent-os/contracts/permission-mode';
import type {PluginRisk} from '@agent-os/contracts/plugin';
import {toolRisk} from './run-policy.ts';
import {browserCallSummary,pathInWorkspace} from './native-safety.ts';

/*
 * Tool permission modes (packages/contracts/src/permission-mode.ts) on the server: the owner's default (`agent.permissionMode`,
 * PrivateStore file native-permission-mode.json), the judgement of one tool call with its arguments, and the texts of the
 * confirmation card and the refusal. NativeAgentService applies it after the run policy (allowTool) and beside the provenance
 * rule (taint): a mode only ever adds a card, refuses a call or hides a tool, so the stricter of the two always wins. 전체 권한 is the
 * exception: it answers the cards itself (NativeAgentService.modeAnswer).
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export const permissionModeFile='native-permission-mode.json';
/**
 * How a mode older Controls do not know is stored: the closest one they know that allows no more, with the real one beside it
 * (`choice` in the default's file, native_sessions.permission_choice for a conversation). It counts only while that older mode still
 * stands there: an older Control that changed the mode since has the last word.
 */
const newerModes:Partial<Record<PermissionMode,PermissionMode>>={dontAsk:'plan'};
export function splitMode(mode:PermissionMode):{mode:PermissionMode;choice:PermissionMode|null}{
 const older=newerModes[mode];
 return older?{mode:older,choice:mode}:{mode,choice:null};
}
function joinMode(stored:unknown,choice:unknown):PermissionMode|null{
 const mode=PermissionMode.safeParse(stored),chosen=PermissionMode.safeParse(choice);
 if(!mode.success)return null;
 return chosen.success&&newerModes[chosen.data]===mode.data?chosen.data:mode.data;
}
/** SQL of a session row's stored mode with its choice (`alias`: the native_sessions row), for storedPermissionMode. */
export const storedModeSql=(alias:string)=>"(CASE WHEN "+Object.entries(newerModes).map(([mode,older])=>`${alias}.permission_choice='${mode}' AND ${alias}.permission_mode='${older}' THEN '${mode}'`).join(' WHEN ')+` ELSE ${alias}.permission_mode END)`;

/** The owner's default mode for conversations that never chose one (auto when unset or unreadable). */
export async function readDefaultPermissionMode(store:Pick<Store,'get'>):Promise<PermissionMode>{
 try{
  const saved=JSON.parse(await store.get(permissionModeFile)??'{}') as {mode?:unknown;choice?:unknown};
  return joinMode(saved.mode,saved.choice)??defaultPermissionMode;
 }catch{return defaultPermissionMode;}
}
export async function writeDefaultPermissionMode(store:Pick<Store,'set'>,mode:PermissionMode):Promise<void>{
 const {mode:older,choice}=splitMode(mode);
 await store.set(permissionModeFile,JSON.stringify({mode:older,...choice?{choice}:{}}));
}
/** A stored session value (`native_sessions.permission_mode` and `permission_choice`), or null when the conversation follows the default. */
export function storedPermissionMode(value:unknown,choice?:unknown):PermissionMode|null{
 const mode=joinMode(value,choice);
 // 전체 권한 is kept in full_access_until (migration 0047), never in this column.
 return mode==='full'?null:mode;
}
/**
 * A conversation's 전체 권한 from `native_sessions.full_access_until` ('forever' or an ISO end): its end (null = none) while it lasts,
 * null when it is off or over (the expiry timer then puts the conversation back to auto and says so, NativeAgentService.expireFull).
 */
export function activeFullAccess(value:unknown,now=Date.now()):{until:string|null}|null{
 if(value==='forever')return {until:null};
 if(typeof value!=='string')return null;
 const end=Date.parse(value);
 return Number.isFinite(end)&&end>now?{until:new Date(end).toISOString()}:null;
}
/** Said where 전체 권한 is on but a run is not the owner's or a manager's alone (a guest's or member's words went into it). */
export const fullLimitedNote=' (전체 권한은 게스트·멤버·자동화의 메시지가 섞인 실행에는 적용되지 않아 자동 모드로 판단했습니다.)';
const modeValues=Object.entries(permissionModeInfo).map(([mode,info])=>mode+' ('+info.label+')').join(' | ');
/** The `agent.permissionMode` row of the agentos_settings catalogue: the console owner's alone. */
export function permissionModeSettingRows(store:Store){
 return [{
  key:'agent.permissionMode',group:'에이전트',
  description:'새 대화와 모드를 고르지 않은 대화의 도구 실행 권한 모드. auto: 지금처럼 실행(안전 확인은 safety.taintConfirm), manual: 파일 편집과 대부분의 명령 전에 요청자 확인, acceptEdits: 작업 폴더 안 편집은 바로·명령과 작업 폴더 밖 쓰기는 확인, plan: 읽기 도구만으로 탐색하고 계획만 제시, full(전체 권한): 소유자·관리자의 실행에서 확인이 필요한 호출도 카드 없이 바로 승인하고 기록(루트·홈·작업 폴더를 통째로 지우는 명령만 확인, 거부 규칙·hook 거부·보호된 AgentOS 상태·비밀값 전송은 계속 차단), dontAsk(허용된 도구만): 읽기 전용 호출과 허용 규칙에 맞는 호출만 실행하고 나머지는 카드 없이 바로 거절. ⚠ 기본값을 full로 하면 모든 새 대화가 기한 없이 전체 권한이 됩니다 — 밤새 돌릴 때는 대화마다 /mode full(기본 '+fullAccessDefaultHours+'시간 뒤 자동으로 auto)을 권장. 대화마다 입력창의 칩이나 /mode로 바꿉니다. 하위 에이전트는 부모 대화의 모드를 따르고, 역할 정책보다 권한을 늘리지 않습니다. 다음 도구 호출부터 적용.',
  values:modeValues+', 기본 auto',who:'owner' as const,
  read:async()=>readDefaultPermissionMode(store),
  parse:(input:unknown)=>{
   const parsed=PermissionMode.safeParse(typeof input==='string'?input.trim():input);
   if(!parsed.success)throw new AppError('invalid_input',permissionModes.join(', ')+' 중 하나여야 합니다.',422);
   return parsed.data;
  },
  risk:(value:unknown,_actor:unknown,current:unknown)=>value==='full'&&current!=='full'?'기본값을 전체 권한으로 하면 모드를 고르지 않은 모든 대화가 기한 없이, 확인이 필요한 호출까지 묻지 않고 실행합니다.':null,
  write:async(value:unknown)=>{await writeDefaultPermissionMode(store,value as PermissionMode);},
 }];
}

const readOnlyActions:Readonly<Record<string,ReadonlySet<string>>>={
 terminal:new Set(['list','read','wait']),
 pane:new Set(['list','read','wait']),
 agentos_settings:new Set(['list','get','history']),
 remote_vm:new Set(['list','status','options']),
 remote_agent:new Set(['list','status','read','logs','log','show']),
 worktree:new Set(['list','diff','status']),
};
const actionOf=(input:Record<string,unknown>)=>typeof input.action==='string'?input.action:undefined;
const short=(value:unknown,max=160)=>{const text=typeof value==='string'?value:JSON.stringify(value)??'';return text.replace(/\s+/g,' ').trim().slice(0,max);};

export interface ModeCall{decision:ModeDecision;mode:PermissionMode;tool:string;risk:PluginRisk|null;summary:string}
/**
 * What `mode` does with one call of `tool` with `args` (the work folder `root` decides whether a file edit is inside it). A spawn_agent
 * child on a vendor CLI runs that CLI's own tools, which the mode cannot see, so it counts as running a command. A browser batch is judged
 * like each of its steps (the browser has no read-only actions, so every step gets the same decision) and its card lists every step.
 */
export function modeCall(mode:PermissionMode,tool:string,args:unknown,context:{root:string;pluginRisks?:ReadonlyMap<string,PluginRisk>}):ModeCall{
 const input=(args&&typeof args==='object'?args:{}) as Record<string,unknown>;
 const externalChild=tool==='spawn_agent'&&typeof input.engine==='string'&&input.engine!=='native';
 const risk=externalChild?'exec':toolRisk(tool,context.pluginRisks);
 const action=actionOf(input);
 const readOnlyAction=action!==undefined&&readOnlyActions[tool]?.has(action)===true;
 const inWorkspace=tool==='write_file'||tool==='edit_file'?pathInWorkspace(context.root,input.path)===true:tool==='apply_patch'?true:undefined;
 const decision=modeDecision(mode,{tool:externalChild?'spawn_agent:cli':tool,risk,inWorkspace,readOnlyAction});
 const summary=tool==='browser'&&action==='batch'?browserCallSummary(input):tool==='exec'?(typeof input.host==='string'&&input.host!=='local'?'['+input.host+'] ':'')+short(input.command):tool==='write_file'||tool==='edit_file'?short(input.path)+(inWorkspace?'':' (작업 폴더 밖)'):tool==='terminal'?short(input.input??input.command??action):tool==='apply_patch'?short((typeof input.input==='string'?input.input:'').split('\n').filter(line=>/^\*\*\* (Add|Update|Delete) File: |^\+\+\+ /.test(line)).map(line=>line.replace(/^\*\*\* |^\+\+\+ /,'')).join(', ')):externalChild?short(input.engine)+' CLI 하위 에이전트':action?tool+' '+action:tool;
 return {decision,mode,tool,risk,summary};
}
/** Hidden tools of a mode, judged by name alone (choosing the tools a run is offered). */
export function modeHiddenTools(mode:PermissionMode,names:readonly string[],pluginRisks?:ReadonlyMap<string,PluginRisk>):Set<string>{
 return new Set(names.filter(name=>modeDecision(mode,{tool:name,risk:toolRisk(name,pluginRisks)})==='hide'));
}

const what=(call:ModeCall)=>call.tool==='write_file'||call.tool==='edit_file'||call.tool==='apply_patch'?'파일 편집':call.risk==='exec'?'명령 실행':call.risk==='network'?'외부 송신':call.risk==='admin'?'설정·원격 작업':'작업';
/** The text of the confirmation card (fits the 300-character question with its tag). */
export function modeConfirmText(call:ModeCall,taintText?:string):string{
 const head='권한 모드 "'+permissionModeLabel(call.mode)+'": '+what(call)+' 전에 확인합니다 — '+call.tool+(call.summary&&call.summary!==call.tool?': '+call.summary:'');
 return taintText?head.slice(0,140)+' / '+taintText:head;
}
/** The tool error the model gets when the mode hides the tool. */
export function modeBlockedReason(call:Pick<ModeCall,'mode'|'tool'>):string{
 return call.mode==='plan'
  ?'"'+call.tool+'" is not available in plan mode (권한 모드: 계획). Explore with read-only tools and present a plan; do not change files or run commands. The requester switches to another mode to carry it out.'
  :'"'+call.tool+'" is not available in the current permission mode ('+permissionModeLabel(call.mode)+').';
}
/** The tool error of a call 허용된 도구만 does not run. `rule`: an allow rule that would cover it, if the owner wants to add one. */
export function notAllowedReason(tool:string,why:string,rule?:string|null):string{
 return '"'+tool+'" was refused by the permission mode '+permissionModeLabel('dontAsk')+' (dontAsk): '+why+' Only read-only calls and calls one of the owner\'s allow rules covers run in this mode, and nobody is asked. Do not run it another way; go on with what is allowed, or tell the requester what you wanted to do'+(rule?' and that the allow rule '+rule+' would permit it':'')+'.';
}
export function modeRefusedReason(answer:'refused'|'timeout',call:Pick<ModeCall,'mode'>):string{
 return answer==='refused'
  ?'The requester did not approve this call (권한 모드: '+permissionModeLabel(call.mode)+'); do not run it another way. Tell them what you wanted to do and why.'
  :'Nobody approved this call in time (권한 모드: '+permissionModeLabel(call.mode)+'), so it was not run. Do not run it another way; tell the requester what you wanted to do and ask them to confirm.';
}
/** The answer of `/mode` without an argument, and after a change. `until`: the end of a conversation's 전체 권한 (null = none). */
export function modeCommandText(mode:PermissionMode,own:boolean,until?:string|null):string{
 const list=(Object.keys(permissionModeInfo) as PermissionMode[]).map(item=>'- `'+permissionModeArg(item)+'` '+permissionModeInfo[item].label+' — '+permissionModeInfo[item].description+(item===mode?' ← 사용 중':'')).join('\n');
 const left=mode==='full'&&until!==undefined?' ('+(until===null?'무기한':fullAccessUntilText(until)+', 남은 시간 '+(fullAccessLeft(until)||'0분'))+')':'';
 return '이 대화의 권한 모드: **'+permissionModeLabel(mode)+'**'+(own?'':' (기본값)')+left+'\n'+list+'\n\n`/mode auto|manual|edits|plan|allowed`로 바꿉니다. `/mode full [기간]`은 확인이 필요한 호출까지 바로 승인하는 전체 권한(관리자만, 기간: '+fullAccessDurations.map(item=>item.value).join('·')+' 또는 6h·90m, 기본 '+fullAccessDefaultHours+'시간 뒤 auto로 돌아감)입니다. 하위 에이전트도 이 모드를 따릅니다. 위험한 작업을 묻는 안전 확인 자체는 설정 safety.taintConfirm에서 정합니다.';
}
/** The answer of `/mode full …` (and the line of a switch in the web): until when, and which checks stay active. */
export function fullOnText(until:string|null):string{
 return '이 대화의 권한 모드를 **⚠ 전체 권한**(으)로 바꿨습니다 — '+(until===null?'기한 없음':fullAccessUntilText(until)+' (약 '+(fullAccessLeft(until)||'0분')+')')+'. 확인이 필요한 도구 호출도 기다리지 않고 바로 승인하고 기록에 남깁니다. 루트·홈·작업 폴더를 통째로 지우는 명령만 확인합니다. 거부 규칙, hook 거부, 보호된 AgentOS 상태, 비밀값 전송은 계속 막습니다. '+(until===null?'':'끝나면 자동 모드로 돌아갑니다. ')+'끄려면 `/mode auto`.';
}
/** The line a conversation gets when its 전체 권한 ran out. */
export function fullExpiredText(until:string):string{
 return '⏰ 전체 권한이 끝나('+fullAccessUntilText(until).replace(/까지$/,'')+') 이 대화는 자동 모드로 돌아왔습니다. 다시 켜려면 `/mode full`.';
}
