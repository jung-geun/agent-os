import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router';
import {ActivityPage} from '../../apps/web/src/activity.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/settings.css';

// Page used by activity-browser.test.ts: the real 활동 window content; the start route comes from the location hash.
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
 <MemoryRouter initialEntries={[location.hash.slice(1)||'/activity']}><ActivityPage/></MemoryRouter>
</QueryClientProvider>);
