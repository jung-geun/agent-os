import {describe,expect,it} from 'vitest';
import {defaultPermissionMode,fullAccessDefaultHours,fullAccessLeft,fullAccessUntilText,modeDecision,parseFullDuration,parseModeCommand,parsePermissionModeArg,PermissionMode,permissionModeInfo,permissionModePromptLine,permissionModes,PermissionModeUpdate,type ModeDecision,type PermissionMode as Mode} from './permission-mode.ts';
import type {PluginRisk} from './plugin.ts';

/*
 * Every built-in tool (with the risk run-policy.ts gives it) in every mode. Columns: auto, manual (inside / outside the work folder),
 * acceptEdits (inside / outside), plan. A = allow, C = confirm, H = hide. The risks are repeated here on purpose: a tool that changes
 * its risk must be looked at again here (tests/integration/permission-mode.test.ts checks this list against run-policy.ts).
 */
type Row=[tool:string,risk:PluginRisk|null,auto:string,manual:string,acceptEdits:string,plan:string];
const table:Row[]=[
 ['read_file','read','A','AA','AA','A'],['list_dir','read','A','AA','AA','A'],['read_pdf','read','A','AA','AA','A'],['read_document','read','A','AA','AA','A'],['housekeeping','read','A','AA','AA','A'],['pane','write','A','CC','CC','H'],
 ['web_search','read','A','AA','AA','A'],['web_fetch','read','A','AA','AA','A'],['memory_search','read','A','AA','AA','A'],
 ['session_search','read','A','AA','AA','A'],['vault_read','read','A','AA','AA','A'],['skill_read','read','A','AA','AA','A'],
 ['chat_history','read','A','AA','AA','A'],['project_conversations','read','A','AA','AA','A'],['activity','read','A','AA','AA','A'],['todo_write','read','A','AA','AA','A'],
 ['ask_user','read','A','AA','AA','A'],['ask_wait','read','A','AA','AA','A'],['exit_plan_mode','read','A','AA','AA','A'],['context_compact','read','A','AA','AA','A'],
 ['jobs','read','A','AA','AA','A'],['tool_search','read','A','AA','AA','A'],['enable_tools','read','A','AA','AA','A'],['mcp_tool_search','read','A','AA','AA','A'],['list_agents','read','A','AA','AA','A'],['wait_agent','read','A','AA','AA','A'],
 ['automation_list','read','A','AA','AA','A'],['agentos_status','read','A','AA','AA','A'],['kubernetes','read','A','AA','AA','A'],['screen_overlay','read','A','AA','AA','A'],['dev_hosts','read','A','AA','AA','A'],['git_sources','read','A','AA','AA','A'],
 ['security_check','read','A','AA','AA','A'],['security_report','read','A','AA','AA','A'],['security_fix_report','read','A','AA','AA','A'],
 ['artifact_read','read','A','AA','AA','A'],['artifact_list','read','A','AA','AA','A'],['artifact_create','write-own','A','AA','AA','H'],['artifact_update','write-own','A','AA','AA','H'],
 ['memory_remember','write-own','A','AA','AA','H'],['rename_conversation','write-own','A','AA','AA','H'],
 ['board','write-own','A','AA','AA','H'],['project','write-own','A','AA','AA','H'],['project_report','write-own','A','AA','AA','H'],['project_todo','write-own','A','AA','AA','H'],
 ['write_file','write','A','CC','AC','H'],['edit_file','write','A','CC','AC','H'],
 ['spawn_agent','write','A','AA','AA','H'],['resume_agent','write','A','AA','AA','H'],['task_graph','write','A','AA','AA','H'],['cancel_agent','write','A','AA','AA','H'],
 ['worktree','write','A','CC','CC','H'],['dev_sync','write','A','CC','CC','H'],['sandbox','write','A','CC','CC','H'],
 ['exec','exec','A','CC','CC','H'],['terminal','exec','A','CC','CC','H'],
 ['browser','network','A','CC','CC','H'],['mcp__notion__search','network','A','CC','CC','H'],['mcp_resources','network','A','CC','CC','H'],['neon_plan','network','A','CC','CC','H'],['a2a_send','network','A','CC','CC','H'],
 ['agentos_settings','admin','A','CC','CC','H'],['agentos_upgrade','admin','A','CC','CC','H'],['remote_agent','admin','A','CC','CC','H'],
 ['remote_vm','admin','A','CC','CC','H'],['automation_save','admin','A','CC','CC','H'],['security_fix','admin','A','CC','CC','H'],
 // OpenClaw parity (apps/control/src/native-tools-openclaw/): apply_patch edits like edit_file (only inside the work folder).
 ['apply_patch','write','A','CC','AC','H'],['view_image','read','A','AA','AA','A'],['code_execution','exec','A','CC','CC','H'],
 ['progress_card','read','A','AA','AA','A'],['theme','write-own','A','AA','AA','H'],['secrets','write-own','A','AA','AA','H'],
 ['tasks_list','read','A','AA','AA','A'],['sessions_list','read','A','AA','AA','A'],['sessions_history','read','A','AA','AA','A'],['sessions_send','admin','A','CC','CC','H'],
 ['meet_list','read','A','AA','AA','A'],['meet_create','network','A','CC','CC','H'],
 ['message','network','A','CC','CC','H'],['tts','network','A','CC','CC','H'],['image_generate','network','A','CC','CC','H'],
 ['unclassified_plugin_tool',null,'A','CC','CC','H'],
];
const letter:Record<ModeDecision,string>={allow:'A',confirm:'C',hide:'H',refuse:'R'};
const at=(mode:Mode,tool:string,risk:PluginRisk|null,inWorkspace?:boolean,readOnlyAction?:boolean)=>letter[modeDecision(mode,{tool,risk,inWorkspace,readOnlyAction})];

