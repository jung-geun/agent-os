import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router';
import {ModelConnectionsSettings} from '../../apps/web/src/model-connections.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';

// Page used by provider-add-flow-browser.test.ts: the real AI provider screen (connected accounts + 프로바이더 추가) with the real stylesheets.
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter initialEntries={['/model-connections']}><main style={{padding:'16px',boxSizing:'border-box'}}><ModelConnectionsSettings/></main></MemoryRouter></QueryClientProvider>);
