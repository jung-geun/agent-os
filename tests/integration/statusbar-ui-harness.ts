// Browser entry for statusbar-ui.test.ts: the desktop's real top bar (menu bar items, popover, bell, account) with the real
// stylesheets. Served by a Vite dev server; the API is answered by the test through Playwright request interception.
import {createElement as h,StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {WebDesktopContext,type WebAppId,type WebDesktopAPI} from '../../apps/web/src/web-desktop-context.tsx';
import {SystemMetricsProvider} from '../../apps/web/src/system-metrics-query.tsx';
import {SystemMemoryProvider} from '../../apps/web/src/system-memory-query.tsx';
import {NotificationBell,NotificationCenterProvider} from '../../apps/web/src/notification-center.tsx';
import {StandaloneActivityStatus,StandaloneControlProvider} from '../../apps/web/src/standalone-control.tsx';
import {MenubarStatusItems,MenubarStatusPopover,MenubarStatusProvider} from '../../apps/web/src/menubar.tsx';
import {DesktopApplications,DesktopSpotlight} from '../../apps/web/src/desktop-applications.tsx';
import {DesktopAccountMenu} from '../../apps/web/src/desktop-account-menu.tsx';
import {SharedDesktopStatusChip} from '../../apps/web/src/shared-desktop-presence.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/desktop.css';
import '../../apps/web/src/responsive-shell.css';
import '../../apps/web/src/web-shell.css';

declare global {interface Window {__opened:string[];__chat:string[]}}
window.__opened=[];window.__chat=[];
window.addEventListener('agent-os:agent-chat-open',event=>{if(event instanceof CustomEvent)window.__chat.push(String(event.detail));});
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
const openApp=(app:WebAppId,path?:string)=>{window.__opened.push(app+(path??''));};
const desktop:WebDesktopAPI={agent:false,openApp,showDesktop:()=>undefined,theme:'harbor',setTheme:()=>undefined};
document.documentElement.lang='ko';
document.body.style.margin='0';

function Desktop(){
 return h('div',{className:'web-desktop app-shell','data-theme':'harbor','data-input-mode':'pointer'},
  h('header',{className:'desktop-topbar'},
   h(DesktopApplications,{openApp,pins:['task-console'],togglePin:()=>undefined}),
   h('span',{className:'desktop-brand'},'Agent OS'),
   h(DesktopSpotlight,{openApp}),
   h(MenubarStatusItems),
   h(NotificationBell,{activity:h(StandaloneActivityStatus)}),
   h(SharedDesktopStatusChip,{status:'connected',pending:0,peers:1}),
   h('time',{className:'desktop-clock'},'18:30'),
   h(DesktopAccountMenu,{openSettings:()=>undefined,openSystem:()=>undefined,beginLogout:async()=>()=>undefined})),
  h('main',{className:'desktop-workarea',style:{position:'relative'}}),
  h(MenubarStatusPopover));
}
createRoot(document.getElementById('root')!).render(h(StrictMode,null,h(QueryClientProvider,{client},
 h(WebDesktopContext.Provider,{value:desktop},
  h(SystemMetricsProvider,{enabled:true,children:h(SystemMemoryProvider,{enabled:true,children:
   h(NotificationCenterProvider,{enabled:true,ownerId:'owner',seedCursor:async()=>'0',openApp,children:
    h(StandaloneControlProvider,{enabled:true,children:
     h(MenubarStatusProvider,{health:{ready:true},healthError:false,openApp,children:h(Desktop)})})})})})))));
