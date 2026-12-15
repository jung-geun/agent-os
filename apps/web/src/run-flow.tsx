import {useEffect,useMemo,useRef,useState,type KeyboardEvent} from 'react';
import {useInfiniteQuery,useQuery} from '@tanstack/react-query';
import {Link} from 'react-router';
import {api} from './api.ts';
import {ErrorNotice,formatTime,isTerminal,readable,StatusBadge,useRunStream,type EventRecord,type TaskDetail} from './agent-ui.tsx';
import {buildRunFlow,laneText,type FlowEdge,type FlowLane,type FlowNode,type FlowState} from './run-flow-model.ts';
import './run-flow.css';

const laneWidth=160,nodeWidth=140,nodeHeight=54,rowHeight=84,topPad=56,sidePad=12,maxNodes=60,bulge=26;
const stateText:Record<FlowState,string>={waiting:'대기',active:'진행 중',done:'완료',failed:'실패',unknown:'미확인'};
const zoomSteps=[0.6,0.8,1,1.25,1.5,2];
const flowPageCap=30;

function clip(value:string,limit:number){return value.length>limit?value.slice(0,limit-1)+'…':value;}
/** 한글·CJK는 글자 폭이 em에 가깝고 라틴은 약 0.56em이다. SVG에는 줄임 기능이 없어 측정해 자른다. */
function textWidth(value:string,size:number){let total=0;for(const char of value)total+=(char.codePointAt(0)??0)>=0x1100?size:size*0.56;return total;}
function fit(value:string,max:number,size:number){if(textWidth(value,size)<=max)return value;let result=value;while(result.length>1&&textWidth(result+'…',size)>max)result=result.slice(0,-1);return result+'…';}
function nodeX(lanes:FlowLane[],lane:FlowLane){return sidePad+lanes.indexOf(lane)*laneWidth+(laneWidth-nodeWidth)/2;}
function edgePath(lanes:FlowLane[],rows:Map<string,number>,nodes:Map<string,FlowNode>,edge:FlowEdge){
 const from=nodes.get(edge.from)!,to=nodes.get(edge.to)!;
 const fromRow=rows.get(edge.from)!,toRow=rows.get(edge.to)!;
 const fx=nodeX(lanes,from.lane),tx=nodeX(lanes,to.lane);
 const fy=topPad+fromRow*rowHeight,ty=topPad+toRow*rowHeight;
 if(from.lane===to.lane&&toRow-fromRow>1){
  // 같은 주체 안에서 중간 단계를 건너뛰는 연결은 오른쪽으로 돌아 지나간다.
  const x1=fx+nodeWidth,y1=fy+nodeHeight/2,y2=ty+nodeHeight/2,out=x1+bulge;
  return {d:`M${x1} ${y1}C${out} ${y1} ${out} ${y2} ${x1} ${y2}`,lx:x1+bulge*0.75,ly:(y1+y2)/2};
 }
 const x1=fx+nodeWidth/2,y1=fy+nodeHeight,x2=tx+nodeWidth/2,y2=ty,mid=(y1+y2)/2;
 return {d:`M${x1} ${y1}C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`,lx:(x1+x2)/2,ly:mid};
}

