import {useCallback,useEffect,useId,useRef,useState,type CSSProperties,type KeyboardEvent} from 'react';
import {createPortal} from 'react-dom';
import {DesktopIcon} from './desktop-icons.tsx';
import {application,applicationForPath,webApplications,type DesktopIconName} from './web-desktop-apps.ts';
import {controlPanelItems} from './control-panel-items.tsx';
import type {WebAppId} from './web-desktop-context.tsx';
import type {DesktopWindowState} from './web-desktop-state.ts';
import './desktop-applications.css';

type OpenApp=(id:WebAppId,path?:string)=>void;
const launcherApps=webApplications.filter(app=>app.launcher);
const pinnableIds=new Set<WebAppId>(launcherApps.map(app=>app.id));
const maxPins=Math.min(12,launcherApps.length);
/** Shared Dock pins arrive from the server document; this only filters display to launcher apps. */
function validPins(value:readonly WebAppId[]):WebAppId[]{
 const pins:WebAppId[]=[];
 for(const id of value)if(pinnableIds.has(id)&&!pins.includes(id)){pins.push(id);if(pins.length===maxPins)break;}
 return pins;
}

const normalize=(value:string)=>value.normalize('NFC').toLocaleLowerCase().trim();
const matches=(value:string,query:string)=>normalize(query).split(/\s+/).every(term=>normalize(value).includes(term));
function restoreFocus(target:HTMLElement|null){if(target?.isConnected)target.focus({preventScroll:true});}
function moveButtonFocus(event:KeyboardEvent<HTMLElement>,selector:string,columns=1){
 const offsets:Record<string,number>={ArrowRight:1,ArrowLeft:-1,ArrowDown:columns,ArrowUp:-columns};
 const nodes=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector));
 const index=nodes.indexOf(event.target as HTMLButtonElement);
 if(index<0||(!Object.hasOwn(offsets,event.key)&&event.key!=='Home'&&event.key!=='End'))return;
 event.preventDefault();
 const next=event.key==='Home'?0:event.key==='End'?nodes.length-1:Math.max(0,Math.min(nodes.length-1,index+offsets[event.key]!));
 nodes[next]?.focus();
}

/** Both launcher and Dock menus share focus, keyboard and pointer-release behavior. */
function useAppOptionsMenu(placement:'above'|'below'='below'){
 const id=useId(),menu=useRef<HTMLDivElement>(null),trigger=useRef<HTMLElement|null>(null),pendingRelease=useRef<(()=>void)|null>(null),pendingFrame=useRef<number|null>(null);
 const [app,setApp]=useState<WebAppId|null>(null),[position,setPosition]=useState<CSSProperties>({left:8,top:8});
 const dismiss=()=>{menu.current?.hidePopover();restoreFocus(trigger.current);};
 const show=(app:WebAppId,target:HTMLElement)=>{
  const rect=target.getBoundingClientRect();trigger.current=target;setApp(app);
  const left=Math.max(8,Math.min(rect.left,window.innerWidth-232));
  setPosition(placement==='above'?{left,bottom:Math.max(8,window.innerHeight-rect.top+8)}:{left,top:Math.max(8,Math.min(rect.bottom+6,window.innerHeight-150))});
  menu.current?.showPopover();
 };
 const cancelPending=()=>{
  pendingRelease.current?.();pendingRelease.current=null;
  if(pendingFrame.current!==null){cancelAnimationFrame(pendingFrame.current);pendingFrame.current=null;}
 };
 const showAfterRelease=(app:WebAppId,target:HTMLElement,buttons:number)=>{
  cancelPending();
  if(!buttons){show(app,target);return;}
  // Opening while a secondary button/finger is down would immediately light-dismiss on release.
  const release=()=>{cancelPending();pendingFrame.current=requestAnimationFrame(()=>{pendingFrame.current=null;if(target.isConnected)show(app,target);});};
  pendingRelease.current=()=>{window.removeEventListener('pointerup',release,true);window.removeEventListener('pointercancel',cancelPending,true);};
  window.addEventListener('pointerup',release,{once:true,capture:true});window.addEventListener('pointercancel',cancelPending,{once:true,capture:true});
 };
 useEffect(()=>{
  const node=menu.current;if(!node)return;
  const toggle=(event:Event)=>{if((event as Event&{newState:string}).newState==='open')node.querySelector<HTMLButtonElement>('button')?.focus();else if(node.contains(document.activeElement)||document.activeElement===document.body)restoreFocus(trigger.current);};
  node.addEventListener('toggle',toggle);return()=>{node.removeEventListener('toggle',toggle);cancelPending();};
 },[]);
 const onKeyDown=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.key==='Escape'){event.preventDefault();event.stopPropagation();dismiss();return;}
  if(event.key==='Tab'){menu.current?.hidePopover();return;}
  moveButtonFocus(event,'button');
 };
 return {id,menu,trigger,app,position,show,showAfterRelease,dismiss,onKeyDown};
}

