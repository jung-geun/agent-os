// Busy-install answers of the 활동 app for ui-window-audit (the parent wires them into ui-window-audit-fixtures.ts):
// many apps with long names, long window titles, a fragmented day timeline, a running focus timer and every permission state.
import {ActivityStatus,ActivitySummary,defaultActivitySettings} from '@agent-os/contracts/personal-activity';

const dayStart=new Date(2026,11,9).getTime(),min=60_000;
const apps:[string,string][]=[
 ['Visual Studio Code — Insiders Edition with a very long display name','com.microsoft.VSCodeInsiders'],['Google Chrome','com.google.Chrome'],['Terminal','com.apple.Terminal'],
 ['Slack','com.tinyspeck.slackmacgap'],['Figma','com.figma.Desktop'],['Notion','notion.id'],['Microsoft Excel','com.microsoft.Excel'],['KakaoTalk','com.kakao.KakaoTalkMac'],
 ['Xcode','com.apple.dt.Xcode'],['Finder','com.apple.finder'],['Preview','com.apple.Preview'],['Zoom','us.zoom.xos'],
];
const domains=['github.com','docs.google.com','stackoverflow.com','developer.apple.com','a-very-long-subdomain-name.internal.example-company.co.kr','news.ycombinator.com','youtube.com','claude.ai'];
const timeline=Array.from({length:320},(_,index)=>{
 const start=dayStart+8*60*min+index*2*min,end=start+2*min-1000,app=apps[index*7%apps.length]!,idle=index%23===22;
 return {start,end,idle,app:idle?null:app[0],bundleId:idle?null:app[1],title:idle||index%3?null:'activity-settings.tsx — agentos-next — 매우 긴 창 제목이 줄바꿈 없이 이어지는 경우 '+index,domain:!idle&&app[1]==='com.google.Chrome'?domains[index%domains.length]!:null};
});
const amounts=(names:readonly string[],keys:readonly string[]=names)=>names.map((label,index)=>({key:keys[index]!,label,ms:Math.round((names.length-index)*17.5*min)}));

export const activityStatus=ActivityStatus.parse({
 settings:{...defaultActivitySettings,enabled:true,collect:{apps:true,windowTitles:true,idle:true,browserDomains:true},agentAccess:'summary',vaultJournal:true},
 collector:{platform:'darwin',supported:true,state:'running',lastSampleAt:dayStart+14*60*min,lastError:'osascript: execution error: Google Chrome got an error: Not authorized to send Apple events to Google Chrome. (-1743)',
  accessibility:'needed',automation:{'com.google.Chrome':'needed','com.brave.Browser':'granted','com.microsoft.edgemac':'unknown'},program:'/Users/owner/Library/Application Support/AgentOS/runtime/node-v24.22.1-darwin-arm64/bin/node'},
 storage:{spans:48213,oldest:dayStart-29*24*60*min,location:'이 Mac의 AgentOS Control 데이터베이스 (activity_spans)'},
 focus:{current:{startedAt:dayStart+14*60*min,endsAt:dayStart+14*60*min+50*min,endedAt:null,plannedMinutes:50,label:'분기 보고서 초안 — 재무 모델 검토와 그래프 정리까지 한 번에 끝내기',completed:false},
  recent:Array.from({length:10},(_,index)=>({startedAt:dayStart-index*3*60*min,endsAt:dayStart-index*3*60*min+25*min,endedAt:dayStart-index*3*60*min+(index%2?12:25)*min,plannedMinutes:25,label:index%3?'':'코드 리뷰 '+index,completed:!(index%2)}))},
});

export function activitySummary(query:URLSearchParams){
 const week=query.get('range')==='week';
 const from=week?dayStart-2*24*60*min:dayStart,to=week?from+7*24*60*min:dayStart+24*60*min;
 return ActivitySummary.parse({
  range:week?'week':'day',date:week?'2026-12-07':'2026-12-09',from,to,
  activeMs:week?38*60*min:7*60*min+12*min,idleMs:week?6*60*min:46*min,
  apps:amounts(apps.map(app=>app[0]),apps.map(app=>app[1])),domains:amounts(domains),
  titles:week?[]:Array.from({length:30},(_,index)=>({key:'t'+index,label:'activity-settings.tsx — agentos-next — 매우 긴 창 제목이 줄바꿈 없이 이어지는 경우 '+index,app:apps[index%apps.length]![0],ms:(30-index)*4*min})),
  focus:{totalMs:3*60*min+5*min,longestMs:95*min,blocks:Array.from({length:week?9:4},(_,index)=>({start:dayStart+(8+index*2)*60*min,end:dayStart+(8+index*2)*60*min+(30+index*15)*min}))},
  days:Array.from({length:week?7:1},(_,index)=>{const start=from+index*24*60*min;return {date:'2026-12-'+String(7+index).padStart(2,'0'),from:start,to:start+24*60*min,activeMs:index===6?0:(3+index)*60*min,idleMs:20*min,focusMs:index*25*min,apps:amounts(apps.slice(0,8).map(app=>app[0]),apps.slice(0,8).map(app=>app[1]))};}),
  hours:week?[]:Array.from({length:24},(_,hour)=>hour>=8&&hour<=19?Math.min(60*min,(hour*7%11+3)*5*min):0),
  timeline:week?[]:timeline,timelineTruncated:false,
  focusSessions:[],
 });
}