function RunFlow({task,events,complete}:{task:TaskDetail;events:EventRecord[];complete:boolean}) {
 const flow=useMemo(()=>buildRunFlow({runState:task.state,input:task.input,events,tools:task.tool_calls??[],children:task.children,complete}),[task.state,task.input,events,task.tool_calls,task.children,complete]);
 const [view,setView]=useState<'graph'|'table'>('graph');
 const [zoomIndex,setZoomIndex]=useState(2),[chatOpen,setChatOpen]=useState(true);
 const zoom=zoomSteps[zoomIndex]!;
 const [picked,setPicked]=useState<string|null>(null);
 const scroller=useRef<HTMLDivElement>(null);
 const live=!isTerminal(task.state);
 const hidden=Math.max(0,flow.nodes.length-maxNodes);
 const visible=flow.nodes.slice(hidden);
 const rows=useMemo(()=>new Map(visible.map((node,index)=>[node.id,index])),[visible]);
 const byId=useMemo(()=>new Map(visible.map(node=>[node.id,node])),[visible]);
 const selected=flow.nodes.find(node=>node.id===picked)??null;
 const toolCount=flow.nodes.filter(node=>node.kind==='tool'||node.kind==='helper'||node.kind==='operation').length;
 const width=sidePad*2+flow.lanes.length*laneWidth,height=topPad+visible.length*rowHeight;
 useEffect(()=>{if(live&&view==='graph'&&scroller.current)scroller.current.scrollTop=scroller.current.scrollHeight;},[live,view,visible.length]);
 function choose(id:string){setPicked(previous=>previous===id?null:id);}
 function onKey(event:KeyboardEvent,id:string){if(event.key==='Enter'||event.key===' '){event.preventDefault();choose(id);}}
 const answer=readable(task.result);
 return <div className={'run-flow'+(chatOpen?'':' is-board-only')}>
  <section className="run-flow-chat" aria-label="지시와 진행 단계" tabIndex={0} hidden={!chatOpen}>
   <div className="run-flow-bubble run-flow-user"><span>지시</span><p>{clip(readable(task.input)||'입력 없음',600)}</p></div>
   {flow.nodes.length?<ol className="run-flow-steps">{flow.nodes.map(node=><li key={node.id}><button type="button" className={'run-flow-step run-flow-lane-'+node.lane+(picked===node.id?' is-picked':'')} aria-pressed={picked===node.id} onClick={()=>{choose(node.id);setView('graph');}}>
    <i className={'run-flow-dot run-flow-state-'+node.state} aria-hidden="true"/>
    <span className="run-flow-step-body"><strong>{node.title}</strong><small>{laneText[node.lane].title} · {stateText[node.state]}{node.detail&&<> · {clip(node.detail,80)}</>}</small></span>
   </button></li>)}</ol>:<p className="muted">아직 기록된 실행 단계가 없습니다.</p>}
   {isTerminal(task.state)&&<div className={'run-flow-bubble run-flow-answer'+(task.state==='succeeded'?'':' is-failed')}><span><StatusBadge state={task.state}/></span>{answer?<div className="agent-prose">{clip(answer,1200)}</div>:<p className="muted">{task.state==='succeeded'?'저장된 결과 텍스트가 없습니다.':'성공한 결과가 없습니다. 오류 세부 정보와 로그를 확인하세요.'}</p>}</div>}
   {!isTerminal(task.state)&&<p className="run-flow-live" role="status"><i className="run-flow-dot run-flow-state-active" aria-hidden="true"/>이벤트가 도착하는 대로 아래 흐름이 갱신됩니다.</p>}
  </section>
  <section className="run-flow-board" aria-label="실행 흐름">
   <header className="run-flow-head">
    <div className="run-flow-summary"><StatusBadge state={task.state}/><span>단계 {flow.nodes.length} · 도구·호스트 작업 {toolCount}</span></div>
    <div className="run-flow-tabs" role="group" aria-label="보기 방식">
     <button type="button" aria-pressed={view==='graph'} onClick={()=>setView('graph')}>흐름도</button>
     <button type="button" aria-pressed={view==='table'} onClick={()=>setView('table')}>표</button>
    </div>
    {view==='graph'&&<div className="run-flow-tools" role="group" aria-label="흐름도 보기 조절">
     <button type="button" aria-label="축소" disabled={zoomIndex===0} onClick={()=>setZoomIndex(index=>Math.max(0,index-1))}>−</button>
     <span aria-live="polite">{Math.round(zoom*100)}%</span>
     <button type="button" aria-label="확대" disabled={zoomIndex===zoomSteps.length-1} onClick={()=>setZoomIndex(index=>Math.min(zoomSteps.length-1,index+1))}>+</button>
     <button type="button" onClick={()=>setZoomIndex(2)}>맞춤</button>
    </div>}
    <button type="button" className="run-flow-chat-toggle" aria-pressed={chatOpen} onClick={()=>setChatOpen(open=>!open)}>{chatOpen?'대화 접기':'대화 열기'}</button>
   </header>
   {flow.partial&&<p className="muted run-flow-note" role="status">이벤트를 끝까지 불러오지 못했습니다. 도구 상태는 도구 실행 기록 기준이며 일부 단계가 빠졌을 수 있습니다. 전체 기록은 아래 ‘순서 있는 실행 이벤트’에서 확인하세요.</p>}
   {!flow.nodes.length?<p className="agent-empty">표시할 실행 이벤트가 아직 없습니다. 이 화면은 기록된 이벤트만 그리며 추정 단계를 만들지 않습니다.</p>:view==='graph'?<>
    {hidden>0&&<p className="muted run-flow-note">앞의 {hidden}단계는 접었습니다. 전체는 아래 ‘순서 있는 실행 이벤트’와 표 보기에서 확인합니다.</p>}
    <div className="run-flow-scroll" ref={scroller} tabIndex={0} role="region" aria-label="실행 흐름도 스크롤 영역">
     <svg className="run-flow-svg" viewBox={`0 0 ${width} ${height}`} style={{width:`${zoom*100}%`,minWidth:Math.round(width*0.78*zoom),aspectRatio:`${width} / ${height}`}} role="group" aria-label="실행 주체별 단계 연결">
      {flow.lanes.map((lane,index)=><g key={lane} className={'run-flow-lane run-flow-lane-'+lane}>
       <rect className="run-flow-lane-band" x={sidePad+index*laneWidth+4} y={0} width={laneWidth-8} height={height}/>
       <text className="run-flow-lane-title" x={sidePad+index*laneWidth+laneWidth/2} y={22} textAnchor="middle">{laneText[lane].title}</text>
       <text className="run-flow-lane-role" x={sidePad+index*laneWidth+laneWidth/2} y={40} textAnchor="middle">{laneText[lane].role}</text>
      </g>)}
      {flow.edges.filter(edge=>byId.has(edge.from)&&byId.has(edge.to)).map(edge=>{const geometry=edgePath(flow.lanes,rows,byId,edge);const target=byId.get(edge.to)!;return <g key={edge.from+'>'+edge.to} className={'run-flow-edge run-flow-state-'+target.state}>
       <path d={geometry.d}/>
       {edge.label&&<><rect x={geometry.lx-textWidth(edge.label,10.5)/2-6} y={geometry.ly-9} width={textWidth(edge.label,10.5)+12} height={18} rx={4}/><text x={geometry.lx} y={geometry.ly+4} textAnchor="middle">{edge.label}</text></>}
      </g>;})}
      {visible.map((node,index)=>{const x=nodeX(flow.lanes,node.lane),y=topPad+index*rowHeight;return <g key={node.id} className={'run-flow-node run-flow-lane-'+node.lane+' run-flow-state-'+node.state+(picked===node.id?' is-picked':'')} transform={`translate(${x} ${y})`} role="button" tabIndex={0} aria-pressed={picked===node.id} aria-label={`${laneText[node.lane].title} ${node.title} ${stateText[node.state]}`} onClick={()=>choose(node.id)} onKeyDown={event=>onKey(event,node.id)}>
       <title>{node.title+(node.detail?'\n'+node.detail:'')}</title>
       <rect width={nodeWidth} height={nodeHeight} rx={8}/>
       <circle className="run-flow-node-dot" cx={14} cy={16} r={4.5}/>
       <text className="run-flow-node-title" x={26} y={20}>{fit(node.title,nodeWidth-34,12.5)}</text>
       <text className="run-flow-node-detail" x={12} y={39}>{fit(node.detail||stateText[node.state],nodeWidth-24,11)}</text>
      </g>;})}
     </svg>
    </div>
    <div className="run-flow-selected" role="status">{selected?<>
     <strong>{selected.title}</strong><span className={'run-flow-chip run-flow-lane-'+selected.lane}>{laneText[selected.lane].title}</span><span>{stateText[selected.state]}</span>{selected.at&&<small>{formatTime(selected.at)}</small>}
     {selected.detail&&<p>{selected.detail}</p>}{selected.href&&<Link to={selected.href}>하위 작업 열기</Link>}
    </>:<span className="muted">단계를 선택하면 실행 주체와 기록된 내용을 봅니다.</span>}</div>
   </>:<div className="table-scroll"><table className="run-flow-table table-stack"><thead><tr><th>순서</th><th>실행 주체</th><th>단계</th><th>상태</th><th>내용</th></tr></thead><tbody>{flow.nodes.map((node,index)=><tr key={node.id} className={picked===node.id?'is-picked':undefined}><td className="nowrap" data-label="순서">{index+1}</td><td className="nowrap" data-label="실행 주체"><span className={'run-flow-chip run-flow-lane-'+node.lane}>{laneText[node.lane].title}</span></td><td data-label="단계">{node.href?<Link to={node.href}>{node.title}</Link>:node.title}</td><td className="nowrap" data-label="상태"><i className={'run-flow-dot run-flow-state-'+node.state} aria-hidden="true"/> {stateText[node.state]}</td><td className="run-flow-cell" data-label="내용">{node.detail||'—'}</td></tr>)}</tbody></table></div>}
  </section>
 </div>;
}

