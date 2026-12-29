/*
 * OpenClaw's built-in tools (v2026.12.15, docs/gateway/config-tools/tool-policy.md "Tool groups" and profiles) as AgentOS tools.
 * docs/openclaw-tool-parity.md is this table in words. It serves three things:
 *  - the tool profile and the allow/deny rules (policy.ts): `agent.toolProfile` minimal | coding | messaging | full, and entries
 *    written with OpenClaw names (`read`, `bash`, `group:runtime`, `cron` …) as well as AgentOS names;
 *  - the tools lists of sub-agent definitions (agent-definitions.ts): OpenClaw names are AgentOS tools there too;
 *  - the parity document and its test (tests/integration/openclaw-tools.test.ts: 70 tools, every one with an answer).
 * What the model sees is always the AgentOS name: aliases are resolved here, never shown as extra tool definitions.
 */

/** same: the tool exists under the same name; renamed: an AgentOS tool (or several) does the job under its own name (partial: only part
 * of it); new: added for OpenClaw parity (native-tools-openclaw/*.ts); skipped: deliberately not built (why in `note`). */
export type OpenClawStatus='same'|'renamed'|'new'|'skipped';
export interface OpenClawTool {
 name:string;
 group:OpenClawGroup;
 status:OpenClawStatus;
 /** The AgentOS tools this name stands for (empty when skipped). */
 agentos:readonly string[];
 /** Only part of what the OpenClaw tool does. */
 partial?:boolean;
 /** Korean, for the parity document and the settings description. */
 note:string;
}
export const openClawGroups=['runtime','fs','sessions','github','memory','web','ui','automation','messaging','nodes','agents','media'] as const;
export type OpenClawGroup=(typeof openClawGroups)[number];

const t=(name:string,group:OpenClawGroup,status:OpenClawStatus,agentos:readonly string[],note:string,partial=false):OpenClawTool=>({name,group,status,agentos,note,...partial?{partial}:{}});

