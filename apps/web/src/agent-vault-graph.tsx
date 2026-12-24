import {useEffect,useLayoutEffect,useMemo,useRef,useState,type FormEvent,type KeyboardEvent as ReactKeyboardEvent,type PointerEvent as ReactPointerEvent} from 'react';
import {useQuery} from '@tanstack/react-query';
import type {AgentVaultEdgeType,AgentVaultGraph,AgentVaultGraphArea,AgentVaultGraphNode,AgentVaultHub,AgentVaultHubItem,AgentVaultKind} from '@agent-os/contracts/agent-vault';
import {api} from './api.ts';
import {describeVaultError,NoteView,type VaultSelection} from './agent-vault-browser.tsx';
import {bounds,createSimulation,placeLabels,settle,type LabelBounds,type Simulation} from './agent-vault-force.ts';

const kindLabels:Record<AgentVaultKind,string>={knowledge:'기억',note:'문서',log:'작업 기록',worktree:'워크트리 기록',handoff:'인계'};
const edgeLabels:Record<AgentVaultEdgeType,string>={link:'링크',replaces:'대체(정정)',tag:'같은 태그',similar:'비슷한 내용'};
const edgeTypes:AgentVaultEdgeType[]=['link','replaces','tag','similar'];
const journalKinds:AgentVaultKind[]=['log','worktree','handoff'];
const shortTitle=(title:string,max=22)=>{const chars=[...title];return chars.length>max?chars.slice(0,max-1).join('')+'…':title;};
const selectionOf=(item:{id?:string;ref?:string;space:AgentVaultGraphNode['space'];project:string|null}):VaultSelection=>{const ref=item.id??item.ref??'';return ref.startsWith('memory:')?{ref,space:item.space==='global'?'global':'project',...item.project?{project:item.project}:{}}:{ref};};

/* Colours: one per project (the 11 biggest; the rest share grey), by recency, or by kind. */
const palette=['#2368ad','#c2571a','#1f7a4d','#8e44ad','#b3323d','#0f7f8a','#8a6d00','#c23f7a','#4a5fc1','#5b8c00','#9c5b2e'];
const otherColour='#8796a8';
const kindColours:Record<'knowledge'|'note'|'journal',string>={knowledge:'#2368ad',note:'#1f7a4d',journal:'#8a5a00'};
const recencySteps=[{days:7,label:'7일 안',color:'#c0392b'},{days:30,label:'30일 안',color:'#e07b00'},{days:90,label:'90일 안',color:'#2a9d8f'},{days:365,label:'1년 안',color:'#457b9d'},{days:Infinity,label:'더 오래됨·날짜 없음',color:'#a3adb8'}];
const dayMs=86_400_000;
const ageOf=(date:string|null)=>{if(!date)return Infinity;const time=Date.parse(date.slice(0,10));return Number.isFinite(time)?Math.max(0,(Date.now()-time)/dayMs):Infinity;};
const recencyColour=(date:string|null)=>recencySteps.find(step=>ageOf(date)<=step.days)!.color;
const isoDay=(time:number)=>new Date(time).toISOString().slice(0,10);
const areaKey=(node:{project:string|null;space:string})=>node.project??(node.space==='user'?'@user':'@global');
const areaName=(key:string)=>key==='@global'?'전역 (shared)':key==='@user'?'사용자 문서':key;

type ColourMode='project'|'kind'|'recency';
interface Filters {project:string;shown:{knowledge:boolean;note:boolean;journal:boolean};edges:AgentVaultEdgeType[];minWeight:number;focus:string|null;depth:number;limit:number;days:number}
interface View {k:number;x:number;y:number}

/**
 * The knowledge graph of the vault. It opens on the project map (one circle per project, sized by its entries, lines for links
 * between projects); a click on a project shows its entries, and the path above the canvas leads back. `전체 항목` shows every
 * entry at once. Entries are coloured by project, kind or recency; only hubs and the entries around the pointer are labelled. The
 * pane beside the canvas shows the open entry with its graph neighbours, or the summary (hub) of the project when nothing is open.
 * The same graph is available as a list (목록으로 보기).
 */