interface LauncherDrag {id:WebAppId;pointerId:number;startX:number;startY:number;x:number;y:number;active:boolean;overDock:boolean}
/** The mobile shell has no Dock: the launcher lists the open apps (switch, close) above all apps and leaves pinning to the desktop. */
export interface LauncherOpenApps {windows:readonly DesktopWindowState[];activeId:string|null;activate:(id:string)=>void;closeWindow:(id:string)=>void}
export function DesktopApplications({openApp,pins,togglePin,mobile}:{openApp:OpenApp;pins:WebAppId[];togglePin:(id:WebAppId)=>void;mobile?:LauncherOpenApps}){
 const id=useId(),panel=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),input=useRef<HTMLInputElement>(null);
 const [query,setQuery]=useState(''),[open,setOpen]=useState(false),[drag,setDrag]=useState<LauncherDrag|null>(null);
 const options=useAppOptionsMenu(),dragRef=useRef<LauncherDrag|null>(null),suppressClick=useRef(false),pinsRef=useRef(pins),togglePinRef=useRef(togglePin);
 const longPress=useRef<{timer:number;x:number;y:number}|null>(null);
 pinsRef.current=pins;togglePinRef.current=togglePin;
 const clearLongPress=()=>{if(longPress.current){clearTimeout(longPress.current.timer);longPress.current=null;}};
 const overDock=(x:number,y:number)=>{
  const dock=trigger.current?.closest('.web-desktop')?.querySelector('.dos-dock'),rect=dock?.getBoundingClientRect();
  return !!rect&&x>=rect.left&&x<=rect.right&&y>=rect.top&&y<=rect.bottom;
 };
 useEffect(()=>{
  // The launcher is a top-layer popover. Track on window, not its disappearing tile,
  // so hiding it at the drag threshold cannot lose pointer capture or the Dock drop.
  const move=(event:PointerEvent)=>{
   if(longPress.current&&Math.hypot(event.clientX-longPress.current.x,event.clientY-longPress.current.y)>10)clearLongPress();
   const current=dragRef.current;if(!current||current.pointerId!==event.pointerId)return;
   if(!(event.buttons&1)){clearLongPress();dragRef.current=null;setDrag(null);return;}
   if(!current.active&&Math.hypot(event.clientX-current.startX,event.clientY-current.startY)<=6)return;
   event.preventDefault();clearLongPress();suppressClick.current=true;
   if(!current.active)panel.current?.hidePopover();
   const next={...current,active:true,x:event.clientX,y:event.clientY,overDock:overDock(event.clientX,event.clientY)};
   dragRef.current=next;setDrag(next);
  };
  const finish=(event:PointerEvent)=>{
   clearLongPress();const current=dragRef.current;if(!current||current.pointerId!==event.pointerId)return;
   dragRef.current=null;setDrag(null);
   if(current.active){suppressClick.current=true;event.preventDefault();event.stopPropagation();if(overDock(event.clientX,event.clientY)&&!pinsRef.current.includes(current.id))togglePinRef.current(current.id);}
  };
  const cancel=()=>{clearLongPress();dragRef.current=null;setDrag(null);};
  const escape=(event:globalThis.KeyboardEvent)=>{if(event.key==='Escape'&&(dragRef.current||longPress.current)){if(dragRef.current?.active)event.preventDefault();suppressClick.current=true;cancel();}};
  window.addEventListener('pointermove',move,{capture:true,passive:false});window.addEventListener('pointerup',finish,true);window.addEventListener('pointercancel',cancel,true);window.addEventListener('blur',cancel);window.addEventListener('keydown',escape);
  return()=>{clearLongPress();window.removeEventListener('pointermove',move,true);window.removeEventListener('pointerup',finish,true);window.removeEventListener('pointercancel',cancel,true);window.removeEventListener('blur',cancel);window.removeEventListener('keydown',escape);};
 },[]);
 const apps=launcherApps.filter(app=>matches(`${app.title} ${app.id} ${app.group}`,query));
 useEffect(()=>{
  const node=panel.current;if(!node)return;
  const toggle=(event:Event)=>{const showing=(event as Event&{newState:string}).newState==='open';setOpen(showing);if(showing){setQuery('');input.current?.focus();}else if(node.contains(document.activeElement)||document.activeElement===document.body)restoreFocus(trigger.current);};
  node.addEventListener('toggle',toggle);return()=>node.removeEventListener('toggle',toggle);
 },[]);
 const launch=(app:WebAppId)=>{panel.current?.hidePopover();openApp(app);};
 return <>
  <button ref={trigger} type="button" className="dos-apps-trigger" popoverTarget={id} aria-label="모든 앱" aria-expanded={open} aria-controls={id} title="모든 앱"><DesktopIcon name="launcher" size={22}/><span className="dos-trigger-label">앱</span></button>
  <div ref={panel} id={id} popover="auto" className="dos-apps-panel" aria-labelledby={id+'-title'}>
   <div className="dos-panel-heading"><h2 id={id+'-title'}>모든 앱</h2><button type="button" className="dos-icon-button" aria-label="앱 목록 닫기" onClick={()=>{panel.current?.hidePopover();restoreFocus(trigger.current);}}><DesktopIcon name="close" size={18}/></button></div>
   {mobile&&<LauncherRunning {...mobile} close={()=>panel.current?.hidePopover()}/>}
   <label className="dos-search"><DesktopIcon name="search" size={19}/><input ref={input} value={query} onChange={event=>setQuery(event.target.value)} placeholder="앱 이름 검색" aria-label="앱 이름 검색" autoComplete="off" spellCheck={false} onKeyDown={event=>{if(event.key==='ArrowDown'){event.preventDefault();panel.current?.querySelector<HTMLButtonElement>('[data-app-launch]')?.focus();}}}/></label>
   <div className="dos-apps-grid" onKeyDown={event=>moveButtonFocus(event,'[data-app-launch]',3)}>
    {apps.map(app=><div className="dos-app-tile" key={app.id}>
     <button type="button" className="dos-app-launch" data-app-launch aria-haspopup="menu" aria-controls={options.id} draggable={false}
      onClick={event=>{if(suppressClick.current&&event.detail!==0){suppressClick.current=false;return;}launch(app.id);}}
      onContextMenu={event=>{event.preventDefault();clearLongPress();dragRef.current=null;setDrag(null);suppressClick.current=true;options.showAfterRelease(app.id,event.currentTarget,event.buttons);}}
      onKeyDown={event=>{if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){event.preventDefault();options.show(app.id,event.currentTarget);}}}
      onPointerDown={event=>{
       clearLongPress();if(event.button!==0)return;suppressClick.current=false;
       if(event.pointerType==='touch'){const target=event.currentTarget;longPress.current={x:event.clientX,y:event.clientY,timer:window.setTimeout(()=>{longPress.current=null;suppressClick.current=true;options.showAfterRelease(app.id,target,1);},500)};return;}
       dragRef.current={id:app.id,pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,x:event.clientX,y:event.clientY,active:false,overDock:false};
      }}><span className={'dos-app-icon tone-'+app.tone}><DesktopIcon name={app.icon} size={32}/></span><span>{app.title}</span></button>
    </div>)}
   </div>
   {!apps.length&&<p className="dos-empty" role="status">일치하는 앱이 없습니다.</p>}
   <p className="dos-panel-hint">{mobile?'앱을 선택하면 열리고 아래 탭 바에 추가됩니다. 탭을 길게 누르면 닫을 수 있습니다.':'앱을 선택하면 열립니다. Dock으로 끌어 고정하거나, 우클릭으로 옵션을 여세요.'}</p>
   <div ref={options.menu} id={options.id} popover="auto" role="menu" className="dos-dock-menu" aria-label="앱 옵션" style={options.position} onKeyDown={options.onKeyDown}>
    {options.app&&<><h2 role="presentation">{application(options.app).title}</h2><button type="button" role="menuitem" onClick={()=>{options.dismiss();launch(options.app!);}}>열기</button>{!mobile&&<button type="button" role="menuitem" onClick={()=>{togglePin(options.app!);options.dismiss();}}>{pins.includes(options.app)?'Dock에서 고정 해제':'Dock에 고정'}</button>}</>}
   </div>
  </div>
  {drag?.active&&trigger.current?.closest('.web-desktop')&&createPortal(<div className="dos-dock-ghost dos-launcher-ghost" data-over-dock={drag.overDock||undefined} style={{left:drag.x,top:drag.y}} aria-hidden="true"><span className={'dos-dock-icon tone-'+application(drag.id).tone}><DesktopIcon name={application(drag.id).icon} size={30}/></span><span className="dos-dock-ghost-label">{drag.overDock?(pins.includes(drag.id)?'이미 고정됨':'놓아서 고정'):'Dock으로 끌어 고정'}</span></div>,trigger.current.closest('.web-desktop')!)}
  {drag?.active&&<p className="dos-sr-only" role="status">{drag.overDock?'Dock에 놓으면 고정됩니다':'Dock으로 끌어 놓으세요. Escape로 취소합니다.'}</p>}
 </>;
}

