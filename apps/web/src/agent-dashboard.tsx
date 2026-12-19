import {useEffect,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {McpApprovalList} from '@agent-os/contracts/mcp-servers';
import type {NativeDashboardWork} from '@agent-os/contracts/native-dashboard';
import {formatElapsed,nativeStatusbarChannelLabels,type NativeStatusbarChannel} from '@agent-os/contracts/native-statusbar';
import {api} from './api.ts';
import {agentDashboardQuery} from './agent-dashboard-query.ts';
import {useUpgradeStatus,upgradeTitle,openUpgradeWindow} from './agent-upgrade-status.ts';
import {notifyPermission,notifyScope,notifySupported,setNotifyEnabled} from './notification-agent.ts';
import {useNotifySetting} from './notification-agent-hook.ts';
import {DashboardTerminals} from './agent-dashboard-terminals.tsx';
import {DashboardPanes} from './agent-dashboard-panes.tsx';
import './agent-dashboard.css';

const channelOrder:NativeStatusbarChannel[]=['web','discord','telegram','slack'];
const roleLabel={main:'대화',coding:'코딩 에이전트',task:'작업 에이전트'} as const;
const clock=(at:string)=>new Date(at).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false});

/** The 대시보드 screen of the agent chat: everything at work, waiting for the owner, and gone wrong, on one page. */
export function AgentDashboard({onOpen,onClose}:{onOpen:(sessionId:string)=>void;onClose:()=>void}){
 const dashboard=useQuery(agentDashboardQuery());
 const approvals=useQuery({queryKey:['mcp-approvals'],queryFn:async()=>McpApprovalList.parse(await api('/api/mcp/approvals')),refetchInterval:15_000,retry:false});
 const upgrades=useUpgradeStatus(true);
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),5_000);return()=>clearInterval(timer);},[]);
 const data=dashboard.data,pendingApprovals=(approvals.data?.items??[]).filter(item=>item.status==='pending'),pendingUpgrades=(upgrades.data?.items??[]).filter(item=>item.state==='pending');
 const elapsed=(item:NativeDashboardWork)=>formatElapsed(now-Date.parse(item.startedAt??item.createdAt));
 const work=(item:NativeDashboardWork)=><li key={item.runId}>
  <button type="button" className="dash-row" onClick={()=>onOpen(item.sessionId)}>
   <span className="dash-row-title"><strong>{item.title}</strong><span className="dash-tag">{nativeStatusbarChannelLabels[item.channel]}</span></span>
   <span className="dash-row-sub">{item.state==='running'?'경과 '+elapsed(item):'대기 중'} · {item.doing??(item.state==='running'?'시작하는 중':'차례를 기다립니다')}</span>
  </button>
 </li>;
 return <section className="agent-dashboard" aria-label="에이전트 대시보드">
  <header className="dash-head">
   <h2>대시보드</h2>
   <span className="dash-muted" role="status">{dashboard.isError?'불러오지 못했습니다. 15초마다 다시 시도합니다.':data?clock(data.generatedAt)+' 기준 · 15초마다 갱신':'불러오는 중…'}</span>
   <button type="button" className="chat-icon-button" onClick={onClose}>대화로 돌아가기</button>
  </header>
  {dashboard.isError&&<p role="alert" className="chat-banner">{dashboard.error instanceof Error?dashboard.error.message:'대시보드를 읽지 못했습니다.'}</p>}
  <div className="dash-grid">
   <article className="dash-card" aria-label="오늘">
    <h3>오늘</h3>
    <p className="dash-big"><strong>{data?.today.finished??'—'}</strong><span>끝난 실행</span> <strong data-bad={(data?.today.failed??0)>0||undefined}>{data?.today.failed??'—'}</strong><span>실패</span></p>
   </article>
   <article className="dash-card" aria-label="승인 대기">
    <h3>승인 대기 <em>{pendingApprovals.length+pendingUpgrades.length}</em></h3>
    <ul>
     {pendingApprovals.map(item=><li key={item.id}><button type="button" className="dash-row" onClick={()=>item.sessionId&&onOpen(item.sessionId)}><span className="dash-row-title"><strong>MCP · {item.server}</strong></span><span className="dash-row-sub">{item.tool} · {clock(item.requestedAt)} 요청</span></button></li>)}
     {pendingUpgrades.map(item=><li key={item.id}><button type="button" className="dash-row" onClick={()=>openUpgradeWindow(item.id)}><span className="dash-row-title"><strong>업그레이드</strong></span><span className="dash-row-sub">{upgradeTitle(item)}</span></button></li>)}
     {!pendingApprovals.length&&!pendingUpgrades.length&&<li className="dash-muted">기다리는 승인이 없습니다.</li>}
    </ul>
   </article>
   <article className="dash-card" aria-label="질문 대기">
    <h3>질문 대기 <em>{data?.questions.length??0}</em></h3>
    <ul>
     {data?.questions.map(item=><li key={item.runId}><button type="button" className="dash-row" onClick={()=>onOpen(item.sessionId)}><span className="dash-row-title"><strong>{item.title}</strong><span className="dash-tag">{nativeStatusbarChannelLabels[item.channel]}</span></span><span className="dash-row-sub">{item.question}</span></button></li>)}
     {data&&!data.questions.length&&<li className="dash-muted">답을 기다리는 질문이 없습니다.</li>}
    </ul>
   </article>
   <article className="dash-card dash-wide" aria-label="진행 중인 대화">
    <h3>진행 중인 대화 <em>{data?.running.sessions.length??0}</em></h3>
    <ul>{data?.running.sessions.map(work)}{data&&!data.running.sessions.length&&<li className="dash-muted">진행 중인 대화가 없습니다.</li>}</ul>
   </article>
   <article className="dash-card dash-wide" aria-label="하위 에이전트">
    <h3>하위 에이전트 <em>{data?.running.subagents.length??0}</em></h3>
    <ul>{data?.running.subagents.map(item=><li key={item.runId}><button type="button" className="dash-row" onClick={()=>onOpen(item.sessionId)}><span className="dash-row-title"><strong>{item.title}</strong><span className="dash-tag">{roleLabel[item.role]}</span></span><span className="dash-row-sub">{item.state==='running'?'경과 '+elapsed(item):'대기 중'} · {item.doing??'시작하는 중'}</span></button></li>)}
     {data&&!data.running.subagents.length&&<li className="dash-muted">일하는 하위 에이전트가 없습니다.</li>}</ul>
   </article>
   <article className="dash-card dash-wide" aria-label="최근 오류">
    <h3>최근 오류 <em>{data?.errors.length??0}</em></h3>
    <ul>{data?.errors.map(item=><li key={item.runId}><button type="button" className="dash-row" onClick={()=>onOpen(item.sessionId)}><span className="dash-row-title"><strong>{item.title}</strong><span className="dash-tag" data-bad="true">{item.state==='failed'?'실패':'중단'}</span><time dateTime={item.at}>{clock(item.at)}</time></span><span className="dash-row-sub">{item.message}</span></button></li>)}
     {data&&!data.errors.length&&<li className="dash-muted">최근 오류가 없습니다.</li>}</ul>
   </article>
   <article className="dash-card dash-wide" aria-label="채널별 활동">
    <h3>채널별 활동</h3>
    <table className="dash-table"><thead><tr><th scope="col">채널</th><th scope="col">진행</th><th scope="col">오늘 끝남</th><th scope="col">실패</th><th scope="col">마지막</th></tr></thead>
     <tbody>{channelOrder.map(key=>{const row=data?.channels[key];return <tr key={key}><th scope="row">{nativeStatusbarChannelLabels[key]}</th><td>{row?.active??'—'}</td><td>{row?.finished??'—'}</td><td data-bad={(row?.failed??0)>0||undefined}>{row?.failed??'—'}</td><td>{row?.lastAt?clock(row.lastAt):'—'}</td></tr>;})}</tbody></table>
   </article>
   <DashboardPanes onOpen={onOpen}/>
   <DashboardTerminals/>
   <NotifyCard/>
  </div>
 </section>;
}

