// Busy-install answers of the 프로젝트 app (projects.tsx) for ui-window-audit: long names and paths, every state and a long status.
import {ProjectDetail,ProjectDiscordView,ProjectList} from '@agent-os/contracts/projects';

const at=(minutesAgo:number)=>new Date(Date.parse('2026-12-09T09:30:00.000Z')-minutesAgo*60_000).toISOString();
const id=(n:number)=>'5'+String(n).padStart(7,'0')+'-0000-4000-8000-'+String(n).padStart(12,'0');
const base={charter:'',repo:null,connectionId:null,model:null,workerTier:'standard' as const,maxWorkers:8,access:'managers' as const,createdBy:{kind:'owner' as const},createdAt:at(9000)};
const items=[
 {...base,id:id(1),slug:'payments-revamp',name:'결제 모듈 개편 — 정기 결제·환불·영수증 흐름 전체를 새 API로 옮기는 장기 프로젝트',workDir:'/Users/owner/code/company/monorepo/services/payments-and-billing-platform-v2',vaultProject:'proj-payments-revamp',sessionId:id(11),
  state:'active' as const,pausedReason:null,statusMd:'## 현재 상태\n환불 API 이전 완료, 영수증 PDF 생성은 작업자 2개가 진행 중이며 통합 테스트 37개 중 35개가 통과했습니다. 남은 2개는 시간대 처리 문제로 보입니다.',updatedAt:at(3),
  lastActivityAt:at(3),runState:'running',openAssignments:2,activeWorkers:3,cost:{todayUsd:4.27,monthUsd:182.4,totalUsd:182.4,tokens:12_400_000,apiKey:{todayUsd:0.62,monthUsd:11.05,totalUsd:11.05},todayTokens:310_000,monthTokens:12_400_000,requests:5120,since:at(40000)},
  // Steps O3/O4: the API-key part and the periodic check.
  check:{minutes:null,effectiveMinutes:360,lastAt:at(120),lastOutcome:'skipped-busy',nextAt:at(-240)},
  // Discord category and grandfathered channel links.
  discord:{guildId:'3131313131313131313',categoryId:'1449000000000000001',legacyChannelId:null,forumId:'1449000000000000002',forumProblem:null}},
 {...base,id:id(2),slug:'docs-site',name:'문서 사이트',workDir:'/Users/owner/code/docs',vaultProject:'proj-docs-site',sessionId:id(12),state:'paused' as const,pausedReason:'owner' as const,statusMd:'',updatedAt:at(600),
  lastActivityAt:at(2000),runState:'succeeded',openAssignments:0,activeWorkers:0,cost:{todayUsd:0,monthUsd:3.1,totalUsd:12.75,tokens:880_000},check:{minutes:null,effectiveMinutes:0,lastAt:null,lastOutcome:null,nextAt:null}},
 {...base,id:id(3),slug:'infra-migration-to-new-cluster-2027',name:'infra migration',workDir:'/srv/infra',vaultProject:'proj-infra-migration-to-new-cluster-2027',sessionId:id(13),state:'active' as const,pausedReason:null,statusMd:'대기 중: 소유자 결정(클러스터 지역) 필요',updatedAt:at(60),
  lastActivityAt:at(60),runState:'failed',openAssignments:1,activeWorkers:0,cost:{todayUsd:0.004,monthUsd:0.9,totalUsd:0.9,tokens:51_000},check:{minutes:0,effectiveMinutes:0,lastAt:null,lastOutcome:null,nextAt:null},
  discord:{guildId:'3131313131313131313',categoryId:null,legacyChannelId:'1449000000000000003',forumId:null,forumProblem:'denied' as const}},
 {...base,id:id(4),slug:'old-landing',name:'예전 랜딩 페이지',workDir:'/Users/owner/code/landing',vaultProject:'proj-old-landing',sessionId:id(14),state:'archived' as const,pausedReason:null,statusMd:'완료',updatedAt:at(20000),
  lastActivityAt:at(20000),runState:'succeeded',openAssignments:0,activeWorkers:0,cost:{todayUsd:0,monthUsd:0,totalUsd:0,tokens:0}},
];
export const projectList=ProjectList.parse({items,settings:{enabled:true,maxWorkers:8,tier:'heavy',mainTier:'heavy',checkMinutes:360,costAlertUsd:20}});
// The detail of the first project (steps O3/O4): cost by model and by conversation, long worker titles, a deleted worker.
const line=(key:string,label:string,detail:string|null,monthUsd:number,apiKeyUsd:number,tokens:number)=>({key,label,detail,todayUsd:monthUsd/40,monthUsd,totalUsd:monthUsd,apiKeyUsd,tokens,requests:Math.round(tokens/2400)});
export const projectDetail=ProjectDetail.parse({project:projectList.items[0],assignments:[],usage:{cost:projectList.items[0]!.cost,
 models:[line('anthropic/claude-opus-4-5','claude-opus-4-5','Anthropic',121.3,0,6_900_000),line('openai-codex/gpt-5.2-codex','gpt-5.2-codex','OpenAI (ChatGPT)',49.95,0,4_800_000),line('openai/gpt-5-mini','gpt-5-mini','OpenAI',11.15,11.05,700_000)],
 workers:[line(id(11),'오케스트레이터','프로젝트 대화',96.2,0,4_100_000),line(id(21),'영수증 PDF 생성기를 새 템플릿 엔진으로 옮기고 시간대별 합계 테스트를 고치는 작업','코딩 작업자',51.4,0,5_200_000),line(id(22),'환불 API 이전','코딩 작업자',23.75,11.05,2_400_000),line(id(23),'작업자 2300000','삭제된 작업자',11.05,0,700_000)]}});

