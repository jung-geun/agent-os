import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {UpgradeProgressOverlay} from '../../apps/web/src/upgrade-progress.tsx';

// Page used by upgrade-progress-browser.test.ts: only the overlay, with a query client the test can poke.
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
(window as unknown as {__client:QueryClient}).__client=client;
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><UpgradeProgressOverlay/></QueryClientProvider>);
