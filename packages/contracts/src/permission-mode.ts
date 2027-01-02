import {z} from 'zod';
import type {PluginRisk} from './plugin.ts';

/*
 * Tool permission modes of a conversation (like Claude Code's): chosen by the owner per conversation, inherited by sub-agents.
 * A mode only ever adds confirmation cards or hides tools on top of the role policy (run-policy.ts): it never grants anything.
 * `full` (전체 권한): unattended work. A call that would put up a card is approved at once and recorded; the server still keeps role
 * and deny rules, hook refusals, protected AgentOS state and secrets, and asks before the removal of a whole root, home or work folder.
 * `dontAsk` (허용된 도구만, Claude Code's dontAsk): read-only calls and calls one of the owner's allow rules covers run; every other
 * call is refused at once with the reason. It never puts up a card.
 * A conversation's `full` ends by itself (fullAccessDefaultHours unless chosen) and the conversation goes back to auto.
 * Pure data and one pure decision; the server enforces it in native-agent.ts (tool list + beforeToolCall).
 */

export const permissionModes=['auto','manual','acceptEdits','plan','full','dontAsk'] as const;
export const PermissionMode=z.enum(permissionModes);
export type PermissionMode=z.infer<typeof PermissionMode>;
export const defaultPermissionMode:PermissionMode='auto';

/** Korean label and one-line description, in menu order (the shortcut digits follow this order). */
export const permissionModeInfo:Readonly<Record<PermissionMode,{label:string;description:string;shortcut:string}>>={
 auto:{label:'자동',description:'위험이 낮은 작업은 실행하고 나머지는 확인',shortcut:'1'},
 manual:{label:'수동',description:'편집과 대부분의 명령 전에 확인',shortcut:'2'},
 acceptEdits:{label:'편집 수락',description:'묻지 않고 작업 폴더 파일을 편집',shortcut:'3'},
 plan:{label:'계획',description:'편집하기 전에 탐색하고 계획을 제시',shortcut:'4'},
 full:{label:'전체 권한',description:'확인 없이 바로 실행, 홈·루트 전체 삭제만 확인',shortcut:'5'},
 dontAsk:{label:'허용된 도구만',description:'읽기와 허용 규칙만 실행, 나머지는 묻지 않고 거절',shortcut:'6'},
};
export const permissionModeLabel=(mode:PermissionMode)=>permissionModeInfo[mode].label;
/** The word `/mode` takes for a mode, as the help and the chat commands show it. */
export const permissionModeArg=(mode:PermissionMode):string=>mode==='acceptEdits'?'edits':mode==='dontAsk'?'allowed':mode;

/**
 * Body of PUT /api/native-agent/sessions/:id/permission-mode. `duration` only with `full`: how long it lasts (parseFullDuration: "8h",
 * "90m", "morning" = until the next 09:00, "forever"); without it fullAccessDefaultHours.
 */
export const PermissionModeUpdate=z.object({mode:PermissionMode,duration:z.string().trim().min(1).max(20).optional()}).strict()
 .refine(value=>value.duration===undefined||value.mode==='full'&&parseFullDuration(value.duration)!==null,{message:'기간은 full(전체 권한)에만, 8h·90m·morning·forever 같은 형태로 줄 수 있습니다.',path:['duration']});
export type PermissionModeUpdate=z.infer<typeof PermissionModeUpdate>;

/**
 * How long 전체 권한 lasts when no time is given: 12 hours. It covers a whole night whenever it is switched on (22:00 → 10:00) and is
 * predictable; "until the next 09:00" would last 23 hours when switched on in the morning, and a forgotten full mode should not
 * outlive half a day. 아침 9시까지 and 무기한 are offered as explicit choices.
 */
export const fullAccessDefaultHours=12;
/** The longest timed 전체 권한 (beyond that it is 무기한, chosen on purpose). */
export const fullAccessMaxHours=168;
/** The choices of the web menu and of `/mode full <기간>`, in menu order. */
export const fullAccessDurations=[
 {value:'4h',label:'4시간'},{value:'8h',label:'8시간'},{value:'12h',label:'12시간 (기본)'},{value:'morning',label:'아침 9시까지'},{value:'forever',label:'무기한'},
] as const;
/** The hour "morning" ends at (local time of the machine AgentOS runs on). */
export const fullAccessMorningHour=9;

