import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {RemoteVmSettings} from '../../apps/web/src/remote-vm.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/settings.css';
import '../../apps/web/src/control-panel.css';

// Page used by remote-vm-totp-browser.test.ts: the real 설정 → 원격 VM view.
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
 <div className="settings-page agent-settings-page control-panel"><div className="control-panel-detail"><RemoteVmSettings/></div></div>
</QueryClientProvider>);
