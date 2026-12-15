import {z} from 'zod';
import type {PluginRisk} from './plugin.ts';

/*
 * Tool permission modes of a conversation (like Claude Code's): chosen by the owner per conversation, inherited by sub-agents.
 * A mode only ever adds confirmation cards or hides tools on top of the role policy (run-policy.ts): it never grants anything.
 * Pure data and one pure decision; the server enforces it in native-agent.ts (tool list + beforeToolCall).
 */

export const permissionModes=['auto','manual','acceptEdits','plan'] as const;
export const PermissionMode=z.enum(permissionModes);
export type PermissionMode=z.infer<typeof PermissionMode>;
export const defaultPermissionMode:PermissionMode='auto';

/** Korean label and one-line description, in menu order (shortcut digits 1-4 follow this order). */
export const permissionModeInfo:Readonly<Record<PermissionMode,{label:string;description:string;shortcut:string}>>={
 auto:{label:'자동',description:'위험이 낮은 작업은 실행하고 나머지는 확인',shortcut:'1'},
 manual:{label:'수동',description:'편집과 대부분의 명령 전에 확인',shortcut:'2'},
 acceptEdits:{label:'편집 수락',description:'묻지 않고 작업 폴더 파일을 편집',shortcut:'3'},
 plan:{label:'계획',description:'편집하기 전에 탐색하고 계획을 제시',shortcut:'4'},
};
export const permissionModeLabel=(mode:PermissionMode)=>permissionModeInfo[mode].label;

/** Body of PUT /api/native-agent/sessions/:id/permission-mode. */
export const PermissionModeUpdate=z.object({mode:PermissionMode}).strict();
export type PermissionModeUpdate=z.infer<typeof PermissionModeUpdate>;

/** The argument of the `/mode` slash command (English names, short forms and the Korean labels); null when it names no mode. */
export function parsePermissionModeArg(text:string):PermissionMode|null{
 const value=text.trim().toLowerCase().replace(/[\s_-]+/g,'');
 switch(value){
  case 'auto':case 'default':case '자동':case '1':return 'auto';
  case 'manual':case 'ask':case '수동':case '2':return 'manual';
  case 'edits':case 'edit':case 'acceptedits':case 'accept':case '편집수락':case '편집':case '3':return 'acceptEdits';
  case 'plan':case '계획':case '4':return 'plan';
  default:return null;
 }
}

/** The system prompt line of a mode (an aid only: the code enforces it); empty for auto. */
export function permissionModePromptLine(mode:PermissionMode):string{
 switch(mode){
  case 'plan':return '권한 모드: 계획. 읽기 도구로 탐색한 뒤 실행 계획만 제시하고, 파일을 바꾸거나 명령을 실행하지 마세요. 사용자가 다른 모드로 바꾸면 실행합니다.';
  case 'manual':return '권한 모드: 수동. 파일 편집과 대부분의 명령은 실행 전에 요청자 확인 카드가 뜹니다.';
  case 'acceptEdits':return '권한 모드: 편집 수락. 작업 폴더 안 파일 편집은 바로 되고, 명령 실행·작업 폴더 밖 쓰기·외부 송신·설정은 확인 카드가 뜹니다.';
  default:return '';
 }
}

/**
 * Tools that only coordinate sub-agents: the children inherit the mode and every call they make is judged again, so spawning or
 * waiting needs no card of its own. `worktree` is not one of them (merge writes into the main tree).
 */
const childControlTools=new Set(['spawn_agent','resume_agent','cancel_agent','wait_agent','list_agents']);
/** Tools whose `write` risk is a file edit inside or outside the work folder (judged by `inWorkspace`). */
export const fileEditTools:ReadonlySet<string>=new Set(['write_file','edit_file']);

export interface ModeToolInput{
 tool:string;
 /** Risk from run-policy toolRisk(); null = unclassified tool. */
 risk:PluginRisk|null;
 /** At call time: whether the file a write tool targets is inside the work folder; undefined while listing tools or when unknown. */
 inWorkspace?:boolean|undefined;
 /** At call time: the call only reads (agentos_settings get, terminal logs, remote_vm list, worktree diff …). */
 readOnlyAction?:boolean|undefined;
}
export type ModeDecision='allow'|'confirm'|'hide';

/**
 * What `mode` does with one tool (call): allow it, ask the requester first (confirmation card), or hide it (not offered to the model
 * and refused when called anyway). While listing tools (inWorkspace and readOnlyAction undefined) only `hide` matters.
 */
export function modeDecision(mode:PermissionMode,input:ModeToolInput):ModeDecision{
 const {tool,risk}=input;
 if(mode==='auto')return 'allow';
 if(mode==='plan')return risk==='read'?'allow':'hide';
 // manual and acceptEdits: reading and the run's own data never ask.
 if(risk==='read'||risk==='write-own')return 'allow';
 if(childControlTools.has(tool))return 'allow';
 if(input.readOnlyAction===true)return 'allow';
 if(mode==='acceptEdits'&&risk==='write'&&fileEditTools.has(tool)&&input.inWorkspace===true)return 'allow';
 return 'confirm';
}