export function VaultGraphPanel({onLinks}:{onLinks:(selection:VaultSelection)=>void}){
 const [filters,setFilters]=useState<Filters>({project:'',shown:{knowledge:true,note:true,journal:false},edges:edgeTypes,minWeight:0,focus:null,depth:2,limit:300,days:0});
 const [view,setView]=useState<'map'|'items'>('map');
 const [mode,setMode]=useState<'graph'|'list'>('graph');
 const [colour,setColour]=useState<ColourMode|'auto'>('auto');
 const [opened,setOpened]=useState<VaultSelection|null>(null);
 const [found,setFound]=useState<{id:string|null;text:string}|null>(null);
 const [pendingFind,setPendingFind]=useState<string|null>(null);
 const pane=useRef<HTMLDivElement>(null);
 const wantMap=view==='map'&&!filters.project&&!filters.focus;
 const params=new URLSearchParams();
 if(filters.project)params.set('project',filters.project);
 params.set('kinds',[...filters.shown.knowledge?['knowledge']:[],...filters.shown.note?['note']:[],...filters.shown.journal?journalKinds:[]].join(','));
 if(filters.edges.length<edgeTypes.length)params.set('edges',filters.edges.join(','));
 if(filters.minWeight>0)params.set('minWeight',String(filters.minWeight));
 if(filters.focus){params.set('focus',filters.focus);params.set('depth',String(filters.depth));}
 params.set('limit',String(filters.limit));
 if(filters.days>0)params.set('since',isoDay(Date.now()-filters.days*dayMs));
 if(wantMap)params.set('view','projects');
 const graph=useQuery({queryKey:['agent-vault','graph',params.toString()],retry:false,placeholderData:previous=>previous,
  queryFn:()=>api<AgentVaultGraph>('/api/agent-vault/graph?'+params.toString())});
 const data=graph.data;
 // The map needs at least two areas; a vault with one project goes straight to its entries.
 const overview=wantMap&&data?.overview&&data.overview.areas.length>1?data.overview:null;
 useEffect(()=>{if(wantMap&&data?.overview&&data.overview.areas.length<=1)setView('items');},[wantMap,data]);
 const visibleEdges=useMemo(()=>data&&!overview?data.edges.filter(edge=>filters.edges.includes(edge.type)&&edge.weight>=filters.minWeight):[],[data,overview,filters.edges,filters.minWeight]);
 const areaOrder=useMemo(()=>{
  if(overview)return overview.areas.map(area=>area.id);
  const counts=new Map<string,number>();for(const node of data?.nodes??[])counts.set(areaKey(node),(counts.get(areaKey(node))??0)+1);
  return [...counts].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([key])=>key);
 },[overview,data]);
 const colours=useMemo(()=>new Map(areaOrder.map((key,index)=>[key,palette[index]??otherColour])),[areaOrder]);
 const colourMode:ColourMode=colour!=='auto'?colour:overview||areaOrder.length>1?'project':'kind';
 const set=(patch:Partial<Filters>)=>setFilters(value=>({...value,...patch}));
 const findIn=(text:string,nodes:readonly AgentVaultGraphNode[])=>nodes.find(node=>node.title.toLowerCase()===text||node.id.toLowerCase()===text)??nodes.find(node=>node.title.toLowerCase().includes(text)||node.id.toLowerCase().includes(text));
 const search=(event:FormEvent<HTMLFormElement>)=>{
  event.preventDefault();
  const text=String(new FormData(event.currentTarget).get('find')??'').trim().toLowerCase();
  if(!text||!data){setFound(null);return;}
  if(overview){
   // On the map a project name opens the project; anything else is looked for among all entries.
   const area=overview.areas.find(item=>item.id.toLowerCase()===text)??overview.areas.find(item=>item.label.toLowerCase().includes(text));
   if(area&&area.project){drill(area.project);return;}
   setPendingFind(text);setView('items');return;
  }
  const hit=findIn(text,data.nodes);
  setFound({id:hit?.id??null,text});
 };
 // A search started on the map finishes when the entries have arrived.
 useEffect(()=>{if(pendingFind&&data&&!overview&&!wantMap&&!graph.isFetching){const hit=findIn(pendingFind,data.nodes);setFound({id:hit?.id??null,text:pendingFind});setPendingFind(null);}},[pendingFind,data,overview,wantMap,graph.isFetching]);
 const open=(selection:VaultSelection)=>{
  setOpened(selection);
  // Stacked under the canvas (narrow window): bring the opened entry into view.
  requestAnimationFrame(()=>{const element=pane.current;if(element&&element.getBoundingClientRect().top>window.innerHeight-120)element.scrollIntoView({block:'start',behavior:'smooth'});});
 };
 const drill=(project:string)=>{set({project,focus:null});setView('items');setOpened(null);setFound(null);};
 const toMap=()=>{set({project:'',focus:null});setView('map');setOpened(null);setFound(null);};
 const shownCount=overview?overview.areas.length:data?.nodes.length??0;
 const notices=data?.warnings??[];
 return <section aria-labelledby="vault-graph-heading">
  <h2 id="vault-graph-heading">그래프</h2>
  <p className="muted vault-graph-intro">프로젝트 지도에서 시작해 프로젝트를 누르면 그 안의 기억과 문서가 보입니다. 링크·대체는 본문에 적힌 연결이고, 같은 태그·비슷한 내용은 AgentOS가 계산한 연결입니다(본문은 바뀌지 않습니다).</p>
  <nav aria-label="그래프 위치" className="vault-graph-crumbs"><ol>
   <li><button type="button" className="vault-wikilink" aria-current={wantMap?'page':undefined} onClick={toMap}>프로젝트 지도</button></li>
   {filters.project?<li><button type="button" className="vault-wikilink" aria-current={!filters.focus?'page':undefined} onClick={()=>set({focus:null})}>{filters.project}</button></li>
    :!wantMap&&<li><button type="button" className="vault-wikilink" aria-current={!filters.focus?'page':undefined} onClick={()=>set({focus:null})}>전체 항목</button></li>}
   {filters.focus&&<li aria-current="page"><span>초점 {shortTitle(data?.nodes.find(node=>node.id===filters.focus)?.title??filters.focus,30)}</span></li>}
  </ol>{wantMap&&<button type="button" className="secondary" onClick={()=>{setView('items');setOpened(null);}}>전체 항목 그래프</button>}</nav>
  <form className="toolbar vault-filters vault-graph-filters" onSubmit={search}>
   <label>프로젝트<select value={filters.project} onChange={event=>{const project=event.target.value;if(project)drill(project);else toMap();}}>
    <option value="">전체</option>
    {(data?.projects??[]).map(project=><option key={project} value={project}>{project}</option>)}
   </select></label>
   <label>기간<select value={filters.days} onChange={event=>set({days:Number(event.target.value)})}><option value={0}>전체</option><option value={7}>최근 7일</option><option value={30}>최근 30일</option><option value={90}>최근 90일</option><option value={365}>최근 1년</option></select></label>
   <label>색<select value={colour} onChange={event=>setColour(event.target.value as ColourMode|'auto')}><option value="auto">자동</option><option value="project">프로젝트별</option><option value="kind">종류별</option><option value="recency">최근 수정</option></select></label>
   <label className="vault-filter-wide">찾아서 초점 맞추기<input name="find" type="search" maxLength={200} placeholder="제목, memory:번호 또는 프로젝트"/></label>
   <button type="submit" className="secondary">찾기</button>
   <fieldset className="vault-graph-checks"><legend>표시할 항목</legend>
    {(['knowledge','note','journal'] as const).map(key=>{const checked=filters.shown[key],last=checked&&Object.values(filters.shown).filter(Boolean).length===1;
     return <label key={key} className="vault-check"><input type="checkbox" checked={checked} disabled={last} onChange={event=>set({shown:{...filters.shown,[key]:event.target.checked},focus:null})}/>{key==='journal'?'작업 기록':kindLabels[key]}</label>;})}
   </fieldset>
   <details className="vault-graph-more">
    <summary>세부 필터</summary>
    <div className="vault-graph-more-body">
     <fieldset className="vault-graph-checks"><legend>연결 종류</legend>
      {edgeTypes.map(type=><label key={type} className="vault-check"><input type="checkbox" checked={filters.edges.includes(type)} onChange={event=>set({edges:event.target.checked?[...filters.edges,type]:filters.edges.filter(item=>item!==type)})}/>{edgeLabels[type]}</label>)}
     </fieldset>
     <label>최소 가중치 <output>{filters.minWeight.toFixed(2)}</output><input type="range" min={0} max={1} step={0.05} value={filters.minWeight} onChange={event=>set({minWeight:Number(event.target.value)})}/></label>
     <label>노드 수 상한<select value={filters.limit} onChange={event=>set({limit:Number(event.target.value)})}><option value={100}>100개</option><option value={300}>300개</option><option value={500}>500개 (최대)</option></select></label>
    </div>
   </details>
  </form>
  {found&&(found.id?<p role="status" className="vault-graph-found">‘{data?.nodes.find(node=>node.id===found.id)?.title}’을(를) 찾았습니다.{' '}
   <button type="button" className="secondary" onClick={()=>{set({focus:found.id});setFound(null);}}>이 항목 중심으로 보기</button>{' '}
   <button type="button" className="secondary" onClick={()=>{const node=data?.nodes.find(item=>item.id===found.id);if(node)open(selectionOf(node));}}>열기</button></p>
   :<p role="status" className="vault-graph-found">지금 그래프에 ‘{found.text}’에 맞는 항목이 없습니다. 프로젝트나 표시할 항목을 바꿔 보세요.</p>)}
  {filters.focus&&<p className="vault-graph-focus" role="status">초점: <code>{filters.focus}</code> · 연결 단계
   <select aria-label="연결 단계" value={filters.depth} onChange={event=>set({depth:Number(event.target.value)})}><option value={1}>1단계</option><option value={2}>2단계</option><option value={3}>3단계</option></select>
   <button type="button" className="secondary" onClick={()=>set({focus:null})}>초점 해제</button></p>}
  {graph.error&&<p role="alert" className="error">{describeVaultError(graph.error)}</p>}
  {graph.isPending&&<p role="status" className="muted">그래프를 만드는 중… 처음에는 vault 전체를 읽어 시간이 걸릴 수 있습니다.</p>}
  {data&&<>
   <div className="vault-graph-summary">
    <p role="status" className="vault-graph-counts">{overview
     ?<>프로젝트 {overview.areas.length}개 · 항목 {data.totals.matched}개 · 프로젝트 사이 연결 {overview.links.length}개</>
     :<>표시 {data.nodes.length}/{data.totals.matched} · 연결 {visibleEdges.length}개</>}
     <span className="muted"> (vault 전체 항목 {data.totals.nodes}개 · 연결 {data.totals.edges}개)</span>
     {data.truncated&&!overview&&<span className="muted"> · 프로젝트·기간으로 좁히세요</span>}</p>
    <div className="vault-graph-summary-actions">
     {notices.length>0&&<details className="vault-graph-notices"><summary>알림 {notices.length}개</summary><ul>{notices.map(warning=><li key={warning}>{warning}</li>)}</ul></details>}
     <button type="button" className="secondary" aria-pressed={mode==='list'} onClick={()=>setMode(mode==='graph'?'list':'graph')}>{mode==='graph'?'목록으로 보기':'그래프로 보기'}</button>
    </div>
   </div>
   <GraphLegend mode={colourMode} map={!!overview} areas={areaOrder} colours={colours}/>
   <div className="vault-browse vault-graph-browse">
    <div className="vault-browse-list">
     {overview?(mode==='graph'?<AreaCanvas overview={overview} colourMode={colourMode} colours={colours} onOpen={drill}/>:<AreaList areas={overview.areas} onOpen={drill}/>)
      :!data.nodes.length?<p className="empty">조건에 맞는 항목이 없습니다.{filters.days>0?' 기간을 넓혀 보세요.':''}</p>
      :mode==='graph'?<ItemCanvas graph={data} edges={visibleEdges} colourMode={colourMode} colours={colours} highlight={found?.id??filters.focus} opened={opened?.ref??null} onOpen={node=>open(selectionOf(node))}/>
      :<GraphList graph={data} edges={visibleEdges} onOpen={node=>open(selectionOf(node))} onFocus={id=>set({focus:id})}/>}
    </div>
    <div className="vault-browse-note" ref={pane}>
     {opened?<>
      <NoteView key={opened.ref} selection={opened} select={open} onLinks={onLinks}/>
      {!overview&&<GraphNeighbours graph={data} edges={visibleEdges} id={opened.ref} onOpen={node=>open(selectionOf(node))} onFocus={id=>set({focus:id})}/>}
      <button type="button" className="secondary vault-graph-close" onClick={()=>setOpened(null)}>{filters.project?filters.project+' 요약으로':'요약으로'}</button>
     </>:<HubView project={filters.project||null} onOpen={item=>open(selectionOf(item))} onProject={drill}/>}
    </div>
   </div>
  </>}
 </section>;
}

