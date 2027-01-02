import {remoteTuiOrigin} from './tui-remote-client.ts';
import {DashboardUsagePeriod} from '@agent-os/contracts/native-dashboard';
import {parseArgs} from 'node:util';
import {defaultHomeLabel} from '../../apps/control/src/config.ts';
import {NativeEffortSetting} from '@agent-os/contracts/native-agent';
import {permissionModes,type PermissionMode} from '@agent-os/contracts/permission-mode';
import {StorageArea,storageAreas} from '@agent-os/contracts/storage-clean';
import {execLimits} from '@agent-os/contracts/native-exec';

/** What one `agentos …` invocation asks for. Parsing is pure so it can be tested without a terminal. */
export type CliCommand=
 |{kind:'help';topic?:string}
 |{kind:'version'}
 |{kind:'tui';screen:TuiScreen;remote?:string}
 |{kind:'doctor';fix:boolean;json:boolean}
 |{kind:'chat';message?:string;session?:string;newSession:boolean;continueLast?:boolean;json:boolean}
 |{kind:'exec';prompt:string;session?:string;continue:boolean;json:boolean;quiet:boolean;stdin:boolean;model?:string;effort?:NativeEffortSetting;mode?:PermissionMode;maxTurns?:number;cwd?:string;outputSchema?:string}
 |{kind:'settings';action:'list'|'get'|'set'|'history';key?:string;value?:string;json:boolean;confirm:boolean;reason?:string}
 |{kind:'status';json:boolean}
 |{kind:'resources';json:boolean}
 |{kind:'usage';period:DashboardUsagePeriod;json:boolean}
 |{kind:'kube';action:'contexts'|'status'|'logs'|'proposals'|'confirm'|'change';json:boolean;context?:string;namespace?:string;pod?:string;container?:string;id?:string;change?:{action:'restart'|'scale'|'delete';kind:string;name:string;replicas?:number}}
 |{kind:'edition';json:boolean}
 /** `viewer`: in a terminal without flags, the full-screen log viewer. */
 |{kind:'logs';name:LogName;follow:boolean;lines:number;errors:boolean;viewer?:boolean}
 |{kind:'clean';dryRun:boolean;areas?:StorageArea[];json:boolean}
 |{kind:'service';action:'up'|'down';stopActive:boolean}
 |{kind:'restart';graceful:boolean;resume:boolean;yes:boolean;json:boolean;stopActive:boolean;source:'cli'|'web'|'chat';reason?:string;by?:string;id?:string;waitSeconds:number}
 |{kind:'upgrade';action:'status';json:boolean}
 |{kind:'auth';action:'status'|'reset'|'token';all:boolean;json:boolean}
 |{kind:'term';action:'list'|'attach'|'open';target?:string;json:boolean};
export interface CliInvocation {command:CliCommand;home?:string|undefined}
export const logNames=['control','host-bridge','supervisor','launchd'] as const;
export type LogName=typeof logNames[number];
/** The screens `agentos tui` opens; Esc on the others comes back to the conversation. */
export const tuiScreens=['chat','setup','settings','status','models'] as const;
export type TuiScreen=typeof tuiScreens[number];
/** Screens the TUI had earlier, and where they went. */
const movedScreens:Readonly<Record<string,string|undefined>>={
 home:'홈 화면은 없어졌습니다. agentos tui 가 바로 대화를 엽니다. 상태는 agentos status 또는 대화의 /status 입니다.',
 doctor:'점검은 TUI 화면이 아니라 명령입니다: agentos doctor (대화에서는 /doctor)',
 logs:'로그는 전용 뷰어로 봅니다: agentos logs [control|host-bridge|supervisor|launchd]',
};

export class UsageError extends Error {constructor(message:string){super(message);this.name='UsageError';}}