function LauncherRunning({windows,activeId,activate,closeWindow,close}:LauncherOpenApps&{close:()=>void}){
 const open=windows.filter(window=>!window.closed);
 if(!open.length)return null;
 return <section className="dos-open-apps" aria-label="열린 앱">
  <h3>열린 앱 · {open.length}개</h3>
  <ul>{open.map(model=>{const app=application(model.app);return <li key={model.id} data-active={model.id===activeId||undefined}>
   <button type="button" className="dos-open-app" aria-current={model.id===activeId?'page':undefined} onClick={()=>{close();activate(model.id);}}><span className={'dos-result-icon tone-'+app.tone}><DesktopIcon name={app.icon} size={20}/></span><span>{app.title}</span></button>
   <button type="button" className="dos-open-app-close" aria-label={app.title+' 닫기'} title="앱 닫기" disabled={model.closingToken!==null} onClick={()=>closeWindow(model.id)}><DesktopIcon name="close" size={16}/></button>
  </li>;})}</ul>
 </section>;
}

interface SearchDestination {key:string;app:WebAppId;title:string;detail:string;icon:DesktopIconName;tone:string;path?:string}
/**
 * Every control-panel tile is searchable; the registry is the single source, so new settings appear here automatically. A tile that
 * only opens a launcher app (AI 프로바이더, 도구·스킬) is that app's own result already and is not listed a second time.
 */