/** Every OpenClaw built-in tool name (70), in the order of its groups. github_* belong to group:sessions and group:github. */
export const openClawTools:readonly OpenClawTool[]=[
 // group:runtime
 t('exec','runtime','same',['exec'],'셸 명령 실행.'),
 t('bash','runtime','renamed',['exec'],'OpenClaw에서도 exec의 별칭.'),
 t('process','runtime','renamed',['jobs'],'백그라운드 작업 목록·대기·취소(background:true로 시작한 호출).'),
 t('code_execution','runtime','new',['code_execution'],'Python/Node/bash 코드 조각을 임시 폴더에서 시간 제한으로 실행(exec와 같은 OS 격리·Docker/경량 VM 설정을 따름).'),
 t('secrets','runtime','new',['secrets'],'비밀값 요청: 소유자가 값 대신 SecretRef(keychain:/file:/op://)를 답하고, 에이전트는 ⟪secret:…⟫ 표식만 받음.'),
 // group:fs
 t('ls','fs','renamed',['list_dir'],'디렉터리 목록.'),
 t('read','fs','renamed',['read_file'],'텍스트 파일 읽기(PDF·HWP·DOCX 등 문서는 read_document).'),
 t('write','fs','renamed',['write_file'],'파일 만들기·덮어쓰기. OpenClaw처럼 allow에 write를 넣으면 apply_patch도 켜짐.'),
 t('edit','fs','renamed',['edit_file'],'정확한 문자열 바꾸기.'),
 t('apply_patch','fs','new',['apply_patch'],'통합 diff(여러 파일·hunk) 적용, 작업 폴더 안만, 실패하면 어느 파일·hunk인지 알려 줌.'),
 // group:sessions
 t('presence','sessions','renamed',['agentos_status'],'연결된 채널·서비스 상태로 대신(장치별 접속 표시는 없음).',true),
 t('sessions','sessions','renamed',['sessions_list','sessions_history','sessions_send'],'대화 목록·기록·보내기 세 도구로 나뉨.'),
 t('sessions_create','sessions','renamed',['sessions_send'],'sessions_send의 new(제목)로 새 콘솔 대화를 만들고 첫 메시지를 보냄.'),
 t('tasks_list','sessions','new',['tasks_list'],'소유자 작업 목록을 상태와 검색어로 읽습니다.'),
 t('sessions_list','sessions','new',['sessions_list'],'소유자 콘솔 대화 목록(게스트·채널 대화 제외).'),
 t('sessions_history','sessions','new',['sessions_history'],'다른 소유자 대화의 최근 요청·답(채널 메시지 기록은 chat_history).'),
 t('sessions_search','sessions','renamed',['session_search'],'지난 대화 검색.'),
 t('conversations_list','sessions','renamed',['sessions_list'],'sessions_list와 같음.'),
 t('conversations_send','sessions','renamed',['sessions_send'],'sessions_send와 같음.'),
 t('conversations_turn','sessions','renamed',['sessions_send'],'sessions_send wait:true — 보내고 그 대화의 답을 기다림.'),
 t('sessions_send','sessions','new',['sessions_send'],'다른 소유자 대화에 메시지 보내기(확인 카드 기본).'),
 t('sessions_spawn','sessions','renamed',['spawn_agent'],'하위 에이전트 시작.'),
 t('session_project','sessions','renamed',['project'],'프로젝트 목록·만들기·일 맡기기.'),
 t('agents_wait','sessions','renamed',['wait_agent'],'하위 에이전트 기다리기.'),
 t('sessions_yield','sessions','renamed',['wait_agent'],'턴을 양보하고 하위 결과를 기다리는 일은 wait_agent·ask_user wait:false·백그라운드 작업으로.',true),
 t('subagents','sessions','renamed',['spawn_agent','wait_agent','list_agents','cancel_agent','resume_agent'],'하위 에이전트 관리 도구 묶음.'),
 t('session_status','sessions','renamed',['agentos_status'],'AgentOS 상태 도구. 대화별 모델·토큰은 상태줄과 컨텍스트 패널이 보여 줌.',true),
 t('suggest_task','sessions','skipped',[],'OpenClaw 운영자 화면이 받는 휘발성 제안 이벤트용. AgentOS는 project_todo(공유 TODO)와 자동화가 그 역할.'),
 t('dismiss_task','sessions','skipped',[],'suggest_task와 짝. 같은 이유.'),
 t('github_identity_status','github','skipped',[],'OpenClaw GitHub 작업공간·신원 모델 전용. AgentOS는 exec로 소유자가 로그인한 gh CLI를 씀(확인 카드·규칙 적용).'),
 t('github_publish','github','skipped',[],'같은 이유. 푸시·PR은 exec(gh/git)와 worktree 병합으로, 외부 송신 확인을 거침.'),
 // group:memory
 t('memory_search','memory','same',['memory_search'],'Agent Vault 검색.'),
 t('memory_get','memory','renamed',['vault_read'],'기억 항목 전체 읽기.'),
 t('personal_instructions','memory','renamed',['agentos_settings'],'개인 지시는 설정 agent.userInstructions(agentos_settings). 기억 저장은 memory_remember.',true),
 // group:web
 t('web_search','web','same',['web_search'],'웹 검색.'),
 t('web_fetch','web','same',['web_fetch'],'웹 페이지 읽기.'),
 t('x_search','web','skipped',[],'xAI(Grok) 전용 X 검색 API와 그 키가 필요. web_search(site:x.com)와 browser로 대신.'),
 // group:ui
 t('browser','ui','same',['browser'],'실제 Chrome.'),
 t('screen','ui','renamed',['screen_overlay'],'소유자가 보는 화면에 표시(동그라미·화살표·말풍선). 화면 녹화·캡처는 없음.',true),
 t('theme','ui','new',['theme'],'콘솔 테마 라이트·다크·시스템(설정 › 외형 › 테마와 같은 값).'),
 t('dashboard','ui','skipped',[],'OpenClaw Control UI 대시보드 편집용. AgentOS 대시보드는 앱이 직접 그리고, 진행 표시는 progress_card.'),
 t('terminal','ui','same',['terminal'],'소유자가 볼 수 있는 터미널.'),
 t('portal','ui','skipped',[],'OpenClaw 포털(외부 공유 화면) 전용 기능. AgentOS에 대응 화면 없음.'),
 t('canvas','ui','skipped',[],'OpenClaw 노드 캔버스(HTML 화면 그리기). 임의 HTML을 콘솔에 띄우는 것은 보안상 두지 않음.'),
 t('show_widget','ui','skipped',[],'임의 위젯(HTML/JS) 표시. 같은 이유로 두지 않고, 진행 상황은 progress_card로.'),
 // group:automation
 t('automations','automation','renamed',['automation_list','automation_save'],'자동화 목록·만들기·바꾸기.'),
 t('cron','automation','renamed',['automation_list','automation_save'],'OpenClaw에서도 automations의 별칭.'),
 t('gateway','automation','renamed',['agentos_settings','agentos_status','agentos_update'],'설정·상태·업데이트. 재시작은 소유자 전용(도구 없음).',true),
 t('plugins','automation','renamed',['agentos_status','agentos_settings'],'플러그인 상태·설정 보기. 설치는 소유자가 콘솔에서.',true),
 t('openclaw','automation','renamed',['agentos_status','agentos_update','agentos_upgrade'],'자기 관리(버전·업데이트·작업 사본으로 고치기).',true),
 // group:messaging
 t('message','messaging','new',['message'],'소유자가 허용한 Discord·Telegram·Slack 채널(agent.messageTargets)로 보내기, 확인 카드 기본.'),
 // group:nodes
 t('nodes','nodes','renamed',['remote_agent','remote_vm'],'소유자의 SSH 서버 에이전트와 클라우드 VM.'),
 t('computer','nodes','renamed',['browser','screen_overlay','activity'],'데스크톱 직접 조작 도구는 없음: 브라우저 조작, 화면 표시, 활동 요약까지.',true),
 t('mobile_ui','nodes','skipped',[],'OpenClaw 모바일 노드 앱 조작 전용. AgentOS에 짝이 되는 모바일 노드가 없음.'),
 // group:agents
 t('decision_evaluate','agents','skipped',[],'OpenClaw 구조화 결정 평가. AgentOS는 spawn_agent 검토 하위 에이전트와 adversarial-review 스킬로.'),
 t('agents_list','agents','renamed',['list_agents'],'실행 중인 하위 에이전트 목록. 정의된 하위 에이전트는 spawn_agent 설명에 나옴.',true),
 t('get_goal','agents','skipped',[],'목표는 /goal 명령(대화별 목표 루프)으로 다룸. 에이전트 도구로 여는 것은 다음 작업.'),
 t('create_goal','agents','skipped',[],'같은 이유(/goal).'),
 t('update_goal','agents','skipped',[],'같은 이유(/goal).'),
 t('progress_card','agents','new',['progress_card'],'단계 계획 + 짧은 메모를 todo_write와 같은 자리(채팅의 진행 목록)에 표시.'),
 t('ask_user','agents','same',['ask_user'],'소유자에게 묻기.'),
 t('skill_workshop','agents','renamed',['skill_read'],'스킬 만들기·승인은 도구·스킬 앱. 에이전트는 skill_read.',true),
 t('skill_library','agents','renamed',['skill_read'],'스킬 목록(이름 없이 skill_read).'),
 t('skills_search','agents','renamed',['skill_read'],'스킬 목록에서 고르기.',true),
 t('skills_read','agents','renamed',['skill_read'],'스킬 읽기.'),
 // group:media
 t('view_image','media','new',['view_image'],'로컬 이미지 파일(PNG·JPEG·GIF·WebP, 5 MB 이하)을 모델에 보여 줌(이미지를 읽는 모델일 때).'),
 t('image_generate','media','new',['image_generate'],'OpenAI API 키 연결이 있을 때만 보임: 이미지를 만들어 작업 폴더에 저장.'),
 t('music_generate','media','skipped',[],'AgentOS가 연결하는 공급자(OpenAI·Anthropic·Google 구독/키)에 쓸 만한 음악 생성 API가 없음. 공급자가 생기면 같은 틀로.'),
 t('video_generate','media','skipped',[],'영상 생성은 몇 분 걸리는 유료 비동기 작업이고 연결 공급자별 API가 아직 고정되지 않음. 다음 작업.'),
 t('tts','media','new',['tts'],'음성 답변 백엔드(OpenAI 키 또는 macOS say/Linux espeak·piper)가 있을 때만 보임: 글을 음성 파일로.'),
 t('pdf','media','renamed',['read_document','read_pdf'],'PDF와 문서(HWP·HWPX·DOCX·PPTX·XLSX·ODF·텍스트) 읽기. read_pdf는 예전 이름.'),
];