/** The notification switch: off by default, local to this browser; turning it on asks the browser for permission. */
function NotifyCard(){
 const enabled=useNotifySetting(),[permission,setPermission]=useState(notifyPermission),[busy,setBusy]=useState(false);
 async function toggle(next:boolean){
  if(!next){setNotifyEnabled(false);return;}
  setBusy(true);
  try{const result=permission==='granted'?'granted':await Notification.requestPermission();setPermission(result);setNotifyEnabled(result==='granted');}
  finally{setBusy(false);}
 }
 return <article className="dash-card dash-wide" aria-label="브라우저 알림">
  <h3>브라우저 알림</h3>
  {notifySupported()
   ?<label className="dash-switch"><input type="checkbox" checked={enabled&&permission==='granted'} disabled={busy||permission==='denied'} onChange={event=>void toggle(event.target.checked)}/> 탭이 숨겨져 있을 때 실행 완료·실패, 질문, 승인 대기를 알림으로 받기</label>
   :<p className="dash-muted">이 브라우저는 알림을 지원하지 않습니다.</p>}
  {permission==='denied'&&<p className="dash-muted" role="status">브라우저에서 이 사이트의 알림이 차단되어 있습니다. 브라우저 설정에서 허용한 뒤 다시 켜세요.</p>}
  <p className="dash-muted">{notifyScope}</p>
 </article>;
}