/** How help texts name this computer ("이 Mac" on macOS). */
const thisMachine=process.platform==='darwin'?'이 Mac':'이 컴퓨터';
export const usage=`agentos — AgentOS 터미널 도구

사용법:
  agentos                         에이전트 TUI: 터미널에서 대화·설정 (터미널에서만; 파이프·한 번 실행은 agentos exec / -p)
  agentos tui [chat|setup|settings|status|models]
                                  TUI를 그 화면으로 엽니다 (setup: 설정 마법사 — AI 프로바이더·기본 모델·권한·메신저·웹 콘솔 주소)
                                  대화에서: ← ← 작업·에이전트 · Shift+Tab 추론 강도 · Ctrl+P 모델 등급 · Ctrl+Y 권한 모드 · F5 이어서 진행
  agentos tui --remote <https-url> 공유 프로젝트 읽기 전용 TUI (기기 토큰 필요)
  agentos doctor [--fix] [--json] 설치 전체 점검을 출력하고, 터미널이면 고칠 항목을 골라 실행. --fix: 안전한 수정만 자동 적용
  agentos chat [메시지] [--session ID|--new|--continue] [--json]
                                  메시지 없이 터미널에서 실행하면 채팅 화면, 메시지가 있으면 보내고 답을 출력
  agentos exec "지시" [--json] [--quiet] [--model M] [--effort E] [--mode auto|manual|acceptEdits|plan|dontAsk|full]
               [--max-turns N] [--cwd DIR] [--session ID|--continue] [--output-schema FILE.json] [--no-stdin]
                                  비대화형 실행 (agentos -p "지시" 도 같음): 파이프로 받은 stdin을 지시에 붙여 끝까지 실행하고 최종 답만
                                  stdout에. --json: JSON Lines 이벤트 · 종료 코드 0 성공, 1 실패·중단, 3 확인 카드 필요, 4 턴 한도, 5 스키마
  agentos settings                설정 목록 (비밀 값은 설정됨/없음만)
  agentos settings get KEY
  agentos settings set KEY VALUE [--yes|--confirm] [--reason 이유]
                                  위험한 변경은 확인을 묻습니다(--yes 로 미리 동의). 값은 JSON이면 JSON으로 읽습니다
  agentos settings history        최근 설정 변경 기록(누가·무엇을·언제)
  agentos permissions [list] [--json]
                                  도구 허용 규칙(확인 카드의 항상 허용·거절) 목록
  agentos permissions add RULE [--deny] [--scope global|session|project --id ID] [--note 메모]
                                  예: agentos permissions add 'exec(git log:*)'
  agentos permissions rm ID       규칙 삭제 · allow|deny ID 로 허용/거부 전환
  agentos auto-mode defaults [--label 이름] | config
                                  자동 모드 분류기의 기본 목록 · 지금 적용되는 목록(JSON)
  agentos auto-mode critique | reset [--yes] | setup [--cwd 폴더] [--yes]
                                  직접 적은 항목 검토(모델 사용) · 기본값으로 · 환경 항목 초안(확인 뒤 저장)
  agentos auto-mode blocked | approve ID | add 목록 문장
                                  최근 차단 · 그 호출만 한 번 승인하고 다시 시도 · 항목 추가
  agentos mcp [status] [--json]   외부 에이전트(MCP) 연결 상태 · 클라이언트 · 최근 요청. enable|disable 로 켜고 끔
  agentos mcp token create 이름 [--read] [--trusted] [--root 폴더] [--mode acceptEdits] [--days N|--no-expiry]
                                  외부 에이전트용 MCP 토큰 발급(한 번만 표시) · token list · token revoke ID
  agentos mcp connect [--remote | --url URL] [--env NAME]
                                  Claude Code·Codex·일반 MCP 클라이언트 연결 예시 출력
  agentos mcp check [--remote | --url URL] [--env NAME]
                                  클라이언트 컴퓨터에서 MCP 초기화 확인
  agentos mcp scope [local|tailnet|public]
                                  MCP로 연결할 수 있는 곳(이 Mac만 · tailnet · 공개 주소). API 토큰 범위와 별개 · test 로 연결을 단계별 확인
  agentos a2a …                   A2A 연결(에이전트 카드·작업). mcp와 같은 명령, 스위치·접속 범위·토큰은 따로
  agentos session [list [--archived]] [--json]
                                  대화 목록(고정 📌 먼저). pin|unpin ID · archive|unarchive ID · delete ID [--yes] · export ID [--format md|html] [--out 파일]
  agentos session import 파일|폴더 [--again]
                                  Claude Code(~/.claude/projects) · Codex(~/.codex/sessions) 세션 JSONL을 새 대화로 가져오기(원본은 읽기만)
  agentos project [list] [--json]  프로젝트 목록 (열린 프로젝트 TODO 수)
  agentos project discord PROJECT [CHANNEL_ID|none]  프로젝트 본 대화를 이을 Discord 채널 보기·고르기·해제
  agentos project todo PROJECT [list] [--filter open|all|closed|blocked]
                                  프로젝트 TODO(프로젝트의 모든 대화가 함께 쓰는 할 일) 목록 · show N · add 제목 [--detail 설명] [--priority high]
  agentos project todo PROJECT done|cancel N [결과] · reopen N · assign N none|orchestrator|owner|<대화 ID> · comment N 내용
  agentos git [list] [--json]     Git 소스(GitHub·GitLab·Gitea…) 인증 목록 · add 종류 [--host 주소] [--token-stdin|--token-ref 참조|--ssh]
  agentos pipeline list [--repo REPO] [--pr N] [--agent AGENT] [--since ISO] [--until ISO] [--json]
  agentos pipeline fork EVENT_ID [--confirm TOKEN] [--json]
                                  test ID [--repo 주소] · token ID · key ID · host-keys 호스트 · pin ID 지문 · set ID · rm ID --yes
  agentos remote [list]           SSH로 연결한 다른 AgentOS 서버 (docs/remote.md). 대화에서는 /remote
  agentos remote add 이름 [user@]host [--port N] [--identity 파일] [--home 원격경로]   연결을 시험한 뒤 등록
  agentos remote set 이름 [--host 대상] [--port N] [--identity 파일] [--home 원격경로] [--name 새이름] · remove 이름
  agentos remote show 이름 [--json] 버전·인증 정보 목록(값 없음)·대화 목록 · sessions 이름 · credentials 이름
  agentos remote clone 이름 [--credentials [ID…]] [--session ID…] [--dry-run] [--yes] [--again]
                                  고른 인증 정보와 대화를 이 컴퓨터로 복제 (확인 뒤, 있는 항목은 덮어쓰지 않음)
  agentos remote open 이름 [--session ID]   원격 서버의 TUI에서 바로 작업
  agentos red-team                임시 홈과 가짜 모델로 AgentOS의 권한·주입 방어를 공격해 보고 결과를 보고 (오프라인)
  agentos security scan [폴더] [--no-osv] [--json]
                                  보안 점검: 알려진 패키지 취약점과 워크플로 위험 (읽기만 함) · findings [폴더] [--all] · list · rm 폴더
  agentos quota [--json]          구독 계정별 한도 창 · 먼저 쓰기 · 5시간 창 미리 열기 상태
  agentos quota first 계정 [5h|7d|on|"2026-12-31 18:00"|off]
                                  그 계정을 초기화 시각과 관계없이 먼저 씀 (다 쓰면 다른 구독으로, 다시 쓸 수 있으면 돌아옴)
  agentos quota open 계정 on [--yes] | off
                                  5시간 한도가 초기화되면 짧은 요청 하나로 새 창을 바로 시작 (기본 꺼짐) · hours 08:00-23:00|off · log
  agentos vault [status] [--check] [--json]
                                  Agent Vault 스킬 번들(tools/agent-vault)의 설치·최신 버전·백업
  agentos vault update [--tag v1.5.0] [--from 폴더|--archive 파일]  최신(또는 지정) 릴리스로 설치·업데이트 · vault rollback 이전 번들로
  agentos kube [contexts] [--json]  Kubernetes·k3s 컨텍스트 (kubectl 필요)
  agentos kube status --context C [--namespace N]   노드·네임스페이스·워크로드·이벤트·사용량
  agentos kube logs POD --context C --namespace N [--container X]   최근 100줄 (비밀값 형태는 가림)
  agentos kube restart|delete KIND NAME · scale KIND NAME 개수   --context C --namespace N
                                  터미널에서 대상 이름을 입력해야 적용됩니다
  agentos kube proposals · confirm ID    에이전트가 올린 변경 제안 확인 (터미널에서만)
  agentos resources [--json]
  agentos usage [24h|7d|30d] [--json]
                                  프로바이더·모델·도구별 대시보드 사용량
  agentos status [--json]         서비스·에이전트·Discord·업그레이드 상태
  agentos edition [--json]        에디션(macOS 네이티브 / Linux 네이티브 / AgentOS OS)과 그 에디션의 능력
  agentos logs [control|host-bridge|supervisor|launchd] [--follow] [--lines N] [--errors]
                                  옵션 없이 터미널에서: 전체 화면 로그 뷰어 (q/Esc 끝내기). 옵션이 있거나 파이프면 그대로 출력
  agentos up | down [--stop-active]
  agentos restart [--graceful [--wait 초]] [--no-resume] [--yes] [--json]
                                  전체 다시 시작. 기본은 진행 중 작업을 기다리지 않고 멈춰 기록한 뒤 재시작 후 자동으로 이어서 실행
                                  (하위 에이전트 포함). --graceful: 작업이 끝나길 기다림 · --no-resume: 이어서 실행 안 함 (agentos restart --help)
  agentos upgrade status [--json]
  agentos clean [--dry-run] [--area 영역]… [--json]
                                  AgentOS 저장 공간 정리 · 영역: ${storageAreas.join(', ')}
  agentos update [--check|--rollback|status] [--channel stable|beta] [--version X] [--yes]
                                  npm 패키지 설치의 업데이트 (agentos update --help). 소스 설치는 upgrade
  agentos rescue                  실행기가 시작되지 않는 릴리스 설치 복구 (설치 실행기에서만)
  agentos setup [--vault PATH] [--port N] [--install-service]
                                  npm 패키지 첫 설치: 릴리스·current 링크·네이티브 도우미·설정 (npx 패키지 install 도 같음)
  agentos service install|uninstall  로그인 시 자동 시작 (macOS LaunchAgent / Linux systemd 사용자 유닛)
  agentos package verify [--json] 이 릴리스의 manifest·의존성·네이티브 도우미 점검
  agentos migrate-to-package --dry-run  소스 설치를 npm 패키지로 옮길 때 바뀌는 것 (실행하지 않음)
  agentos switch-install [--dry-run] [--yes] [--stop-active] [--backup full|db] [--revert]
                                  이 홈을 돌리는 소스 설치를 이 릴리스 번들 설치로 옮기기 (점검 → 백업 → 정지 → 서비스 정의 교체 →
                                  번들로 시작 → 헬스 확인, 실패하면 자동 되돌림). 먼저 --dry-run (agentos switch-install --help)
  agentos switch-install --export DIR [--partial] | --import DIR [--dry-run] [--start]
                                  다른 홈·기계로 데이터 옮기기 (DB·비공개 설정·비밀값·vault·대화 기록; 빠지는 것은 export.json 에)
  agentos term [list] [--json]    에이전트 터미널(herdr-core) 목록과 상태
  agentos term attach TARGET      이 터미널 창에서 그 터미널에 붙기 (hc attach, Ctrl+\\ 로 떼기)
  agentos term open TARGET        이 Mac의 터미널 앱(terminal.viewer 설정: Ghostty/iTerm/Terminal.app) 새 창으로 열기
  agentos auth status [--json]    웹 로그인 보안 모드(비밀번호/2차 인증/패스키/토큰) 확인
  agentos auth reset [--all]      로그인 잠김 복구: 비밀번호 로그인으로 되돌리고 모든 세션 종료 (--all: OTP·패스키·백업 코드·토큰도 삭제)
  agentos auth token              새 로그인 토큰 발급(한 번만 표시, 이전 토큰 무효). 토큰 모드가 아니면 토큰 모드로 전환
                                  auth 명령은 ${thisMachine}의 터미널에서만 동작합니다 (private/recovery-secret 로 확인, 원격 불가)
  agentos owner bootstrap [--username ID --password-stdin]
                                  첫 소유자 계정 만들기 (private/bootstrap-secret 으로 확인, 이 컴퓨터·컨테이너 안에서만).
                                  Docker 이미지: docker exec -it agentos agentos owner bootstrap
  agentos connect [--provider ID]   모델 계정 연결 안내 (구독·API 키·로컬 비교 → 프로바이더 → 할 일·링크 → 연결)
  agentos connect --check [--json] 모든 모델 연결 진단: 모델 목록 + 짧은 실제 호출, 상태 배지, 고치는 법
  agentos model add --provider ID --key-file FILE [--label 이름] [--model ID] [--default]
                                  API 키 모델 연결 추가 (키는 0600 파일에서만 읽음) · agentos model list 로 목록

공통 옵션: --home PATH (AgentOS 홈, 기본 AGENT_OS_HOME 또는 ${defaultHomeLabel()}), --help, --version
NO_COLOR=1 이면 색을 쓰지 않습니다.`;