const settingsDestinations:SearchDestination[]=controlPanelItems.filter(item=>{const app=applicationForPath(item.path);return !app||app==='control-panel'||!launcherApps.some(entry=>entry.id===app);}).map(item=>({key:'settings-'+item.id,app:applicationForPath(item.path)??'control-panel',title:item.title,detail:'설정 · '+item.group+' · '+item.summary,icon:item.icon,tone:'slate',path:item.path}));
/** Agent Vault's two areas are searchable by the names of the windows it replaced (메모리, 지식). */
const vaultDestinations:SearchDestination[]=([['memory','기억 · 메모리','Agent Vault · 메인 에이전트가 관리하는 공유 기억·위키'],['knowledge','지식','Agent Vault · Obsidian 지식 검색·기록·온톨로지·색인']] as const).map(([tab,title,detail])=>({key:'vault-'+tab,app:'agent-vault',title,detail,icon:'agent-vault',tone:application('agent-vault').tone,path:'/vault?tab='+tab}));
const searchDestinations:SearchDestination[]=[...launcherApps.map(app=>({key:app.id,app:app.id,title:app.title,detail:app.group+' · 앱'+(app.id==='control-panel'?' · 시스템 설정 (예전 이름: 제어판)':''),icon:app.icon,tone:app.tone})),...vaultDestinations,...settingsDestinations];
export function DesktopSpotlight({openApp}:{openApp:OpenApp}){
 const id=useId(),dialog=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null),previousFocus=useRef<HTMLElement|null>(null);
 const [query,setQuery]=useState(''),[selected,setSelected]=useState(0);
 const results=searchDestinations.filter(item=>matches(`${item.title} ${item.detail} ${item.key} ${item.app}`,query));
 const show=useCallback(()=>{if(!dialog.current||dialog.current.open)return;previousFocus.current=document.activeElement instanceof HTMLElement?document.activeElement:null;setQuery('');setSelected(0);dialog.current.showModal();input.current?.focus();},[]);
 const close=()=>{dialog.current?.close();};
 const launch=(item:SearchDestination)=>{close();restoreFocus(previousFocus.current);previousFocus.current=null;openApp(item.app,item.path);};
 useEffect(()=>{
  const shortcut=(event:globalThis.KeyboardEvent)=>{
   if(event.defaultPrevented||event.isComposing||event.repeat||event.altKey||event.shiftKey||!(event.metaKey||event.ctrlKey)||event.key.toLowerCase()!=='k')return;
   // Do not steal shortcuts from another modal or from outside this desktop.
   if(document.querySelector('dialog[open]')&&!dialog.current?.open)return;
   if(!(event.target instanceof Element)||(!event.target.closest('.web-desktop')&&!(event.target===document.body&&document.querySelector('.web-desktop'))))return;
   event.preventDefault();show();
  };
  window.addEventListener('keydown',shortcut);return()=>window.removeEventListener('keydown',shortcut);
 },[show]);
 useEffect(()=>{if(selected>=results.length)setSelected(Math.max(0,results.length-1));},[results.length,selected]);
 useEffect(()=>{dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:'nearest'});},[selected]);
 function navigate(event:KeyboardEvent<HTMLInputElement>){
  if(event.nativeEvent.isComposing)return;
  if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();setSelected(index=>results.length?(index+(event.key==='ArrowDown'?1:-1)+results.length)%results.length:0);}
  if(event.key==='Enter'){event.preventDefault();const item=results[selected];if(item)launch(item);}
 }
 return <>
  <button type="button" className="dos-spotlight-trigger" onClick={show} title="Spotlight · ⌘K / Ctrl+K" aria-label="Spotlight 검색 (Command 또는 Control K)" aria-haspopup="dialog"><DesktopIcon name="search" size={19}/><span className="dos-trigger-label">검색</span><kbd>⌘K / Ctrl K</kbd></button>
  <dialog ref={dialog} className="dos-spotlight" aria-labelledby={id+'-title'} onClose={()=>{setQuery('');restoreFocus(previousFocus.current);}} onClick={event=>{if(event.target===event.currentTarget){const rect=event.currentTarget.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)close();}}}>
   <h2 id={id+'-title'} className="dos-sr-only">Spotlight 앱과 설정 검색</h2>
   <div className="dos-spotlight-input"><DesktopIcon name="search" size={24}/><input ref={input} autoFocus role="combobox" aria-label="앱과 설정 검색" aria-controls={id+'-results'} aria-expanded="true" aria-autocomplete="list" aria-activedescendant={results[selected]?id+'-result-'+selected:undefined} value={query} onChange={event=>{setQuery(event.target.value);setSelected(0);}} onKeyDown={navigate} placeholder="앱 또는 설정 검색" autoComplete="off" spellCheck={false}/><button type="button" className="dos-icon-button" aria-label="Spotlight 닫기" onClick={close}><DesktopIcon name="close" size={18}/></button></div>
   <div id={id+'-results'} role="listbox" aria-label="앱과 설정 검색 결과" className="dos-spotlight-results">
    {results.map((item,index)=><div key={item.key} id={id+'-result-'+index} role="option" aria-selected={index===selected} className="dos-search-result" onPointerMove={()=>setSelected(index)} onMouseDown={event=>event.preventDefault()} onClick={()=>launch(item)}><span className={'dos-result-icon tone-'+item.tone}><DesktopIcon name={item.icon} size={23}/></span><span className="dos-result-copy"><strong>{item.title}</strong><small>{item.detail}</small></span>{index===selected&&<span className="dos-result-enter" aria-hidden="true">↵</span>}</div>)}
   </div>
   {!results.length&&<p className="dos-empty" role="status">일치하는 앱이나 설정이 없습니다.</p>}
   <div className="dos-spotlight-footer"><span>↑ ↓ 선택 · Enter 열기</span><span>Esc 닫기</span></div>
  </dialog>
 </>;
}