/** 저장된 이벤트를 끝까지 읽어 흐름도의 기준으로 쓴다. message.delta는 응답 조각이라 서버에서 제외하고 실시간 tail로만 받는다. */
function useRunFlowEvents(runId:string,finished:boolean) {
 const logs=useInfiniteQuery({queryKey:['run-flow-events',runId],initialPageParam:'0',queryFn:({pageParam})=>api<{items:EventRecord[];nextCursor:string|null}>('/api/runs/'+runId+'/events?after='+pageParam+'&limit=100&excludeType=message.delta'),getNextPageParam:page=>page.nextCursor??undefined,refetchInterval:finished?false:3000});
 const live=useRunStream(runId);
 const {hasNextPage,isFetchingNextPage,fetchNextPage,refetch}=logs;
 const pages=logs.data?.pages.length??0;
 useEffect(()=>{if(hasNextPage&&!isFetchingNextPage&&pages<flowPageCap)void fetchNextPage();},[hasNextPage,isFetchingNextPage,fetchNextPage,pages]);
 useEffect(()=>{if(finished)void refetch();},[finished,refetch]);
 const events=useMemo(()=>Array.from(new Map([...(logs.data?.pages.flatMap(page=>page.items)??[]),...live.events].map(event=>[String(event.seq),event])).values()),[logs.data,live.events]);
 // 실시간 tail은 1,000개에서 잘린다. 잘렸다면 저장된 쪽이 따라잡았는지 알 수 없으므로 완전하다고 말하지 않는다.
 return {events,complete:logs.isSuccess&&!hasNextPage&&!live.truncated};
}

/** 작업 상세용: 이미 불러온 task에 저장 이벤트 전체와 실시간 tail을 붙여 흐름도를 그린다. */
export function RunFlowForRun({task}:{task:TaskDetail}) {
 const {events,complete}=useRunFlowEvents(task.id,isTerminal(task.state));
 return <RunFlow task={task} events={events} complete={complete}/>;
}

/** 대화 화면용: 방금 접수한 run 하나를 직접 불러와 같은 흐름도를 이벤트 도착에 맞춰 갱신한다. */
export function RunFlowLive({runId}:{runId:string}) {
 const task=useQuery({queryKey:['task',runId],queryFn:()=>api<TaskDetail>('/api/runs/'+runId),refetchInterval:query=>query.state.data&&isTerminal(query.state.data.state)?false:3000});
 if(task.error)return <ErrorNotice error={task.error}/>;
 if(!task.data)return <p role="status">실행 흐름 불러오는 중…</p>;
 return <RunFlowForRun task={task.data}/>;
}
