// Shared by automation-ui.test.ts and ui-window-audit-fixtures.ts: what GET /api/automations answers on a busy install.
import type {AutomationHistoryEntry,AutomationList,AutomationView} from '@agent-os/contracts/automation';

const at=(minutesAgo:number)=>new Date(Date.parse('2026-12-09T09:30:00.000Z')-minutesAgo*60_000).toISOString();
export const ids={upgrade:'11111111-1111-4111-8111-111111111111',memory:'22222222-2222-4222-8222-222222222222',daily:'33333333-3333-4333-8333-333333333333',backup:'44444444-4444-4444-8444-444444444444',hook:'55555555-5555-4555-8555-555555555555',webhook:'66666666-6666-4666-8666-666666666666'};
export const webhookHookId='Zk3Qx9vT2mR7pLw5HnB8cYdE4sJfUa6G';
const stamp={createdAt:at(60*24*9),updatedAt:at(60*24)};

export const entries:AutomationHistoryEntry[]=[
 {id:'h1',automationId:ids.daily,reason:'cron',scheduledFor:at(40),startedAt:at(40),endedAt:at(38),status:'ok',excerpt:'오늘의 일정 3건을 정리했습니다.\n- 10:00 주간 회의\n- 14:00 배포 점검\n- 17:30 백업 확인',runId:'aaaaaaaa-0000-4000-8000-000000000001',sessionId:'bbbbbbbb-0000-4000-8000-000000000001',depth:1},
 {id:'h2',automationId:ids.backup,reason:'manual',startedAt:at(95),endedAt:at(94),status:'failed',detail:'exit_code',excerpt:'rsync: connection unexpectedly closed (0 bytes received so far) [sender]\nrsync error: unexplained error (code 255) at io.c(226) [sender=3.2.7]',exitCode:255,depth:1},
 {id:'h3',automationId:ids.upgrade,reason:'event',event:'upgrade.succeeded',startedAt:at(300),endedAt:at(299),status:'ok',excerpt:'업그레이드 결과를 확인했고 이상이 없습니다.',runId:'aaaaaaaa-0000-4000-8000-000000000003',sessionId:'bbbbbbbb-0000-4000-8000-000000000003',depth:1},
 {id:'h4',automationId:ids.memory,reason:'event',event:'monitor.memory',startedAt:at(600),endedAt:null,status:'skipped',detail:'overlap',excerpt:'',depth:1},
 {id:'h5',automationId:ids.backup,reason:'cron',scheduledFor:at(900),startedAt:at(900),endedAt:at(899),status:'ok',excerpt:'sent 1,204,332 bytes  received 1,022 bytes  803,569.33 bytes/sec\ntotal size is 98,224,115  speedup is 81.5',exitCode:0,depth:1},
 {id:'h6',automationId:ids.webhook,reason:'webhook',startedAt:at(20),endedAt:at(19),status:'ok',excerpt:'PR #42 (opened) 를 확인했습니다.',runId:'aaaaaaaa-0000-4000-8000-000000000006',sessionId:'bbbbbbbb-0000-4000-8000-000000000006',depth:1},
 {id:'h7',automationId:ids.webhook,reason:'webhook',startedAt:at(50),endedAt:at(50),status:'skipped',detail:'filtered',excerpt:'필터에 맞지 않아 실행하지 않았습니다.',depth:1},
];
const last=(id:string)=>entries.find(entry=>entry.automationId===id)??null;
export const items:AutomationView[]=[
 {id:ids.upgrade,name:'업그레이드 성공 후 결과 점검',enabled:true,trigger:{type:'event',event:'upgrade.succeeded'},action:{type:'agent',prompt:'방금 적용된 업그레이드 {{event.data.summary}}의 결과를 점검하고 이상이 있으면 알려 주세요.',sessionMode:'dedicated'},notify:{when:'failure',target:'dm'},createdBy:'builtin',builtin:'upgrade-check',overlap:'skip',...stamp,nextRun:null,last:last(ids.upgrade),running:false},
 {id:ids.memory,name:'메모리 사용률 경고',enabled:true,trigger:{type:'event',event:'monitor.memory',filter:[{field:'percent',op:'gt',value:90}],forSec:300,cooldownSec:3600},action:{type:'notify',message:'메모리 사용률이 {{event.data.percent}}%로 5분 넘게 높습니다.'},createdBy:'builtin',builtin:'memory-high',overlap:'skip',...stamp,nextRun:null,last:last(ids.memory),running:false},
 {id:ids.hook,name:'에이전트가 만든 실패 로그 수집 훅 (이름이 아주 길어 줄바꿈이 필요한 경우를 확인합니다)',enabled:false,trigger:{type:'event',event:'run.finished',filter:[{field:'state',op:'eq',value:'failed'}]},action:{type:'command',command:'tail -n 200 ~/Library/Logs/agentos/control.log > /tmp/agentos-failed-run.log',cwd:'/Users/owner/code/agent-os',timeoutSec:60},createdBy:'agent',overlap:'queue',...stamp,nextRun:null,last:null,running:false},
 {id:ids.daily,name:'아침 일정 브리핑',enabled:true,trigger:{type:'cron',expr:'0 9 * * *',timezone:'Asia/Seoul',missed:'run_once'},action:{type:'skill',skill:'daily-briefing',task:'오늘 일정과 중요한 메일을 요약해 줘',sessionMode:'dedicated'},notify:{when:'always',target:'dm'},report:'discord:1000000001/2000000002',reportLabel:'#아침-브리핑 (테스트 서버)',reportRoute:{route:'discord:1000000001/2000000002',label:'#아침-브리핑 (테스트 서버)',from:'automation'},createdBy:'owner',overlap:'skip',...stamp,nextRun:'2026-12-10T00:00:00.000Z',last:last(ids.daily),running:false},
 {id:ids.backup,name:'평일 저녁 백업',enabled:true,trigger:{type:'cron',expr:'30 18 * * MON-FRI',timezone:'Asia/Seoul',missed:'skip'},action:{type:'webhook',url:'https://backup.example.invalid/api/v1/jobs/nightly-with-a-very-long-path/trigger',method:'POST',timeoutSec:30},createdBy:'owner',overlap:'skip',...stamp,nextRun:'2026-12-10T09:30:00.000Z',last:last(ids.backup),running:true},
 {id:ids.webhook,name:'GitHub 풀 리퀘스트 수신',enabled:true,trigger:{type:'webhook',hookId:webhookHookId,token:true,signature:'github',filter:[{field:'body.action',op:'eq',value:'opened'}],cooldownSec:30},action:{type:'agent',prompt:'새 풀 리퀘스트 {{event.body.pull_request.title}}를 검토해 주세요.',sessionMode:'dedicated'},notify:{when:'failure',target:'dm'},createdBy:'owner',overlap:'queue',...stamp,nextRun:null,last:last(ids.webhook),running:false,webhook:{hasSecret:true}},
];
export const automationList:AutomationList={items,timezone:'Asia/Seoul',events:['upgrade.succeeded','run.finished','monitor.memory','monitor.cpu'],history:entries,publicOrigin:'https://agentos.example.com'};
export const historyOf=(id:string)=>({items:entries.filter(entry=>entry.automationId===id)});

/** Opt-in retry state; ordinary browser tests keep their original fixtures. */
export const automationDeferredList:AutomationList={...automationList,items:automationList.items.map(item=>item.id===ids.daily?{
 ...item,retryAfterQuotaReset:true,deferred:{at:'2026-12-13T12:00:17.000Z',reason:'구독 사용 한도가 소진되어 실행하지 않았습니다. 초기화: 2026-12-13T12:00:00.000Z'},
}:item)};