function GraphLegend({mode,map,areas,colours}:{mode:ColourMode;map:boolean;areas:readonly string[];colours:Map<string,string>}){
 const swatch=(color:string)=><svg width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="6" fill={color}/></svg>;
 return <div className="vault-graph-legend" aria-label="범례">
  {!map&&<ul>
   <li><svg width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6" className="vault-node-legend"/></svg>기억</li>
   <li><svg width="16" height="16" aria-hidden="true"><rect x="2" y="2" width="12" height="12" rx="2" className="vault-node-legend"/></svg>문서</li>
   <li><svg width="16" height="16" aria-hidden="true"><polygon points="8,1 15,8 8,15 1,8" className="vault-node-legend"/></svg>작업 기록</li>
   <li><svg width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="5" className="vault-node-legend vault-node-hollow"/></svg>대체된 기록</li>
  </ul>}
  <ul>
   {mode==='recency'?recencySteps.map(step=><li key={step.label}>{swatch(step.color)}{step.label}</li>)
    :mode==='kind'?(['knowledge','note','journal'] as const).map(key=><li key={key}>{swatch(kindColours[key])}{key==='journal'?'작업 기록':kindLabels[key]}</li>)
    :<>{areas.slice(0,palette.length).map(area=><li key={area}>{swatch(colours.get(area)??otherColour)}<span className="vault-legend-name">{areaName(area)}</span></li>)}{areas.length>palette.length&&<li>{swatch(otherColour)}그 밖의 {areas.length-palette.length}개</li>}</>}
  </ul>
  {!map&&<ul>
   {edgeTypes.map(type=><li key={type}><svg width="28" height="10" aria-hidden="true"><line x1="1" y1="5" x2="27" y2="5" className={'vault-edge vault-edge-'+type}/></svg>{edgeLabels[type]}</li>)}
  </ul>}
 </div>;
}