/** The AgentOS tools added for OpenClaw parity. They start switched off: the tool profile `full`, agent.toolsAllow or the 도구·스킬 app turns them on. */
export const openClawNewTools:readonly string[]=[...new Set(openClawTools.filter(tool=>tool.status==='new').flatMap(tool=>tool.agentos))];
/**
 * Of those, what the owner's one fixed "메인" conversation gets with the default profile (native-voice-main.ts): it hands work to the
 * owner's other conversations. No other conversation, requester or sub-agent does, and agent.toolsDeny, a chosen narrower profile and the
 * 도구·스킬 app's switch still take them away.
 */
export const ownerMainTools:ReadonlySet<string>=new Set(['tasks_list','sessions_list','sessions_history','sessions_send']);
const byName=new Map(openClawTools.map(tool=>[tool.name,tool]));
export const openClawTool=(name:string)=>byName.get(name.toLowerCase());

/** The groups as OpenClaw defines them; github_* are in sessions as well. */
export function openClawGroupTools(group:string):string[]{
 const key=group.toLowerCase().replace(/^group:/,'');
 if(key==='openclaw')return openClawTools.filter(tool=>!['ls','read','write','edit','apply_patch','exec','process','canvas'].includes(tool.name)).map(tool=>tool.name);
 if(key==='sessions')return openClawTools.filter(tool=>tool.group==='sessions'||tool.group==='github').map(tool=>tool.name);
 return openClawTools.filter(tool=>tool.group===key).map(tool=>tool.name);
}
export const knownGroups=new Set([...openClawGroups,'openclaw','plugins'].map(group=>'group:'+group));

