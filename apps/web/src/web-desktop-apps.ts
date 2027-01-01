import type {WebAppId} from './web-desktop-context.tsx';
export type DesktopIconName=WebAppId|'folder'|'document'|'download'|'upload'|'back'|'refresh'|'grid'|'list'|'search'|'launcher'|'minimize'|'maximize'|'restore'|'close'|'desktop'|'stop'|'chevron'|'appearance'|'user'|'more'|'subscription'|'provider'|'channels'|'gauge'|'terminal'|'vault'|'link'|'wrench'|'play'|'pause'|'restart'|'trash'|'plus'|'info'|'tree'|'lock'|'tag'|'quit';
export interface WebApplication {id:WebAppId;title:string;path:string;icon:DesktopIconName;tone:string;group:string;width:number;height:number;launcher:boolean;summary:string}
export const webApplications:readonly WebApplication[]=[
 // Retired from the launcher, Dock and search: the main agent creates sub-agents itself and shows them in the agent chat. The id and
 // its /agents routes stay so saved windows, shared desktop documents and links keep resolving.
 {id:'agents',title:'서브 에이전트',path:'/agents',icon:'agents',tone:'teal',group:'작업',width:1050,height:730,launcher:false,summary:'메인 에이전트가 만든 서브 에이전트의 진행 상태·이력을 확인하고 취소·보관하며 예약 루틴을 관리합니다.'},
 {id:'external-agents',title:'에이전트',path:'/external-agents',icon:'external-agents',tone:'violet',group:'작업',width:1120,height:780,launcher:true,summary:'원격 서버의 OpenClaw·Hermes·AgentOS를 설치·관리하고 작업을 보냅니다. 기존 OpenClaw·Hermes 설정은 마이그레이션 탭에서 가져옵니다.'},
 {id:'agent-screen',title:'에이전트의 컴퓨터',path:'/agent-screen',icon:'agent-screen',tone:'teal',group:'작업',width:1180,height:820,launcher:true,summary:'에이전트가 쓰는 가상 컴퓨터 화면을 보고, 필요하면 제어권을 가져옵니다.'},
 {id:'projects',title:'프로젝트',path:'/projects',icon:'projects',tone:'teal',group:'작업',width:1100,height:780,launcher:true,summary:'프로젝트마다 상주하는 태스크 오케스트레이터의 상태·최근 활동·비용을 보고, 프로젝트 대화를 열거나 일시정지·보관하고 새 프로젝트를 만듭니다.'},
 {id:'task-pipeline',title:'작업 목록',path:'/tasks',icon:'list',tone:'blue',group:'작업',width:1000,height:730,launcher:true,summary:'대화별 요청과 멈춘 작업을 찾고 이어서 진행합니다'},
 {id:'dev-pipeline',title:'개발 타임라인',path:'/dev-pipeline',icon:'dev-pipeline',tone:'blue',group:'작업',width:1120,height:760,launcher:true,summary:'작업 배정, 결정, 커밋, PR 및 CI를 실제 시간축에서 따라갑니다.'},
 {id:'task-console',title:'에이전트 채팅',path:'/task-console',icon:'task-console',tone:'blue',group:'작업',width:1280,height:820,launcher:true,summary:'Slack·Discord처럼 채팅으로 AgentOS 에이전트에게 일을 시키고, 세션과 하위 세션에 기록되는 명령 실행·하위 에이전트 작업과 출처를 실시간으로 지켜봅니다.'},
 {id:'meet',title:'Google Meet',path:'/meet',icon:'meet',tone:'blue',group:'작업',width:680,height:640,launcher:true,summary:'다가오는 Google Meet 일정을 보고 참여하거나, 새 회의 일정을 만듭니다.'},
 {id:'model-connections',title:'AI 프로바이더',path:'/model-connections',icon:'model-connections',tone:'violet',group:'시스템',width:1050,height:760,launcher:true,summary:'Claude·ChatGPT 구독 로그인이나 API 키로 AI 프로바이더를 연결하고, 연결된 계정과 남은 한도를 확인하고, 먼저 쓸 계정을 고릅니다.'},
 {id:'control-panel',title:'설정',path:'/agent-settings',icon:'control-panel',tone:'slate',group:'시스템',width:990,height:720,launcher:true,summary:'AI 프로바이더·실행 한도·vault·계정·외형 등 시스템 설정을 변경합니다.'},
 {id:'library',title:'라이브러리',path:'/library',icon:'library',tone:'coral',group:'자료',width:1050,height:720,launcher:true,summary:'재사용하는 프롬프트·에이전트 템플릿·스킬을 버전별로 발행하고 검토합니다.'},
 {id:'macos-vm',title:'컴퓨터 관리',path:'/macos-vm',icon:'macos-vm',tone:'slate',group:'시스템',width:1050,height:740,launcher:false,summary:'에이전트가 쓰는 macOS 가상 컴퓨터를 준비하고 관리합니다.'},
 // One window for the agent's long-term memory and its knowledge: it replaced the 지식 (/knowledge) and 메모리 (/memory) apps,
 // whose routes still open the matching tab. The 승인 요청 app is retired: approvals are decided in the notification center.
 {id:'agent-vault',title:'Agent Vault',path:'/vault',icon:'agent-vault',tone:'violet',group:'자료',width:1040,height:760,launcher:true,summary:'에이전트의 기억과 지식을 담는 저장소입니다. 공유 기억을 읽고 지식을 검색·기록·관리합니다.'},
 {id:'tasks',title:'작업 상세',path:'/tasks',icon:'tasks',tone:'blue',group:'작업',width:1020,height:740,launcher:false,summary:'개별 작업의 실행 흐름과 결과를 자세히 봅니다.'},
  // 작업 관리자 replaced 리소스 모니터 under the same id and path, so saved windows, menu bar links and shared desktops keep working.
 {id:'resource-monitor',title:'작업 관리자',path:'/system/metrics',icon:'resource-monitor',tone:'teal',group:'시스템',width:1120,height:780,launcher:true,summary:'프로세스·CPU·메모리·GPU·디스크·네트워크를 자세히 보고, 프로세스에 신호를 보내거나 새로 실행하며, 연결·열린 포트·원격 IP를 추적합니다.'},
 {id:'docker',title:'Docker',path:'/docker',icon:'docker',tone:'blue',group:'시스템',width:1080,height:720,launcher:true,summary:'격리 실행에 쓰는 컨테이너·이미지·볼륨 상태를 확인하고 정리합니다.'},
 {id:'usage-stats',title:'사용량 통계',path:'/stats',icon:'usage-stats',tone:'violet',group:'시스템',width:1200,height:820,launcher:true,summary:'에이전트가 쓴 모델별·프로바이더별·계정별 토큰과 API 환산 비용, 요청 추이와 오류를 기간별로 확인합니다.'},
 {id:'activity',title:'활동',path:'/activity',icon:'activity',tone:'teal',group:'작업',width:1120,height:820,launcher:true,summary:'이 Mac에서 앱별 사용 시간·집중 시간·하루 타임라인을 봅니다. 기록은 이 Mac에만 저장되고 항목별로 켜며, 제외 목록·보관 기간·내보내기·삭제와 집중 모드 타이머가 있습니다.'},
 {id:'automations',title:'자동화',path:'/automations',icon:'automations',tone:'teal',group:'시스템',width:1040,height:780,launcher:true,summary:'정해진 시각(크론)이나 업그레이드·에이전트 실행·시스템 상태 같은 사건(훅)에 맞춰 에이전트 작업과 명령을 자동으로 실행하고 기록을 봅니다.'},
 {id:'studio',title:'아티팩트',path:'/studio',icon:'studio',tone:'violet',group:'자료',width:1240,height:820,launcher:true,summary:'에이전트가 만든 웹 페이지·코드·문서·슬라이드·표·데이터·화이트보드를 모아 보고, 버전을 비교해 되돌리며, 화면의 일부를 골라 질문합니다.'},
 {id:'file-explorer',title:'파일 탐색기',path:'/files',icon:'file-explorer',tone:'blue',group:'자료',width:1180,height:780,launcher:true,summary:'Finder처럼 폴더를 둘러보고 이름·크기·종류·수정일로 정렬하며, 텍스트·이미지·문서를 미리 보고 폴더 크기를 계산합니다. 휴지통으로 옮기기만 하고 영구 삭제는 없습니다.'},
 {id:'disk-explorer',title:'디스크 탐색기',path:'/disk',icon:'disk-explorer',tone:'amber',group:'시스템',width:1280,height:820,launcher:true,summary:'디스크 사용량을 폴더 단위로 계산해 트리맵과 목록으로 보여 주고 큰 파일을 찾습니다. 필요 없는 항목은 확인을 거쳐 휴지통으로 옮깁니다.'},
 {id:'tools-skills',title:'도구·스킬',path:'/tools',icon:'tools-skills',tone:'coral',group:'시스템',width:1100,height:800,launcher:true,summary:'에이전트가 쓰는 MCP 서버·스킬·도구를 한곳에서 관리합니다. MCP 서버 추가·테스트·도구별 정책, 스킬 작성·업로드·폴더에서 가져오기, 기본 도구 켜고 끄기.'},
];
/**
 * Built-in apps that a first-party plugin now serves (docs/plugins.md §8): app id → plugin id. The entries above stay the source of the
 * desktop definition (icon, path, window size, saved windows), the plugin decides whether the app's server side is on.
 */
