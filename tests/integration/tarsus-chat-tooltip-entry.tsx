import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {ChatHeader} from '../../apps/web/src/agent-chat-header.tsx';
import {MenubarStatusItems,MenubarStatusPopover,MenubarStatusProvider} from '../../apps/web/src/menubar.tsx';
import {SystemMetricsProvider} from '../../apps/web/src/system-metrics-query.tsx';
import {WebDesktopContext} from '../../apps/web/src/web-desktop-context.tsx';
const mobile=new URLSearchParams(location.search).has('mobile');
const noop=()=>{};
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><WebDesktopContext.Provider value={{agent:true,mobile,theme:'harbor',setTheme:noop,openApp:noop,showDesktop:noop}}><SystemMetricsProvider enabled={false}>
 <MenubarStatusProvider health={{ready:true}} healthError={false} openApp={noop}><div className="desktop-topbar"><MenubarStatusItems/></div><MenubarStatusPopover/></MenubarStatusProvider>
 <main><ChatHeader title="긴 대화 제목" state={undefined} channel={null} crumb={null} sessionId="test" subsession={true} live="live" reconnect={noop} sideView={null} sources={0} tasks={{total:0,live:0}} onSources={noop} onTasks={noop} onSession={noop} changes={0} onChanges={noop} listOpen={false} setListOpen={noop}/></main>
 <div className="desktop-taskbar">bar</div>
 </SystemMetricsProvider></WebDesktopContext.Provider></QueryClientProvider>);
