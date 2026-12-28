import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {MemoryRouter} from 'react-router';
import {AppRoutes} from '../../apps/web/src/app-routes.tsx';
import {ArtifactCard} from '../../apps/web/src/studio-card.tsx';
import {WebDesktopContext,WebWindowContext,type WebDesktopAPI} from '../../apps/web/src/web-desktop-context.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/desktop.css';

// Page used by studio-viewer-browser.test.ts: the real artifact windows; the start route comes from the location hash ("#card": the chat card).
const opened:[string,string|undefined][]=[];Object.assign(window,{opened});
// The window's close guards, as the desktop runs them before it closes a window.
const guards=new Set<()=>Promise<void>>();Object.assign(window,{closeWindow:()=>Promise.all([...guards].map(guard=>guard())).then(()=>'closed',(reason:Error)=>reason.message)});
const desktop:WebDesktopAPI={agent:false,openApp:(id,path)=>{opened.push([id,path]);},showDesktop:()=>undefined,theme:'harbor',setTheme:()=>undefined};
const start=decodeURIComponent(location.hash.slice(1))||'/studio';
document.documentElement.setAttribute('data-color-scheme','light');
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}})}>
 <WebDesktopContext.Provider value={desktop}><WebWindowContext.Provider value={{id:'w',app:'studio',active:true,acceptingInput:true,setTitle:title=>{document.title=title;},registerCloseGuard:guard=>{guards.add(guard);return()=>{guards.delete(guard);};}}}>
  <div className="web-desktop app-shell" data-theme="harbor" style={{display:'block'}}><div className="desktop-window-content" style={{height:'100vh',overflow:'auto'}}>
   {start.startsWith('card')?<ArtifactCard saved={{artifactId:start.split(':')[1]??'00000000-0000-4000-8000-000000000001',version:2,title:'<img src=x> 보고서',kind:start==='card'?'slides':'web',action:'updated',path:'https://evil.example/'}}/>:<MemoryRouter initialEntries={[start]}><AppRoutes/></MemoryRouter>}
  </div></div></WebWindowContext.Provider></WebDesktopContext.Provider></QueryClientProvider>);
