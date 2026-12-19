import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {McpServersSettings} from '../../apps/web/src/mcp-servers.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/settings.css';
import '../../apps/web/src/control-panel.css';

// Page used by mcp-servers-browser.test.ts and mcp-connections-browser.test.ts: the real 도구·스킬 → MCP 서버 view inside the control
// panel's detail layout and stylesheets. With ?window=1 it sits in an app window's content box (`.desktop-window-content`, 900×640 at
// 40,30), where dialogs (ui-modal.tsx) belong to that window instead of the page.
const page=<div className="settings-page agent-settings-page control-panel"><div className="control-panel-detail" role="region" aria-label="MCP 서버 설정"><McpServersSettings/></div></div>;
const inWindow=new URLSearchParams(window.location.search).get('window')==='1';
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
 {inWindow?<div className="desktop-window-content" style={{position:'absolute',left:40,top:30,width:900,height:640,overflow:'auto'}}>{page}</div>:page}
</QueryClientProvider>);
