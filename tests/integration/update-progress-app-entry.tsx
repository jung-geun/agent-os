import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {AgentUpdatePanel} from '../../apps/web/src/plugins/agent-update/panel.tsx';
import {UpdateIndicator} from '../../apps/web/src/update-indicator.tsx';
import {installColorSchemeSync} from '../../apps/web/src/color-scheme.ts';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/desktop.css';
import '../../apps/web/src/responsive-shell.css';

/*
 * Page used by update-progress-browser.test.ts: 설정 › 업데이트 under a menu bar with the update item, with the app's query defaults, and
 * a field of another window (a message being written) that a reload would lose. Counts the documents of this tab.
 */
installColorSchemeSync();
const opened:string[]=[];(window as unknown as {__opened:string[]}).__opened=opened;
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
const counter=Number(window.sessionStorage.getItem('test:documents')??'0')+1;
window.sessionStorage.setItem('test:documents',String(counter));
document.title='loaded '+counter;
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}>
 <div className="web-desktop app-shell" data-theme="harbor" data-shell="desktop" style={{display:'block',height:'auto',minHeight:'100vh'}}>
  <header className="desktop-topbar"><UpdateIndicator openApp={(app,path)=>{opened.push(app+' '+path);}}/></header>
  <main style={{padding:12}}><AgentUpdatePanel/><label>메시지<textarea id="draft"/></label><label>비밀번호<input id="password" type="password"/></label></main>
 </div>
</QueryClientProvider>);