/**
 * AgentOS tools without an OpenClaw name of their own, placed in the OpenClaw group whose profile should carry them (a profile that
 * includes the group includes them; `full` and the default include everything). Plugin tools are `group:plugins`.
 */
export const agentosToolGroups:Readonly<Record<string,OpenClawGroup|'plugins'|'core'>>={
 // The run itself depends on these: no profile takes them away (the 도구·스킬 app keeps ask_user and todo_write on as well).
 todo_write:'core',tool_search:'core',enable_tools:'core',mcp_tool_search:'core',jobs:'core',ask_wait:'core',exit_plan_mode:'core',context_compact:'core',
 memory_remember:'memory',chat_history:'sessions',rename_conversation:'sessions',worktree:'sessions',project_todo:'sessions',project_report:'sessions',
 read_pdf:'media',read_document:'media',feeds:'web',mcp_resources:'plugins',
};

/** OpenClaw's profiles (oc-profiles.md) in OpenClaw names and groups; `bundle-mcp` = the MCP servers' tools. */
export const openClawProfiles={
 minimal:['session_status','gateway'],
 coding:['group:fs','group:runtime','group:web','group:sessions','group:github','group:memory','cron','gateway','get_goal','create_goal','update_goal','progress_card','ask_user','skill_workshop','skill_library','view_image','image_generate','music_generate','video_generate','theme','bundle-mcp'],
 messaging:['group:messaging','sessions','sessions_list','sessions_history','sessions_search','conversations_list','conversations_send','conversations_turn','sessions_send','sessions_spawn','sessions_yield','subagents','session_status','gateway','ask_user','theme','bundle-mcp'],
} as const;
/** `agentos` (default): every AgentOS tool as before, the OpenClaw additions off; `full`: everything, the additions included. */
export const toolProfiles=['agentos','minimal','coding','messaging','full'] as const;
export type ToolProfile=(typeof toolProfiles)[number];

