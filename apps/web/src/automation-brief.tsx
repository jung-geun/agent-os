import {useId,useState,type MouseEvent,type ReactNode} from 'react';
import {Link} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {AutomationApprovalCard as Card} from '@agent-os/contracts/automation-approval';
import type {AutomationList,AutomationView} from '@agent-os/contracts/automation';
import {api} from './api.ts';
import {formatAt} from './automation-editor.tsx';
import {StatusBadge} from './automation-history.tsx';
import {triggerText} from './automation-model.ts';
import {AutomationApprovalCard} from './automation-approval-card.tsx';
import {briefOrder,nextText,triggerTypeLabels} from './automation-brief-model.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './automation-brief.css';

/*
 * A short list of automations of every kind (cron, hook, webhook, mail) for a narrow place: the chat's 진행 상황 panel and a project's
 * detail. It reads and changes them through the 자동화 window's own routes (automation-routes.ts, owner only); making and editing one
 * stays in that window.
 */

/** Every automation with the open approvals; with `sessionId` also which of them that conversation made. */
export function useAutomations(sessionId:string|null,enabled=true){
 return useQuery({queryKey:['automations','brief',sessionId],enabled,retry:false,queryFn:()=>api<AutomationList>('/api/automations'+(sessionId?'?session='+encodeURIComponent(sessionId):'')),
  refetchInterval:({state})=>state.data?.approvals?.length||state.data?.items.some(item=>item.running)?3000:10_000});
}

/** Opens the 자동화 window (its own window on the web desktop), at one project's automations when given. */
export function AutomationsLink({projectId,className='chat-link-button',children}:{projectId?:string|undefined;className?:string;children:ReactNode}){
 const desktop=useWebDesktop(),path='/automations'+(projectId?'?project='+encodeURIComponent(projectId):'');
 const open=(event:MouseEvent<HTMLAnchorElement>)=>{if(!desktop||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();desktop.openApp('automations',path);};
 return <Link to={path} className={className} onClick={open}>{children}</Link>;
}

function BriefRow({item,card,madeHere,showProject,timezone,busy,onToggle,onRun}:{item:AutomationView;card:Card|undefined;madeHere:boolean;showProject:boolean;timezone:string;busy:boolean;onToggle:()=>void;onRun:()=>void}){
 const id=useId(),[review,setReview]=useState(false);
 return <li className="automation-brief-item" data-enabled={item.enabled}>
  <div className="automation-brief-top">
   <span className="automation-brief-kind">{triggerTypeLabels[item.trigger.type]}</span>
   <strong id={id} title={item.name}>{item.name}</strong>
   <label className="automation-brief-switch"><input type="checkbox" role="switch" checked={item.enabled} disabled={busy} aria-labelledby={id} onChange={onToggle}/><span aria-hidden="true">{item.enabled?'켜짐':'꺼짐'}</span></label>
  </div>
  {(card||madeHere||showProject&&item.project)&&<p className="automation-brief-marks">{card&&<span data-mark="approval">승인 대기</span>}{madeHere&&<span data-mark="here">이 대화에서 만듦</span>}{showProject&&item.project&&<span data-mark="project">{item.project.name}</span>}</p>}
  <p className="automation-brief-when">{triggerText(item.trigger)}</p>
  <dl>
   <div><dt>다음</dt><dd>{nextText(item,(iso,zone)=>formatAt(iso,zone??timezone))}</dd></div>
   <div><dt>마지막</dt><dd>{item.running?<span className="badge automation-status automation-status-running">실행 중</span>:item.last?<><StatusBadge status={item.last.status} detail={item.last.detail}/> <time dateTime={item.last.startedAt}>{formatAt(item.last.startedAt,timezone)}</time></>:'아직 없음'}</dd></div>
  </dl>
  {item.last?.excerpt.trim()&&!item.running&&<p className="automation-brief-result" title={item.last.excerpt.slice(0,1000)}>{item.last.excerpt.trim().split('\n').find(line=>line.trim())}</p>}
  <div className="automation-brief-actions">
   {card&&<button type="button" aria-expanded={review} onClick={()=>setReview(value=>!value)}>{review?'검토 닫기':'승인 검토'}</button>}
   <button type="button" disabled={busy||item.running} aria-label={item.name+' 지금 실행'} onClick={onRun}>지금 실행</button>
  </div>
  {card&&review&&<AutomationApprovalCard card={card}/>}
 </li>;
}

const shown=6;
export function AutomationBriefList({items,approvals,madeHere=[],timezone,showProject=true,empty}:{items:readonly AutomationView[];approvals:readonly Card[];madeHere?:readonly string[];timezone:string;showProject?:boolean;empty:ReactNode}){
 const cache=useQueryClient(),[all,setAll]=useState(false),[busy,setBusy]=useState(''),[said,setSaid]=useState<{ok:boolean;text:string}|null>(null);
 const act=async(item:AutomationView,work:()=>Promise<unknown>,done:string)=>{
  setBusy(item.id);setSaid(null);
  try{await work();setSaid({ok:true,text:done});}
  catch(reason){setSaid({ok:false,text:reason instanceof Error?reason.message:'요청하지 못했습니다.'});}
  finally{setBusy('');void cache.invalidateQueries({queryKey:['automations']});}
 };
 const sorted=briefOrder(items,approvals,madeHere),hidden=Math.max(0,sorted.length-shown);
 if(!sorted.length)return <p className="automation-brief-empty">{empty}</p>;
 return <div className="automation-brief">
  {said&&<p role={said.ok?'status':'alert'} className={said.ok?'automation-brief-said':'error'}>{said.text}</p>}
  <ul>{(all?sorted:sorted.slice(0,shown)).map(item=><BriefRow key={item.id} item={item} card={approvals.find(card=>card.automationId===item.id)} madeHere={madeHere.includes(item.id)} showProject={showProject} timezone={timezone} busy={busy===item.id}
   onToggle={()=>void act(item,()=>api('/api/automations/'+item.id,{enabled:!item.enabled},'PATCH'),'"'+item.name+'"을 '+(item.enabled?'껐습니다.':'켰습니다.'))}
   onRun={()=>void act(item,()=>api('/api/automations/'+item.id+'/run',{}),'"'+item.name+'" 실행을 시작했습니다.')}/>)}</ul>
  {hidden>0&&<button type="button" className="automation-brief-more" aria-expanded={all} onClick={()=>setAll(value=>!value)}>{all?'앞의 '+shown+'개만 보기':'자동화 '+hidden+'개 더 보기'}</button>}
 </div>;
}

/** The automations that belong to one project, in its detail (projects.tsx). */
export function ProjectAutomations({projectId}:{projectId:string}){
 const list=useAutomations(null),items=(list.data?.items??[]).filter(item=>item.projectId===projectId);
 return <section className="project-automations" aria-label="프로젝트 자동화">
  <h3>자동화{list.data?<small> {items.length}</small>:null}</h3>
  {list.error?<p role="alert" className="error">자동화를 불러오지 못했습니다: {list.error instanceof Error?list.error.message:''}</p>
   :!list.data?<p role="status">불러오는 중…</p>
   :<AutomationBriefList items={items} approvals={list.data.approvals??[]} timezone={list.data.timezone} showProject={false} empty="이 프로젝트에 속한 자동화가 없습니다. 대화에서 “이 프로젝트의 자동화로 만들어 줘”라고 하면 여기에 나옵니다."/>}
  <p className="project-automations-link"><AutomationsLink projectId={projectId} className="link">자동화 창에서 보기 ↗</AutomationsLink></p>
 </section>;
}