export const pluginBackedApps:Readonly<Partial<Record<WebAppId,string>>>={docker:'docker','agent-vault':'agent-vault'};
/** The apps listed in the launcher, Dock and search (retired ones keep their routes but are not offered). */
export const launcherApplications=webApplications.filter(app=>app.launcher);
/**
 * What the desktop shows as shortcuts, and the dock's first pins, by default (owner, 2026-12-20: "어플리케이션은 파일탐색기, 디스크탐색기,
 * 작업관리자, 설정 정도만 기본적으로 보이게"): the file and disk explorers, the task manager and the settings, plus the agent chat (the way
 * in to the agent). Every other app stays in the launcher and in search; an id of an app that is not built in yet is skipped.
 */
export const defaultDesktopAppIds:readonly string[]=['task-console','file-explorer','disk-explorer','resource-monitor','control-panel'];
export const desktopShortcutApplications=launcherApplications.filter(app=>defaultDesktopAppIds.includes(app.id));
export const application=(id:WebAppId)=>webApplications.find(app=>app.id===id)!;
export function applicationForPath(path:string):WebAppId|null{
 const pathname=path.split('?')[0]!;
 if(pathname==='/openclaw'||pathname==='/workspace'||pathname==='/external-agents')return 'external-agents';
 if(pathname==='/macos-vm')return 'macos-vm';
 if(pathname==='/agent-screen')return 'agent-screen';
 if(pathname==='/task-console')return 'task-console';
 if(pathname==='/meet')return 'meet';
 if(pathname==='/model-connections')return 'model-connections';
 if(pathname==='/agents'||pathname.startsWith('/agents/'))return 'agents';
 if(pathname==='/dev-pipeline')return 'dev-pipeline';
 if(pathname==='/tasks')return 'task-pipeline';
 if(pathname.startsWith('/tasks/'))return 'tasks';
 if(pathname==='/settings'||pathname==='/appearance'||pathname==='/agent-settings'||pathname.startsWith('/agent-settings/'))return 'control-panel';
 if(pathname==='/library')return 'library';
 if(pathname==='/vault'||pathname==='/knowledge'||pathname==='/memory')return 'agent-vault';
 if(pathname==='/system/metrics')return 'resource-monitor';
 if(pathname==='/docker')return 'docker';
 if(pathname==='/stats')return 'usage-stats';
 if(pathname==='/activity')return 'activity';
 if(pathname==='/projects')return 'projects';
 if(pathname==='/automations')return 'automations';
 if(pathname==='/tools')return 'tools-skills';
 if(pathname==='/studio'||pathname.startsWith('/studio/'))return 'studio';
 if(pathname==='/files')return 'file-explorer';
 if(pathname==='/disk')return 'disk-explorer';
 return null;
}