/**
 * A 전체 권한 duration ("8h", "8시간", "90m", "30분", "4h30m", "8", "morning"/"아침"/"9시", "forever"/"무기한"; empty = the default)
 * as its end: an ISO time, or null for no end. Undefined when it names no duration. `now` decides "morning" (the next 09:00, local time).
 */
export function parseFullDuration(text:string|null|undefined,now:Date=new Date()):{until:string|null}|null{
 const value=(text??'').trim().toLowerCase().replace(/[\s_]+/g,'').replace(/까지$/,'');
 const after=(minutes:number)=>minutes>=1&&minutes<=fullAccessMaxHours*60?{until:new Date(now.getTime()+minutes*60_000).toISOString()}:null;
 if(!value)return after(fullAccessDefaultHours*60);
 if(['forever','무기한','never','unlimited','∞','inf','계속'].includes(value))return {until:null};
 if(['morning','아침','아침9시','9시','09시','9am','9:00','09:00','내일아침'].includes(value)){
  const end=new Date(now.getTime());end.setHours(fullAccessMorningHour,0,0,0);
  if(end.getTime()<=now.getTime())end.setDate(end.getDate()+1);
  return {until:end.toISOString()};
 }
 const match=/^(?:(\d{1,3})(?:h|hr|hrs|hour|hours|시간))?(?:(\d{1,5})(?:m|min|mins|minutes|분))?$/.exec(value);
 if(match&&(match[1]||match[2]))return after(Number(match[1]??0)*60+Number(match[2]??0));
 if(/^\d{1,3}$/.test(value))return after(Number(value)*60);
 return null;
}
/** What is left of a 전체 권한 ("7시간 59분", "23분", "무기한"); '' once it ended. */
export function fullAccessLeft(until:string|null,now:number=Date.now()):string{
 if(until===null)return '무기한';
 const minutes=Math.ceil((Date.parse(until)-now)/60_000);
 if(!(minutes>0))return '';
 const hours=Math.floor(minutes/60),rest=minutes%60;
 return hours?hours+'시간'+(rest?' '+rest+'분':''):rest+'분';
}
/** When a 전체 권한 ends, as a person reads it in the machine's local time ("12월 19일 09:00까지"), or "무기한". */
export function fullAccessUntilText(until:string|null):string{
 if(until===null)return '무기한';
 const at=new Date(until),two=(value:number)=>String(value).padStart(2,'0');
 return (at.getMonth()+1)+'월 '+at.getDate()+'일 '+two(at.getHours())+':'+two(at.getMinutes())+'까지';
}

/** The argument of the `/mode` slash command (English names, short forms and the Korean labels); null when it names no mode. */
export function parsePermissionModeArg(text:string):PermissionMode|null{
 const value=text.trim().toLowerCase().replace(/[\s_-]+/g,'');
 switch(value){
  case 'auto':case 'default':case '자동':case '1':return 'auto';
  case 'manual':case 'ask':case '수동':case '2':return 'manual';
  case 'edits':case 'edit':case 'acceptedits':case 'accept':case '편집수락':case '편집':case '3':return 'acceptEdits';
  case 'plan':case '계획':case '4':return 'plan';
  case 'full':case 'fullaccess':case '전체권한':case '전체':case '5':return 'full';
  case 'dontask':case "don'task":case 'allowed':case 'allowedonly':case '허용된도구만':case '허용만':case '허용':case '6':return 'dontAsk';
  default:return null;
 }
}
/**
 * `/mode <mode> [기간]`: the mode, and for full the duration words after it ("full 8h", "전체 권한 아침", "full forever"). Null when it
 * names no mode, or a duration nobody can read (parseFullDuration).
 */
export function parseModeCommand(text:string):{mode:PermissionMode;duration:string|null}|null{
 const whole=parsePermissionModeArg(text);
 if(whole)return {mode:whole,duration:null};
 const [first='',...rest]=text.trim().split(/\s+/);
 if(parsePermissionModeArg(first)!=='full')return null;
 const duration=rest.join(' ').replace(/^권한\s*/,'').trim();
 if(!duration)return {mode:'full',duration:null};
 return parseFullDuration(duration)?{mode:'full',duration}:null;
}

