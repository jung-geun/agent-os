import {trackOverlay} from './overlay-placement.ts';
import {createContext,useCallback,useContext,useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent,type ReactNode} from 'react';
import {useMetricsDemand,useSystemMetrics} from './system-metrics-query.tsx';
import {useStandaloneControl} from './standalone-control.tsx';
import {requestMetricTab,tabKeyTarget,type MetricTabKey} from './system-metrics-tabs.ts';
import {agentItemsExpanded,isAgentItem,menubarGroupOf,menubarItemIds,menubarLayout,menubarSummaries,type HostConnectionInput,type MenubarItemId,type MenubarItemSummary,type MenubarLayout,type MetricsView,type Readiness} from './menubar-state.ts';
import {MenubarGlyph,MenubarPanel,type MenubarActions} from './menubar-panels.tsx';
import {useWebDesktop,type WebAppId} from './web-desktop-context.tsx';
import {useAgentBar,useTicker} from './statusbar-agent-query.tsx';
import {agentSummaries,type AgentBarView} from './statusbar-agent-state.ts';
import {AgentPanel} from './statusbar-agent-panels.tsx';
import {requestChatSession} from './agent-chat-open.ts';
import './menubar.css';

/** The shared metrics (one Prometheus query, or Control's snapshot without the collector) as a plain view: nothing here fetches itself. */
export function useMetricsView():MetricsView{
 const {snapshot,stale,authorized,error,history,source,gapMs}=useSystemMetrics();
 return {snapshot,stale,authorized,error,history,source,gapMs};
}
/** The popovers that draw graphs: while one is open the shared query reads the graph window (a range query) instead of the newest values. */
const graphItems:ReadonlySet<MenubarItemId>=new Set(['cpu','memory','network','sensors']);
/** `mobile`: the mobile shell's top bar has room for two status buttons only (에이전트 and 상태), at any tablet width. */
function useMenubarLayout(mobile:boolean){
 const read=()=>mobile?{layout:'single' as MenubarLayout,agentExpanded:false}:{layout:menubarLayout(window.innerWidth,window.innerHeight),agentExpanded:agentItemsExpanded(window.innerWidth,window.innerHeight)};
 const [state,setState]=useState(read);
 useEffect(()=>{const update=()=>setState(current=>{const next=read();return next.layout===current.layout&&next.agentExpanded===current.agentExpanded?current:next;});update();window.addEventListener('resize',update);return()=>window.removeEventListener('resize',update);},[mobile]);
 return state;
}

type Origin='pointer'|'keyboard';
interface MenubarContext {
 open:MenubarItemId|null;layout:MenubarLayout;agentExpanded:boolean;popoverId:string;view:MetricsView;connection:HostConnectionInput;health:Readiness;healthError:boolean;agent:AgentBarView;now:number;
 show:(id:MenubarItemId,origin:Origin|'switch')=>void;close:(restoreFocus:boolean)=>void;openRef:{readonly current:MenubarItemId|null};
 triggers:Map<string,HTMLButtonElement>;popover:{current:HTMLDivElement|null};actions:MenubarActions;
}
const Context=createContext<MenubarContext|null>(null);
function useMenubar(){const value=useContext(Context);if(!value)throw Error('메뉴 막대 상태 공급자가 필요합니다.');return value;}
const singleTrigger='single',agentTrigger='agent-group';
/** A folded group (the system items on phones, the agent items wherever they do not get readouts) has one trigger; otherwise each item is its own. */
const grouped=(layout:MenubarLayout,agentExpanded:boolean,id:MenubarItemId)=>isAgentItem(id)?!agentExpanded:layout==='single';
const triggerKey=(layout:MenubarLayout,agentExpanded:boolean,id:MenubarItemId)=>!grouped(layout,agentExpanded,id)?id:isAgentItem(id)?agentTrigger:singleTrigger;

