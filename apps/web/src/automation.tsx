import {AutomationApprovalCard} from './automation-approval-card.tsx';
import {useEffect,useId,useState,type FormEvent} from 'react';
import {useSearchParams} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {AutomationList,AutomationView} from '@agent-os/contracts/automation';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {MacSourceList,MacWindow} from './mac-app/index.ts';
import {AutomationEditor,formatAt} from './automation-editor.tsx';
import {HistoryList,ItemHistory,StatusBadge} from './automation-history.tsx';
import {actionText,bodyOf,draftOf,emptyDraft,notifyText,reportText,triggerText,type Draft,type TriggerKind} from './automation-model.ts';
import {countsText,inProject,projectOptions,triggerTypeLabels,triggerTypes,typeCounts,type ProjectChoice} from './automation-brief-model.ts';
import {IssuedSecretNotice,hookIdOf,hookUrl,type IssuedSecret} from './automation-webhook.tsx';
import './automation.css';

/*
 * 자동화: hooks (an event that matches a filter) and cron jobs (a schedule) of the native agent, served by
 * apps/control/src/automation-routes.ts. Each can be switched on and off, run now, edited, and its runs read. Every tab says how many it
 * holds, an empty one where the others are, and a filter (?project=<id>) keeps to one project's.
 */
type Tab='event'|'cron'|'webhook'|'email'|'history';
const tabs:{key:Tab;label:string}[]=[{key:'event',label:'훅'},{key:'cron',label:'크론'},{key:'webhook',label:'웹훅'},{key:'email',label:'메일'},{key:'history',label:'실행 기록'}];
const newLabels:Record<Exclude<Tab,'history'>,string>={event:'새 훅',cron:'새 크론 작업',webhook:'새 웹훅',email:'새 메일 트리거'};
const emptyLabels:Record<Exclude<Tab,'history'>,string>={event:'등록된 훅이 없습니다.',cron:'예약된 크론 작업이 없습니다.',webhook:'등록된 웹훅이 없습니다.',email:'등록된 메일 트리거가 없습니다.'};
const tabOfKind=(kind:TriggerKind):Tab=>kind==='cron'?'cron':kind==='webhook'?'webhook':kind==='email'?'email':'event';

