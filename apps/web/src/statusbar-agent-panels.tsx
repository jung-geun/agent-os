import {QuotaAccountFirst,useStatusbarFirst} from './statusbar-account-first.tsx';
import {formatActiveTime,formatElapsed,quotaTone,type NativeStatusbar,type NativeStatusbarTokenTotals} from '@agent-os/contracts/native-statusbar';
import {antigravitySharedQuotaLabel} from '@agent-os/contracts/antigravity-gemini';
import type {NativeUsageAccount,NativeUsageWindow} from '@agent-os/contracts/native-agent';
import {ownWindows,quotaReading,windowView} from '@agent-os/contracts/stored-quota';
import {Footer,Hero,Row,type MenubarActions} from './menubar-panels.tsx';
import type {AgentItemId} from './menubar-state.ts';
import {channelLabel,elapsedLabel,formatCost,formatTokens,longestRunning,resetLabel,shortModel,tokenTotal,type AgentBarView} from './statusbar-agent-state.ts';
import {paceText,quotaPace,type QuotaPace} from '@agent-os/contracts/quota-pace';
import {ApiAccountUsage} from './api-account-usage.tsx';
import './statusbar-agent.css';
import './quota-pace.css';

const clock=(iso:string|null)=>iso?new Date(iso).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false}):null;

/** Where the numbers come from and how fresh they are; a failed refresh keeps the last answer and says so. */
function Freshness({view,note}:{view:AgentBarView;note:string}){
 const fresh=!!view.data&&!view.error&&view.authorized;
 const text=!view.authorized?'인증 만료 · 갱신 중지':view.error?(view.data?'연결 오류 · 마지막 정보':'연결 오류 · 확인 불가'):!view.data?'확인 중':note;
 return <p className="menubar-sampling" data-fresh={fresh}>{text}</p>;
}

function AgentBody({data,titleId,now,actions}:{data:NativeStatusbar;titleId:string;now:number;actions:MenubarActions}){
 const longest=longestRunning(data,now),open=(sessionId:string)=>actions.chat?.(sessionId);
 const sessions=data.sessions,subagents=data.subagents;
 return <>
  <Hero item="agent" titleId={titleId} title="에이전트" subtitle={'오늘 실행 '+data.activity.runs+'회 · 활동 시간 '+formatActiveTime(data.activity.activeMs)}>
   <strong className="menubar-hero-value">{sessions.count}<small>개</small></strong>
  </Hero>
  <dl className="menubar-card menubar-rows">
   <Row label="실행 중인 대화">{sessions.count}개{longest!==null&&<small>가장 오래 {formatElapsed(longest)}</small>}</Row>
   <Row label="하위 에이전트">{subagents.count}개</Row>
   {!!data.background&&<Row label="백그라운드 작업 중인 대화">{data.background}개</Row>}
  </dl>
  <section className="menubar-card statusbar-list" aria-label="실행 중인 대화">
   <h3>대화</h3>
   {sessions.items.length?<ul>{sessions.items.map(item=><li key={item.sessionId}>
    <button type="button" className="statusbar-run" onClick={()=>open(item.sessionId)} aria-label={item.title+' 대화 열기 · '+channelLabel(item)+' · '+(item.state==='running'?'실행 중':'대기')+' · '+elapsedLabel(item,now)}>
     <span className="statusbar-run-title"><i data-state={item.state} aria-hidden="true"/>{item.title}</span>
     <span className="statusbar-run-meta"><span className="statusbar-chip" data-channel={item.channel}>{channelLabel(item)}</span>{shortModel(item.model)&&<span>{shortModel(item.model)}</span>}{item.waiting>0&&<span>대기 메시지 {item.waiting}</span>}<b>{elapsedLabel(item,now)}</b></span>
    </button>
   </li>)}</ul>:<p className="statusbar-empty">실행 중인 대화가 없습니다.</p>}
   {sessions.count>sessions.items.length&&<p className="statusbar-more">외 {sessions.count-sessions.items.length}개</p>}
  </section>
  <section className="menubar-card statusbar-list" aria-label="실행 중인 하위 에이전트">
   <h3>하위 에이전트</h3>
   {subagents.items.length?<ul>{subagents.items.map(item=><li key={item.runId}>
    <button type="button" className="statusbar-run" onClick={()=>open(item.sessionId)} aria-label={item.title+' 하위 에이전트 열기 · '+(item.state==='running'?'실행 중':'대기')+' · '+elapsedLabel(item,now)}>
     <span className="statusbar-run-title"><i data-state={item.state} aria-hidden="true"/>{item.title}</span>
     <span className="statusbar-run-meta"><span className="statusbar-chip">{item.role==='coding'?'코딩':'작업'}</span>{item.state==='queued'&&item.waitReason&&<span>{item.waitReason}</span>}{item.tier&&<span>티어 {item.tier}</span>}{shortModel(item.model)&&<span>{shortModel(item.model)}</span>}<b>{elapsedLabel(item,now)}</b></span>
    </button>
   </li>)}</ul>:<p className="statusbar-empty">실행 중인 하위 에이전트가 없습니다.</p>}
   {subagents.count>subagents.items.length&&<p className="statusbar-more">외 {subagents.count-subagents.items.length}개</p>}
  </section>
 </>;
}