/** macOS-style menu bar extras: one popover at a time, anchored under its item, hover switches while open. */
export function MenubarStatusProvider({health,healthError,openApp,mobile=false,children}:{health:Readiness;healthError:boolean;openApp:(app:WebAppId,path?:string)=>void;mobile?:boolean;children:ReactNode}){
 const view=useMetricsView(),control=useStandaloneControl(),{layout,agentExpanded}=useMenubarLayout(mobile),popoverId=useId();
 // The agent items (owner only): never polled on the agent's own screen.
 const agent=useAgentBar(!useWebDesktop()?.agent),now=useTicker(true);
 const [open,setOpen]=useState<MenubarItemId|null>(null),openRef=useRef<MenubarItemId|null>(null);openRef.current=open;
 useMetricsDemand('history',open!==null&&graphItems.has(open));
 const triggers=useRef(new Map<string,HTMLButtonElement>()).current,popover=useRef<HTMLDivElement>(null),focusOnOpen=useRef(false),restore=useRef(false);
 const show=useCallback((id:MenubarItemId,origin:Origin|'switch')=>{
  if(origin!=='switch'){focusOnOpen.current=origin==='keyboard';restore.current=origin==='keyboard';}
  setOpen(id);
 },[]);
 const close=useCallback((restoreFocus:boolean)=>{
  const id=openRef.current;if(id===null)return;
  const node=popover.current;if(node?.matches(':popover-open'))node.hidePopover();
  setOpen(null);
  if(restoreFocus||restore.current)triggers.get(triggerKey(layout,agentExpanded,id))?.focus({preventScroll:true});
  restore.current=false;
 },[layout,agentExpanded,triggers]);
 const connection=useMemo(()=>({items:control.data?.items,error:control.error,active:control.active,uncertain:control.uncertain,earlierUncertain:control.earlierUncertain}),[control.data,control.error,control.active,control.uncertain,control.earlierUncertain]);
 const actions=useMemo<MenubarActions>(()=>({
  monitor:(tab:MetricTabKey)=>{close(false);requestMetricTab(tab);openApp('resource-monitor');},
  app:(id,path)=>{close(false);openApp(id,path);},
  chat:sessionId=>{close(false);requestChatSession(sessionId);openApp('task-console');},
 }),[close,openApp]);
 // Show/position after the panel for the new item has rendered, so its real width is measured.
 useLayoutEffect(()=>{
  const node=popover.current;if(!node)return;
  if(open===null){if(node.matches(':popover-open'))node.hidePopover();return;}
  const trigger=triggers.get(triggerKey(layout,agentExpanded,open));
  if(!trigger){close(false);return;}
  if(!node.matches(':popover-open'))node.showPopover();
  const dispose=trackOverlay(node,trigger,{align:'center',onHidden:()=>close(false)});
  if(focusOnOpen.current){focusOnOpen.current=false;node.focus({preventScroll:true});}
  return dispose;
 },[open,layout,agentExpanded,triggers,close]);
 // Escape always returns focus to the item that opened the popover.
 useEffect(()=>{
  if(open===null)return;
  const escape=(event:globalThis.KeyboardEvent)=>{if(event.key==='Escape'&&!event.defaultPrevented){event.preventDefault();close(true);}};
  document.addEventListener('keydown',escape,true);
  return()=>document.removeEventListener('keydown',escape,true);
 },[open,close]);
 useEffect(()=>{if(openRef.current!==null)close(false);},[layout,agentExpanded,close]);
 const value:MenubarContext={open,layout,agentExpanded,popoverId,view,connection,health,healthError,agent,now,show,close,openRef,triggers,popover,actions};
 return <Context.Provider value={value}>{children}</Context.Provider>;
}

function ItemReadout({item}:{item:MenubarItemSummary}){
 return <span className="menubar-item-text" aria-hidden="true">{item.secondary?<><span>{item.value}</span><span>{item.secondary}</span></>:<><small>{item.label}</small><strong>{item.value}</strong></>}</span>;
}
type Entry={kind:'item';item:MenubarItemSummary}|{kind:'group';key:string;label:string;name:string;glyph:MenubarItemId;items:MenubarItemSummary[];openItem:MenubarItemId;count:number};
const entryKey=(entry:Entry)=>entry.kind==='item'?entry.item.id:entry.key;
/**
 * Status items for the top bar: the agent items, then the system items. A folded group (see `grouped`) is one button. Accessible
 * names carry the value; nothing here is a live region.
 */