/** Parses argv (without node and the script). Throws UsageError for anything it does not understand. */
export function parseCli(argv:readonly string[],tty=true):CliInvocation{
 let parsed;
 try{
  parsed=parseArgs({args:[...argv],allowPositionals:true,strict:true,options:{
   home:{type:'string'},help:{type:'boolean',short:'h'},version:{type:'boolean'},json:{type:'boolean'},fix:{type:'boolean'},
   remote:{type:'string'},session:{type:'string'},new:{type:'boolean'},follow:{type:'boolean',short:'f'},lines:{type:'string',short:'n'},errors:{type:'boolean'},
   confirm:{type:'boolean'},yes:{type:'boolean'},reason:{type:'string'},'stop-active':{type:'boolean'},all:{type:'boolean'},
   'dry-run':{type:'boolean'},area:{type:'string',multiple:true},
   graceful:{type:'boolean'},'no-resume':{type:'boolean'},wait:{type:'string'},source:{type:'string'},by:{type:'string'},id:{type:'string'},
   print:{type:'boolean',short:'p'},context:{type:'string'},namespace:{type:'string'},container:{type:'string'},model:{type:'string'},effort:{type:'string'},mode:{type:'string'},'max-turns':{type:'string'},cwd:{type:'string'},
   continue:{type:'boolean',short:'c'},'output-schema':{type:'string'},quiet:{type:'boolean',short:'q'},'no-stdin':{type:'boolean'},
  }});
 }catch(error){throw new UsageError(error instanceof Error?error.message:'잘못된 인수입니다.');}
 const {values,positionals}=parsed;
 const home=values.home;
 const only=(allowed:readonly string[],name:string)=>{
  const extra=Object.entries(values).filter(([key,value])=>value!==undefined&&key!=='home'&&!allowed.includes(key)).map(([key])=>'--'+key);
  if(extra.length)throw new UsageError(name+'에는 '+extra.join(', ')+' 옵션을 쓸 수 없습니다.');
 };
 const [action,...rest]=positionals;
 if(values.version)return {command:{kind:'version'},home};
 if(values.help)return {command:{kind:'help',...action?{topic:action}:{}},home};
 // `agentos -p "지시"` (Claude Code's print mode) is `agentos exec "지시"`.
 if(values.print)return {command:execCommand(values,action===undefined?[]:action==='exec'?rest:[action,...rest],only),home};
 if(!action){only([],'agentos');return {command:tty?{kind:'tui',screen:'chat'}:{kind:'help'},home};}
 const json=Boolean(values.json);
 switch(action){
  case 'help':return {command:{kind:'help',...rest[0]?{topic:rest[0]}:{}},home};
  case 'tui':{
   only(['remote'],'tui');const screen=rest[0]??'chat';
   if(values.remote!==undefined){
    if(rest.length||!tty)throw new UsageError('터미널에서 화면 이름 없이 agentos tui --remote <https-url>을 사용하세요.');
    try{return {command:{kind:'tui',screen:'chat',remote:remoteTuiOrigin(values.remote)},home};}
    catch(error){throw new UsageError((error as Error).message);}
   }
   if(movedScreens[screen])throw new UsageError(movedScreens[screen]);
   if(!(tuiScreens as readonly string[]).includes(screen))throw new UsageError('알 수 없는 화면: '+screen+' ('+tuiScreens.join(', ')+')');
   if(!tty)throw new UsageError('TUI는 터미널에서만 열 수 있습니다. 파이프 입력이나 한 번 묻고 끝내기는 agentos exec "지시" (또는 agentos -p "지시")를 쓰세요.');
   return {command:{kind:'tui',screen:screen as TuiScreen},home};
  }
  case 'doctor':only(['fix','json'],'doctor');if(rest.length)throw new UsageError('doctor는 인수를 받지 않습니다.');return {command:{kind:'doctor',fix:Boolean(values.fix),json},home};
  case 'chat':{
   only(['session','new','continue','json'],'chat');
   if(values.session&&values.new)throw new UsageError('--session과 --new는 함께 쓸 수 없습니다.');
   if(values.continue&&(values.session||values.new))throw new UsageError('--continue는 --session, --new와 함께 쓸 수 없습니다.');
   if(values.session&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(values.session))throw new UsageError('--session은 대화 ID(UUID)여야 합니다.');
   const message=rest.join(' ').trim();
   if(!message&&!tty)throw new UsageError('터미널이 아닐 때는 보낼 메시지를 주세요: agentos chat "메시지"');
   return {command:{kind:'chat',...message?{message}:{},...values.session?{session:values.session}:{},newSession:Boolean(values.new),...values.continue?{continueLast:true}:{},json},home};
  }
  case 'exec':return {command:execCommand(values,rest,only),home};
  case 'settings':{
   only(['json','confirm','yes','reason'],'settings');
   const sub=rest[0]??'list';
   if(sub==='list'){if(rest.length>1)throw new UsageError('settings list는 인수를 받지 않습니다.');return {command:{kind:'settings',action:'list',json,confirm:false},home};}
   if(sub==='history'){if(rest.length>1)throw new UsageError('settings history는 인수를 받지 않습니다.');return {command:{kind:'settings',action:'history',json,confirm:false},home};}
   if(sub==='get'){if(rest.length!==2)throw new UsageError('사용법: agentos settings get KEY');return {command:{kind:'settings',action:'get',key:rest[1]!,json,confirm:false},home};}
   if(sub==='set'){
    if(rest.length<3)throw new UsageError('사용법: agentos settings set KEY VALUE');
    return {command:{kind:'settings',action:'set',key:rest[1]!,value:rest.slice(2).join(' '),json,confirm:Boolean(values.confirm||values.yes),...values.reason?{reason:values.reason}:{}},home};
   }
   throw new UsageError('settings 하위 명령은 list, get, set, history입니다.');
  }
  case 'kube':{
   only(['json','context','namespace','container'],'kube');
   const [sub='contexts',...args]=rest,context=values.context,namespace=values.namespace,container=values.container;
   const bad=()=>new UsageError('사용법: agentos kube [contexts|status|logs POD|restart KIND NAME|scale KIND NAME 개수|delete KIND NAME|proposals|confirm ID] --context C --namespace N');
   const base={kind:'kube' as const,json,...context?{context}:{},...namespace?{namespace}:{},...container?{container}:{}};
   if(sub==='contexts'||sub==='proposals'){if(args.length)throw bad();return {command:{...base,action:sub},home};}
   if(sub==='confirm'){if(args.length!==1)throw bad();return {command:{...base,action:sub,id:args[0]!},home};}
   if(sub==='status'){if(args.length||!context)throw bad();return {command:{...base,action:sub},home};}
   if(sub==='logs'){if(args.length!==1||!context||!namespace)throw bad();return {command:{...base,action:sub,pod:args[0]!},home};}
   if(sub==='restart'||sub==='scale'||sub==='delete'){
    const [kind,name,count]=args,replicas=sub==='scale'?Number(count):undefined;
    if(!kind||!name||!context||!namespace||args.length!==(sub==='scale'?3:2)||sub==='scale'&&!/^\d{1,5}$/.test(count!))throw bad();
    return {command:{...base,action:'change',change:{action:sub,kind,name,...replicas===undefined?{}:{replicas}}},home};
   }
   throw bad();
  }
  case 'edition':only(['json'],'edition');if(rest.length)throw new UsageError('edition은 인수를 받지 않습니다.');return {command:{kind:'edition',json},home};
  case 'resources':only(['json'],'resources');if(rest.length)throw new UsageError('agentos resources [--json]');return {command:{kind:'resources',json},home};
  case 'usage':{
   only(['json'],'usage');const period=DashboardUsagePeriod.safeParse(!rest[0]||rest[0]==='today'?'24h':rest[0]);
   if(rest.length>1||!period.success)throw new UsageError('사용법: agentos usage [24h|7d|30d] [--json]');
   return {command:{kind:'usage',period:period.data,json},home};
  }
  case 'status':only(['json'],'status');if(rest.length)throw new UsageError('status는 인수를 받지 않습니다.');return {command:{kind:'status',json},home};
  case 'logs':{
   only(['follow','lines','errors'],'logs');
   const name=rest[0]??'control';
   if(rest.length>1||!(logNames as readonly string[]).includes(name))throw new UsageError('로그 이름은 '+logNames.join(', ')+' 중 하나입니다.');
   const lines=values.lines===undefined?200:Number(values.lines);
   if(!Number.isInteger(lines)||lines<1||lines>5000)throw new UsageError('--lines는 1~5000 사이 정수입니다.');
   const plain=!tty||values.follow||values.errors||typeof values.lines==='string';
   return {command:{kind:'logs',name:name as LogName,follow:Boolean(values.follow),lines,errors:Boolean(values.errors),...plain?{}:{viewer:true}},home};
  }
  case 'up':only([],action);if(rest.length)throw new UsageError(action+'는 인수를 받지 않습니다.');return {command:{kind:'service',action,stopActive:false},home};
  case 'clean':{
   only(['dry-run','area','json'],'clean');if(rest.length)throw new UsageError('clean은 인수를 받지 않습니다. --area 옵션을 쓰세요.');
   const areas=values.area?.flatMap(value=>value.split(','));
   const parsed=StorageArea.array().safeParse(areas??[]);
   if(!parsed.success)throw new UsageError('--area: '+storageAreas.join(', '));
   return {command:{kind:'clean',dryRun:Boolean(values['dry-run']),...areas?{areas:[...new Set(parsed.data)]}:{},json},home};
  }
  case 'restart':{
   // --source/--by/--id: set by Control when the web button or /restart starts this command (apps/control/src/agentos-restart.ts).
   only(['graceful','no-resume','wait','yes','json','reason','stop-active','source','by','id'],'restart');
   if(rest.length)throw new UsageError('restart는 인수를 받지 않습니다. agentos restart --help');
   const waitSeconds=values.wait===undefined?300:Number(values.wait);
   if(!Number.isInteger(waitSeconds)||waitSeconds<0||waitSeconds>3600)throw new UsageError('--wait는 0~3600 사이 정수(초)입니다.');
   if(values.wait!==undefined&&!values.graceful)throw new UsageError('--wait는 --graceful과 함께 씁니다.');
   const source=values.source??'cli';
   if(!['cli','web','chat'].includes(source))throw new UsageError('--source는 cli, web, chat 중 하나입니다.');
   if(values.id!==undefined&&!/^[A-Za-z0-9-]{1,100}$/.test(values.id))throw new UsageError('--id 형식이 올바르지 않습니다.');
   return {command:{kind:'restart',graceful:Boolean(values.graceful),resume:!values['no-resume'],yes:Boolean(values.yes||values.confirm),json,stopActive:Boolean(values['stop-active']),source:source as 'cli',...values.reason?{reason:values.reason.slice(0,200)}:{},...values.by?{by:values.by.slice(0,200)}:{},...values.id?{id:values.id}:{},waitSeconds},home};
  }
  case 'down':only(['stop-active'],'down');if(rest.length)throw new UsageError('down은 인수를 받지 않습니다.');return {command:{kind:'service',action:'down',stopActive:Boolean(values['stop-active'])},home};
  case 'upgrade':
   only(['json'],'upgrade');
   if(rest[0]!=='status'||rest.length!==1)throw new UsageError('사용법: agentos upgrade status (중단된 업그레이드 복구는 agentos doctor에서 안내합니다)');
   return {command:{kind:'upgrade',action:'status',json},home};
  case 'term':{
   only(['json'],'term');
   const sub=rest[0]??'list';
   if(!['list','attach','open'].includes(sub))throw new UsageError('사용법: agentos term [list]|attach TARGET|open TARGET');
   if(sub==='list'){if(rest.length>1)throw new UsageError('term list는 인수를 받지 않습니다.');return {command:{kind:'term',action:'list',json},home};}
   if(rest.length!==2)throw new UsageError('사용법: agentos term '+sub+' TARGET (t3 같은 주소 또는 이름)');
   if(sub==='attach'&&!tty)throw new UsageError('term attach는 터미널에서만 쓸 수 있습니다. 창을 띄우려면 agentos term open '+rest[1]);
   return {command:{kind:'term',action:sub as 'attach',target:rest[1]!,json},home};
  }
  case 'auth':{
   only(['json','all'],'auth');
   const sub=rest[0]??'status';
   if(rest.length>1||!['status','reset','token'].includes(sub))throw new UsageError('사용법: agentos auth status|reset [--all]|token');
   if(values.all&&sub!=='reset')throw new UsageError('--all은 auth reset에만 쓸 수 있습니다.');
   if(sub!=='status'&&!tty)throw new UsageError('auth '+sub+'는 '+thisMachine+'의 터미널에서 직접 실행하세요 (확인 입력이 필요합니다).');
   return {command:{kind:'auth',action:sub as 'status',all:Boolean(values.all),json},home};
  }
  default:throw new UsageError('알 수 없는 명령: '+action+'\n\n'+usage);
 }
}

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `agentos exec` / `-p` (scripts/agentos-cli/exec.ts): the instruction is the words after it; `-` (or none) reads it from stdin. */
function execCommand(values:Record<string,string|string[]|boolean|undefined>,words:readonly string[],only:(allowed:readonly string[],name:string)=>void):Extract<CliCommand,{kind:'exec'}>{
 only(['print','session','continue','json','quiet','model','effort','mode','max-turns','cwd','output-schema','no-stdin'],'exec');
 const text=(key:string)=>typeof values[key]==='string'?(values[key] as string).trim():undefined;
 const session=text('session');
 if(session&&values.continue)throw new UsageError('--session과 --continue는 함께 쓸 수 없습니다.');
 if(session&&!uuid.test(session))throw new UsageError('--session은 대화 ID(UUID)여야 합니다.');
 const effort=text('effort'),mode=text('mode'),turns=text('max-turns');
 if(effort!==undefined&&!NativeEffortSetting.safeParse(effort).success)throw new UsageError('--effort는 '+NativeEffortSetting.options.join(', ')+' 중 하나입니다.');
 if(mode!==undefined&&!(permissionModes as readonly string[]).includes(mode))throw new UsageError('--mode는 '+permissionModes.join(', ')+' 중 하나입니다.');
 const maxTurns=turns===undefined?undefined:Number(turns);
 if(maxTurns!==undefined&&(!Number.isInteger(maxTurns)||maxTurns<1||maxTurns>execLimits.maxTurns))throw new UsageError('--max-turns는 1~'+execLimits.maxTurns+' 사이 정수입니다.');
 if(values.json&&values.quiet)throw new UsageError('--json과 --quiet는 함께 쓸 수 없습니다 (--json은 stdout에 이벤트만 씁니다).');
 const prompt=words.length===1&&words[0]==='-'?'':words.join(' ').trim();
 if(values['no-stdin']&&!prompt)throw new UsageError('--no-stdin이면 지시를 인수로 주세요: agentos exec "지시"');
 const model=text('model'),cwd=text('cwd'),schema=text('output-schema');
 return {kind:'exec',prompt,continue:Boolean(values.continue),json:Boolean(values.json),quiet:Boolean(values.quiet),stdin:!values['no-stdin'],
  ...session?{session}:{},...model?{model}:{},...effort?{effort:effort as NativeEffortSetting}:{},...mode?{mode:mode as PermissionMode}:{},...maxTurns!==undefined?{maxTurns}:{},...cwd?{cwd}:{},...schema?{outputSchema:schema}:{}};
}

