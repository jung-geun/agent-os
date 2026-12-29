import type {ReactNode,Ref} from 'react';

export interface MacWindowFrameProps{
 /** Toolbar title (the window's h1) and, unless windowTitle says otherwise, the desktop window's title. */
 title:string;
 subtitle?:ReactNode;
 className?:string;
 /** ‹ › in the toolbar (useMacHistory()). */
 navigation?:ReactNode;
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
 /** Embedded windows can use the containing page's main landmark instead. */
 contentAs?:'main'|'section';
 contentLabel?:string;
 contentRef?:Ref<HTMLElement>;
 children?:ReactNode;
}
/** Presentational window chrome, independent of router and owner state. */
export function MacWindowFrame({title,subtitle,className,navigation,leading,toolbar,sidebar,sidebarLabel,inspector,inspectorLabel,foldInspector,compact='stack',pane='content',tone='plain',contentAs:Content='main',contentLabel,contentRef,children}:MacWindowFrameProps){
 return <div className={'window-page mac-app'+(className?' '+className:'')} data-sidebar={sidebar?'':undefined} data-inspector={inspector?'':undefined} data-inspector-fold={inspector&&foldInspector?'':undefined} data-compact={compact} data-pane={pane} data-pane-tone={tone}>
  {sidebar&&<nav className="mac-sidebar" aria-label={sidebarLabel??title+' 사이드바'}>{sidebar}</nav>}
  <header className="mac-toolbar">
   {navigation}
   {leading}
   <div className="mac-toolbar-title"><h1>{title}</h1>{subtitle&&<span className="mac-toolbar-subtitle">{subtitle}</span>}</div>
   {toolbar&&<div className="mac-toolbar-items">{toolbar}</div>}
  </header>
  <Content ref={contentRef} className="workspace mac-content" tabIndex={-1} aria-label={contentLabel}>{children}</Content>
  {inspector&&<aside className="mac-inspector" aria-label={inspectorLabel??'속성'}>{inspector}</aside>}
 </div>;
}
