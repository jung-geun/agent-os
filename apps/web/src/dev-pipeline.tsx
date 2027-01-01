import {useId,useMemo,useState,type CSSProperties,type FormEvent} from 'react';
import {useMutation,useQuery} from '@tanstack/react-query';
import {pipelineActorLabel,pipelineChoice,pipelineLabels,pipelineResults,pipelineRequestUrl,type PipelineForkPreview,type PipelineForkResult,type PipelineEvent,type PipelineLane,type PipelineView} from '@agent-os/contracts/dev-pipeline';
import {api,ApiError,noAutoRetry} from './api.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './dev-pipeline.css';
import {MacWindow} from './mac-app/index.ts';

type Zoom=1|7;
const emptyFilters={repo:'',pr:'',agent:''};
const tickDay=new Intl.DateTimeFormat('ko',{month:'numeric',day:'numeric'});
const tickHour=new Intl.DateTimeFormat('ko',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const fullTime=new Intl.DateTimeFormat('ko',{dateStyle:'medium',timeStyle:'medium'});
const dateInput=(date:Date)=>[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
const offsetDate=(date:Date,days:number)=>{const next=new Date(date);next.setDate(next.getDate()+days);return next;};
function dates(endDay:string,zoom:Zoom){
 const endDayDate=new Date(endDay+'T00:00:00'),end=offsetDate(endDayDate,1),start=offsetDate(end, -zoom);
 return {start,end,since:start.toISOString(),until:end.toISOString()};
}
const point=(at:string,start:Date,end:Date)=>Math.max(0,Math.min(100,100*(Date.parse(at)-+start)/(+end-+start)));
const axisPos=(pos:number)=>({'--pipeline-position':pos+'%'} as CSSProperties);
const label=(event:PipelineEvent)=>pipelineLabels[event.kind]+(event.result?' · '+pipelineResults[event.result]:'');
const symbol=(event:PipelineEvent)=>({assigned:'배',commit:'커','pr.opened':'열','pr.updated':'갱','pr.reopened':'재','pr.conflict':'!','pr.resolved':'해','pr.review_requested':'요','pr.ready':'준','pr.approved':'승','pr.merged':'병','pr.closed':'닫','pr.ci':'CI',decision:'결'}[event.kind]);
const tone=(event:PipelineEvent)=>event.kind==='pr.conflict'||event.result==='failure'?'attention':event.kind==='pr.approved'||event.kind==='pr.merged'||event.result==='success'?'positive':event.kind==='commit'||event.kind==='assigned'?'local':'remote';
function ConversationLink({sessionId,text='대화 열기'}:{sessionId:string;text?:string}){
 const desktop=useWebDesktop(),href='/task-console?session='+encodeURIComponent(sessionId);
 return <a href={href} onClick={event=>{
  if(desktop&&!event.metaKey&&!event.ctrlKey&&!event.altKey&&!event.shiftKey){event.preventDefault();desktop.openApp('task-console',href);}
 }}>{text}</a>;
}
function ForkPoint({eventId}:{eventId:string}){
 const path='/api/dev-pipeline/events/'+encodeURIComponent(eventId)+'/fork',heading=useId();
 const [preview,setPreview]=useState<PipelineForkPreview|null>(null);
 const check=useMutation({mutationFn:()=>api<PipelineForkPreview>(path),onSuccess:setPreview});
 const fork=useMutation({mutationFn:(token:string)=>api<PipelineForkResult>(path,{confirm:true,token}),onSettled:()=>setPreview(null)});
 if(fork.data)return <div className="dev-pipeline-fork" role="status">
  <strong>새 대화를 만들었습니다.</strong> <ConversationLink sessionId={fork.data.sessionId} text="새 대화 열기"/>
  {fork.data.git&&<p>새 Git 브랜치 <code>{fork.data.git.branch}</code> · 작업트리 <code>{fork.data.git.path}</code></p>}
  {fork.data.gitWarning&&<p>{fork.data.gitWarning}</p>}
 </div>;
 const point=preview?.point;
 return <div className="dev-pipeline-fork">
  {!preview&&<button type="button" className="secondary" disabled={check.isPending||fork.isPending} onClick={()=>{fork.reset();check.mutate();}}>이 지점으로 가기</button>}
  {check.isPending&&<p role="status">분기할 지점을 확인하는 중…</p>}
  {fork.isPending&&<p role="status">새 분기를 만드는 중…</p>}
  {(check.error||fork.error)&&<p role="alert">{(check.error??fork.error)?.message}</p>}
  {preview&&point&&<section aria-labelledby={heading}>
   <h3 id={heading}>이 지점에서 새 대화로 분기</h3>
   {point.ready?<>
    <p>원본은 그대로 두고 이 시각까지의 대화 기록({point.runs}개 실행)을 복사합니다.</p>
    {point.git?<p>새 로컬 Git 브랜치와 작업트리: {point.git.repo} · <code>{point.git.sha}</code>{point.git.source==='last-recorded'?' (이전에 마지막으로 기록된 커밋)':''}</p>:<p>{point.gitReason}</p>}
    <p><strong>복원하지 않는 것</strong></p>
    <ul>{preview.notRestored.map(note=><li key={note}>{note}</li>)}</ul>
    <button type="button" disabled={fork.isPending} onClick={()=>fork.mutate(point.token)}>확인하고 새 분기 만들기</button>{' '}
   </>:<p role="status">이 지점에서 분기할 수 없습니다. {point.reason}</p>}
   <button type="button" className="secondary" disabled={fork.isPending} onClick={()=>setPreview(null)}>{point.ready?'취소':'닫기'}</button>
  </section>}
 </div>;
}
function EventDetails({event,lane}:{event:PipelineEvent;lane:PipelineLane}){
 const choice=pipelineChoice(event);
 const pr=event.repo&&event.request&&event.provider?pipelineRequestUrl(event.repo,event.provider,event.request):null;
 return <li className="dev-pipeline-event-detail">
  <div><strong>{label(event)}</strong> <time dateTime={event.at}>{fullTime.format(new Date(event.at))}</time>{event.clock&&<span className="muted"> · 관측 시각</span>}</div>
  {event.sha&&<p className="muted">커밋 <code>{event.sha.slice(0,12)}</code></p>}
  {(event.actor||choice)&&<p>주체: {pipelineActorLabel(event.actor)}</p>}
  {event.question&&<p>질문: {event.question}</p>}
  {!!event.options?.length&&<p>선택지: {event.options.join(' · ')}</p>}
  {choice&&<p>선택: {choice}</p>}
  <div className="dev-pipeline-links">
   {lane.sessionId&&<ConversationLink sessionId={lane.sessionId}/>}
   {pr&&<a href={pr} target="_blank" rel="noopener noreferrer">{event.provider==='gitlab'?'MR':'PR'} #{event.request} 열기</a>}
  </div>
  <ForkPoint eventId={event.id}/>
 </li>;
}

type Positioned={pos:number;event:PipelineEvent};
function cluster(points:Positioned[],threshold:number){
 const groups:Positioned[][]=[];
 for(const item of points){const last=groups.at(-1);if(last&&item.pos-last[0]!.pos<threshold)last.push(item);else groups.push([item]);}
 return groups;
}
function Axis({start,end,zoom,vertical=false}:{start:Date;end:Date;zoom:Zoom;vertical?:boolean}){
 const ticks=zoom===1?Array.from({length:5},(_,i)=>new Date(+start+i*(+end-+start)/4)):
  Array.from({length:8},(_,i)=>offsetDate(start,i));
 return <div className={'dev-pipeline-axis'+(vertical?' dev-pipeline-axis-vertical':'')} aria-hidden="true">
  {ticks.map((tick,index)=><span key={+tick} className={index===0?'edge-start':index===ticks.length-1?'edge-end':''} style={axisPos(point(tick.toISOString(),start,end))}>{(zoom===1?tickHour:tickDay).format(tick)}</span>)}
 </div>;
}
function Lane({lane,start,end,zoom}:{lane:PipelineLane;start:Date;end:Date;zoom:Zoom}){
 const uid=useId(),[selection,setSelection]=useState<{ids:string[];key:string}|null>(null);
 const points=useMemo(()=>lane.events.map(event=>({event,pos:point(event.at,start,end)})),[lane.events,start,end]);
 const current=selection?lane.events.filter(event=>selection.ids.includes(event.id)):[];
 const pins=(vertical:boolean)=>cluster(points,vertical?10:5.5).map(items=>{
  const first=items[0]!,many=items.length>1,key=(vertical?'vertical:':'horizontal:')+first.event.id,at=fullTime.format(new Date(first.event.at));
  const name=many?`${at}부터 이벤트 ${items.length}개`:`${at} ${label(first.event)}`;
  return <button type="button" className="dev-pipeline-pin" key={key} data-tone={many?'remote':tone(first.event)} style={axisPos(first.pos)} aria-label={name} aria-expanded={selection?.key===key} aria-controls={uid} title={name}
   onClick={()=>setSelection(selection?.key===key?null:{key,ids:items.map(({event})=>event.id)})}>{many?items.length:symbol(first.event)}</button>;
 });
 return <section className="dev-pipeline-lane">
  <header className="dev-pipeline-lane-title"><h2>{lane.title??(lane.requests.length?(lane.requests[0]!.url.includes('/-/')?'MR ':'PR ')+'#'+lane.requests[0]!.number:'대화')}</h2>
   {[lane.agent,lane.model].some(Boolean)&&<p>{[lane.agent,lane.model].filter(Boolean).join(' · ')}</p>}
   {lane.repos.map(repo=><p key={repo}>{repo.replace(/^https?:\/\//,'')}</p>)}
   <div className="dev-pipeline-links">{lane.sessionId&&<ConversationLink sessionId={lane.sessionId}/>}{lane.requests.map(pr=><a key={pr.repo+'/'+pr.number} href={pr.url} target="_blank" rel="noopener noreferrer">{pr.url.includes('/-/')?'MR':'PR'} #{pr.number}</a>)}</div>
  </header>
  <div className="dev-pipeline-track" role="group" aria-label="시간축 이벤트">
   <Axis start={start} end={end} zoom={zoom} vertical/>
   <div className="dev-pipeline-line" aria-hidden="true">{points.map(({event,pos})=><i key={event.id} data-tone={tone(event)} style={axisPos(pos)}/>)}</div>
   <div className="dev-pipeline-pins dev-pipeline-pins-wide">{pins(false)}</div>
   <div className="dev-pipeline-pins dev-pipeline-pins-narrow">{pins(true)}</div>
  </div>
  <div id={uid} className="dev-pipeline-detail" hidden={!current.length}>
   <ul aria-label="선택한 이벤트">{current.map(event=><EventDetails key={event.id} event={event} lane={lane}/>)}</ul>
  </div>
 </section>;
}

export function DevPipelinePage(){
 const today=dateInput(new Date()),[zoom,setZoom]=useState<Zoom>(7),[endDay,setEndDay]=useState(today),[filters,setFilters]=useState(emptyFilters),[draft,setDraft]=useState(emptyFilters);
 const {start,end,since,until}=useMemo(()=>dates(endDay,zoom),[endDay,zoom]);
 const query=useQuery({...noAutoRetry,queryKey:['dev-pipeline',since,until,filters],queryFn:({signal})=>{
  const params=new URLSearchParams({since,until});
  for(const [key,value] of Object.entries(filters))if(value.trim())params.set(key,value.trim());
  return api<PipelineView>('/api/dev-pipeline?'+params,undefined,'GET',signal);
 }});
 const filterSet=Object.values(filters).some(value=>value.trim());
 const submit=(event:FormEvent)=>{event.preventDefault();setFilters(draft);};
 const move=(direction:number)=>{const next=dateInput(offsetDate(new Date(endDay+'T00:00:00'),direction*zoom));if(/^\d{4}-/.test(next)&&next>='1970-01-01'&&next<='9999-12-30')setEndDay(next);};
 const denied=query.error instanceof ApiError&&[401,403].includes(query.error.status);
 return <MacWindow title="개발 타임라인"><div className="dev-pipeline"><p className="dev-pipeline-intro">작업·결정·커밋·PR·CI를 기록된 시각에 표시합니다. 빈 구간은 기록이 없는 시간입니다.</p>
  {!denied&&<>
   <form className="dev-pipeline-controls" aria-label="개발 타임라인 필터" onSubmit={submit}>
    <label>저장소<input type="search" value={draft.repo} maxLength={350} onChange={event=>setDraft({...draft,repo:event.target.value})}/></label>
    <label>PR 번호<input type="text" inputMode="numeric" pattern="[0-9]+" maxLength={15} value={draft.pr} onChange={event=>setDraft({...draft,pr:event.target.value})}/></label>
    <label>에이전트 또는 모델<input type="search" value={draft.agent} maxLength={120} onChange={event=>setDraft({...draft,agent:event.target.value})}/></label>
    <button type="submit">필터 적용</button>
    {filterSet&&<button className="secondary" type="button" onClick={()=>{setDraft(emptyFilters);setFilters(emptyFilters);}}>필터 초기화</button>}
   </form>
   <div className="dev-pipeline-controls" role="group" aria-label="표시 기간">
    <span className="dev-pipeline-zoom" role="group" aria-label="시간축 확대·축소"><button type="button" className="secondary" aria-pressed={zoom===1} onClick={()=>setZoom(1)}>일</button><button type="button" className="secondary" aria-pressed={zoom===7} onClick={()=>setZoom(7)}>주</button></span>
    <label>마지막 날짜<input type="date" min="1970-01-01" max="9999-12-30" value={endDay} onChange={event=>{if(event.target.validity.valid&&/^\d{4}-\d\d-\d\d$/.test(event.target.value))setEndDay(event.target.value);}}/></label>
    <button className="secondary" onClick={()=>move(-1)}>이전</button><button className="secondary" onClick={()=>move(1)}>다음</button><button className="secondary" onClick={()=>void query.refetch()} disabled={query.isFetching}>새로고침</button>
   </div>
  </>}
  {query.isPending&&<p role="status">타임라인을 읽는 중…</p>}
  {query.isError&&<p role="alert">{denied?'개발 타임라인을 볼 권한이 없습니다.':query.error.message}</p>}
  {!query.isError&&query.data&&<div className="dev-pipeline-content" aria-busy={query.isFetching}>
   <p className="dev-pipeline-period"><time dateTime={dateInput(start)}>{tickDay.format(start)}</time>{zoom===7&&<>–<time dateTime={endDay}>{tickDay.format(new Date(endDay+'T00:00:00'))}</time></>} · 현지 시간</p>
   {query.data.truncated&&<p role="status">최신 1,500개만 표시했습니다. 더 자세히 보려면 하루로 좁히세요.</p>}
   {!query.data.lanes.length?<p>{filterSet?'조건에 맞는 이벤트가 없습니다.':'선택한 기간에 관측된 이벤트가 없습니다.'}</p>:<>
    <div className="dev-pipeline-axis-row"><span>작업 / PR</span><Axis start={start} end={end} zoom={zoom}/></div>
    {query.data.lanes.map(lane=><Lane key={lane.id} lane={lane} start={start} end={end} zoom={zoom}/>)}
   </>}
  </div>}
 </div></MacWindow>;
}