export function MenubarStatusItems(){
 const {open,layout,agentExpanded,popoverId,view,connection,health,agent,now,show,close,openRef,triggers}=useMenubar();
 const agentItems=agentSummaries(agent,now),systemItems=menubarSummaries(view,connection,health),[focusIndex,setFocusIndex]=useState(0);
 const hoverTimer=useRef<ReturnType<typeof setTimeout>|null>(null);
 const cancelHover=()=>{if(hoverTimer.current!==null)clearTimeout(hoverTimer.current);hoverTimer.current=null;};
 useEffect(()=>()=>cancelHover(),[]);
 const pressed=useRef<{id:string;wasOpen:boolean}|null>(null),last=useRef<{system:MenubarItemId;agent:MenubarItemId}>({system:'cpu',agent:'agent'});
 if(open){if(isAgentItem(open))last.current.agent=open;else last.current.system=open;}
 const entries:Entry[]=[
  ...agentExpanded?agentItems.map(item=>({kind:'item' as const,item})):[{kind:'group' as const,key:agentTrigger,label:'에이전트',name:'에이전트 상태',glyph:'agent' as const,items:agentItems,openItem:last.current.agent,count:agent.data?.sessions.count??0}],
  ...layout!=='single'?systemItems.map(item=>({kind:'item' as const,item})):[{kind:'group' as const,key:singleTrigger,label:'상태',name:'시스템 상태',glyph:'sensors' as const,items:systemItems,openItem:last.current.system,count:0}],
 ];
 const register=(key:string)=>(node:HTMLButtonElement|null)=>{if(node)triggers.set(key,node);else triggers.delete(key);};
 const isOpen=(entry:Entry)=>entry.kind==='item'?open===entry.item.id:open!==null&&triggerKey(layout,agentExpanded,open)===entry.key;
 const target=(entry:Entry)=>entry.kind==='item'?entry.item.id:entry.openItem;
 // Popover light dismiss runs on pointerdown before click: remember whether this trigger's popover was open.
 const press=(key:string,wasOpen:boolean)=>{pressed.current={id:key,wasOpen};};
 const activate=(entry:Entry,detail:number)=>{
  const key=entryKey(entry),wasOpen=pressed.current?.id===key?pressed.current.wasOpen:isOpen(entry);pressed.current=null;
  if(wasOpen)close(false);else show(target(entry),detail===0?'keyboard':'pointer');
 };
 const move=(event:KeyboardEvent<HTMLButtonElement>,index:number)=>{
  if(event.key==='ArrowDown'){event.preventDefault();show(target(entries[index]!),'keyboard');return;}
  const next=tabKeyTarget(event.key,index,entries.length);if(next===null)return;
  event.preventDefault();setFocusIndex(next);triggers.get(entryKey(entries[next]!))?.focus();
  if(openRef.current!==null)show(target(entries[next]!),'switch');
 };
 const focusable=Math.min(focusIndex,entries.length-1);
 return <div className="menubar-status" role="toolbar" aria-label="에이전트 · 시스템 상태" data-layout={layout} data-agent={agentExpanded?'expanded':'folded'}>
  {entries.map((entry,index)=>{
   const key=entryKey(entry),opened=isOpen(entry),common={ref:register(key),type:'button' as const,className:'menubar-item','aria-haspopup':'dialog' as const,'aria-expanded':opened,'aria-controls':popoverId,tabIndex:index===focusable?0:-1,
    onFocus:()=>setFocusIndex(index),onKeyDown:(event:KeyboardEvent<HTMLButtonElement>)=>move(event,index),
    onPointerEnter:(event:{pointerType:string})=>{cancelHover();if(event.pointerType==='mouse'&&openRef.current!==null&&!opened){const previous=openRef.current;hoverTimer.current=setTimeout(()=>{hoverTimer.current=null;if(openRef.current===previous)show(target(entry),'switch');},180);}},
    onPointerLeave:cancelHover,
    onPointerDown:()=>{cancelHover();press(key,opened);},onClick:(event:{detail:number})=>activate(entry,event.detail)};
   const separator=entry.kind==='item'&&entry.item.id==='cpu'||entry.kind==='group'&&entry.key===singleTrigger;
   const node=entry.kind==='item'
    ?<button key={key} {...common} data-item={entry.item.id} data-group={isAgentItem(entry.item.id)?'agent':'system'} data-state={entry.item.state} data-tone={entry.item.tone} aria-label={entry.item.accessibleName} title={entry.item.id==='disk'?entry.item.accessibleName:undefined}>
      <MenubarGlyph item={entry.item.id}/>{layout==='full'&&<ItemReadout item={entry.item}/>}{entry.item.state==='attention'&&<i className="menubar-item-badge" aria-hidden="true"/>}
     </button>
    :(()=>{
     const attention=entry.items.some(item=>item.state==='attention');
     return <button key={key} {...common} data-item={entry.glyph} data-group={entry.key===agentTrigger?'agent':'system'} data-state={attention?'attention':'ok'} aria-label={entry.name+' · '+entry.items.slice(0,2).map(item=>item.accessibleName).join(', ')}>
      <MenubarGlyph item={entry.glyph}/><span className="topbar-label">{entry.label}</span>
      {entry.count>0?<b className="menubar-item-count" data-attention={attention} aria-hidden="true">{entry.count>9?'9+':entry.count}</b>:attention&&<i className="menubar-item-badge" aria-hidden="true"/>}
     </button>;
    })();
   return separator&&index>0?[<i key="separator" className="menubar-separator" aria-hidden="true"/>,node]:node;
  })}
 </div>;
}