// ---------------------------------------------------------------- canvas

interface CanvasNode {id:string;label:string;shape:'circle'|'square'|'diamond';size:number;minR:number;maxR:number;fill:string;hollow:boolean;cluster:string;degree:number;priority:number;tooltip:string}
interface CanvasEdge {key:string;source:string;target:string;className:string;weight:number;tooltip:string;arrow:boolean;opacity:number;width:number}

function ItemCanvas({graph,edges,colourMode,colours,highlight,opened,onOpen}:{graph:AgentVaultGraph;edges:AgentVaultGraph['edges'];colourMode:ColourMode;colours:Map<string,string>;highlight:string|null;opened:string|null;onOpen:(node:AgentVaultGraphNode)=>void}){
 const nodes=useMemo(()=>graph.nodes.map((node):CanvasNode=>{
  const weight=node.degree+(node.incoming??0)*2;
  const fill=colourMode==='recency'?recencyColour(node.date):colourMode==='kind'?kindColours[node.kind==='knowledge'||node.kind==='note'?node.kind:'journal']:colours.get(areaKey(node))??otherColour;
  return {id:node.id,label:shortTitle(node.title),shape:node.kind==='note'?'square':node.kind==='knowledge'?'circle':'diamond',size:Math.min(13,5+Math.sqrt(weight)*1.6),minR:4.5,maxR:16,fill,
   hollow:node.status==='superseded',cluster:areaKey(node),degree:node.degree,priority:weight,
   tooltip:node.title+' · '+kindLabels[node.kind]+(node.project?' · '+node.project:'')+(node.date?' · '+node.date:'')+' · 연결 '+node.degree+'개'+(node.incoming?' · 받은 링크 '+node.incoming+'개':'')+(node.status==='superseded'?' · 대체됨':'')};
 }),[graph.nodes,colourMode,colours]);
 const lines=useMemo(()=>edges.map((edge):CanvasEdge=>{
  const explicit=edge.type==='link'||edge.type==='replaces';
  return {key:edge.source+'\n'+edge.target+'\n'+edge.type,source:edge.source,target:edge.target,className:'vault-edge vault-edge-'+edge.type,weight:edge.weight,arrow:edge.type==='replaces',
   tooltip:edgeLabels[edge.type]+(edge.label?' · '+edge.label:'')+' · 가중치 '+edge.weight,opacity:explicit?0.75:0.2+edge.weight*0.35,width:explicit?1.4:0.6+edge.weight*1.2};
 }),[edges]);
 const byId=useMemo(()=>new Map(graph.nodes.map(node=>[node.id,node])),[graph.nodes]);
 return <GraphCanvas nodes={nodes} edges={lines} highlight={highlight} opened={opened} sized={false} labelDensity={16000}
  ariaLabel={'지식 그래프: 항목 '+graph.nodes.length+'개, 연결 '+edges.length+'개. 키보드로는 ‘목록으로 보기’를 쓰세요.'} onOpen={id=>{const node=byId.get(id);if(node)onOpen(node);}}/>;
}

function AreaCanvas({overview,colourMode,colours,onOpen}:{overview:NonNullable<AgentVaultGraph['overview']>;colourMode:ColourMode;colours:Map<string,string>;onOpen:(project:string)=>void}){
 const nodes=useMemo(()=>overview.areas.map((area):CanvasNode=>({id:area.id,label:shortTitle(area.label,26),shape:'circle',size:8+Math.sqrt(area.total)*2.2,minR:7,maxR:64,
  fill:colourMode==='recency'?recencyColour(area.lastDate):colourMode==='kind'?kindColours[area.counts.knowledge>=area.counts.note?'knowledge':'note']:colours.get(area.id)??otherColour,hollow:false,cluster:'map',
  degree:overview.links.filter(link=>link.source===area.id||link.target===area.id).length,priority:area.total,
  tooltip:area.label+' · 기억 '+area.counts.knowledge+' · 문서 '+area.counts.note+' · 작업 기록 '+area.counts.journal+(area.lastDate?' · 마지막 '+area.lastDate:'')+(area.tags.length?' · '+area.tags.join(', '):'')+(area.project?' · 눌러서 열기':'')})),[overview,colourMode,colours]);
 const lines=useMemo(()=>overview.links.map((link):CanvasEdge=>({key:link.source+'\n'+link.target,source:link.source,target:link.target,className:'vault-edge vault-edge-area',weight:link.weight,arrow:false,
  tooltip:areaName(link.source)+' ↔ '+areaName(link.target)+' · 링크 '+link.explicit+'개 · 계산된 연결 '+link.derived+'개',opacity:0.18+link.weight*0.5,width:0.8+link.weight*5})),[overview]);
 const projectOf=useMemo(()=>new Map(overview.areas.map(area=>[area.id,area.project])),[overview]);
 return <GraphCanvas nodes={nodes} edges={lines} highlight={null} opened={null} sized labelDensity={9000}
  ariaLabel={'프로젝트 지도: 프로젝트 '+overview.areas.length+'개, 프로젝트 사이 연결 '+overview.links.length+'개. 키보드로는 ‘목록으로 보기’를 쓰세요.'}
  onOpen={id=>{const project=projectOf.get(id);if(project)onOpen(project);}}/>;
}

