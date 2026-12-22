// The AgentOS settings catalogue (GET /api/agentos-settings) as a busy install answers it, for the UI audit and the settings browser
// tests: keys for every tab of 설정 › 에이전트 and 설정 › 고급 설정 (apps/web/src/settings-tabs.ts), every editor kind (switch, pop-up,
// number, text, JSON), long descriptions, rows with a default (some changed from it) and rows without one. All values are made up.
interface Row{key:string;group:string;description:string;values:string;value:unknown;readable:boolean;canChange:boolean;reason:string|null;needsConfirm:boolean;appliesAt:string|null;default?:unknown}
type Extra={default?:unknown;needsConfirm?:boolean;appliesAt?:string;locked?:string};
const row=(key:string,group:string,description:string,values:string,value:unknown,extra:Extra={}):Row=>({key,group,description,values,value,readable:true,canChange:!extra.locked,reason:extra.locked??null,
 needsConfirm:extra.needsConfirm??false,appliesAt:extra.appliesAt??null,...'default' in extra?{default:extra.default}:{}});
const onOff='true | false';

/** `model`: the default model of the fixture install (its connection id and model id), so the model pickers show a real choice. */
export function settingsCatalogue(model:{connectionId:string|null;model:string|null}){
 const agent='에이전트',turns='작업 구간(체크포인트)';
 const rows:Row[]=[
  row('turns.turns',turns,'메인 작업이 계속할지 묻기 전까지의 모델 호출 수.','10 ~ 280',100,{default:100}),
  row('turns.unlimited',turns,'턴·시간 체크포인트 끄기 (토큰 한도 가까이에서만 묻습니다).',onOff,false,{default:false}),
  row('agent.enabled',agent,'에이전트 켜기/끄기. 끄면 모든 대화에서 메시지를 처리하지 않고 진행 중인 작업이 취소됩니다.',onOff,true,{needsConfirm:true}),
  row('agent.defaultModel',agent,'대화가 따로 고르지 않았을 때 쓰는 기본 모델과 모델 연결.','{"connectionId":"<연결 id>","model":"<모델 id>"} 또는 모델 id 문자열 (로그인된 연결에서 찾습니다)',model),
  row('agent.effort',agent,'추론 강도 (모든 대화 공통). auto는 모델마다 기본 강도.','auto | minimal | low | medium | high | xhigh | max','high',{default:'auto'}),
  row('agent.fast',agent,'빠른 모드(우선 처리, OpenAI·ChatGPT 모델만 효과).',onOff,false,{default:false}),
  row('agent.restrictToWorkspace',agent,'에이전트가 작업 폴더만 다루게 제한합니다. 켜면 진행 중인 작업이 모두 취소됩니다.',onOff,false,{needsConfirm:true}),
  row('agent.compactAt',agent,'대화를 자동으로 압축하는 컨텍스트 사용 비율. null이면 기본값.','0.3 ~ 0.95 (비율) 또는 30 ~ 95 (%), null = 기본값',null,{default:null}),
  row('agent.fallbacks',agent,'모델 장애 시 전환 순서(failover). 같은 모델로 2번 다시 시도한 뒤 다음 모델로 넘어가며 대화 기록은 이어집니다. auto는 같은 프로바이더의 다음 모델, 그다음 다른 로그인된 프로바이더의 같은 등급 모델. 하위 에이전트는 이 목록의 프로바이더에서 자기 등급 모델을 씁니다.','"auto" | "off" (같은 모델 재시도만) | 최대 3개 배열: [{"connectionId":"<연결 id>","model":"<모델 id>"}, …] 또는 모델 id 문자열 (쉼표로 구분 가능)','auto',{default:'auto'}),
  row('agent.toolOutputLimitKb',agent,'도구 출력이 이 크기를 넘으면 앞·뒤만 모델에 보내고 중간은 생략합니다(오류·경고 줄은 남김). 전체 출력은 작업 폴더의 .agentos/tool-output/에 저장되어 read_file로 볼 수 있습니다. 다음 실행부터 적용.','8 ~ 1024 (KB), 기본 64',128,{default:64}),
  row('agent.compactKeepTurns',agent,'압축할 때 요약하지 않고 그대로 남기는 최근 턴 수.','1 ~ 20 (기본 4)',4,{default:4}),
  row('agent.compactFormat',agent,'압축 요약의 형식. structured: 목표·결정·남은 일·파일 목록으로 나눈 요약, prose: 줄글 요약.','structured | prose (기본 structured)','structured',{default:'structured'}),
  row('agent.compactRetryOnOverflow',agent,'모델이 컨텍스트 초과 오류를 내면 한 번 압축한 뒤 같은 요청을 다시 보냅니다.',onOff,true,{default:true}),
  row('agent.shareLinks',agent,'대화를 읽기 전용 링크로 공유할 수 있게 합니다. 끄면 이미 만든 링크도 열리지 않습니다.',onOff,true,{default:true}),
  row('agent.askWaitMinutes',agent,'에이전트가 ask_user로 질문하면 그 자리에서 답을 기다리는 최대 시간(분). 이 시간 안에 답이 없으면 질문은 열린 채로 두고 "아직 답 없음"을 돌려받아 다른 일을 하거나 정리하고 끝냅니다(나중에 온 답은 새 실행으로 이어짐). 다음 실행부터 적용.','1 ~ 720 (분, 기본 30)',30,{default:30}),
  row('agent.limits',agent,'에이전트 수 한도. childrenPerRun: 한 실행이 만들 수 있는 하위 에이전트 수(이어서 진행은 새로 세지 않음). activeAgents: 동시에 실제로 도는 에이전트 수(넘으면 거절하지 않고 대기열에서 기다렸다 자동 시작). concurrentMainRuns: 동시에 도는 대화 수. perAccount: 모델 계정 하나에서 동시에 도는 에이전트 수.','{"childrenPerRun":1~200,"activeAgents":1~64,"concurrentMainRuns":1~32,"perAccount":1~32}',{childrenPerRun:40,activeAgents:12,concurrentMainRuns:6,perAccount:4}),
  row('agent.chatAnswersQuestions',agent,'에이전트가 ask_user로 물은 질문에 카드·폼 대신 채팅 메시지로 답할 때. match(기본): 작은 모델이 메시지를 그 대화의 열린 질문마다 판정해 답한 질문은 모두 닫습니다. latest: 가장 최근 질문의 답으로 봅니다. off: 채팅 메시지는 질문의 답으로 보지 않습니다.','match | latest | off (기본 match)','match',{default:'match'}),
  row('agent.resetPassMode',agent,'구독(Claude·ChatGPT)의 한도 초기화권을 어떻게 다룰지의 기본값. auto-on-exhausted: 계정 한도가 다 닳고 같은 프로바이더의 다른 구독으로 넘길 수 없으면 자동 사용. before-expiry: 만료가 가까우면 남은 한도와 관계없이 자동 사용. notify-only(기본): 쓰지 않고 알리기만 합니다.','auto-on-exhausted | before-expiry | notify-only (기본 notify-only)','auto-on-exhausted',{default:'notify-only'}),
  row('agent.resetPassExpiryHours',agent,'시간 단위 설정(옛 호환). agent.resetPassExpiryMinutes(분 단위)와 같은 값을 시간으로 보고 바꿉니다.','1 ~ 336 (시간, 기본 24)',1),
  row('agent.resetPassExpiryMinutes',agent,'초기화권 만료가 이 시간(분) 안으로 다가오면 "만료 임박"으로 봅니다(알림, before-expiry 모드의 자동 사용). 기본 30분: 만료 30분 전에 자동으로 씁니다.','1 ~ 20160 (분, 기본 30)',30,{default:30}),
  row('agent.resetPassAccounts',agent,'계정(구독 연결)별 초기화권 모드. 기본값(agent.resetPassMode)을 덮어씁니다. null이면 그 계정은 다시 기본값을 따릅니다.','{"<연결 id>": "auto-on-exhausted" | "before-expiry" | "notify-only" | null, …}',{}),
  row('agent.instructionFiles',agent,'프로젝트 지침 파일(AGENTS.md·CLAUDE.md 등)을 시스템 프롬프트에 자동으로 넣을지. on: ~/.agents/AGENTS.md, AgentOS 홈의 AGENTS.md, git 루트부터 작업 폴더까지의 지침 파일을 넣습니다. off: 넣지 않습니다.','on | off (기본 on)','on',{default:'on'}),
  row('agent.outputStyle',agent,'에이전트 답변의 출력 스타일(모든 대화 기본값, 대화마다 /style로 바꿀 수 있음). default(기본)·concise(간결)·explanatory(설명형)·learning(학습형) 또는 사용자 정의 스타일. 다음 실행부터 적용.','default | concise | explanatory | learning 또는 사용자 정의 스타일 이름','concise',{default:'default'}),
  row('agent.userInstructions',agent,'소유자가 적는 자유 지침. 소유자·관리자의 모든 대화(하위 에이전트 포함)의 시스템 프롬프트에 들어갑니다(손님·멤버 대화에는 넣지 않음). 빈 문자열이면 끔. 다음 실행부터 적용.','문자열 (최대 8000자)','답은 한국어로, 결론부터 짧게.',{default:''}),
  row('agent.queueMode',agent,'작업 중인 대화에 보낸 메시지를 어떻게 전달할지 기본값. steer: 지금 끼어들기, followUp: 끝난 뒤 보내기.','steer | followUp (기본 steer)','steer',{default:'steer'}),
  row('agent.maxQueuedPerSession',agent,'한 대화에서 따로 기다릴 수 있는 메시지 수(실행 중인 작업 제외). 가득 차면 새 메시지는 가장 마지막에 대기 중인 메시지에 이어 붙습니다. 다음 메시지부터 적용.','1 ~ 50 (기본 10)',10,{default:10}),
  row('agent.subagentModels',agent,'하위 에이전트(spawn_agent)의 모델 선택. auto(기본): 구독 계정이 있는 프로바이더에서 등급별 모델을 고릅니다. inherit: 상위 에이전트와 같은 모델.','auto | inherit (기본 auto)','auto',{default:'auto'}),
  row('agent.modelEscalation',agent,'모델 점진 상향 사다리(모델 등급 화면에서 편집).','{"enabled":true|false,…}',{enabled:true}),
  row('agent.eagerTools',agent,'처음부터 모든 실행에 넣을 선택 도구. 나머지 선택 도구는 프롬프트를 작게 하려고 빠져 있고, 에이전트가 필요할 때 tool_search로 찾아 불러옵니다.','선택 도구 이름 배열 (기본 [])',['browser','web_fetch'],{default:[]}),
  row('agent.toolProfile',agent,'에이전트가 받는 도구 묶음. agent.toolsAllow로 더하고 agent.toolsDeny로 빼며(빼기가 이김), 도구·스킬 앱의 끄기도 그대로 적용됩니다. 새 작업부터 적용.','minimal | coding | messaging | full (기본 full)','full',{default:'full'}),
  row('agent.toolsAllow',agent,'프로필에 더해 켤 도구. 도구 이름(apply_patch), 그룹(group:fs, group:runtime …), * 패턴.','배열 또는 쉼표로 구분 (기본 [])',[],{default:[]}),
  row('agent.toolsDeny',agent,'끌 도구(항상 이김). 이름·그룹·* 패턴. 꺼진 도구는 모델에 보이지 않고 tool_search로도 찾거나 불러올 수 없습니다.','배열 또는 쉼표로 구분 (기본 [])',[],{default:[]}),
  row('agent.messageConfirm',agent,'에이전트가 메신저로 메시지를 보내기 전에 확인 카드를 띄웁니다.',onOff,true,{default:true}),
  row('agent.permissionMode',agent,'새 대화와 모드를 고르지 않은 대화의 도구 실행 권한 모드.','auto | manual | acceptEdits | plan | full, 기본 auto','auto',{default:'auto',needsConfirm:true}),
  row('agent.advisor',agent,'매 턴 검토(advisor): 켜면 메인 실행의 턴이 끝나고 이어질 때 다른 모델이 진행을 검토해 짧은 조언을 다음 턴 맥락에 넣습니다. 대화에는 접힌 줄과 비용으로 보입니다. 기본 꺼짐.','{"enabled":true|false,"model":"light|standard|heavy|<모델 이름>","every":1~20,"maxPerRun":1~50}',{enabled:false,model:'standard',every:1,maxPerRun:12}),
  row('agent.goal',agent,'/goal 목표 실행의 평가 모델과 기본 상한. evaluator: light·standard·heavy 또는 모델 이름, 기본 light. maxIterations(실행 횟수, 기본 10), maxMinutes(기본 240), maxTokens(기본 5,000,000).','{"evaluator":"light","maxIterations":1~100,"maxMinutes":1~1440,"maxTokens":…}',{evaluator:'light',maxIterations:10,maxMinutes:240,maxTokens:5000000}),
  row('terminal.agents',agent,'에이전트 터미널을 어느 에이전트가 쓸 수 있는지: off(아무도), main(메인 에이전트만, 기본), all(하위 에이전트도, 자기가 만든 터미널만). 다음 실행부터 적용.','off | main | all','main',{default:'main'}),
  row('terminal.autoOpen',agent,'켜면 에이전트가 터미널을 만들 때 터미널 앱 창을 이 Mac 화면에 자동으로 띄웁니다(기본 꺼짐).',onOff,false,{default:false}),
  row('agent.paneConfirm',agent,'에이전트가 자기 대화 트리 밖의 다른 대화에 지시를 넣거나 멈출 때 확인 카드를 띄웁니다.','true | false (기본 true)',true,{default:true}),
  row('agent.interimMessages',agent,'긴 작업 중에 중간 진행 메시지를 대화에 남깁니다.',onOff,true,{default:true}),
  row('agent.redactLlm',agent,'모델에 보내는 내용에서 비밀값(토큰·키 모양의 문자열)을 가립니다.',onOff,true,{default:true}),
  row('agent.execSandbox',agent,'에이전트 exec(명령 실행)를 어떤 격리에서 돌릴지. auto: OS 샌드박스가 되면 그것, 아니면 Docker, 아니면 light VM, 다 안 되면 exec 꺼짐. 다음 명령부터 적용. 파일 도구는 영향 없음.','auto | os | docker | lightvm | off (기본 auto)','auto',{default:'auto'}),
  row('agent.execSandboxImage',agent,'docker·light VM 격리에서 명령을 돌릴 컨테이너 이미지 (/bin/bash 필요). 처음 쓸 때 한 번 받아 옵니다.','이미지 참조 (예: node:24-bookworm-slim), 기본 node:24-bookworm-slim','node:24-bookworm-slim',{default:'node:24-bookworm-slim'}),
  row('agent.execSandboxNetwork',agent,'docker·light VM 격리에서 명령의 네트워크. bridge: 인터넷 사용 가능(기본), none: 네트워크 없음.','none | bridge (기본 bridge)','none',{default:'bridge'}),
  row('agent.detachedChildren',agent,'부모 응답이 끝난 뒤에도 하위와 안전한 백그라운드 작업을 계속하고 완료하면 대화를 깨웁니다.','on | off (기본 on)','on',{default:'on'}),
  row('agent.foregroundBudgetSeconds',agent,'대화형 실행의 전경 예산(초). 긴 명령은 jobs로 넘기고 대기는 짧게 반환합니다. 다음 실행부터 적용.','0 ~ 900 (기본 10, 0=자동 예산 끄기)',10,{default:10}),
  row('agent.experimentalReplay',agent,'아직 설정 › 에이전트의 표에 이름이 없는 새 설정(그 밖의 설정 묶음에 보입니다).',onOff,false,{default:false}),
  row('discord.enabled','Discord','Discord 봇 연결 켜기/끄기.',onOff,true,{needsConfirm:true}),
  row('discord.allowedUserIds','Discord','이 에이전트에게 말할 수 있는 Discord 사용자 ID. 관리자는 반드시 이 목록에 있어야 합니다.','Discord 사용자 ID 배열 (최대 20개)',['100000000000000001','100000000000000002']),
  row('discord.pairing','Discord','허용되지 않은 사람이 봇에게 DM을 보내면 6자리 페어링 코드를 알려 주고, 관리자가 /pairing 으로 승인하게 합니다. 기본 켜짐.',onOff,true),
  row('telegram.enabled','Telegram','Telegram 봇 연결 켜기/끄기.',onOff,false,{needsConfirm:true}),
  row('models.balancer','모델 계정 분산','한 프로바이더의 여러 구독 계정에 실행을 어떻게 나눌지. reset-first: 한도가 먼저 초기화되는 계정부터, even: 고르게.','reset-first | even (기본 reset-first)','reset-first',{default:'reset-first'}),
  row('browser.engine','브라우저','에이전트 브라우저 엔진: 실제 Chrome(agent-browser) 또는 격리 Chromium.','chrome | sandbox','chrome'),
  row('browser.headless','브라우저','Chrome을 창 없이(headless) 실행합니다.',onOff,false),
  row('browser.port','브라우저','Chrome DevTools 포트 (null이면 자동).','1024 ~ 65535 또는 null',null),
  row('safety.taintConfirm','안전(guest·인젝션·유출)','신뢰할 수 없는 내용(웹·메일·손님 메시지)을 읽은 뒤의 위험한 도구 호출 전에 확인 카드를 띄웁니다.','true | false (기본 true)',true,{default:true,needsConfirm:true}),
  row('safety.guestTools','안전(guest·인젝션·유출)','허용 목록 밖 사람(guest)의 대화가 쓸 수 있는 도구 묶음.','none | read | chat (기본 none)','none',{default:'none',locked:'지금 값을 읽지 못해 바꿀 수 없습니다.'}),
  row('automation.aut-fake-0001.enabled','자동화','자동화 "매일 아침 브리핑" (agent) 켜기/끄기.',onOff,true),
  row('automation.aut-fake-0002.enabled','자동화','자동화 "저장소 백업 점검" (command) 켜기/끄기.',onOff,false),
  row('housekeeping.interval','정리','정리 제안 점검 간격(일). 0이면 예약을 끕니다.','0 ~ 365 (기본 7)',14,{default:7}),
  row('housekeeping.autoDisable','정리','미사용·실패 항목을 보관 후 자동으로 끕니다. 삭제는 자동화하지 않습니다.',onOff,false),
  row('remote.publicOrigin','원격 접속','콘솔의 공개 주소(https://…). 비우면 로컬 주소만 씁니다.','https URL 또는 빈 문자열','https://console.example.invalid'),
  row('webSearch.provider','웹 검색','웹 검색 백엔드. auto는 설정된 키에 따라 고릅니다.','auto | brave | duckduckgo | searxng (기본 auto)','auto',{default:'auto'}),
  row('upgrade.autoRelease','업그레이드','새 릴리스 태그를 자동으로 적용합니다.',onOff,false),
  row('metrics.enabled','관측성','Prometheus /metrics 엔드포인트를 엽니다.',onOff,true),
  row('labs.newThing','실험','어느 탭에도 이름이 없는 새 묶음의 설정(기타 탭에 보입니다).',onOff,false,{default:false}),
 ];
 const groups:{group:string;items:Row[]}[]=[];
 for(const item of rows){
  let target=groups.find(entry=>entry.group===item.group);
  if(!target){target={group:item.group,items:[]};groups.push(target);}
  target.items.push(item);
 }
 return {groups,secrets:[{key:'discord.token',state:'설정됨'},{key:'telegram.token',state:'없음'},{key:'owner.password',state:'표시하지 않음 (웹 콘솔 계정에서만 관리)'}]};
}