export type RemoteCommand=
 |{action:'list';json:boolean}
 |{action:'add';name:string;target:string;port?:number;identity?:string;home?:string}
 |{action:'set';name:string;target?:string;port?:number|null;identity?:string|null;home?:string|null;rename?:string}
 |{action:'remove';name:string}
 |{action:'show'|'sessions'|'credentials';name:string;json:boolean}
 /** `credentials`: undefined none, 'default' what is safe to copy, or the ids (or unique beginnings) named. */
 |{action:'clone';name:string;credentials?:'default'|string[];sessions:string[];dryRun:boolean;yes:boolean;again:boolean}
 |{action:'open';name:string;session?:string}
 |{action:'help'};
export const remoteUsage=[
 '사용법: agentos remote [list] [--json]',
 '       agentos remote add 이름 [user@]host|ssh별칭 [--port N] [--identity 파일] [--home 원격경로]',
 '       agentos remote set 이름 [--host 대상] [--port N|none] [--identity 파일|none] [--home 원격경로|none] [--name 새이름]',
 '       agentos remote remove 이름',
 '       agentos remote show|sessions|credentials 이름 [--json]',
 '       agentos remote clone 이름 [--credentials [ID…]] [--session ID…] [--dry-run] [--yes] [--again]',
 '       agentos remote open 이름 [--session ID]',
].join('\n');
/** `agentos remote …` and `/remote …`: the words after it. Options that take several values end at the next option. */
export function parseRemote(argv:readonly string[]):RemoteCommand{
 const bad=(why?:string)=>new UsageError((why?why+'\n':'')+remoteUsage);
 const words:string[]=[],options=new Map<string,string[]>(),many=new Set(['--credentials','--session']),one=new Set(['--port','--identity','--home','--host','--name']),none=new Set(['--json','--dry-run','--yes','--again','--help']);
 for(let at=0;at<argv.length;at++){
  const word=argv[at]!,equals=word.startsWith('--')?word.indexOf('='):-1,key=word==='-h'?'--help':word==='-y'?'--yes':equals>0?word.slice(0,equals):word,given=equals>0?word.slice(equals+1):undefined;
  if(!key.startsWith('-')){words.push(word);continue;}
  if(none.has(key)&&given===undefined){options.set(key,[]);continue;}
  if(one.has(key)){const value=given??argv[++at];if(!value||given===undefined&&value.startsWith('--')||options.has(key))throw bad(key+' 뒤에 값이 하나 필요합니다.');options.set(key,[value]);continue;}
  if(!many.has(key))throw bad('알 수 없는 옵션: '+key);
  const values=options.get(key)??[];
  if(given!==undefined)values.push(...given.split(','));else while(argv[at+1]!==undefined&&!argv[at+1]!.startsWith('-'))values.push(...argv[++at]!.split(','));
  options.set(key,values.filter(Boolean));
 }
 const [action='list',name,...rest]=words,json=options.has('--json');
 if(options.has('--help')||action==='help')return {action:'help'};
 const only=(...allowed:string[])=>{const extra=[...options.keys()].filter(key=>!allowed.includes(key));if(extra.length)throw bad('remote '+action+'에는 '+extra.join(', ')+' 옵션을 쓸 수 없습니다.');};
 const value=(key:string)=>options.get(key)?.[0],need=()=>{if(!name||rest.length)throw bad();return name;};
 const port=(text:string)=>{if(!/^\d{1,5}$/.test(text)||Number(text)<1||Number(text)>65535)throw bad('--port는 1~65535 사이 정수입니다.');return Number(text);};
 const clear=<T,>(key:string,read:(text:string)=>T):T|null|undefined=>{const text=value(key);return text===undefined?undefined:text==='none'?null:read(text);};
 switch(action){
  case 'list':case 'ls':only('--json');if(name)throw bad();return {action:'list',json};
  case 'add':{
   only('--port','--identity','--home');
   if(!name||rest.length!==1)throw bad();
   const number=value('--port'),identity=value('--identity'),home=value('--home');
   return {action,name,target:rest[0]!,...number?{port:port(number)}:{},...identity?{identity}:{},...home?{home}:{}};
  }
  case 'set':{
   only('--host','--port','--identity','--home','--name');need();
   if(!options.size)throw bad('바꿀 항목을 하나 이상 지정하세요.');
   const target=value('--host'),rename=value('--name'),number=clear('--port',port),identity=clear('--identity',text=>text),home=clear('--home',text=>text);
   return {action,name:name!,...target?{target}:{},...rename?{rename}:{},...number!==undefined?{port:number}:{},...identity!==undefined?{identity}:{},...home!==undefined?{home}:{}};
  }
  case 'remove':case 'rm':only();return {action:'remove',name:need()};
  case 'show':case 'sessions':case 'credentials':only('--json');return {action,name:need(),json};
  case 'clone':{
   only('--credentials','--session','--dry-run','--yes','--again');need();
   const credentials=options.get('--credentials'),sessions=options.get('--session')??[];
   if(options.has('--session')&&!sessions.length)throw bad('--session 뒤에 대화 ID가 필요합니다.');
   if(!credentials&&!sessions.length)throw bad('--credentials 나 --session 으로 복제할 것을 고르세요.');
   return {action,name:name!,...credentials?{credentials:credentials.length?credentials:'default' as const}:{},sessions,dryRun:options.has('--dry-run'),yes:options.has('--yes'),again:options.has('--again')};
  }
  case 'open':{
   only('--session');need();const sessions=options.get('--session');
   if(sessions&&sessions.length!==1)throw bad('--session 뒤에 대화 ID가 하나 필요합니다.');
   return {action,name:name!,...sessions?{session:sessions[0]!}:{}};
  }
  default:throw bad('알 수 없는 remote 명령: '+action);
 }
}

/** A settings value typed on the command line: JSON when it parses (true, 150, null, ["1"], {"a":1}), otherwise the text itself. */
export function settingValue(raw:string):unknown{
 const text=raw.trim();
 try{return JSON.parse(text) as unknown;}catch{return text;}
}