/**
 * The drawing: positions come from the force layout (world units), everything is drawn in screen pixels, so labels stay 12 px and
 * small nodes stay clickable at any zoom. Drag to move a node or the canvas, wheel, buttons or keys (+ − 0, arrows) to zoom and pan,
 * hover to see a node's neighbours, click to open it.
 */
function GraphCanvas({nodes,edges,highlight,opened,onOpen,sized,labelDensity,ariaLabel}:{nodes:CanvasNode[];edges:CanvasEdge[];highlight:string|null;opened:string|null;onOpen:(id:string)=>void;sized:boolean;labelDensity:number;ariaLabel:string}){
 const holder=useRef<HTMLDivElement>(null),svg=useRef<SVGSVGElement>(null);
 const labelProbe=useRef<SVGTextElement>(null);
 const [labelBounds,setLabelBounds]=useState<ReadonlyMap<string,LabelBounds>>(()=>new Map());
 useLayoutEffect(()=>{
  const probe=labelProbe.current;if(!probe)return;
  let active=true;
  const measure=()=>{
   if(!active)return;
   const measured=new Map<string,LabelBounds>();
   for(const {label} of nodes){
    if(measured.has(label))continue;
    probe.textContent=label;
    const {x,y,width,height}=probe.getBBox();
    measured.set(label,{x,y,width,height});
   }
   probe.textContent='';setLabelBounds(measured);
  };
  measure();
  void document.fonts.ready.then(measure);
  document.fonts.addEventListener('loadingdone',measure);
  return ()=>{active=false;document.fonts.removeEventListener('loadingdone',measure);};
 },[nodes,sized]);
 const [size,setSize]=useState({width:640,height:420});
 const [view,setView]=useState<View>({k:1,x:0,y:0});
 const [hover,setHover]=useState<string|null>(null);
 const [,setFrame]=useState(0);
 const simulation=useRef<Simulation|null>(null),positions=useRef(new Map<string,{x:number;y:number}>());
 const touched=useRef(false),frame=useRef<number|null>(null);
 const drag=useRef<{kind:'node';index:number;startX:number;startY:number;moved:boolean;pointer:number}|{kind:'pan';startX:number;startY:number;view:View;pointer:number}|null>(null);
 const byId=useMemo(()=>new Map(nodes.map((node,index)=>[node.id,index])),[nodes]);
 const neighbours=useMemo(()=>{const map=new Map<string,Set<string>>();for(const edge of edges){for(const [a,b] of [[edge.source,edge.target],[edge.target,edge.source]] as const){let set=map.get(a);if(!set)map.set(a,set=new Set());set.add(b);}}return map;},[edges]);

 // The canvas follows the width of its column; its height follows the width within bounds.
 useEffect(()=>{
  const element=holder.current;if(!element)return;
  const measure=()=>{const width=Math.max(260,Math.round(element.clientWidth));setSize(value=>value.width===width?value:{width,height:Math.round(Math.min(640,Math.max(320,width*0.7)))});};
  measure();const observer=new ResizeObserver(measure);observer.observe(element);return ()=>observer.disconnect();
 },[]);

 const fit=()=>{
  const sim=simulation.current;if(!sim?.nodes.length)return;
  const box=bounds(sim.nodes),pad=sized?24:36,width=box.maxX-box.minX||1,height=box.maxY-box.minY||1;
  const k=Math.max(0.15,Math.min(2.2,Math.min((size.width-pad*2)/width,(size.height-pad*2)/height)));
  setView({k,x:size.width/2-(box.minX+width/2)*k,y:size.height/2-(box.minY+height/2)*k});
 };
 const run=()=>{
  if(frame.current!==null)return;
  const step=()=>{
   const sim=simulation.current;if(!sim){frame.current=null;return;}
   let moving=false;for(let index=0;index<4;index++)moving=sim.tick()||moving;
   for(const node of sim.nodes)positions.current.set(node.id,{x:node.x,y:node.y});
   setFrame(value=>value+1);
   if(moving)frame.current=requestAnimationFrame(step);
   else{frame.current=null;if(!touched.current)fit();}
  };
  frame.current=requestAnimationFrame(step);
 };
 useEffect(()=>{
  simulation.current=createSimulation(nodes.map(node=>({id:node.id,cluster:node.cluster,degree:node.degree,size:sized?node.size:0})),edges,{width:size.width,height:size.height,previous:positions.current,clusterPull:sized?0.004:0.02});
  touched.current=false;
  if(frame.current!==null){cancelAnimationFrame(frame.current);frame.current=null;}
  // Lay the graph out before the first paint (within a time budget), so it does not start as a cloud and the view fits at once.
  const settled=settle(simulation.current);
  for(const node of simulation.current.nodes)positions.current.set(node.id,{x:node.x,y:node.y});
  fit();if(!settled)run();
  return ()=>{if(frame.current!==null){cancelAnimationFrame(frame.current);frame.current=null;}};
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[nodes,edges,size.width,size.height,sized]);

 // Centre on a node found by search or the focus.
 useEffect(()=>{
  if(!highlight)return;const node=simulation.current?.nodes.find(item=>item.id===highlight);if(!node)return;
  touched.current=true;setView(value=>{const k=Math.max(value.k,1.2);return {k,x:size.width/2-node.x*k,y:size.height/2-node.y*k};});
 },[highlight,size.width,size.height]);

 // Wheel zoom around the pointer (a native listener: React's wheel handler cannot prevent the page from scrolling).
 useEffect(()=>{
  const element=svg.current;if(!element)return;
  const wheel=(event:WheelEvent)=>{
   event.preventDefault();touched.current=true;
   const rect=element.getBoundingClientRect(),px=event.clientX-rect.left,py=event.clientY-rect.top;
   setView(value=>{const k=Math.max(0.15,Math.min(5,value.k*Math.exp(-event.deltaY*0.0015)));return {k,x:px-(px-value.x)*k/value.k,y:py-(py-value.y)*k/value.k};});
  };
  element.addEventListener('wheel',wheel,{passive:false});return ()=>element.removeEventListener('wheel',wheel);
 },[]);

 const zoom=(factor:number)=>{touched.current=true;setView(value=>{const k=Math.max(0.15,Math.min(5,value.k*factor)),cx=size.width/2,cy=size.height/2;return {k,x:cx-(cx-value.x)*k/value.k,y:cy-(cy-value.y)*k/value.k};});};
 const pan=(dx:number,dy:number)=>{touched.current=true;setView(value=>({...value,x:value.x+dx,y:value.y+dy}));};
 const keys=(event:ReactKeyboardEvent<SVGSVGElement>)=>{
  const moves:Record<string,[number,number]>={ArrowLeft:[60,0],ArrowRight:[-60,0],ArrowUp:[0,60],ArrowDown:[0,-60]};
  if(moves[event.key]){event.preventDefault();pan(...moves[event.key]!);}
  else if(event.key==='+'||event.key==='='){event.preventDefault();zoom(1.25);}
  else if(event.key==='-'||event.key==='_'){event.preventDefault();zoom(0.8);}
  else if(event.key==='0'){event.preventDefault();touched.current=false;fit();}
  else if(event.key==='Enter'&&hover){event.preventDefault();onOpen(hover);}
 };
 const local=(event:{clientX:number;clientY:number})=>{const rect=svg.current!.getBoundingClientRect();return {x:(event.clientX-rect.left-view.x)/view.k,y:(event.clientY-rect.top-view.y)/view.k};};
 const nodeDown=(index:number)=>(event:ReactPointerEvent<SVGGElement>)=>{
  if(event.button!==0)return;event.stopPropagation();
  svg.current?.setPointerCapture(event.pointerId);
  drag.current={kind:'node',index,startX:event.clientX,startY:event.clientY,moved:false,pointer:event.pointerId};
 };
 const backgroundDown=(event:ReactPointerEvent<SVGSVGElement>)=>{
  if(event.button!==0||drag.current)return;
  svg.current?.setPointerCapture(event.pointerId);
  drag.current={kind:'pan',startX:event.clientX,startY:event.clientY,view,pointer:event.pointerId};
 };
 const move=(event:ReactPointerEvent<SVGSVGElement>)=>{
  const current=drag.current;if(!current||current.pointer!==event.pointerId)return;
  if(current.kind==='pan'){touched.current=true;setView({...current.view,x:current.view.x+event.clientX-current.startX,y:current.view.y+event.clientY-current.startY});return;}
  if(!current.moved&&Math.hypot(event.clientX-current.startX,event.clientY-current.startY)<5)return;
  current.moved=true;touched.current=true;
  const sim=simulation.current;if(!sim)return;
  const node=sim.nodes[current.index]!,point=local(event);
  node.fixed=true;node.x=point.x;node.y=point.y;positions.current.set(node.id,point);
  sim.reheat(0.2);run();setFrame(value=>value+1);
 };
 const up=(event:ReactPointerEvent<SVGSVGElement>)=>{
  const current=drag.current;if(!current||current.pointer!==event.pointerId)return;
  drag.current=null;
  if(svg.current?.hasPointerCapture(event.pointerId))svg.current.releasePointerCapture(event.pointerId);
  if(current.kind==='node'){
   const node=simulation.current?.nodes[current.index];
   if(node)node.fixed=false;
   if(!current.moved){const data=nodes[current.index];if(data)onOpen(data.id);}
  }
 };

 const active=hover??opened??null,near=active?neighbours.get(active):undefined;
 const screen=(id:string)=>{const point=positions.current.get(id)??{x:size.width/2,y:size.height/2};return {x:point.x*view.k+view.x,y:point.y*view.k+view.y};};
 const radiusOf=(node:CanvasNode)=>Math.max(node.minR,Math.min(node.maxR,node.size*(sized?view.k:Math.max(0.75,Math.min(1.4,view.k)))));
 const lit=(id:string)=>!active||id===active||near?.has(id)===true;
 // Labels: the pointer, the open and the found entry and their neighbours first, then the biggest hubs, as many as fit.
 const labels=(()=>{
  const forced=[...new Set([hover,opened,highlight,...(hover&&near&&near.size<=14?near:[])].filter((id):id is string=>!!id))];
  const order=new Map(forced.map((id,index)=>[id,index])),rank=(id:string)=>order.get(id)??Infinity;
  const ranked=[...nodes].sort((a,b)=>rank(a.id)-rank(b.id)||b.priority-a.priority||a.id.localeCompare(b.id));
  return placeLabels(ranked.flatMap(node=>{const bounds=labelBounds.get(node.label);if(!bounds)return [];const point=screen(node.id);return [{id:node.id,x:point.x,y:point.y,r:radiusOf(node),bounds,forced:order.has(node.id)}];}),
   {width:size.width,height:size.height,budget:Math.max(8,Math.round(size.width*size.height/labelDensity*Math.min(2,Math.max(0.9,view.k))))});
 })();
 return <div className="vault-graph" ref={holder}>
  <svg ref={svg} width={size.width} height={size.height} className="vault-graph-svg" role="img" tabIndex={0} aria-label={ariaLabel+' 방향키로 이동, + −로 확대·축소, 0으로 맞춤.'}
   onPointerDown={backgroundDown} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={keys}>
   <text ref={labelProbe} y={4} visibility="hidden" aria-hidden="true" className={'vault-graph-label-probe'+(sized?' vault-graph-label-area':'')}/>
   <defs><marker id="vault-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" className="vault-arrow-head"/></marker></defs>
   <rect width={size.width} height={size.height} className="vault-graph-bg"/>
   <g className="vault-graph-edges">{edges.map(edge=>{
    const a=screen(edge.source),b=screen(edge.target),on=!active||edge.source===active||edge.target===active;
    const index=byId.get(edge.target),r=index!==undefined?radiusOf(nodes[index]!)+2:6,dx=b.x-a.x,dy=b.y-a.y,length=Math.hypot(dx,dy)||1;
    const end=edge.arrow?{x:b.x-dx/length*r,y:b.y-dy/length*r}:b;
    return <line key={edge.key} x1={a.x} y1={a.y} x2={end.x} y2={end.y} className={edge.className+(on?'':' vault-dim')} style={{strokeOpacity:on&&active?Math.min(1,edge.opacity+0.35):edge.opacity}}
     strokeWidth={edge.width} markerEnd={edge.arrow?'url(#vault-arrow)':undefined}><title>{edge.tooltip}</title></line>;
   })}</g>
   <g className="vault-graph-nodes">{nodes.map((node,index)=>{
    const point=screen(node.id),r=radiusOf(node);
    return <g key={node.id} transform={`translate(${point.x},${point.y})`} className={'vault-graph-node'+(lit(node.id)?'':' vault-dim')+(node.id===opened?' vault-opened':'')+(node.id===highlight?' vault-highlight':'')}
     data-ref={node.id} onPointerDown={nodeDown(index)} onPointerEnter={()=>setHover(node.id)} onPointerLeave={()=>setHover(value=>value===node.id?null:value)}>
     <title>{node.tooltip}</title>
     <circle r={Math.max(r+4,10)} className="vault-node-hit"/>
     <NodeShape node={node} r={r}/>
     {labels.has(node.id)&&<text x={r+4} y={4} className={'vault-graph-label'+(sized?' vault-graph-label-area':'')}>{node.label}</text>}
    </g>;
   })}</g>
  </svg>
  <div className="vault-graph-zoom" role="group" aria-label="확대·축소">
   <button type="button" className="secondary" aria-label="확대" onClick={()=>zoom(1.25)}>+</button>
   <button type="button" className="secondary" aria-label="축소" onClick={()=>zoom(0.8)}>−</button>
   <button type="button" className="secondary" onClick={()=>{touched.current=false;fit();}}>맞춤</button>
  </div>
 </div>;
}

/** The node shape of a kind: circle (memory, project), square (document), diamond (journal); hollow when replaced. */
function NodeShape({node,r}:{node:CanvasNode;r:number}){
 const className='vault-node-shape'+(node.hollow?' vault-node-hollow':''),style=node.hollow?{stroke:node.fill}:{fill:node.fill};
 if(node.shape==='square')return <rect x={-r} y={-r} width={r*2} height={r*2} rx={2} className={className} style={style}/>;
 if(node.shape==='circle')return <circle r={r} className={className} style={style}/>;
 return <polygon points={`0,${-r-1} ${r+1},0 0,${r+1} ${-r-1},0`} className={className} style={style}/>;
}

// ---------------------------------------------------------------- lists and the side pane

/** The accessible form of the project map: every area with its sizes, as buttons. */
function AreaList({areas,onOpen}:{areas:readonly AgentVaultGraphArea[];onOpen:(project:string)=>void}){
 return <ul className="vault-list vault-graph-list" aria-label="프로젝트 목록">{areas.map(area=><li key={area.id} className="vault-graph-item">
  <div className="vault-graph-item-head">
   {area.project?<button type="button" className="vault-wikilink" onClick={()=>onOpen(area.project!)}>{area.label}</button>:<strong>{area.label}</strong>}
   <span className="vault-card-meta">기억 {area.counts.knowledge} · 문서 {area.counts.note} · 작업 기록 {area.counts.journal}{area.lastDate?' · 마지막 '+area.lastDate:''}</span>
  </div>
  {(area.tags.length>0||area.hubs.length>0)&&<p className="vault-graph-area-facts">{area.tags.length>0&&<span className="muted">태그 {area.tags.join(', ')}</span>}{area.hubs.length>0&&<span> · 허브 {area.hubs.map(hub=>shortTitle(hub.title,30)).join(' · ')}</span>}</p>}
 </li>)}</ul>;
}

/** The accessible form of the graph: every node with its connections, as buttons. */
function GraphList({graph,edges,onOpen,onFocus}:{graph:AgentVaultGraph;edges:AgentVaultGraph['edges'];onOpen:(node:AgentVaultGraphNode)=>void;onFocus:(id:string)=>void}){
 const byId=new Map(graph.nodes.map(node=>[node.id,node]));
 const links=new Map<string,{id:string;type:AgentVaultEdgeType;weight:number}[]>();
 for(const edge of edges)for(const [a,b] of [[edge.source,edge.target],[edge.target,edge.source]] as const){let list=links.get(a);if(!list)links.set(a,list=[]);list.push({id:b,type:edge.type,weight:edge.weight});}
 const nodes=[...graph.nodes].sort((a,b)=>(links.get(b.id)?.length??0)-(links.get(a.id)?.length??0)||a.title.localeCompare(b.title));
 return <ul className="vault-list vault-graph-list" aria-label="그래프 항목 목록">{nodes.map(node=>{
  const own=(links.get(node.id)??[]).sort((a,b)=>b.weight-a.weight);
  return <li key={node.id} className="vault-graph-item">
   <div className="vault-graph-item-head">
    <button type="button" className="vault-wikilink" onClick={()=>onOpen(node)}>{node.title}</button>
    <span className="vault-card-meta"><span className="badge">{kindLabels[node.kind]}</span> {node.project??(node.space==='global'?'전역':'사용자')} · 연결 {own.length}개{node.date?' · '+node.date:''}</span>
   </div>
   {own.length>0&&<ul className="vault-graph-neighbours">{own.slice(0,8).map(link=>{const other=byId.get(link.id);return other?<li key={link.id+link.type}><span className="muted">{edgeLabels[link.type]}</span> <button type="button" className="vault-wikilink" onClick={()=>onOpen(other)}>{shortTitle(other.title,48)}</button></li>:null;})}{own.length>8&&<li className="muted">외 {own.length-8}개</li>}</ul>}
   <button type="button" className="secondary vault-graph-focus-button" onClick={()=>onFocus(node.id)}>이 항목 중심으로</button>
  </li>;
 })}</ul>;
}

/** The open entry's neighbours in the drawn graph: what it links to, what links to it, same tags and similar text. */
function GraphNeighbours({graph,edges,id,onOpen,onFocus}:{graph:AgentVaultGraph;edges:AgentVaultGraph['edges'];id:string;onOpen:(node:AgentVaultGraphNode)=>void;onFocus:(id:string)=>void}){
 const byId=new Map(graph.nodes.map(node=>[node.id,node]));
 if(!byId.has(id))return null;
 const groups:{key:string;label:string;items:{node:AgentVaultGraphNode;note:string}[]}[]=[
  {key:'out',label:'이 항목이 가리키는 곳',items:[]},{key:'in',label:'이 항목을 가리키는 곳 (백링크)',items:[]},{key:'tag',label:'같은 태그',items:[]},{key:'similar',label:'비슷한 내용',items:[]}];
 for(const edge of [...edges].sort((a,b)=>b.weight-a.weight)){
  if(edge.source!==id&&edge.target!==id)continue;
  const other=byId.get(edge.source===id?edge.target:edge.source);if(!other)continue;
  const group=edge.type==='tag'?groups[2]!:edge.type==='similar'?groups[3]!:edge.source===id?groups[0]!:groups[1]!;
  group.items.push({node:other,note:edge.type==='replaces'?(edge.source===id?'대체함':'대체됨'):edge.label??''});
 }
 const shown=groups.filter(group=>group.items.length);
 return <div className="vault-note-links vault-graph-neighbourhood">
  <div className="vault-graph-neighbourhood-head"><h4>그래프 이웃</h4><button type="button" className="secondary" onClick={()=>onFocus(id)}>이 항목 중심으로</button></div>
  {!shown.length?<p className="muted">지금 그린 그래프에서는 연결이 없습니다.</p>:shown.map(group=><div key={group.key}><h5>{group.label} ({group.items.length})</h5>
   <ul className="vault-link-list">{group.items.slice(0,10).map(item=><li key={group.key+item.node.id}><button type="button" className="vault-wikilink" onClick={()=>onOpen(item.node)}>{shortTitle(item.node.title,60)}</button>{item.note&&<small className="muted"> {item.note}</small>}</li>)}
    {group.items.length>10&&<li className="muted">외 {group.items.length-10}개</li>}</ul></div>)}
 </div>;
}

/** The summary of the project (or the whole vault) shown when no entry is open. */
function HubView({project,onOpen,onProject}:{project:string|null;onOpen:(item:AgentVaultHubItem)=>void;onProject:(project:string)=>void}){
 const hub=useQuery({queryKey:['agent-vault','hub',project??''],retry:false,queryFn:()=>api<AgentVaultHub>('/api/agent-vault/hub'+(project?'?project='+encodeURIComponent(project):''))});
 const placeholder=<p className="empty">그래프에서 항목을 누르면 내용이 여기에 열립니다.</p>;
 if(hub.isPending)return <>{placeholder}<p role="status" className="muted">요약을 만드는 중…</p></>;
 if(hub.error||!hub.data)return placeholder;
 const data=hub.data;
 const list=(title:string,items:AgentVaultHubItem[],empty?:string)=>items.length||empty?<div className="vault-hub-section"><h4>{title}</h4>{items.length?<ul className="vault-hub-list">{items.map(item=><li key={item.ref}>
  <button type="button" className="vault-wikilink" onClick={()=>onOpen(item)}>{item.title}</button>
  <small className="muted"> {[item.date,item.links?'링크 '+item.links:'',!project&&item.project?item.project:''].filter(Boolean).join(' · ')}</small>
  {item.excerpt&&<span className="vault-hub-excerpt">{item.excerpt}</span>}
 </li>)}</ul>:<p className="muted">{empty}</p>}</div>:null;
 return <article className="vault-note vault-hub" aria-labelledby="vault-hub-title">
  <header className="vault-note-head"><h3 id="vault-hub-title">{data.label} 요약</h3></header>
  <p className="muted vault-hub-counts">기억 {data.counts.knowledge} · 문서 {data.counts.note} · 작업 기록 {data.counts.journal}{data.lastDate?' · 마지막 '+data.lastDate:''}</p>
  {data.tags.length>0&&<ul className="cell-tags vault-hub-tags">{data.tags.map(tag=><li key={tag.tag}><code>{tag.tag}</code> <small>{tag.count}</small></li>)}</ul>}
  {list('가장 많이 연결된 항목',data.hubs)}
  {list('최근 기억·문서',data.recent,'아직 없습니다.')}
  {list('결정',data.decisions)}
  {list('교훈·주의',data.lessons)}
  {list('정정',data.corrections)}
  {data.related.length>0&&<div className="vault-hub-section"><h4>연결된 프로젝트</h4><ul className="vault-hub-list">{data.related.map(item=><li key={item.project}>{item.project.startsWith('@')?<span>{areaName(item.project)}</span>:<button type="button" className="vault-wikilink" onClick={()=>onProject(item.project)}>{item.project}</button>}<small className="muted"> 연결 {item.links}</small></li>)}</ul></div>}
  <p className="muted vault-hub-note">그래프에서 항목을 누르면 내용이 여기에 열립니다. 에이전트는 vault_read hub:{project??'all'}로 같은 요약을 읽습니다.</p>
 </article>;
}