const segmentLabels:Record<MenubarItemId,string>={cpu:'CPU',memory:'메모리',network:'네트워크',disk:'디스크',sensors:'센서',host:'호스트',agent:'에이전트',quota:'한도',tokens:'토큰'};
/** The one popover surface. On phones a segmented control picks the item of its group inside the same sheet. */
export function MenubarStatusPopover(){
 const {open,layout,agentExpanded,popoverId,view,connection,health,healthError,agent,now,show,close,popover,actions}=useMenubar(),titleId=useId(),segments=useId();
 const group=open?menubarGroupOf(open):menubarItemIds;
 return <div ref={popover} id={popoverId} className="menubar-popover" popover="auto" role="dialog" aria-labelledby={open?titleId:undefined} aria-label={open?undefined:'시스템 상태'} tabIndex={-1} data-item={open??undefined} data-layout={layout}
  onToggle={event=>{if(!event.currentTarget.matches(':popover-open'))close(false);}}>
  {open&&grouped(layout,agentExpanded,open)&&<div className="menubar-segments" role="tablist" aria-label="상태 항목" data-count={group.length}>{group.map((id,index)=><button key={id} id={segments+id} type="button" role="tab" aria-selected={open===id} aria-controls={segments+'panel'} tabIndex={open===id?0:-1} onClick={()=>show(id,'switch')} onKeyDown={event=>{
   const next=tabKeyTarget(event.key,index,group.length);if(next===null)return;
   event.preventDefault();show(group[next]!,'switch');event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }}><MenubarGlyph item={id}/><span>{segmentLabels[id]}</span></button>)}</div>}
  {open&&<div className="menubar-sheet" {...grouped(layout,agentExpanded,open)?{id:segments+'panel',role:'tabpanel','aria-labelledby':segments+open}:{}}>{isAgentItem(open)
   ?<AgentPanel item={open} titleId={titleId} view={agent} now={now} actions={actions}/>
   :<MenubarPanel item={open} titleId={titleId} view={view} connection={connection} health={health} healthError={healthError} actions={actions}/>}</div>}
 </div>;
}
