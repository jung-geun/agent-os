import {formatActiveTime,formatElapsed,nativeStatusbarChannelLabels,type NativeQuotaPick,type NativeStatusbar,type NativeStatusbarSession,type NativeStatusbarSubagent} from '@agent-os/contracts/native-statusbar';
import {usageResetIn} from '@agent-os/contracts/native-agent';
import type {MenubarItemSummary} from './menubar-state.ts';

/** What the agent items need from the one statusbar query (statusbar-agent-query.tsx). */
export interface AgentBarView {data:NativeStatusbar|undefined;error:Error|null;authorized:boolean;fetching:boolean}

/** "0", "950", "12.3K", "1.2M": token counts for the bar (decimal units, like the 사용량 통계 app). */
export function formatTokens(value:number|null|undefined){
 if(value==null||!Number.isFinite(value)||value<0)return '—';
 if(value<1000)return String(Math.round(value));
 const units=['K','M','B','T'];let size=value/1000,index=0;
 while(size>=1000&&index<units.length-1){size/=1000;index++;}
 return (size<10?Math.round(size*10)/10:Math.round(size))+units[index]!;
}
/** "$0.42", "$12", "<$0.01", "$0": the API-equivalent cost. */
export function formatCost(value:number){
 if(!Number.isFinite(value)||value<=0)return '$0';
 if(value<0.01)return '<$0.01';
 return '$'+(value<100?value.toFixed(2):Math.round(value).toLocaleString('en-US'));
}
export const tokenTotal=(value:{input:number;output:number;cacheRead:number;cacheWrite:number})=>value.input+value.output+value.cacheRead+value.cacheWrite;

/** When a run started working (a queued one counts from when it was queued), in epoch ms. */
export const workingSince=(item:Pick<NativeStatusbarSession|NativeStatusbarSubagent,'startedAt'|'createdAt'>)=>Date.parse(item.startedAt??item.createdAt);
/** "12분" since a run started, or "대기 3분" while it waits its turn. */
export function elapsedLabel(item:Pick<NativeStatusbarSession,'state'|'startedAt'|'createdAt'>,now:number){
 const since=workingSince(item);
 if(!Number.isFinite(since))return '';
 return (item.state==='queued'?'대기 ':'')+formatElapsed(now-since);
}
/** The longest a main run has been working (running runs only), or null. */
export function longestRunning(data:NativeStatusbar|undefined,now:number){
 const starts=(data?.sessions.items??[]).filter(item=>item.state==='running'&&item.startedAt).map(item=>Date.parse(item.startedAt!)).filter(Number.isFinite);
 return starts.length?Math.max(0,now-Math.min(...starts)):null;
}
export const channelLabel=(item:Pick<NativeStatusbarSession,'channel'>)=>nativeStatusbarChannelLabels[item.channel];
/** "claude-sonnet-4-5-20250929" → "claude-sonnet-4-5"; "openai-codex/gpt-5.1" → "gpt-5.1": short enough for one line. */
export function shortModel(model:string|null|undefined){
 if(!model)return null;
 const name=model.split('/').pop()!;
 return name.replace(/-\d{8}$/,'');
}

/** "5h 63%": a quota pick for the bar. */
export const pickLabel=(pick:NativeQuotaPick|null,span:string)=>pick?span+' '+pick.remaining+'%':span+' —';
/** "2h 10m 뒤 초기화" or ''. */
export function resetLabel(resetsAt:number|null,now:number){const left=usageResetIn(resetsAt,now);return left==='지금'?'초기화됨':left?left+' 뒤 초기화':'';}

/**
 * The three agent items of the menu bar from the statusbar answer. A reading that is missing says so (never 0); a failed refresh
 * keeps the last answer marked stale, like the system items.
 */
export function agentSummaries(view:AgentBarView,now:number):MenubarItemSummary[]{
 const data=view.data,stale=!!data&&!!view.error,suffix=stale?', 최신 정보 아님':'';
 const missing=!view.authorized?'인증 만료':view.error?'확인 실패':'확인 중';
 const base=(id:MenubarItemSummary['id'],label:string):MenubarItemSummary=>({id,label,value:'—',accessibleName:label+' '+missing,state:'unavailable'});
 if(!data)return [base('agent','에이전트'),base('quota','구독 한도'),base('tokens','토큰')];
 const state=stale?'stale':'ok';

 const sessions=data.sessions.count,subagents=data.subagents.count,longest=longestRunning(data,now);
 const working=sessions>0||subagents>0,background=data.background??0;
 const agent:MenubarItemSummary={id:'agent',label:'에이전트'+(longest!==null?' · '+formatElapsed(longest):''),
  value:working?sessions+'개'+(subagents?' · 하위 '+subagents:''):background?'백그라운드 '+background:'대기',
  accessibleName:'에이전트 · 실행 중인 대화 '+sessions+'개, 하위 에이전트 '+subagents+'개'+(background?', 백그라운드 작업 중인 대화 '+background+'개':'')+(longest!==null?', 가장 오래 '+formatElapsed(longest):'')+', 오늘 실행 '+data.activity.runs+'회 · 활동 '+formatActiveTime(data.activity.activeMs)+suffix,
  state};

 const quota=data.quota;
 const quotaItem:MenubarItemSummary=quota.tone==='none'?{id:'quota',label:'구독 한도',value:'없음',accessibleName:'구독 한도 · 로그인된 구독 없음'+suffix,state:'unavailable'}
  :!quota.fiveHour&&!quota.sevenDay&&!quota.tightest?{id:'quota',label:'구독 한도',value:quota.pending?'확인 중':'—',accessibleName:'구독 한도 · '+(quota.pending?'확인 중':'아직 읽지 않음')+suffix,state:'unavailable'}
  :(()=>{
   const five=quota.fiveHour,seven=quota.sevenDay,tight=quota.tightest!;
   const tone=quota.tone==='bad'||quota.tone==='warn'||quota.tone==='ok'?quota.tone:undefined;
   const reset=resetLabel(tight.resetsAt,now);
   const name='구독 한도 · '+[five&&'5시간 '+five.remaining+'% 남음',seven&&'7일 '+seven.remaining+'% 남음'].filter(Boolean).join(', ')+' · 가장 빠듯한 곳 '+tight.providerName+' '+tight.account+' '+tight.label+' '+tight.remaining+'%'+(reset?', '+reset:'')+suffix;
   return five||seven?{id:'quota',label:'구독 한도',value:pickLabel(five,'5h'),secondary:pickLabel(seven,'7d'),accessibleName:name,state:tone==='bad'&&!stale?'attention':state,tone}
    :{id:'quota',label:'구독 한도',value:tight.remaining+'%',accessibleName:name,state:tone==='bad'&&!stale?'attention':state,tone};
  })();

 const tokens=data.tokens;
 const tokenItem:MenubarItemSummary=tokens.error&&!tokenTotal(tokens.week)?{...base('tokens','토큰'),accessibleName:'토큰 · 읽지 못함'}
  :{id:'tokens',label:'토큰',value:'1h '+formatTokens(tokenTotal(tokens.hour)),secondary:'오늘 '+formatTokens(tokenTotal(tokens.day)),
   accessibleName:'토큰 사용량 · 1시간 '+formatTokens(tokenTotal(tokens.hour))+', 오늘 '+formatTokens(tokenTotal(tokens.day))+', 7일 '+formatTokens(tokenTotal(tokens.week))+suffix,state};
 return [agent,quotaItem,tokenItem];
}