function Meter({remaining,label,pace}:{remaining:number;label:string;pace?:QuotaPace|null}){
 const tone=pace?.state==='fast'&&quotaTone(remaining)==='ok'?'warn':quotaTone(remaining);
 return <span className="statusbar-meter quota-meter" data-tone={tone} data-pace={pace?.state} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} aria-valuetext={remaining+'% 남음'+(pace?' · '+paceText(pace):'')} title={pace?paceText(pace):undefined}><i style={{width:remaining+'%'}}/>{pace&&<b className="quota-marker" style={{left:pace.markerPercent+'%'}} aria-hidden="true"/>}</span>;
}
/** Complete reading annotations stay available without taking another row. */
function readingNote(account:NativeUsageAccount,now:number){
 return quotaReading(account,now).text||(account.windows.length?'':account.connectionKind==='local'?'로컬 서버 · 공급자 한도 없음':account.state==='exhausted'?'프로바이더가 거부했습니다.':'아직 한도를 읽지 않았습니다.');
}
function QuotaWindow({account,window,now}:{account:Pick<NativeUsageAccount,'label'|'checkedAt'|'stored'>;window:NativeUsageWindow;now:number}){
 const {left,value,reset}=windowView(account,window,now),pace=left===null||account.stored&&window.windowSeconds===null?null:quotaPace(window,now);
 const brief=window.resetsAt===null?'초기화 미상':reset.startsWith('초기화됨')?'초기화됨':reset;
 return <div className="statusbar-window" data-unknown={left===null?true:undefined}>
  <span title={window.label}>{window.label}</span>
  {left===null?<span className="statusbar-meter" aria-hidden="true"/>:<Meter remaining={left} label={account.label+' '+window.label+' 남은 한도'} pace={pace}/>}
  <b className={left===null?undefined:'statusbar-tone'} data-tone={left===null?undefined:quotaTone(left)}>{value}</b>
  <small title={reset}>{brief}</small>
 </div>;
}
function QuotaBody({data,titleId,now,authorized}:{data:NativeStatusbar;titleId:string;now:number;authorized:boolean}){
 const quota=data.quota,tight=quota.tightest,usages=quota.usages;
 const firsts=useStatusbarFirst(authorized&&!!usages,now);
 const summary=([['5시간',quota.fiveHour],['7일',quota.sevenDay]] as const).filter(([,pick])=>pick);
 return <>
  <Hero item="quota" titleId={titleId} title="구독 한도" subtitle={tight?'가장 빠듯한 곳 · '+tight.providerName+' '+tight.label:quota.tone==='none'?'로그인된 구독이 없습니다':quota.pending?'한도를 읽는 중':'아직 읽지 않았습니다'}>
   {tight?<strong className="menubar-hero-value statusbar-tone" data-tone={quotaTone(tight.remaining)}>{tight.remaining}<small>%</small></strong>:<strong className="menubar-hero-value" data-unavailable="true">{quota.tone==='none'?'없음':'확인 전'}</strong>}
  </Hero>
  {summary.length>0&&<div className="menubar-card statusbar-quota-summary" aria-label="기간별 가장 빠듯한 한도">
   {summary.flatMap(([label,pick])=>pick?[<span key={label} title={[label+' 남음',pick.providerName,pick.account,pick.label,resetLabel(pick.resetsAt,now)].filter(Boolean).join(' · ')}>{label} <b className="statusbar-tone" data-tone={quotaTone(pick.remaining)}>{pick.remaining}%</b></span>]:[])}
  </div>}
  {usages?.providers.map(provider=><section key={provider.key} className="menubar-card statusbar-quota" aria-label={provider.name}>
   <h3>{provider.name}</h3>
   <ul>{provider.accounts.map(account=>{
    const api=account.connectionKind==='api'&&authorized,note=api?'':readingNote(account,now),windows=ownWindows(account);
    const why=[account.why,account.share!=null?'분배 '+account.share+'%':null].filter(Boolean).join(' · ');
    return <li key={account.connectionId}>
     <div className="statusbar-account">
      <span title={[account.label,account.plan,why,note].filter(Boolean).join(' · ')}>{account.label}</span>
      {account.plan&&<small title={account.plan}>{account.plan}</small>}
      {account.preferred&&<em>다음 실행</em>}{account.cooling&&<em data-tone="warn">잠시 쉼</em>}{account.issue&&<em data-tone="bad" title={account.issue}>연결 문제</em>}
      {api?<ApiAccountUsage connectionId={account.connectionId} compact/>:note&&(!windows.length||quotaReading(account,now).state!=='fresh')&&<small className="statusbar-account-note" title={note} data-reading={quotaReading(account,now).state}>{note}</small>}
      {firsts&&<QuotaAccountFirst {...firsts} connectionId={account.connectionId} name={account.label}/>}
     </div>
     {windows.map(window=><QuotaWindow key={window.key} window={window} account={account} now={now}/>)}
    </li>;
   })}
   {provider.sharedQuota&&(()=>{
    const shared={label:antigravitySharedQuotaLabel,checkedAt:provider.sharedQuota.checkedAt,stored:{problem:null}};
    return <li className="statusbar-shared-quota"><div className="statusbar-account"><span title={quotaReading(shared,now).text}>{shared.label}</span></div>
     {provider.sharedQuota.windows.map(window=><QuotaWindow key={window.key} account={shared} window={window} now={now}/>)}
    </li>;
   })()}
   </ul>
  </section>)}
  {quota.error&&<p className="menubar-note" data-attention="true">한도를 새로 읽지 못했습니다: {quota.error}</p>}
 </>;
}

