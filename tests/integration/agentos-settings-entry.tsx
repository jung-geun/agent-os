import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {AgentOSSettingsPage} from '../../apps/web/src/agentos-settings-page.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/settings.css';
import '../../apps/web/src/control-panel.css';

// Page used by agentos-settings-browser.test.ts: the real 제어판 → AgentOS 설정 view inside the control panel's detail layout and stylesheets.
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
 <div className="settings-page agent-settings-page control-panel"><div className="control-panel-detail" role="region" aria-label="AgentOS 설정"><h2>AgentOS 설정</h2><AgentOSSettingsPage/></div></div>
</QueryClientProvider>);