// Project TODOs (project-todos.tsx): a busy board of the first project — every state, a long title and detail, workers' labels, a
// blocked item with its reason, finished ones with results — one item's history, and the board a chat conversation of it shows.
const owner={kind:'owner' as const,sessionId:null,runId:null,label:'소유자'};
const orchestrator={kind:'orchestrator' as const,sessionId:id(11),runId:null,label:'오케스트레이터'};
const workerA={kind:'agent' as const,sessionId:id(21),runId:null,label:'영수증 PDF 생성기를 새 템플릿 엔진으로 옮기고 시간대별 합계 테스트를 고치는 작업'};
const workerB={kind:'agent' as const,sessionId:id(22),runId:null,label:'환불 API 이전'};
const todo=(n:number,state:string,title:string,extra:Record<string,unknown>={})=>({id:id(100+n),projectId:id(1),number:n,title,detail:'',state,priority:'normal',proposedBy:workerA,assignee:null,result:null,
 createdAt:at(600-n*10),updatedAt:at(40-n),claimedAt:null,closedAt:null,...extra});
const todoItems=[
 todo(7,'blocked','스테이징 DB 접근 권한 받기',{priority:'high',assignee:workerB,proposedBy:workerB,claimedAt:at(30),detail:'통합 테스트 2개가 스테이징 DB를 읽어야 합니다.'}),
 todo(3,'in_progress','시간대(Asia/Seoul) 합계 테스트 실패 원인 찾기 — 월말 경계에서 하루 어긋나는 문제와 서머타임 없는 지역 처리',{assignee:workerA,claimedAt:at(55),detail:'tests/receipts/totals.test.ts 의 37개 중 2개가 실패합니다. 월말 23시 이후 결제가 다음 달로 집계되는지 확인하고, 고친 뒤 전체 테스트를 다시 돌려 주세요.\n로그는 logs/receipts-2026-12.txt 에 있습니다.'}),
 todo(5,'claimed','영수증 PDF 폰트 라이선스 확인',{assignee:orchestrator,proposedBy:owner,claimedAt:at(20)}),
 todo(6,'open','환불 웹훅 재시도 정책 문서화',{priority:'low',proposedBy:orchestrator}),
 todo(8,'open','결제 실패 알림 문구 검토',{proposedBy:owner,priority:'high'}),
];
const counts={open:2,claimed:1,in_progress:1,blocked:1,done:2,cancelled:1};
const projectRef={id:id(1),slug:'payments-revamp',name:projectList.items[0]!.name,state:'active',sessionId:id(11)};
export const projectTodoList={project:projectRef,items:todoItems,counts,openMax:500};
export const projectTodoClosed={project:projectRef,items:[
 todo(2,'done','환불 API 이전',{assignee:workerB,result:'POST /refunds를 새 API로 옮겼고 통합 테스트 12개가 통과합니다 (커밋 4f2a9c1).',closedAt:at(300)}),
 todo(1,'done','기존 결제 API 사용처 목록 만들기',{proposedBy:orchestrator,assignee:workerA,result:'docs/payments-usage.md',closedAt:at(500)}),
 todo(4,'cancelled','구 영수증 템플릿 유지',{proposedBy:workerA,result:'새 템플릿으로 대체되어 필요 없음',closedAt:at(200)}),
],counts,openMax:500};
const event=(n:number,actor:typeof owner|typeof workerA|typeof workerB|typeof orchestrator,action:string,from:string|null,to:string|null,note:string|null=null)=>({id:id(400+n),todoId:id(107),actor,action,fromState:from,toState:to,note,at:at(60-n*5)});
export const projectTodoDetail={todo:todoItems[0],history:[event(1,workerB,'added',null,'open'),event(2,workerB,'claimed','open','claimed'),event(3,workerB,'state','claimed','in_progress'),
 event(4,workerB,'state','in_progress','blocked','스테이징 DB 읽기 권한이 없어 통합 테스트 2개를 돌릴 수 없습니다. 관리자에게 읽기 전용 계정을 요청해야 합니다.'),event(5,owner,'comment','blocked','blocked','내일 오전에 계정을 만들어 줄게요.')]};
export const sessionTodoBoard={project:projectRef,items:todoItems,counts};

// The Discord panel of a project card (project-discord.tsx): two servers, long names, channels that cannot be chosen.
export const projectDiscordView=ProjectDiscordView.parse({discord:projectList.items[0]!.discord,connected:false,state:'본 대화 채널 없음',problem:null,conversations:[],channels:[
 {guildId:'3131313131313131313',guildName:'회사 개발 서버',id:'1449000000000000011',name:'결제-모듈-개편-장기-프로젝트-논의',category:'프로젝트',usable:true,requireMention:false,projectName:null},
 {guildId:'3131313131313131313',guildName:'회사 개발 서버',id:'1449000000000000012',name:'일반',category:null,usable:false,requireMention:true,projectName:null},
 {guildId:'3131313131313131314',guildName:'개인 서버',id:'1449000000000000013',name:'docs',category:null,usable:true,requireMention:true,projectName:'문서 사이트'},
]});