function Sparkline({hourly}:{hourly:NativeStatusbar['tokens']['hourly']}){
 if(hourly.length<2)return null;
 const max=Math.max(1,...hourly.map(bucket=>bucket.tokens)),width=300,height=40,step=width/hourly.length;
 const peak=hourly.reduce((best,bucket)=>bucket.tokens>best.tokens?bucket:best,hourly[0]!);
 return <figure className="statusbar-spark">
  <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={'최근 24시간 시간별 토큰 · 가장 많은 시간 '+clock(peak.start)+' '+formatTokens(peak.tokens)}>
   {hourly.map((bucket,index)=>{const h=bucket.tokens?Math.max(1.5,bucket.tokens/max*(height-2)):0;return <rect key={bucket.start} x={index*step+0.6} y={height-h} width={Math.max(1,step-1.2)} height={h} rx="1"><title>{clock(bucket.start)+' · '+formatTokens(bucket.tokens)}</title></rect>;})}
  </svg>
  <figcaption><span>{clock(hourly[0]!.start)}</span><span>최근 24시간 · 시간별</span><span>지금</span></figcaption>
 </figure>;
}
function TokensBody({data,titleId}:{data:NativeStatusbar;titleId:string}){
 const tokens=data.tokens,periods:[string,NativeStatusbarTokenTotals][]=[['1시간',tokens.hour],['오늘',tokens.day],['7일',tokens.week]];
 return <>
  <Hero item="tokens" titleId={titleId} title="토큰 사용량" subtitle={'오늘 요청 '+tokens.day.requests.toLocaleString('ko-KR')+'회 · API 환산 '+formatCost(tokens.day.cost)}>
   <strong className="menubar-hero-value">{formatTokens(tokenTotal(tokens.day))}</strong>
  </Hero>
  <section className="menubar-card" aria-label="최근 24시간 토큰"><Sparkline hourly={tokens.hourly}/></section>
  <section className="menubar-card statusbar-periods" aria-label="기간별 토큰">
   <table>
    <thead><tr><th scope="col"><span className="resource-sr-only">구분</span></th>{periods.map(([label])=><th key={label} scope="col">{label}</th>)}</tr></thead>
    <tbody>
     <tr className="is-total"><th scope="row">합계</th>{periods.map(([label,value])=><td key={label}>{formatTokens(tokenTotal(value))}</td>)}</tr>
     <tr><th scope="row">입력</th>{periods.map(([label,value])=><td key={label}>{formatTokens(value.input)}</td>)}</tr>
     <tr><th scope="row">출력</th>{periods.map(([label,value])=><td key={label}>{formatTokens(value.output)}</td>)}</tr>
     <tr><th scope="row">캐시 읽기</th>{periods.map(([label,value])=><td key={label}>{formatTokens(value.cacheRead)}</td>)}</tr>
     <tr><th scope="row">캐시 쓰기</th>{periods.map(([label,value])=><td key={label}>{formatTokens(value.cacheWrite)}</td>)}</tr>
     <tr><th scope="row">요청</th>{periods.map(([label,value])=><td key={label}>{value.requests.toLocaleString('ko-KR')}</td>)}</tr>
     <tr className="is-cost"><th scope="row">API 환산</th>{periods.map(([label,value])=><td key={label}>{formatCost(value.cost)}</td>)}</tr>
    </tbody>
   </table>
  </section>
  <p className="menubar-note">API 환산 비용은 정가 기준 추정이며 구독 계정은 토큰당 청구되지 않습니다.{tokens.unpriced>0?' 가격을 모르는 요청 '+tokens.unpriced+'건은 비용에서 빠졌습니다.':''}</p>
  {tokens.error&&<p className="menubar-note" data-attention="true">사용량을 읽지 못했습니다: {tokens.error}</p>}
 </>;
}