export function AutomationsPage(){
 const client=useQueryClient(),base=useId();
 const [tab,setTab]=useState<Tab>('event');
 const [draft,setDraft]=useState<Draft|null>(null);
 const [problem,setProblem]=useState('');
 const [open,setOpen]=useState<string|null>(null);
 const [filter,setFilter]=useState('');
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState<unknown>(null);
 const [notice,setNotice]=useState('');
 const [issued,setIssued]=useState<IssuedSecret|null>(null);
 const list=useQuery({queryKey:['automations'],queryFn:()=>api<AutomationList>('/api/automations?history=1&destinations=1'),refetchInterval:query=>(query.state.data?.approvals?.length||query.state.data?.items.some(item=>item.running))?3_000:10_000});
 const approvals=list.data?.approvals??[];
 useEffect(()=>{const wanted=window.location.hash.slice(1);if(wanted&&approvals.some(card=>card.id===wanted))document.getElementById(wanted)?.scrollIntoView({block:'start'});},[approvals]);
 const timezone=list.data?.timezone??'Asia/Seoul';
 const refresh=()=>client.invalidateQueries({queryKey:['automations']});
 const act=async(work:()=>Promise<unknown>,done:string)=>{
  setBusy(true);setError(null);setNotice('');
  try{await work();setNotice(done);await refresh();return true;}catch(failure){setError(failure);return false;}finally{setBusy(false);}
 };
 const [params,setParams]=useSearchParams(),project:ProjectChoice=params.get('project')||'all';
 const chooseProject=(next:string)=>setParams(before=>{const after=new URLSearchParams(before);if(next==='all')after.delete('project');else after.set('project',next);return after;},{replace:true});
 const every=list.data?.items??[],all=every.filter(item=>inProject(item,project)),projects=projectOptions(every),counts=typeCounts(all);
 // A project opened from its own page that has no automation yet is still named in the filter.
 const unlisted=project!=='all'&&project!=='none'&&!projects.some(item=>item.id===project);
 const origin=list.data?.publicOrigin??window.location.origin;
 const cancelDeferred=(id:string)=>void act(()=>api('/api/automations/'+id+'/deferred',undefined,'DELETE'),'예약된 재시도를 취소했습니다.');
 const editing=every.find(item=>item.id===draft?.id);
 const items=all.filter(item=>item.trigger.type===tab);
 const names=new Map(every.map(item=>[item.id,item.name]));
 const kind:TriggerKind=tab==='cron'?'cron':tab==='webhook'?'webhook':tab==='email'?'email':'event';
 const save=async(event:FormEvent)=>{
  event.preventDefault();
  if(!draft)return;
  const built=bodyOf(draft);
  if('problem' in built){setProblem(built.problem);return;}
  setProblem('');
  const current=draft;
  const ok=await act(async()=>{
   const saved=await (current.id?api<{id:string;name:string;secret?:string;trigger:{hookId?:string}}>('/api/automations/'+current.id,built.body,'PATCH'):api<{id:string;name:string;secret?:string;trigger:{hookId?:string}}>('/api/automations',built.body));
   if(saved.secret&&saved.trigger.hookId)setIssued({secret:saved.secret,hookId:saved.trigger.hookId,url:'',name:saved.name});
  },current.id?'변경을 저장했습니다.':'자동화를 만들었습니다.');
  if(ok)setDraft(null);
 };
 const changeTab=(next:Tab)=>{setTab(next);if(draft&&next!=='history'&&tabOfKind(draft.kind)!==next)setDraft(null);};
 const sidebar=<MacSourceList label="자동화 구분" selected={tab} onSelect={value=>changeTab(value as Tab)} tabs={{id:key=>base+key,panel:()=>base+'panel'}}
  groups={[{id:'tabs',items:tabs.map(item=>({id:item.key,label:item.label,...item.key!=='history'&&list.data?{badge:counts[item.key]}:{}}))}]}/>;
 return <MacWindow title="자동화" subtitle={tabs.find(item=>item.key===tab)?.label} toolbar={tab!=='history'&&<button type="button" onClick={()=>{setDraft(emptyDraft(kind,timezone));setProblem('');setNotice('');}}>{newLabels[tab]}</button>} sidebar={sidebar} sidebarLabel="자동화 사이드바"><div className="automation">
  <p className="automation-intro">훅은 업그레이드·에이전트 실행·시스템 상태 같은 사건이 조건에 맞을 때, 크론은 정해진 시각에, 웹훅은 외부 서비스가 주소로 요청을 보낼 때 에이전트 작업·명령·웹훅을 자동으로 실행합니다. 자동화가 시작한 실행이 만든 사건은 한 번만 다른 훅을 깨웁니다.</p>
  <ErrorNotice error={list.error??error}/>{notice&&<p role="status" className="automation-notice">{notice}</p>}
  {approvals.length>0&&<section className="automation-approvals" aria-label="승인 대기">
   <h2>승인 대기 <small>{approvals.length}</small></h2>
   {approvals.map(card=><AutomationApprovalCard key={card.id} card={card}/>)}
  </section>}
  {(projects.length>0||unlisted)&&<label className="automation-filter-select">프로젝트<select value={project} onChange={event=>chooseProject(event.target.value)}>
   <option value="all">전체 ({every.length})</option><option value="none">프로젝트 없음 ({every.filter(item=>!item.projectId).length})</option>
   {projects.map(item=><option key={item.id} value={item.id}>{item.name} ({item.count})</option>)}{unlisted&&<option value={project}>이 프로젝트 (0)</option>}
  </select></label>}
  <div role="tabpanel" id={base+'panel'} aria-labelledby={base+tab}>
   {issued&&<IssuedSecretNotice issued={issued} origin={origin} onClose={()=>setIssued(null)}/>}
   {draft&&tab!=='history'&&<AutomationEditor destinations={list.data?.destinations} draft={draft} setDraft={setDraft} busy={busy} problem={problem} origin={origin} pending={editing?.deferred} onCancelDeferred={()=>{if(editing)cancelDeferred(editing.id);}} onIssued={setIssued} onCancel={()=>{setDraft(null);setProblem('');}} onSave={event=>void save(event)}/>}
   {tab==='history'?<>
     <label className="automation-filter-select">자동화<select value={filter} onChange={event=>setFilter(event.target.value)}><option value="">전체</option>{all.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
     {filter?<ItemHistory id={filter} limit={100}/>:<HistoryList entries={(list.data?.history??[]).filter(entry=>project==='all'||all.some(item=>item.id===entry.automationId))} names={names} loading={list.isPending}/>}
    </>
   :list.isPending?<p role="status">불러오는 중…</p>
   :items.length?<ul className="automation-list" aria-label={tab==='cron'?'크론 목록':tab==='webhook'?'웹훅 목록':tab==='email'?'메일 트리거 목록':'훅 목록'}>{items.map(item=><Row key={item.id} item={item} busy={busy} pendingApproval={approvals.some(card=>card.automationId===item.id)} open={open===item.id} timezone={timezone} origin={origin}
      onToggle={()=>void act(()=>api('/api/automations/'+item.id,{enabled:!item.enabled},'PATCH'),'"'+item.name+'"을 '+(item.enabled?'껐습니다.':'켰습니다.'))}
      onRun={()=>void act(()=>api('/api/automations/'+item.id+'/run',{}),'"'+item.name+'" 실행을 시작했습니다.')}
      onEdit={()=>{setDraft(draftOf(item,timezone));setProblem('');setNotice('');}}
      onCancelDeferred={()=>cancelDeferred(item.id)}
      onHistory={()=>setOpen(open===item.id?null:item.id)}
      onDelete={()=>{if(window.confirm('"'+item.name+'" 자동화를 삭제할까요? 실행 기록도 함께 지워집니다.'))void act(()=>api('/api/automations/'+item.id,undefined,'DELETE'),'삭제했습니다.');}}/>)}</ul>
   :<div className="empty automation-empty"><p>{emptyLabels[tab]}{countsText(counts,tab)&&' 다른 종류에는 있습니다.'}</p>
     {all.length>0&&<div className="actions">{triggerTypes.filter(type=>counts[type]>0).map(type=><button key={type} type="button" className="secondary" onClick={()=>changeTab(type)}>{triggerTypeLabels[type]} {counts[type]}개 보기</button>)}</div>}
     {!all.length&&every.length>0&&<div className="actions"><button type="button" className="secondary" onClick={()=>chooseProject('all')}>모든 프로젝트의 자동화 {every.length}개 보기</button></div>}
    </div>}
  </div>
 </div></MacWindow>;
}

function Row({item,busy,pendingApproval,open,timezone,origin,onToggle,onRun,onEdit,onHistory,onDelete,onCancelDeferred}:{item:AutomationView;busy:boolean;pendingApproval:boolean;open:boolean;timezone:string;origin:string;onToggle:()=>void;onRun:()=>void;onEdit:()=>void;onHistory:()=>void;onDelete:()=>void;onCancelDeferred:()=>void}){
 const id=useId();
 return <li className="automation-item" data-enabled={item.enabled}>
  <div className="automation-head">
   <h2 id={id}>{item.name}{pendingApproval&&<span className="badge automation-agent">승인 대기</span>}{item.createdBy==='builtin'&&<span className="badge automation-builtin">기본</span>}{item.createdBy==='agent'&&<span className="badge automation-agent">에이전트가 만듦</span>}{item.project&&<span className="badge" title="이 자동화가 속한 프로젝트">{item.project.name}</span>}</h2>
   <label className="automation-switch"><input type="checkbox" role="switch" checked={item.enabled} disabled={busy} aria-labelledby={id} onChange={onToggle}/><span aria-hidden="true">{item.enabled?'켜짐':'꺼짐'}</span></label>
  </div>
  <dl className="automation-facts">
   <div><dt>조건</dt><dd>{triggerText(item.trigger)}</dd></div>
   <div><dt>작업</dt><dd className="automation-action">{actionText(item.action)}</dd></div>
   <div><dt>최근 실행</dt><dd>{item.running?<span className="badge automation-status automation-status-running">실행 중</span>:item.last?<><StatusBadge status={item.last.status} detail={item.last.detail}/> {formatAt(item.last.startedAt,timezone)}</>:'아직 없음'}</dd></div>
   {hookIdOf(item)&&<div><dt>수신 주소</dt><dd className="mono">{hookUrl(origin,hookIdOf(item)!)}</dd></div>}
   {item.email&&<div><dt>메일 확인</dt><dd>{item.email.hasPassword?'비밀번호 설정됨':'비밀번호 없음'} · {item.email.lastCheckAt?formatAt(item.email.lastCheckAt,timezone)+' 확인':'아직 확인 안 함'}{item.email.lastError&&<> · <span className="error">{item.email.lastError}</span></>}</dd></div>}
   {item.trigger.type==='cron'&&<div><dt>다음 실행</dt><dd>{item.enabled?formatAt(item.nextRun,item.trigger.timezone):'꺼져 있음'}</dd></div>}
   {item.deferred&&<div><dt>재시도 예약</dt><dd>{formatAt(item.deferred.at,item.trigger.type==='cron'?item.trigger.timezone:timezone)} · {item.deferred.reason}</dd></div>}
   <div><dt>알림</dt><dd>{notifyText(item.notify)}</dd></div>
   <div><dt>보고</dt><dd>{item.forwardTo?`콘텐츠 전달: ${item.forwardTo}`:reportText(item.reportRoute)}</dd></div>
  </dl>
  <div className="actions automation-actions">
   <button type="button" disabled={busy} onClick={onRun}>지금 실행</button>
   <button type="button" className="secondary" onClick={onEdit}>편집</button>
   <button type="button" className="secondary" aria-expanded={open} onClick={onHistory}>기록</button>
   {item.deferred&&<button type="button" className="secondary" disabled={busy} onClick={onCancelDeferred}>재시도 취소</button>}
   <button type="button" className="danger" disabled={busy} onClick={onDelete}>삭제</button>
  </div>
  {open&&<ItemHistory id={item.id}/>}
 </li>;
}
