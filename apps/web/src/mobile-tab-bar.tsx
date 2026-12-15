import {useEffect,useId,useLayoutEffect,useRef,useState,type CSSProperties,type KeyboardEvent} from 'react';
import {DesktopIcon} from './desktop-icons.tsx';
import {application} from './web-desktop-apps.ts';
import type {DesktopWindowState} from './web-desktop-state.ts';

export interface MobileTabBarProps {
 windows:readonly DesktopWindowState[];
 activeId:string|null;
 showingDesktop:boolean;
 activate:(id:string)=>void;
 showDesktop:()=>void;
 closeWindow:(id:string)=>void;
}
/** How long a still finger rests on a tab before its menu (닫기) opens. */
export const tabLongPressMs=500;

/**
 * The mobile shell's bottom bar (iOS tab bar style) in place of the Dock: 홈 (the app shortcuts) and then every open app, the
 * current one highlighted. Many open apps scroll sideways. A tap switches; a long press, right click, the context-menu key or
 * Shift+F10 opens the tab's menu (전환, 닫기). New apps open from the top bar's 앱 launcher.
 */
export function MobileTabBar({windows,activeId,showingDesktop,activate,showDesktop,closeWindow}:MobileTabBarProps){
 const menuId=useId(),menu=useRef<HTMLDivElement>(null),scroller=useRef<HTMLDivElement>(null),trigger=useRef<HTMLElement|null>(null);
 const press=useRef<{timer:number;x:number;y:number}|null>(null),suppressClick=useRef(false),pendingRelease=useRef<(()=>void)|null>(null);
 const [target,setTarget]=useState<string|null>(null),[position,setPosition]=useState<CSSProperties>({left:8,bottom:72});
 const open=windows.filter(window=>!window.closed);
 const current=showingDesktop?null:activeId;
 const selected=target?open.find(window=>window.id===target)??null:null;
 // The current tab stays in view when it changes or a new app joins the bar.
 useLayoutEffect(()=>{scroller.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({block:'nearest',inline:'nearest'});},[current,open.length]);
 const clearPress=()=>{if(press.current){clearTimeout(press.current.timer);press.current=null;}};
 const cancelRelease=()=>{pendingRelease.current?.();pendingRelease.current=null;};
 useEffect(()=>()=>{clearPress();cancelRelease();},[]);
 useEffect(()=>{
  const node=menu.current;if(!node)return;
  const toggle=(event:Event)=>{
   if((event as Event&{newState:string}).newState==='open'){node.querySelector<HTMLButtonElement>('button')?.focus();return;}
   setTarget(null);
   if(node.contains(document.activeElement)||document.activeElement===document.body)trigger.current?.focus({preventScroll:true});
  };
  node.addEventListener('toggle',toggle);return()=>node.removeEventListener('toggle',toggle);
 },[]);
 // A closed app leaves the bar: its menu goes with it.
 useEffect(()=>{if(target&&!selected)menu.current?.hidePopover();},[target,selected]);
 function show(id:string,element:HTMLElement){
  trigger.current=element;setTarget(id);
  const rect=element.getBoundingClientRect();
  setPosition({left:Math.max(8,Math.min(rect.left+rect.width/2-110,window.innerWidth-228)),bottom:Math.max(8,window.innerHeight-rect.top+8)});
  requestAnimationFrame(()=>{const node=menu.current;if(node&&element.isConnected&&!node.matches(':popover-open'))node.showPopover();});
 }
 /** Opening while the finger is still down would light-dismiss the menu on release: wait for the release. */
 function showAfterRelease(id:string,element:HTMLElement,buttons:number){
  cancelRelease();
  if(!buttons){show(id,element);return;}
  const release=()=>{cancelRelease();show(id,element);};
  pendingRelease.current=()=>{window.removeEventListener('pointerup',release,true);window.removeEventListener('pointercancel',cancelRelease,true);};
  window.addEventListener('pointerup',release,{once:true,capture:true});window.addEventListener('pointercancel',cancelRelease,{once:true,capture:true});
 }
 const dismiss=()=>{menu.current?.hidePopover();};
 function keys(event:KeyboardEvent<HTMLElement>){
  const buttons=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-tab]')],index=buttons.indexOf(event.target as HTMLButtonElement);
  if(index<0)return;
  const next=event.key==='ArrowRight'?index+1:event.key==='ArrowLeft'?index-1:event.key==='Home'?0:event.key==='End'?buttons.length-1:null;
  if(next===null)return;
  event.preventDefault();buttons[Math.max(0,Math.min(buttons.length-1,next))]?.focus();
 }
 return <footer className="mobile-tabbar-area">
  <nav className="mobile-tabbar" aria-label="열린 앱" onKeyDown={keys}>
   <button type="button" data-tab className="mobile-tab mobile-tab-home" aria-current={current===null?'page':undefined} onClick={()=>{if(current!==null)showDesktop();}} title="홈 · 앱 바로가기">
    <DesktopIcon name="desktop" size={24}/><span className="mobile-tab-label">홈</span>
   </button>
   <div ref={scroller} className="mobile-tabbar-apps" data-count={open.length}>
    {open.map(model=>{
     const app=application(model.app),active=model.id===current;
     return <button key={model.id} type="button" data-tab className="mobile-tab" data-app={model.app} data-minimized={model.minimized||undefined} aria-current={active?'page':undefined} aria-haspopup="menu" aria-controls={menuId}
      aria-label={app.title+(active?' · 현재 앱':'')+' · 길게 눌러 닫기'} title={model.title}
      onClick={()=>{if(suppressClick.current){suppressClick.current=false;return;}if(!active)activate(model.id);}}
      onContextMenu={event=>{event.preventDefault();clearPress();suppressClick.current=true;showAfterRelease(model.id,event.currentTarget,event.buttons);}}
      onKeyDown={event=>{if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){event.preventDefault();show(model.id,event.currentTarget);}}}
      onPointerDown={event=>{
       suppressClick.current=false;clearPress();
       if(event.pointerType==='mouse')return;
       const element=event.currentTarget;
       press.current={x:event.clientX,y:event.clientY,timer:window.setTimeout(()=>{press.current=null;suppressClick.current=true;showAfterRelease(model.id,element,1);},tabLongPressMs)};
      }}
      onPointerMove={event=>{if(press.current&&Math.hypot(event.clientX-press.current.x,event.clientY-press.current.y)>10)clearPress();}}
      onPointerUp={clearPress} onPointerCancel={clearPress}>
      <span className={'mobile-tab-icon tone-'+app.tone}><DesktopIcon name={app.icon} size={22}/></span><span className="mobile-tab-label">{app.title}</span>
     </button>;
    })}
    {!open.length&&<p className="mobile-tabbar-empty">열린 앱 없음 · 위의 앱 버튼으로 여세요</p>}
   </div>
  </nav>
  <div ref={menu} id={menuId} popover="auto" role="menu" className="dos-dock-menu mobile-tab-menu" aria-label="열린 앱 옵션" style={position}
   onKeyDown={event=>{
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();dismiss();return;}
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();const items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')],index=items.indexOf(document.activeElement as HTMLButtonElement);items[(index+(event.key==='ArrowDown'?1:items.length-1))%items.length]?.focus();}
   }}>
   {selected&&<><h2 role="presentation">{application(selected.app).title}</h2>
    {selected.id!==current&&<button type="button" role="menuitem" onClick={()=>{dismiss();activate(selected.id);}}>이 앱으로 전환</button>}
    <button type="button" role="menuitem" className="mobile-tab-close" disabled={selected.closingToken!==null} onClick={()=>{dismiss();closeWindow(selected.id);}}>앱 닫기</button>
   </>}
  </div>
 </footer>;
}