/** The popover body of an agent item: work in progress, subscription quota or tokens, from the one statusbar answer. */
export function AgentPanel({item,titleId,view,now,actions}:{item:AgentItemId;titleId:string;view:AgentBarView;now:number;actions:MenubarActions}){
 const data=view.data,settings=()=>actions.app('control-panel','/settings');
 const titles:Record<AgentItemId,string>={agent:'에이전트',quota:'구독 한도',tokens:'토큰 사용량'};
 const footer={
  agent:<><Freshness view={view} note={'1분마다 갱신'+(data?' · '+clock(data.generatedAt)+' 기준':'')}/><Footer label="에이전트 채팅 열기" icon="task-console" onOpen={()=>actions.app('task-console')} onSettings={settings}/></>,
  quota:<><Freshness view={view} note={'프로바이더 기록은 10분마다 갱신'+(data?.quota.checkedAt?' · '+clock(data.quota.checkedAt)+' 확인':'')}/><Footer label="AI 프로바이더 열기" icon="model-connections" onOpen={()=>actions.app('model-connections')} onSettings={settings}/></>,
  tokens:<><Freshness view={view} note={'1분마다 갱신'+(data?' · '+clock(data.generatedAt)+' 기준':'')}/><Footer label="자세히 → 사용량 통계 앱" icon="usage-stats" onOpen={()=>actions.app('usage-stats')} onSettings={settings}/></>,
 }[item];
 if(!data)return <>
  <Hero item={item} titleId={titleId} title={titles[item]} subtitle={!view.authorized?'다시 로그인하세요':view.error?view.error.message:'불러오는 중…'}><strong className="menubar-hero-value" data-unavailable="true">{view.error?'확인 불가':'확인 중'}</strong></Hero>
  {footer}
 </>;
 return <>
  {item==='agent'?<AgentBody data={data} titleId={titleId} now={now} actions={actions}/>:item==='quota'?<QuotaBody data={data} titleId={titleId} now={now} authorized={view.authorized}/>:<TokensBody data={data} titleId={titleId}/>}
  {footer}
 </>;
}