interface DockProps {pins:WebAppId[];pinNotice:string;togglePin:(id:WebAppId)=>void;windows:DesktopWindowState[];activeId:string|null;showingDesktop:boolean;openApp:OpenApp;activate:(id:string)=>void;minimize:(id:string)=>void;showDesktop:()=>void}
interface DockDrag {id:WebAppId;pointerId:number;startX:number;startY:number;x:number;y:number;active:boolean;outside:boolean}
/** Distance from the Dock bar beyond which releasing a pinned app removes it (macOS-style). */
const removeDistance=72;
export function DesktopDock({pins,pinNotice,togglePin,windows,activeId,showingDesktop,openApp,activate,minimize,showDesktop}:DockProps){
 const options=useAppOptionsMenu('above'),desktopButton=useRef<HTMLButtonElement>(null),bar=useRef<HTMLElement>(null),suppressClick=useRef(false),dragRef=useRef<DockDrag|null>(null),longPress=useRef<{timer:number;x:number;y:number}|null>(null);
 const [drag,setDrag]=useState<DockDrag|null>(null);
 const running=windows.filter(window=>!window.closed);
 const ordered=[...new Set([...validPins(pins),...running.map(window=>window.app)])];
 const pinned=new Set(pins);
 const outsideDock=(x:number,y:number)=>{const rect=bar.current?.getBoundingClientRect();if(!rect)return false;const dx=Math.max(rect.left-x,0,x-rect.right),dy=Math.max(rect.top-y,0,y-rect.bottom);return Math.hypot(dx,dy)>removeDistance;};
 useEffect(()=>{if(!drag?.active)return;const cancel=(event:globalThis.KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();suppressClick.current=true;dragRef.current=null;setDrag(null);}};window.addEventListener('keydown',cancel);return()=>window.removeEventListener('keydown',cancel);},[drag?.active]);
 const clearLongPress=()=>{if(longPress.current){clearTimeout(longPress.current.timer);longPress.current=null;}};
 useEffect(()=>clearLongPress,[]);
 const selectedApp=options.app?application(options.app):null;
 return <footer className="dos-dock-area">
  <nav ref={bar} className="dos-dock" aria-label="Dock · 고정한 앱과 실행 중인 앱" onKeyDown={event=>moveButtonFocus(event,'[data-dock-action]')}>
   {ordered.map((id,index)=>{
    const app=application(id),model=running.find(window=>window.app===id),active=!!model&&!showingDesktop&&activeId===model.id&&!model.minimized;
    return <div key={id} className={'dos-dock-item'+(index>0&&!pinned.has(id)&&pinned.has(ordered[index-1]!)?' dos-dock-running-start':'')}>
     <button type="button" data-dock-action className="dos-dock-launch" data-dragging={drag?.active&&drag.id===id||undefined} aria-label={app.title+(model?(model.minimized?' · 실행 중, 최소화됨':' · 실행 중'):' · 열기')+' · 우클릭 또는 Shift+F10: 옵션'} aria-pressed={active} aria-haspopup="menu" aria-controls={options.id} title={app.title+(model?(model.minimized?' · 최소화됨':' · 실행 중'):'')} data-minimized={model?.minimized||undefined}
      onClick={event=>{if(suppressClick.current&&event.detail!==0){suppressClick.current=false;return;}if(model){if(active)minimize(model.id);else activate(model.id);}else openApp(id);}}
      onContextMenu={event=>{event.preventDefault();clearLongPress();suppressClick.current=true;options.showAfterRelease(id,event.currentTarget,event.buttons);}}
      onKeyDown={event=>{if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){event.preventDefault();options.show(id,event.currentTarget);}}}
      onPointerDown={event=>{suppressClick.current=false;clearLongPress();
       // Touch has no right-click: a still 500ms press opens the same menu (pin/unpin) once the finger lifts.
       if(event.pointerType==='touch'){const trigger=event.currentTarget;longPress.current={x:event.clientX,y:event.clientY,timer:window.setTimeout(()=>{longPress.current=null;suppressClick.current=true;options.showAfterRelease(id,trigger,1);},500)};return;}
       if(event.button!==0||!pinned.has(id))return;const next={id,pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,x:event.clientX,y:event.clientY,active:false,outside:false};dragRef.current=next;setDrag(next);event.currentTarget.setPointerCapture(event.pointerId);}}
      onPointerMove={event=>{if(longPress.current&&Math.hypot(event.clientX-longPress.current.x,event.clientY-longPress.current.y)>10)clearLongPress();const current=dragRef.current;if(!current||current.pointerId!==event.pointerId||current.id!==id)return;const moved=Math.hypot(event.clientX-current.startX,event.clientY-current.startY)>6;if(!current.active&&!moved)return;const next={...current,active:true,x:event.clientX,y:event.clientY,outside:outsideDock(event.clientX,event.clientY)};dragRef.current=next;setDrag(next);}}
      onPointerUp={event=>{clearLongPress();const current=dragRef.current;if(!current||current.pointerId!==event.pointerId)return;dragRef.current=null;if(current.active){suppressClick.current=true;if(outsideDock(event.clientX,event.clientY)&&pinned.has(current.id)){if(!model)options.trigger.current=desktopButton.current;togglePin(current.id);}}setDrag(null);}}
      onPointerCancel={()=>{clearLongPress();dragRef.current=null;setDrag(null);}} onLostPointerCapture={()=>{if(dragRef.current?.active){dragRef.current=null;setDrag(null);}}}>
      <span className={'dos-dock-icon tone-'+app.tone}><DesktopIcon name={app.icon} size={30}/></span><span className="dos-dock-label">{app.title}</span>{model&&<span className="dos-running-dot" aria-hidden="true"/>}
     </button>
    </div>;
   })}
   <button ref={desktopButton} type="button" data-dock-action className="dos-dock-desktop" onClick={showDesktop} aria-pressed={showingDesktop} title="바탕화면 보기" aria-label="바탕화면 보기"><DesktopIcon name="desktop" size={27}/><span className="dos-dock-label">바탕화면</span></button>
  </nav>
  {pinNotice&&<p className="dos-pin-notice" role="status">{pinNotice}</p>}
  {drag?.active&&<div className="dos-dock-ghost" data-remove={drag.outside||undefined} style={{left:drag.x,top:drag.y}} aria-hidden="true"><span className={'dos-dock-icon tone-'+application(drag.id).tone}><DesktopIcon name={application(drag.id).icon} size={30}/></span>{drag.outside&&<span className="dos-dock-ghost-label">제거</span>}</div>}
  {drag?.active&&<p className="dos-sr-only" role="status">{drag.outside?application(drag.id).title+': 놓으면 Dock에서 제거':'Dock 밖으로 멀리 끌어 놓으면 제거됩니다'}</p>}
  <div ref={options.menu} id={options.id} popover="auto" role="menu" className="dos-dock-menu" aria-label="Dock 앱 옵션" style={options.position} onKeyDown={options.onKeyDown}>
   {selectedApp&&<><h2 role="presentation">{selectedApp.title}</h2><button type="button" role="menuitem" onClick={()=>{options.dismiss();const model=running.find(window=>window.app===selectedApp.id);if(model)activate(model.id);else openApp(selectedApp.id);}}>{running.some(window=>window.app===selectedApp.id)?'창 보기':'열기'}</button>{pinnableIds.has(selectedApp.id)&&<button type="button" role="menuitem" onClick={()=>{const removingStopped=pinned.has(selectedApp.id)&&!running.some(window=>window.app===selectedApp.id);if(removingStopped)options.trigger.current=desktopButton.current;togglePin(selectedApp.id);options.dismiss();}}>{pinned.has(selectedApp.id)?'Dock에서 고정 해제':'Dock에 고정'}</button>}</>}
  </div>
 </footer>;
}