const globOf=(pattern:string)=>new RegExp('^'+pattern.toLowerCase().replace(/[.+?^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*')+'$');

/**
 * Whether an allow/deny entry covers the AgentOS tool `name`: an AgentOS name, an OpenClaw name or alias (`read`, `bash`, `cron`),
 * a group (`group:runtime`, `group:plugins` for plugin and MCP tools), `bundle-mcp` (MCP tools) or a `*` pattern over AgentOS names.
 * Case does not matter.
 */
export function entryCovers(entry:string,name:string):boolean{
 const key=entry.trim().toLowerCase(),tool=name.toLowerCase();
 if(!key)return false;
 if(key===tool)return true;
 if(key==='bundle-mcp')return tool.startsWith('mcp__');
 if(key==='group:plugins')return tool.startsWith('mcp__')||agentosToolGroups[tool]==='plugins'||!knownTool(tool);
 if(key.startsWith('group:')){
  const group=key.slice(6);
  if(openClawGroupTools(group).some(item=>openClawTool(item)!.agentos.includes(tool)))return true;
  const home=agentosToolGroups[tool];
  return home!==undefined&&home!=='core'&&home!=='plugins'&&(group===home||group==='openclaw'||group==='sessions'&&home==='github');
 }
 if(key.includes('*'))return globOf(key).test(tool)||openClawTools.some(item=>globOf(key).test(item.name)&&item.agentos.includes(tool));
 return openClawTool(key)?.agentos.includes(tool)===true;
}
/** The AgentOS names an entry stands for, among `names` (a tools list of a sub-agent definition, the 도구·스킬 app's list). */
export function resolveEntry(entry:string,names:readonly string[]):string[]{return names.filter(name=>entryCovers(entry,name));}
/** The AgentOS tools an OpenClaw name or group stands for, from the table alone (no list of installed tools needed). */
export function aliasTargets(entry:string):string[]{
 const key=entry.trim().toLowerCase();
 if(key.startsWith('group:'))return [...new Set([...openClawGroupTools(key).flatMap(name=>openClawTool(name)!.agentos),...Object.entries(agentosToolGroups).filter(([name])=>entryCovers(key,name)).map(([name])=>name)])];
 return [...openClawTool(key)?.agentos??[]];
}
const agentosNames=new Set([...openClawTools.flatMap(tool=>tool.agentos),...Object.keys(agentosToolGroups)]);
/** A tool AgentOS knows from this table (else: a plugin's or one added later). */
export function knownTool(name:string):boolean{return agentosNames.has(name)||['read_file','write_file','edit_file','list_dir','exec','spawn_agent','vault_read','skill_read','session_search','agentos_upgrade','agentos_update','screen_overlay','activity','project','remote_agent','remote_vm'].includes(name);}
/** Whether an entry names something this table knows (an AgentOS tool name pattern is accepted too: it may be installed later). */
export function validEntry(entry:string):boolean{
 const key=entry.trim().toLowerCase();
 if(!key||key.length>80)return false;
 if(key.startsWith('group:'))return knownGroups.has(key);
 if(key==='bundle-mcp')return true;
 return /^[a-z0-9_*:-]+$/.test(key);
}

/** Whether `profile` includes the AgentOS tool `name` (before agent.toolsAllow/agent.toolsDeny). */
export function profileIncludes(profile:ToolProfile,name:string):boolean{
 if(agentosToolGroups[name]==='core')return true;
 if(profile==='full')return true;
 if(profile==='agentos')return !openClawNewTools.includes(name);
 return (openClawProfiles[profile] as readonly string[]).some(entry=>entryCovers(entry,name));
}
/** An allow entry: as entryCovers, and (OpenClaw) a `write` grant carries apply_patch with it. */
export function allowCovers(entry:string,name:string):boolean{
 return entryCovers(entry,name)||entry.trim().toLowerCase()==='write'&&name==='apply_patch';
}
