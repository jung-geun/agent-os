import {useEffect,useId,useMemo,useRef,useState,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import {NativeConfig,NativeDiscordStatus,type NativeStatus} from '@agent-os/contracts/native-agent';
import {compactAtChoices,defaultCompactAt,NativeContextReport,type NativeContextPartKey} from '@agent-os/contracts/native-context';
import {groupProviders,providerOf} from '@agent-os/contracts/model-catalog';
import {api} from './api.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {AgentBrowserSurface} from './agent-browser-surface.tsx';
import {kindLabels,messageOf,SettingsPanel,StatusStrip} from './agent-chat-settings.tsx';
import {VoicePanel} from './agent-chat-voice.tsx';
import {UpgradePanel} from './agent-upgrade.tsx';
import {SourcesPanel} from './agent-chat-sources.tsx';
import {TasksPanel} from './agent-chat-task-panel.tsx';
import {QuestionsPanel} from './agent-chat-questions.tsx';
import {ChangesPanel} from './agent-chat-changes.tsx';
import {TodoCard} from './agent-chat-message.tsx';
import {ProjectTodoPanel,useSessionProjectTodos} from './project-todos.tsx';
import type {NativeTodo} from '@agent-os/contracts/native-agent';
import {sourceCount,type SessionSources} from './agent-chat-model.ts';
import type {ConsoleEvent,JobView,RunView} from './task-console-model.ts';
import {setShowThinking,useShowThinking} from './agent-chat-thinking.tsx';
import {changedFiles,contextVersion,koreanAgo,koreanCount,quotaState,share,shortPath,type QuotaState} from './agent-chat-panel-model.ts';
import './agent-chat-panel.css';

/**
 * The chat's right side panel shows one view at a time, titled in the panel header:
 * 출처 and 태스크 (header buttons), 컨텍스트 (the context indicator under the composer), 세션 정보 (the panel button: environment,
 * settings, tools and changes), 변경 사항 (the diff of the files the conversation's agents changed and git; from 세션 정보 → 변경 사항),
 * 브라우저 (opened when the agent uses the browser) and 설정 (the thread list's settings button).
 */
export type SideView='sources'|'tasks'|'questions'|'context'|'session'|'changes'|'browser'|'settings';
export const sideViews:readonly SideView[]=['sources','tasks','questions','context','session','changes','browser','settings'];
export const sideTitles:Record<SideView,string>={sources:'출처',tasks:'태스크',questions:'질문함',context:'컨텍스트',session:'세션 정보',changes:'변경 사항',browser:'브라우저',settings:'설정'};
/** Section colours of the context bar and list (not text: each is paired with its label). */
const partColors:Record<NativeContextPartKey,string>={messages:'#3b6fd8',toolResults:'#2f9e63',images:'#c58a1a',summary:'#8a63d2',system:'#5b6b7c',tools:'#1f8a8a',memoryTools:'#d0568b',extraTools:'#7a8a2e',memory:'#b0602c'};
const quotaLabels:Record<QuotaState,string>={ok:'여유',warn:'80% 이상',exhausted:'소진',unknown:'미확인'};
const discordStates={off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'} as const;
const Connections=z.object({items:z.array(z.looseObject({id:z.string(),label:z.string(),providerId:z.string().optional(),status:z.string(),
 account:z.looseObject({usage:z.looseObject({fiveHour:z.looseObject({usedPercent:z.number()}).optional(),sevenDay:z.looseObject({usedPercent:z.number()}).optional()}).optional()}).optional().catch(undefined),
 models:z.array(z.looseObject({id:z.string(),name:z.string().optional()})).catch([])}))});
const EngineStatus=z.looseObject({settings:z.looseObject({engine:z.enum(['chrome','sandbox'])}),chrome:z.looseObject({path:z.string().nullable(),running:z.boolean()}),agentBrowser:z.looseObject({path:z.string().nullable(),version:z.string().nullable()}),lastError:z.string().nullable().optional()});

function Icon({name}:{name:'host'|'folder'|'branch'|'model'|'file'|'memory'|'tool'|'globe'|'chat'|'key'|'gear'}){
 const paths:Record<typeof name,ReactNode>={
  host:<><rect x="2.5" y="3" width="13" height="9" rx="1.5"/><path d="M6.5 15.5h5M9 12v3.5"/></>,
  folder:<path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 1.8h5.5a1.5 1.5 0 0 1 1.5 1.5v5.7a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z"/>,
  branch:<><circle cx="5" cy="4" r="1.6"/><circle cx="5" cy="14" r="1.6"/><circle cx="13" cy="6" r="1.6"/><path d="M5 5.6v6.8M13 7.6c0 3-8 2.4-8 4.8"/></>,
  model:<><rect x="4" y="4" width="10" height="10" rx="2"/><path d="M7 1.8V4M11 1.8V4M7 14v2.2M11 14v2.2M1.8 7H4M1.8 11H4M14 7h2.2M14 11h2.2"/></>,
  file:<><path d="M5 2.5h5.5L14 6v9a.5.5 0 0 1-.5.5h-8.5A.5.5 0 0 1 4.5 15V3a.5.5 0 0 1 .5-.5z"/><path d="M10.5 2.5V6H14M7 9.5h4M7 12h4"/></>,
  memory:<><ellipse cx="9" cy="4.5" rx="5.5" ry="2"/><path d="M3.5 4.5v9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2v-9M3.5 9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2"/></>,
  tool:<path d="M11.5 2.8a3.5 3.5 0 0 0-3.9 4.6L3 12a1.4 1.4 0 0 0 2 2l4.6-4.6a3.5 3.5 0 0 0 4.6-3.9l-2 2-1.9-.4-.4-1.9z"/>,
  globe:<><circle cx="9" cy="9" r="6.5"/><path d="M2.5 9h13M9 2.5c-2.2 2.2-2.2 10.8 0 13M9 2.5c2.2 2.2 2.2 10.8 0 13"/></>,
  chat:<path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5v6a1.5 1.5 0 0 1-1.5 1.5H8l-3.5 3v-3h0A1.5 1.5 0 0 1 3 10.5z"/>,
  key:<><circle cx="6" cy="12" r="3"/><path d="M8.2 9.8 15 3M12.5 5.5l1.8 1.8M10.8 7.2l1.4 1.4"/></>,
  gear:<><circle cx="9" cy="9" r="2.3"/><path d="M9 2v2M9 14v2M2 9h2M14 9h2M4 4l1.4 1.4M12.6 12.6 14 14M4 14l1.4-1.4M12.6 5.4 14 4"/></>,
 };
 return <svg className="chat-side-icon" viewBox="0 0 18 18" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}
const Chevron=({open}:{open:boolean})=><svg className="chat-side-chevron" data-open={open} viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4.5 3l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;

/** The 지침 row: which instruction files the next run gets, how many bytes of them, cut or not, and the style and owner's words. */
function instructionsDetail(workspace:NativeContextReport['workspace']):string{
 const state=workspace.instructionState,files=workspace.instructions;
 const extra=state?(state.outputStyle!=='default'?' · 스타일 '+state.outputStyle:'')+(state.userInstructions?' · 사용자 지침':''):'';
 if(state&&!state.enabled)return '지침 파일 끔 (agent.instructionFiles)'+extra;
 if(!files.length)return 'AGENTS.md · CLAUDE.md 없음'+extra;
 if(!state)return files.map(item=>item.name).join(' · ');
 return files.map(item=>item.name).join(' · ')+' · 프롬프트에 '+koreanCount(state.bytes)+'/'+koreanCount(state.limitBytes)+'바이트'+(state.truncated?' (잘림)':'')+extra;
}
function Row({icon,label,detail,title,children}:{icon:Parameters<typeof Icon>[0]['name'];label:ReactNode;detail?:ReactNode;title?:string|undefined;children?:ReactNode}){
 return <li className="chat-side-row">
  <Icon name={icon}/>
  <span className="chat-side-row-main" title={title}><span className="chat-side-row-label">{label}</span>{detail!==undefined&&detail!==null&&<small>{detail}</small>}</span>
  {children&&<span className="chat-side-row-action">{children}</span>}
 </li>;
}
/** A real setting as a small horizontal switch: the knob sits left when off and slides right when on. */
function Toggle({label,detail,checked,disabled,onChange}:{label:string;detail:string;checked:boolean;disabled?:boolean;onChange:(next:boolean)=>void}){
 return <li className="chat-side-toggle">
  <span className="chat-side-row-main"><span className="chat-side-row-label">{label}</span><small>{detail}</small></span>
  <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className="chat-side-switch" onClick={()=>onChange(!checked)}><i aria-hidden="true"/></button>
 </li>;
}
/** A group of the 세션 정보 view folded to one line: a small heading, a summary and 자세히, which opens the rest in place. */
function Fold({id,title,summary,open,onToggle,children}:{id:string;title:string;summary:ReactNode;open:boolean;onToggle?:(()=>void)|undefined;children?:ReactNode}){
 return <section className="chat-side-fold" aria-labelledby={id+'-title'}>
  <div className="chat-side-fold-head">
   <h3 id={id+'-title'} className="chat-side-sub">{title}</h3>
   <span className="chat-side-fold-summary">{summary}</span>
   {onToggle&&<button type="button" className="chat-link-button" aria-expanded={open} aria-controls={id} onClick={onToggle}>{open?'접기':'자세히'}</button>}
  </div>
  {open&&<div id={id} className="chat-side-fold-body">{children}</div>}
 </section>;
}
/** A list that shows its first `limit` entries and says how many more there are. */
function More<T>({items,limit,render,label}:{items:readonly T[];limit:number;render:(item:T)=>ReactNode;label:string}){
 const [all,setAll]=useState(false),shown=all?items:items.slice(0,limit);
 return <>{shown.map(render)}{items.length>limit&&<li className="chat-side-more"><button type="button" className="chat-link-button" onClick={()=>setAll(value=>!value)}>{all?'접기':label+' '+(items.length-limit)+'개 더 보기'}</button></li>}</>;
}

export interface ChatSidePanelProps {
 /** The one view shown; null closes the panel. */
 view:SideView|null;overlay:boolean;onClose:()=>void;
 /** Switches to another view from inside the panel (the gear, 브라우저 보기, Discord 설정). */
 onShow:(view:SideView)=>void;
 /** Bumped when the keyboard should move to the panel's title (a narrow window's overlay opened on request). */
 focusRequest:number;
 status:NativeStatus|undefined;sessionId:string|null;subsession:boolean;busy:boolean;nowMs:number;
 events:readonly ConsoleEvent[];
 sources:SessionSources;sourcesScoped:boolean;sourcesKey:string;onShowAllSources:()=>void;
 tasks:readonly RunView[];titleOf:(view:RunView)=>string;onOpenSession:(sessionId:string)=>void;
 /** Background tool calls of the conversation's runs (background:true), newest first. */
 jobs?:readonly JobView[];
 /** Opens the composer's model picker; false when there is none (a sub-session). */
 onModelPicker:()=>boolean;
 /** The newest run's own todo list (todo_write, the "세션 TODO"), for the 태스크 panel's tab in a project's conversation. */
 sessionTodos?:{todos:NativeTodo[];live:boolean;stopped:boolean}|null;
}
type TaskTab='work'|'session'|'project';
const taskTabLabels:Record<TaskTab,string>={work:'작업',session:'세션 TODO',project:'프로젝트 TODO'};
/**
 * The 태스크 view: sub-agents and background jobs; in a project's conversation (or one of its sub-agents) also tabs for the run's own
 * todo list (세션 TODO) and the board the whole project shares (프로젝트 TODO, project-todos.tsx).
 */
function TaskViews(props:ChatSidePanelProps){
 const [tab,setTab]=useState<TaskTab>('work'),base=useId().replace(/:/g,'');
 const board=useSessionProjectTodos(props.sessionId,props.view==='tasks');
 const work=<TasksPanel views={props.tasks} jobs={props.jobs??[]} titleOf={props.titleOf} nowMs={props.nowMs} onOpen={props.onOpenSession}/>;
 if(!board.data?.project)return work;
 const open=board.data.counts?board.data.counts.open+board.data.counts.claimed+board.data.counts.in_progress+board.data.counts.blocked:0;
 const tabs:TaskTab[]=['work','session','project'];
 return <>
  <div className="chat-task-tabs" role="tablist" aria-label="태스크 보기">
   {tabs.map(key=><button key={key} type="button" role="tab" id={base+key} aria-selected={tab===key} aria-controls={base+key+'-panel'} onClick={()=>setTab(key)}>
    {taskTabLabels[key]}{key==='session'&&props.sessionTodos?' '+props.sessionTodos.todos.filter(todo=>todo.status==='completed').length+'/'+props.sessionTodos.todos.length:key==='project'&&open?' '+open:''}
   </button>)}
  </div>
  <div role="tabpanel" id={base+tab+'-panel'} aria-labelledby={base+tab}>
   {tab==='work'&&work}
   {tab==='session'&&(props.sessionTodos?<TodoCard todos={props.sessionTodos.todos} live={props.sessionTodos.live} stopped={props.sessionTodos.stopped} inline/>
    :<p className="chat-muted chat-tasks-empty">이 대화의 최근 실행이 남긴 세션 TODO(todo_write)가 없습니다. 세션 TODO는 실행 하나의 진행 목록이고, 프로젝트 TODO는 프로젝트의 모든 대화가 함께 씁니다.</p>)}
   {tab==='project'&&<ProjectTodoPanel board={board.data}/>}
  </div>
 </>;
}

export function ChatSidePanel(props:ChatSidePanelProps){
 const {view,overlay,onClose,onShow,focusRequest,status,sessionId,subsession,busy,nowMs,events}=props;
 const base=useId().replace(/:/g,'')+'-',title=useRef<HTMLHeadingElement>(null),cache=useQueryClient(),desktop=useWebDesktop(),showThinking=useShowThinking();
 // Only a new request moves the keyboard; switching views with the header buttons leaves it on the button.
 const handled=useRef(0);
 useEffect(()=>{if(focusRequest!==handled.current&&view){handled.current=focusRequest;title.current?.focus({preventScroll:true});}},[focusRequest,view]);
 const needsContext=view==='context'||view==='session',session=view==='session';
 const version=contextVersion(events);
 const context=useQuery({queryKey:['native-agent','context',sessionId,version],queryFn:async()=>NativeContextReport.parse(await api(sessionId?'/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/context':'/api/native-agent/context')),enabled:needsContext,retry:false,refetchOnWindowFocus:false,placeholderData:previous=>previous?.sessionId===sessionId?previous:undefined});
 const discord=useQuery({queryKey:['native-agent','discord'],queryFn:async()=>NativeDiscordStatus.parse(await api('/api/native-agent/discord')),enabled:session,retry:false,refetchOnWindowFocus:false});
 const engine=useQuery({queryKey:['browser','engine'],queryFn:async()=>EngineStatus.parse(await api('/api/browser/engine')),enabled:session,retry:false,refetchOnWindowFocus:false,staleTime:60_000});
 const connections=useQuery({queryKey:['native-agent','connections'],queryFn:async()=>Connections.parse(await api('/api/model-connections')),enabled:session,retry:false,refetchOnWindowFocus:false});
 const files=useMemo(()=>changedFiles(events),[events]);
 const [saving,setSaving]=useState(false),[checking,setChecking]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[preview,setPreview]=useState<string|null>(null),[expanded,setExpanded]=useState<string|null>(null);
 const [toolsOpen,setToolsOpen]=useState(false),[changesOpen,setChangesOpen]=useState(false);
 useEffect(()=>{setNotice('');setError('');},[sessionId]);
 useEffect(()=>setError(''),[view]);
 const config=status?.config,report=context.data,workspace=report?.workspace;
 async function saveConfig(patch:Partial<NativeConfig>){
  if(!config)return;
  setSaving(true);setError('');
  try{await api('/api/native-agent/config',NativeConfig.parse({...config,...patch}),'PUT');await cache.invalidateQueries({queryKey:['native-agent']});}
  catch(reason){setError(messageOf(reason));}
  finally{setSaving(false);}
 }
 async function compactNow(){
  if(!sessionId)return;
  setSaving(true);setError('');setNotice('');
  try{await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/messages',{message:'/compact',idempotencyKey:crypto.randomUUID()});setNotice('압축을 요청했습니다. 결과는 대화에 압축 표시로 남습니다.');await cache.invalidateQueries({queryKey:['native-agent']});}
  catch(reason){setError(messageOf(reason));}
  finally{setSaving(false);}
 }
 const paths={home:workspace?.home,root:workspace?.root};
 const win=report?.contextWindow??0,used=report?.contextTokens??0,percent=win?Math.min(100,Math.round(used/win*100)):0;
 const conversationTokens=report?report.parts.filter(part=>part.group==='conversation').reduce((sum,part)=>sum+part.tokens,0):0;
 const shownParts=report?report.parts.filter(part=>part.tokens>0||part.key==='messages'):[];
 const toolParts=report?report.parts.filter(part=>part.items&&part.count>0):[];
 const toolTotal=toolParts.reduce((sum,part)=>sum+part.count,0);
 const container=status?.environment.kind==='container';
 const ready=(connections.data?.items??[]).filter(item=>item.status==='configured');
 const groups=groupProviders(ready,{first:providerOf(ready,config?.connectionId)});
 const threshold=report?.compaction.threshold??config?.compactAt??defaultCompactAt;
 const effort=config?(config.effort==='auto'?'추론 자동':'추론 '+config.effort):'';
 const thresholdOptions=[...new Set([...compactAtChoices,...config?.compactAt!==undefined?[config.compactAt]:[]])].sort((a,b)=>a-b);
 const failedFiles=files.filter(file=>file.failed).length;
 // The provider of the default model is listed first; its accounts' quota can be read again from here (it was in the composer's usage popover).
 const inUse=groups[0];
 async function checkQuota(){
  if(!inUse)return;
  setChecking(true);setError('');
  try{await Promise.all(inUse.connections.map(item=>api('/api/model-connections/'+encodeURIComponent(item.id)+'/usage',{})));await cache.invalidateQueries({queryKey:['native-agent','connections']});}
  catch(reason){setError(messageOf(reason));}
  finally{setChecking(false);}
 }
 const count=view==='sources'?sourceCount(props.sources):view==='tasks'?props.tasks.length+(props.jobs?.length??0):0;
 const loading=needsContext&&context.isFetching;

 const contextView=!report?<p className="chat-muted chat-side-note">{context.isPending?'불러오는 중…':'아직 정보가 없습니다.'}</p>:<>
  <div className="chat-side-meter">
  <p className="chat-side-usage"><strong>{win?percent+'% 사용됨':'모델 창 모름'}</strong><span>{koreanCount(used)}{win?' / '+koreanCount(win):''}</span></p>
  {win>0&&<div className="chat-side-bar" role="img" aria-label={`컨텍스트 ${percent}% 사용: ${koreanCount(used)} / ${koreanCount(win)} 토큰, 자동 압축 기준 ${Math.round(threshold*100)}%`}>
   {report.parts.filter(part=>part.tokens>0).map(part=><i key={part.key} style={{width:part.tokens/win*100+'%',background:partColors[part.key]}}/>)}
   <i className="chat-side-bar-free" style={{width:report.compaction.freeTokens/win*100+'%'}}/>
   <i className="chat-side-bar-buffer" style={{width:report.compaction.bufferTokens/win*100+'%'}}/>
   <b className="chat-side-bar-mark" style={{left:threshold*100+'%'}}/>
  </div>}
  <ul className="chat-side-parts" aria-label="컨텍스트 구성">
   {shownParts.map(part=>{
    const tools=part.items&&part.items.length>0,key=base+'part-'+part.key,isOpen=expanded===part.key;
    const label=<><i className="chat-side-dot" style={{background:partColors[part.key]}} aria-hidden="true"/><span className="chat-side-part-name">{part.label}{part.count>0&&(part.items||part.key==='messages'||part.key==='toolResults')?<small> {part.count}</small>:null}</span><b>{koreanCount(part.tokens)}</b><span className="chat-side-part-share">{share(part.tokens,win||used)}</span></>;
    return <li key={part.key} data-part={part.key}>
     {tools?<button type="button" className="chat-side-part" aria-expanded={isOpen} aria-controls={key} onClick={()=>setExpanded(isOpen?null:part.key)}>{label}<Chevron open={isOpen}/></button>:<span className="chat-side-part">{label}</span>}
     {tools&&isOpen&&<ul id={key} className="chat-side-items">{part.items!.map(item=><li key={item.name}><code>{item.name}</code><span>{koreanCount(item.tokens)}</span></li>)}</ul>}
    </li>;
   })}
   {win>0&&<>
    <li data-part="buffer"><span className="chat-side-part"><i className="chat-side-dot chat-side-dot-buffer" aria-hidden="true"/><span className="chat-side-part-name">자동 압축 버퍼</span><b>{koreanCount(report.compaction.bufferTokens)}</b><span className="chat-side-part-share">{share(report.compaction.bufferTokens,win)}</span></span></li>
    <li data-part="free"><span className="chat-side-part"><i className="chat-side-dot chat-side-dot-free" aria-hidden="true"/><span className="chat-side-part-name">여유 공간</span><b>{koreanCount(report.compaction.freeTokens)}</b><span className="chat-side-part-share">{share(report.compaction.freeTokens,win)}</span></span></li>
   </>}
  </ul>
  </div>
  <p className="chat-side-note">{report.measured?'추정 · 공급자가 잰 전체 크기에 맞춰 나눴습니다.':'추정 · 메시지와 도구 정의의 크기로 계산했습니다.'}{report.parts.some(part=>part.key==='memory'&&part.tokens>0)?' 요청마다 Agent Vault에서 찾아 넣는 기억은 빠져 있습니다.':''}</p>
  <label className="chat-side-select">
   <span>자동 압축 기준</span>
   <select aria-label="자동 압축 기준" value={config?.compactAt===undefined?'auto':String(config.compactAt)} disabled={saving||!config} onChange={event=>void saveConfig({compactAt:event.target.value==='auto'?undefined:Number(event.target.value)})}>
    <option value="auto">자동 ({Math.round(defaultCompactAt*100)}%{win?' · '+koreanCount(win*defaultCompactAt):''})</option>
    {thresholdOptions.map(value=><option key={value} value={String(value)}>{Math.round(value*100)}%{win?' · '+koreanCount(win*value):''}</option>)}
   </select>
  </label>
  <p className="chat-side-note">기준을 넘으면 대화 앞부분을 요약해 줄입니다. 시스템 프롬프트와 도구는 요약하지 않습니다.</p>
  <div className="chat-side-compaction">
   <span>{report.compaction.last?<><strong>{koreanAgo(report.compaction.last.at,nowMs)} 압축됨</strong> · {report.compaction.last.trigger==='manual'?'수동':'자동'} · {koreanCount(report.compaction.last.contextBefore)} → {koreanCount(report.compaction.last.contextAfter)} (−{Math.round(report.compaction.last.savedPercent)}%)</>:'아직 압축하지 않았습니다'}{report.compaction.count>1?' · 모두 '+report.compaction.count+'회':''}{report.compaction.failed?' · 실패 '+report.compaction.failed+'회':''}</span>
   <button type="button" className="chat-side-action" disabled={saving||!sessionId||subsession||conversationTokens===0} title={subsession?'하위 세션은 압축할 수 없습니다':!sessionId||conversationTokens===0?'압축할 대화가 아직 없습니다':'/compact 를 보냅니다'} onClick={()=>void compactNow()}>지금 압축</button>
  </div>
  {notice&&<p className="chat-side-note" role="status">{notice}</p>}
 </>;

 const sessionView=<>
  <section className="chat-side-group" aria-labelledby={base+'env'}>
   <h3 id={base+'env'} className="chat-side-sub">환경</h3>
   <ul className="chat-side-rows">
    <Row icon="host" label={workspace?.host??'이 컴퓨터'} detail={status?<><span className="chat-side-badge" data-ready={status.blocker===null}>{kindLabels[status.environment.kind]}</span> {status.environment.scope==='host'?'호스트 전체':'작업 폴더'}{status.environment.restrictedByOwner?' (소유자가 제한)':''}</>:undefined}>
     <button type="button" className="chat-side-icon-button" aria-label="에이전트 설정 열기" title="설정" onClick={()=>onShow('settings')}><Icon name="gear"/></button>
    </Row>
    <Row icon="folder" label={workspace?shortPath(workspace.root,{home:workspace.home}):status?shortPath(status.environment.workspaceRoot):'작업 폴더'} detail="작업 폴더" title={workspace?.root??status?.environment.workspaceRoot}/>
    <Row icon="branch" label={workspace?.git?workspace.git.branch:'git 저장소 아님'} detail={workspace?.git?(workspace.git.detached?'분리된 HEAD · ':'')+shortPath(workspace.git.root,{home:workspace.home}):'작업 폴더 기준'} title={workspace?.git?.root}/>
    <Row icon="model" label={report?.model?report.model.name??report.model.id:config?.model??'모델 선택 안 됨'} detail={effort||undefined}>
     <button type="button" className="chat-link-button" disabled={subsession||!status} onClick={()=>{if(!props.onModelPicker())setError('이 화면에서는 모델을 고를 수 없습니다.');}}>변경</button>
    </Row>
    <Row icon="file" label="지침" detail={workspace?instructionsDetail(workspace):undefined} title={workspace?.instructionState?.skipped.length?'건너뜀: '+workspace.instructionState.skipped.map(item=>item.path+' ('+item.reason+')').join(', '):undefined}>
     {workspace?.instructions.length?<button type="button" className="chat-link-button" aria-expanded={preview!==null} onClick={()=>setPreview(current=>current===null?workspace.instructions[0]!.name:null)}>{preview===null?'열기':'닫기'}</button>:null}
    </Row>
    {preview&&workspace&&(()=>{const file=workspace.instructions.find(item=>item.name===preview)??workspace.instructions[0]!;return <li className="chat-side-preview">
     {workspace.instructions.length>1&&<div className="chat-side-tabs">{workspace.instructions.map(item=><button key={item.name} type="button" aria-pressed={item.name===file.name} onClick={()=>setPreview(item.name)}>{item.name}</button>)}</div>}
     <pre tabIndex={0} aria-label={file.name+' 내용'}>{file.preview}{file.truncated&&'\n… (앞부분만 표시)'}</pre>
     <small title={file.path}>{shortPath(file.path,paths)} · {typeof file.injectedBytes==='number'?'넣은 양 '+koreanCount(file.injectedBytes)+' / '+koreanCount(file.bytes)+'바이트'+(file.trust==='untrusted'?' · 신뢰 안 함(경계로 감쌈)':'')+(file.importedFrom?' · @import':''):koreanCount(file.bytes)+'바이트'}</small>
    </li>;})()}
    <Row icon="memory" label="메모리" detail={status?status.memory.state==='ready'?'Agent Vault 연결됨':status.memory.state==='off'?'꺼짐 · Agent Vault 미설치':'사용 불가 · '+status.memory.detail:undefined} title={status?.memory.detail}>
     <button type="button" className="chat-link-button" disabled={!desktop} onClick={()=>desktop?.openApp('agent-vault')}>열기</button>
    </Row>
   </ul>
  </section>
  {config&&<section className="chat-side-group" aria-labelledby={base+'settings'}>
   <h3 id={base+'settings'} className="chat-side-sub">설정</h3>
   <ul className="chat-side-rows">
    <Toggle label="작업 폴더로 제한" detail={container?'컨테이너는 항상 작업 폴더로 제한됩니다':'켜면 진행 중인 작업이 취소됩니다'} checked={container||config.restrictToWorkspace} disabled={saving||container} onChange={next=>{if(next&&busy&&!confirm('진행 중인 작업이 취소됩니다. 작업 폴더로 제한할까요?'))return;void saveConfig({restrictToWorkspace:next});}}/>
    <Toggle label="빠른 모드" detail="우선 처리 · OpenAI·ChatGPT 모델에서만 효과" checked={config.fast} disabled={saving} onChange={next=>void saveConfig({fast:next})}/>
    <Toggle label="생각 표시" detail="작업 내역에 에이전트의 중간 생각을 보여 줍니다 · 이 브라우저에 저장" checked={showThinking} onChange={setShowThinking}/>
   </ul>
  </section>}
  <Fold id={base+'tools'} title="도구·연결" open={toolsOpen} onToggle={()=>setToolsOpen(value=>!value)}
   summary={[report?'도구 '+toolTotal+'개':null,discord.data?'Discord '+discordStates[discord.data.state]:null,connections.data?'계정 '+ready.length+'개':null].filter(Boolean).join(' · ')||'확인 중…'}>
   <ul className="chat-side-rows">
    {toolParts.map(part=>{const key=base+'tools-'+part.key,isOpen=expanded==='tools-'+part.key;return <li key={part.key} className="chat-side-tool">
     <button type="button" className="chat-side-row chat-side-row-button" aria-expanded={isOpen} aria-controls={key} onClick={()=>setExpanded(isOpen?null:'tools-'+part.key)}>
      <Icon name={part.key==='memoryTools'?'memory':'tool'}/><span className="chat-side-row-main"><span className="chat-side-row-label">{part.label}</span><small>{part.key==='tools'?'파일·명령·브라우저·하위 에이전트':part.key==='memoryTools'?'기억 검색·읽기·저장':'자동화 등 AgentOS가 더한 도구'}</small></span><span className="chat-side-head-count">{part.count}</span><Chevron open={isOpen}/>
     </button>
     {isOpen&&<ul id={key} className="chat-side-chips">{part.items!.map(item=><li key={item.name}><code>{item.name}</code></li>)}</ul>}
    </li>;})}
    {report&&report.tools.memory.length===0&&<Row icon="memory" label="메모리 도구" detail="Agent Vault가 없어 쓰지 않습니다"/>}
    <Row icon="globe" label="브라우저" detail={engine.data?(engine.data.settings.engine==='chrome'?'실제 Chrome + agent-browser'+(engine.data.agentBrowser.version?' '+engine.data.agentBrowser.version:engine.data.agentBrowser.path?'':' (없음)')+' · '+(engine.data.chrome.running?'Chrome 실행 중':engine.data.chrome.path?'필요할 때 실행':'Chrome 없음'):'격리 Chromium (샌드박스)'):engine.error?'상태를 읽지 못했습니다':'확인 중…'} title={engine.data?.lastError??undefined}>
     <button type="button" className="chat-link-button" onClick={()=>onShow('browser')}>보기</button>
    </Row>
    <Row icon="chat" label="Discord" detail={discord.data?discordStates[discord.data.state]+(discord.data.botName?' · '+discord.data.botName:'')+(discord.data.error?' · '+discord.data.error:''):discord.error?'상태를 읽지 못했습니다':'확인 중…'}>
     <button type="button" className="chat-link-button" onClick={()=>onShow('settings')}>설정</button>
    </Row>
    {connections.isPending?<li className="chat-muted chat-side-note">모델 계정 불러오는 중…</li>:groups.length===0?<li className="chat-muted chat-side-note">로그인된 AI 프로바이더가 없습니다.</li>:groups.map(group=>{const state=quotaState(group.connections);return <Row key={group.key} icon="key" label={group.name} detail={'계정 '+group.connections.length+'개 · 모델 '+group.models.length+'개'} title={group.connections.map(item=>item.label).join('\n')}>
     <span className="chat-side-quota" data-state={state} title="가장 여유 있는 계정의 5시간·7일 한도 기준">{quotaLabels[state]}</span>
    </Row>;})}
   </ul>
   <p className="chat-side-links">
    {inUse&&<button type="button" className="chat-link-button" disabled={checking} title={inUse.connections.some(item=>item.providerId==='anthropic')?'최소 요청 1회를 보내 현재 한도를 읽습니다':'프로바이더에서 현재 한도를 읽습니다'} onClick={()=>void checkQuota()}>{checking?'확인 중…':inUse.name+' 한도 확인'}</button>}
    <button type="button" className="chat-link-button" disabled={!desktop} onClick={()=>desktop?.openApp('model-connections')}>AI 프로바이더 열기</button><span>· 모든 계정 한도는 /usages</span>
   </p>
  </Fold>
  <Fold id={base+'changes'} title="변경 사항" open={changesOpen&&files.length>0} onToggle={files.length?()=>setChangesOpen(value=>!value):undefined}
   summary={files.length?'파일 '+files.length+'개'+(failedFiles?' · 실패 '+failedFiles:''):<span title="write_file·edit_file로 바꾼 파일만 나옵니다. 명령(exec)으로 바꾼 파일은 나오지 않습니다.">아직 바꾼 파일이 없습니다</span>}>
   <ul className="chat-side-files">
    <More items={files} limit={12} label="파일" render={file=>{const where=shortPath(file.path,paths),slash=where.lastIndexOf('/');return <li key={file.path} data-failed={file.failed||undefined} title={file.path}>
     <span className="chat-side-file-mark" data-tool={file.tool} aria-label={file.tool==='write_file'?'파일 쓰기':'파일 편집'}>{file.tool==='write_file'?'＋':'✎'}</span>
     <span className="chat-side-file-main"><strong>{slash>=0?where.slice(slash+1):where}</strong><small>{slash>0?where.slice(0,slash):slash===0?'/':''}</small></span>
     <span className="chat-side-file-meta">{file.failed&&<em>실패</em>}{file.changes>1&&<span>{file.changes}회</span>}<time dateTime={file.at}>{koreanAgo(file.at,nowMs)}</time></span>
    </li>;}}/>
   </ul>
   <p className="chat-muted chat-side-note">명령(exec)으로 바꾼 파일은 나오지 않습니다.</p>
  </Fold>
  <p className="chat-side-note"><button type="button" className="chat-link-button" disabled={!sessionId||subsession} onClick={()=>onShow('changes')}>diff 보기</button><span className="chat-muted"> · 바꾼 파일과 git 변경을 diff로 (채팅 <code>/review</code>로 검토)</span></p>
 </>;

 return <aside className="chat-panel-side" id="chat-side-panel" aria-labelledby={base+'title'} data-view={view??undefined} data-overlay={overlay||undefined} hidden={!view}
  onKeyDown={event=>{if(event.key==='Escape'&&overlay){event.preventDefault();onClose();}}}>
  <header className="chat-side-top">
   <h2 id={base+'title'} ref={title} tabIndex={-1} className="chat-side-title">{view?sideTitles[view]:'사이드 패널'}{count>0&&<span className="chat-side-head-count">{count}</span>}</h2>
   {loading&&<span className="chat-side-loading">불러오는 중…</span>}
   <button type="button" className="chat-side-close" aria-label="사이드 패널 닫기" title="닫기" onClick={onClose}>✕</button>
  </header>
  {view&&<div className="chat-panel-body" data-view={view}>
   {error&&<p role="alert" className="chat-error chat-side-alert">{error}</p>}
   {needsContext&&context.error&&<p role="alert" className="chat-error chat-side-alert">컨텍스트 정보를 불러오지 못했습니다: {messageOf(context.error)}</p>}
   {view==='sources'&&<SourcesPanel key={props.sourcesKey} sources={props.sources} scoped={props.sourcesScoped} onShowAll={props.onShowAllSources}/>}
   {view==='tasks'&&<TaskViews {...props}/>}
   {view==='questions'&&<QuestionsPanel sessionId={subsession?null:sessionId} nowMs={nowMs} onOpenSession={props.onOpenSession}/>}
   {view==='context'&&contextView}
   {view==='session'&&sessionView}
   {view==='changes'&&<ChangesPanel sessionId={subsession?null:sessionId} version={version}/>}
   {view==='browser'&&<section className="agent-screen-monitor"><AgentBrowserSurface/></section>}
   {view==='settings'&&(status?<div className="chat-settings"><StatusStrip status={status}/><SettingsPanel status={status}/><p className="chat-muted chat-side-note">Discord·Telegram·Slack 연결은 <button type="button" className="chat-link-button" disabled={!desktop} onClick={()=>desktop?.openApp('control-panel','/agent-settings/messengers')}>설정 › 메신저 연결</button>에서 설정합니다.</p><VoicePanel/><UpgradePanel/></div>:<p className="chat-muted chat-side-note">불러오는 중…</p>)}
  </div>}
 </aside>;
}
