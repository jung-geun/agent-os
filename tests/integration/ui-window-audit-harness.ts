// Browser entry for ui-window-audit.test.ts: one desktop window frame around the real app routes and stylesheets; with mobile=1 the
// mobile shell's frameless full-screen app (mobile-shell.ts) at the viewport's width.
// Served by a Vite dev server; the API is answered by the test through Playwright request interception.
import {createElement as h,Fragment,StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {MemoryRouter} from 'react-router';
import {AppRoutes} from '../../apps/web/src/app-routes.tsx';
import {WebDesktopContext,WebWindowContext,type WebAppId,type WebDesktopAPI,type WebWindowAPI} from '../../apps/web/src/web-desktop-context.tsx';
import {SystemMetricsProvider} from '../../apps/web/src/system-metrics-query.tsx';
import {SystemMemoryProvider} from '../../apps/web/src/system-memory-query.tsx';
import {applicationForPath} from '../../apps/web/src/web-desktop-apps.ts';
import {MenubarStatusItems,MenubarStatusPopover,MenubarStatusProvider} from '../../apps/web/src/menubar.tsx';
import {UpdateIndicator} from '../../apps/web/src/update-indicator.tsx';
import {AgentPanel} from '../../apps/web/src/statusbar-agent-panels.tsx';
import {useAgentBar} from '../../apps/web/src/statusbar-agent-query.tsx';
import {DesktopResourceWidget} from '../../apps/web/src/desktop-resource-widget.tsx';
import {compactDesktopQuery} from '../../apps/web/src/menubar-state.ts';
import {ViewerApp} from '../../apps/web/src/viewer-app.tsx';
import {installColorSchemeSync} from '../../apps/web/src/color-scheme.ts';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/desktop.css';
import '../../apps/web/src/responsive-shell.css';
import '../../apps/web/src/web-shell.css';
import '../../apps/web/src/mobile-shell.css';

const params=new URLSearchParams(window.location.search);
const path=params.get('path')??'/library',width=Number(params.get('width')??1200),height=Number(params.get('height')??860),mobile=params.get('mobile')==='1';
const app=(applicationForPath(path)??'library') as WebAppId;
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false,refetchInterval:false}}});
// Apps the window asked the desktop to open (`window.__openedApps`), for tests of cross-app buttons (the chat's "설정 ↗").
const opened:[string,string|null][]=[];(window as unknown as {__openedApps:typeof opened}).__openedApps=opened;
const desktop:WebDesktopAPI={agent:false,openApp:(id,openPath)=>{opened.push([id,openPath??null]);},showDesktop:()=>undefined,theme:'harbor',setTheme:()=>undefined,mobile};
const frame:WebWindowAPI={id:'audit-window',app,active:true,acceptingInput:true,setTitle:title=>{const node=document.getElementById('audit-title');if(node)node.textContent=title;},registerCloseGuard:()=>()=>undefined};
document.documentElement.lang='ko';
// The theme as the console applies it (index.html's boot script and main.tsx): the saved choice, else the system scheme.
installColorSchemeSync();
document.body.style.margin='0';

/**
 * /__status/bar and /__status/widget: not an app window but the desktop's status surfaces (menubar.tsx, desktop-resource-widget.tsx)
 * inside the frame, so the audit measures the menu bar items with their popover (opened by the window's prepare step) and the
 * 시스템 리소스 widget with the same checks, reading the same shared metrics as on the desktop.
 */
function StatusSurfaces(){
 return h(MenubarStatusProvider,{health:{ready:true},healthError:false,openApp:()=>undefined,mobile,children:h('div',{className:'desktop-status-audit'},
  h('header',{className:'desktop-topbar'},h(MenubarStatusItems),h(UpdateIndicator,{openApp:()=>undefined})),
  // The widget's layer as web-desktop.tsx picks it: the band on a compact screen, the corner card otherwise.
  h('main',{className:'desktop-workarea','data-widget-layer':matchMedia(compactDesktopQuery).matches?'band':'desktop',style:{position:'relative',minHeight:'760px'}},path==='/__status/widget'?h(DesktopResourceWidget,{openDetails:()=>undefined}):null),
  h(MenubarStatusPopover))});
}
/**
 * /__status/quota: the AI 프로바이더 window with the 구독 한도 popover's content laid out after it, in the popover's own styles and width.
 * Every check of the audit reads the popover too; its place under the menu bar item at real screen widths is statusbar-ui.test.ts's.
 */
function QuotaSurface(){
 const view=useAgentBar(true);
 return h(Fragment,null,h(MemoryRouter,{initialEntries:['/model-connections']},h(AppRoutes)),
  h('div',{id:'audit-quota',className:'menubar-popover',role:'region','aria-labelledby':'audit-quota-title',style:{position:'static',display:'grid',width:'min(344px, 100%)',maxHeight:'none',opacity:1,transform:'none'}},
   h('div',{className:'menubar-sheet'},h(AgentPanel,{item:'quota',titleId:'audit-quota-title',view,now:Date.now(),actions:{monitor:()=>undefined,app:()=>undefined,chat:()=>undefined}}))));
}
function Window(){
 return h('div',{className:'web-desktop app-shell','data-theme':'harbor','data-input-mode':'pointer','data-shell':mobile?'mobile':'desktop',style:{display:'block',height:'auto',minHeight:'100vh',padding:'0'}},
  h('div',{className:'desktop-stage','data-shared-canvas':'true',style:{position:'relative',width:'100%',height:'100vh'}},
   h('section',{id:'audit-window',className:'desktop-window','data-app':app,'data-active':'true','data-maximized':'false','data-frame':mobile?'none':undefined,
    style:{'--window-x':'0px','--window-y':'0px','--window-w':width+'px','--window-h':height+'px','--window-z':1} as Record<string,string|number>},
    mobile?null:h('header',{className:'desktop-window-titlebar'},h('div',{className:'desktop-window-title'},h('span',{id:'audit-title'},app))),
    h('div',{className:'desktop-window-content',id:'audit-content'},
     // /__shared…: the page of a viewer (viewer.html), which is no app window either but has the same type, buttons and colours.
     path.startsWith('/__shared')?h(ViewerApp,{at:path.replace('/__','/')}):path==='/__status/quota'?h(QuotaSurface):path.startsWith('/__status/')?h(StatusSurfaces):h(MemoryRouter,{initialEntries:[path]},h(AppRoutes))))));
}
createRoot(document.getElementById('root')!).render(h(StrictMode,null,h(QueryClientProvider,{client},
 h(WebDesktopContext.Provider,{value:desktop},h(WebWindowContext.Provider,{value:frame},
  h(SystemMetricsProvider,{enabled:true,children:h(SystemMemoryProvider,{enabled:true,children:h(Window)})}))))));
