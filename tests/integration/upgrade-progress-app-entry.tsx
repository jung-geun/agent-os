import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {useUpgradeStatus} from '../../apps/web/src/agent-upgrade-status.ts';
import {UpgradeProgressOverlay} from '../../apps/web/src/upgrade-progress.tsx';

/*
 * Page used by upgrade-progress-restart-browser.test.ts: the overlay next to a second observer of the same status query (the
 * notification bell does that in the real desktop), with the app's query defaults and no test hooks into the query client.
 */
function Bell(){const status=useUpgradeStatus();return <p id="bell">{status.data?.busy?'busy':'idle'}</p>;}
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
const counter=Number(window.sessionStorage.getItem('test:documents')??'0')+1;
window.sessionStorage.setItem('test:documents',String(counter));
document.title='loaded '+counter;
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><Bell/><UpgradeProgressOverlay/></QueryClientProvider>);