/** The system prompt line of a mode (an aid only: the code enforces it); empty for auto. */
export function permissionModePromptLine(mode:PermissionMode):string{
 switch(mode){
  case 'plan':return '권한 모드: 계획. 읽기 도구로 탐색한 뒤 실행 계획만 제시하고, 파일을 바꾸거나 명령을 실행하지 마세요. 사용자가 다른 모드로 바꾸면 실행합니다.';
  case 'manual':return '권한 모드: 수동. 파일 편집과 대부분의 명령은 실행 전에 요청자 확인 카드가 뜹니다.';
  case 'acceptEdits':return '권한 모드: 편집 수락. 작업 폴더 안 파일 편집은 바로 되고, 명령 실행·작업 폴더 밖 쓰기·외부 송신·설정은 확인 카드가 뜹니다.';
  case 'full':return '권한 모드: 전체 권한. 확인이 필요한 호출도 카드 없이 바로 승인되고 기록에 남습니다. 루트·홈·작업 폴더를 통째로 지우는 명령만 확인합니다. 소유자의 거부 규칙·hook 거부·보호된 AgentOS 상태·비밀값 전송은 막히며, 막힌 작업을 우회하거나 위임하지 마세요.';
  case 'dontAsk':return '권한 모드: 허용된 도구만. 읽기 전용 호출과 소유자의 허용 규칙에 맞는 호출만 실행되고, 나머지는 확인 카드 없이 바로 거절됩니다. 거절된 일을 다른 방법으로 시도하지 말고, 할 수 있는 일을 계속하며 필요한 허용 규칙을 요청자에게 알리세요.';
  default:return '';
 }
}

/**
 * Tools that only coordinate sub-agents: the children inherit the mode and every call they make is judged again, so spawning or
 * waiting needs no card of its own. `worktree` is not one of them (merge writes into the main tree).
 */
const childControlTools=new Set(['spawn_agent','resume_agent','task_graph','cancel_agent','wait_agent','list_agents']);
/** Tools whose `write` risk is a file edit inside or outside the work folder (judged by `inWorkspace`). */
// apply_patch (OpenClaw parity) only ever changes files inside the work folder (the tool refuses others), so it counts as in the workspace.
export const fileEditTools:ReadonlySet<string>=new Set(['write_file','edit_file','apply_patch']);

export interface ModeToolInput{
 tool:string;
 /** Risk from run-policy toolRisk(); null = unclassified tool. */
 risk:PluginRisk|null;
 /** At call time: whether the file a write tool targets is inside the work folder; undefined while listing tools or when unknown. */
 inWorkspace?:boolean|undefined;
 /** At call time: the call only reads (agentos_settings get, terminal logs, remote_vm list, worktree diff …). */
 readOnlyAction?:boolean|undefined;
}
/** `refuse`: runs only when one of the owner's allow rules (or the read-only command check) covers the call; never a card. */
export type ModeDecision='allow'|'confirm'|'hide'|'refuse';

/**
 * What `mode` does with one tool (call): allow it, ask the requester first (confirmation card), or hide it (not offered to the model
 * and refused when called anyway). While listing tools (inWorkspace and readOnlyAction undefined) only `hide` matters.
 */
export function modeDecision(mode:PermissionMode,input:ModeToolInput):ModeDecision{
 const {tool,risk}=input;
 // Full adds no mode card: what it still refuses or asks is the server's (native-agent.ts guardCall).
 if(mode==='auto'||mode==='full')return 'allow';
 if(mode==='plan')return risk==='read'?'allow':'hide';
 // Strictly reading: what the run writes for itself (a memory, a board) needs a rule as well. Children are judged by the same mode.
 if(mode==='dontAsk')return risk==='read'||childControlTools.has(tool)||input.readOnlyAction===true?'allow':'refuse';
 // manual and acceptEdits: reading and the run's own data never ask.
 if(risk==='read'||risk==='write-own')return 'allow';
 if(childControlTools.has(tool))return 'allow';
 if(input.readOnlyAction===true)return 'allow';
 if(mode==='acceptEdits'&&risk==='write'&&fileEditTools.has(tool)&&input.inWorkspace===true)return 'allow';
 return 'confirm';
}
