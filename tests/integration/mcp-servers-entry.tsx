import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {McpServersSettings} from '../../apps/web/src/mcp-servers.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/settings.css';
import '../../apps/web/src/control-panel.css';

// Page used by mcp-servers-browser.test.ts: the real 제어판 → MCP 서버 view inside the control panel's detail layout and stylesheets.
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
 <div className="settings-page agent-settings-page control-panel"><div className="control-panel-detail" role="region" aria-label="MCP 서버 설정"><McpServersSettings/></div></div>
</QueryClientProvider>);