describe('permission modes',()=>{
 it('lists six modes with Korean labels, descriptions and the shortcut digits 1-6; auto is the default',()=>{
  expect(PermissionMode.options).toEqual(['auto','manual','acceptEdits','plan','full','dontAsk']);
  expect(permissionModes).toEqual(PermissionMode.options);
  expect(defaultPermissionMode).toBe('auto');
  expect(permissionModeInfo).toEqual({
   auto:{label:'자동',description:'위험이 낮은 작업은 실행하고 나머지는 확인',shortcut:'1'},
   manual:{label:'수동',description:'편집과 대부분의 명령 전에 확인',shortcut:'2'},
   acceptEdits:{label:'편집 수락',description:'묻지 않고 작업 폴더 파일을 편집',shortcut:'3'},
   plan:{label:'계획',description:'편집하기 전에 탐색하고 계획을 제시',shortcut:'4'},
   full:{label:'전체 권한',description:'확인 없이 바로 실행, 삭제·덮어쓰기만 한 번 확인',shortcut:'5'},
   dontAsk:{label:'허용된 도구만',description:'읽기와 허용 규칙만 실행, 나머지는 묻지 않고 거절',shortcut:'6'},
  });
  expect(PermissionModeUpdate.safeParse({mode:'plan'}).success).toBe(true);
  // A duration goes with full only, and must be readable.
  expect(PermissionModeUpdate.safeParse({mode:'full'}).success).toBe(true);
  expect(PermissionModeUpdate.safeParse({mode:'full',duration:'8h'}).success).toBe(true);
  expect(PermissionModeUpdate.safeParse({mode:'full',duration:'morning'}).success).toBe(true);
  expect(PermissionModeUpdate.safeParse({mode:'full',duration:'soon'}).success).toBe(false);
  expect(PermissionModeUpdate.safeParse({mode:'auto',duration:'8h'}).success).toBe(false);
  expect(PermissionModeUpdate.safeParse({mode:'bypass'}).success).toBe(false);
  expect(PermissionModeUpdate.safeParse({mode:'auto',extra:1}).success).toBe(false);
 });

 it('decides every built-in tool in every mode as the table says',()=>{
  for(const [tool,risk,auto,manual,edits,plan] of table){
   const row=[at('auto',tool,risk,true),at('manual',tool,risk,true)+at('manual',tool,risk,false),at('acceptEdits',tool,risk,true)+at('acceptEdits',tool,risk,false),at('plan',tool,risk,true)];
   expect(row,tool).toEqual([auto,manual,edits,plan]);
   // full allows every call in the contract (what it still keeps and whom it applies to is the server's, native-agent.ts guardCall).
   expect([at('full',tool,risk,true),at('full',tool,risk,false),at('full',tool,risk,undefined,true)],tool).toEqual(['A','A','A']);
   // Listing tools (nothing known about the call): only plan hides, and it hides exactly the non-read tools.
   // dontAsk never asks: reads and child control run, everything else is refused unless an allow rule covers it (the server's).
   expect(modeDecision('dontAsk',{tool,risk}),'dontAsk '+tool).toBe(risk==='read'||['spawn_agent','resume_agent','task_graph','cancel_agent','wait_agent','list_agents'].includes(tool)?'allow':'refuse');
   for(const mode of permissionModes)if(mode!=='dontAsk')expect(modeDecision(mode,{tool,risk}),mode+' '+tool).toBe(mode==='plan'&&risk!=='read'?'hide':mode==='plan'||mode==='auto'||mode==='full'||risk==='read'||risk==='write-own'||['spawn_agent','resume_agent','task_graph','cancel_agent','wait_agent','list_agents'].includes(tool)?'allow':'confirm');
  }
 });

 it('lets a read-only action through in manual and acceptEdits, never in plan; an unknown workspace answer asks',()=>{
  for(const tool of ['terminal','agentos_settings','remote_vm','worktree'] as const){
   const risk:PluginRisk=tool==='terminal'?'exec':tool==='worktree'?'write':'admin';
   expect(at('manual',tool,risk,undefined,true)).toBe('A');
   expect(at('acceptEdits',tool,risk,undefined,true)).toBe('A');
   expect(at('plan',tool,risk,undefined,true)).toBe('H');
  }
  expect(at('acceptEdits','write_file','write',undefined)).toBe('C');
  // acceptEdits only skips the card for the file tools: another write tool inside the work folder still asks.
  expect(at('acceptEdits','worktree','write',true)).toBe('C');
 });

 it('reads /mode arguments, short forms and Korean labels',()=>{
  expect(['auto','default','자동','1'].map(parsePermissionModeArg)).toEqual(['auto','auto','auto','auto']);
  expect(['manual','수동','2'].map(parsePermissionModeArg)).toEqual(['manual','manual','manual']);
  expect(['edits','acceptEdits','accept-edits','편집 수락','3'].map(parsePermissionModeArg)).toEqual(Array(5).fill('acceptEdits'));
  expect(['plan',' PLAN ','계획','4'].map(parsePermissionModeArg)).toEqual(Array(4).fill('plan'));
  expect(['full','전체 권한','전체','5','FULL'].map(parsePermissionModeArg)).toEqual(Array(5).fill('full'));
  expect(['dontAsk','allowed','허용된 도구만','6'].map(parsePermissionModeArg)).toEqual(Array(4).fill('dontAsk'));
  expect(['bypass','','7','yolo'].map(parsePermissionModeArg)).toEqual([null,null,null,null]);
 });

 it('reads /mode full with a duration, and the duration words themselves',()=>{
  expect(parseModeCommand('full')).toEqual({mode:'full',duration:null});
  expect(parseModeCommand('full 8h')).toEqual({mode:'full',duration:'8h'});
  expect(parseModeCommand('전체 권한 아침')).toEqual({mode:'full',duration:'아침'});
  expect(parseModeCommand('full forever')).toEqual({mode:'full',duration:'forever'});
  expect(parseModeCommand('편집 수락')).toEqual({mode:'acceptEdits',duration:null});
  expect(parseModeCommand('plan')).toEqual({mode:'plan',duration:null});
  expect(parseModeCommand('full soon')).toBeNull();
  expect(parseModeCommand('auto 8h')).toBeNull();
  const now=new Date(2030,0,10,22,15,0);
  const hours=(text:string)=>(Date.parse(parseFullDuration(text,now)!.until!)-now.getTime())/3600_000;
  expect(hours('')).toBe(fullAccessDefaultHours);
  expect(fullAccessDefaultHours).toBe(12);
  expect([hours('8h'),hours('8시간'),hours('8'),hours('4h30m'),hours('90m'),hours('30분')]).toEqual([8,8,8,4.5,1.5,0.5]);
  // morning: the next 09:00 local time (the same day when it is still before nine).
  expect(new Date(parseFullDuration('morning',now)!.until!)).toEqual(new Date(2030,0,11,9,0,0));
  expect(new Date(parseFullDuration('아침 9시까지',new Date(2030,0,11,6,0,0))!.until!)).toEqual(new Date(2030,0,11,9,0,0));
  expect(parseFullDuration('forever',now)).toEqual({until:null});
  expect(parseFullDuration('무기한',now)).toEqual({until:null});
  for(const bad of ['soon','0h','999h','-1h','8d'])expect(parseFullDuration(bad,now),bad).toBeNull();
  // What is left, and when it ends.
  const until=new Date(now.getTime()+(7*60+59)*60_000).toISOString();
  expect(fullAccessLeft(until,now.getTime())).toBe('7시간 59분');
  expect(fullAccessLeft(new Date(now.getTime()+23*60_000).toISOString(),now.getTime())).toBe('23분');
  expect(fullAccessLeft(new Date(now.getTime()-1000).toISOString(),now.getTime())).toBe('');
  expect(fullAccessLeft(null)).toBe('무기한');
  expect(fullAccessUntilText(new Date(2030,0,11,9,0,0).toISOString())).toBe('1월 11일 09:00까지');
  expect(fullAccessUntilText(null)).toBe('무기한');
 });

 it('has a prompt line for every mode but auto; plan says to plan without carrying it out',()=>{
  expect(permissionModePromptLine('auto')).toBe('');
  expect(permissionModePromptLine('plan')).toContain('계획만 제시');
  expect(permissionModePromptLine('plan')).toContain('명령을 실행하지 마세요');
  expect(permissionModePromptLine('manual')).toContain('확인');
  expect(permissionModePromptLine('acceptEdits')).toContain('작업 폴더');
  expect(permissionModePromptLine('full')).toContain('카드 없이 바로 승인');
  expect(permissionModePromptLine('full')).toContain('삭제·덮어쓰기');
  expect(permissionModePromptLine('dontAsk')).toContain('확인 카드 없이 바로 거절');
 });
});
