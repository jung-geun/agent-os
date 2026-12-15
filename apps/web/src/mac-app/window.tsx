import {useRef,type ReactNode,type Ref} from 'react';
import {Navigate,useLocation,useNavigate,useNavigationType} from 'react-router';
import {useOwnerGate} from '../shell.tsx';
import {MacIconButton} from './controls.tsx';
import './mac-app.css';

/** Back/forward of one window (its own in-window history, like a macOS toolbar's ‹ ›). */
export interface MacNavigation{canBack:boolean;canForward:boolean;back():void;forward():void}
/**
 * The window's own history from react-router: every PUSH adds an entry after the current one, REPLACE swaps it, POP moves to an
 * entry already seen. Use it in a component that stays mounted while the window navigates (a layout route).
 */
export function useMacHistory():MacNavigation{
 const location=useLocation(),type=useNavigationType(),navigate=useNavigate();
 const stack=useRef<{keys:string[];index:number;seen:string}>({keys:[location.key],index:0,seen:location.key});
 const state=stack.current;
 if(state.seen!==location.key){
  if(type==='POP'){const index=state.keys.indexOf(location.key);if(index>=0)state.index=index;else{state.keys=[location.key];state.index=0;}}
  else if(type==='REPLACE')state.keys[state.index]=location.key;
  else{state.keys=[...state.keys.slice(0,state.index+1),location.key];state.index=state.keys.length-1;}
  state.seen=location.key;
 }
 return {canBack:state.index>0,canForward:state.index<state.keys.length-1,back:()=>void navigate(-1),forward:()=>void navigate(1)};
}

export function MacHistoryButtons({navigation}:{navigation:MacNavigation}){
 return <div className="mac-toolbar-nav">
  <MacIconButton icon="back" label="뒤로" disabled={!navigation.canBack} onClick={navigation.back}/>
  <MacIconButton icon="chevron" label="앞으로" disabled={!navigation.canForward} onClick={navigation.forward}/>
 </div>;
}

export interface MacWindowProps{
 /** Toolbar title (the window's h1) and, unless windowTitle says otherwise, the desktop window's title. */
 title:string;
 windowTitle?:string;
 subtitle?:ReactNode;
 className?:string;
 /** ‹ › in the toolbar (useMacHistory()). */
 navigation?:MacNavigation|null;
 /** Toolbar items before the title (a compact back button) and after it (segmented control, search, icon buttons, the main action). */
 leading?:ReactNode;
 toolbar?:ReactNode;
 sidebar?:ReactNode;
 sidebarLabel?:string;
 inspector?:ReactNode;
 inspectorLabel?:string;
 /** A window narrower than ~1280px puts the inspector under the content (beside the sidebar) instead of a third column. */
 foldInspector?:boolean;
 /**
  * Narrow windows (≤700px): "stack" puts the sidebar above the content as a wrapping row; "navigate" shows one pane at a time —
  * the sidebar list or the content, chosen by `pane` (iOS Settings; also the mobile shell at every width).
  */
 compact?:'stack'|'navigate';
 pane?:'sidebar'|'content';
 /** "grouped": the grey pane behind inset group boxes (System Settings); "plain" (default): the window surface. */
 tone?:'plain'|'grouped';
 contentLabel?:string;
 contentRef?:Ref<HTMLElement>;
 children?:ReactNode;
}
/**
 * One macOS-style app window: sidebar (source list) | toolbar over content | optional inspector. It replaces Shell for kit apps and
 * keeps Shell's owner check (useOwnerGate) around the content. The content pane is the scroller and the `app-window` container, so
 * a page inside it lays out for the pane's width.
 */
export function MacWindow({title,windowTitle,subtitle,className,navigation,leading,toolbar,sidebar,sidebarLabel,inspector,inspectorLabel,foldInspector,compact='stack',pane='content',tone='plain',contentLabel,contentRef,children}:MacWindowProps){
 const {signedOut,gate}=useOwnerGate(windowTitle??title);
 if(signedOut)return <Navigate to="/sign-in" replace/>;
 return <div className={'window-page mac-app'+(className?' '+className:'')} data-sidebar={sidebar?'':undefined} data-inspector={inspector?'':undefined} data-inspector-fold={inspector&&foldInspector?'':undefined} data-compact={compact} data-pane={pane} data-pane-tone={tone}>
  {sidebar&&<nav className="mac-sidebar" aria-label={sidebarLabel??title+' 사이드바'}>{sidebar}</nav>}
  <header className="mac-toolbar">
   {navigation&&<MacHistoryButtons navigation={navigation}/>}
   {leading}
   <div className="mac-toolbar-title"><h1>{title}</h1>{subtitle&&<span className="mac-toolbar-subtitle">{subtitle}</span>}</div>
   {toolbar&&<div className="mac-toolbar-items">{toolbar}</div>}
  </header>
  <main ref={contentRef} className="workspace mac-content" tabIndex={-1} aria-label={contentLabel}>{gate(children)}</main>
  {inspector&&<aside className="mac-inspector" aria-label={inspectorLabel??'속성'}>{inspector}</aside>}
 </div>;
}
