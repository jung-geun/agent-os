import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router';
import {ToolsSkillsPage} from '../../apps/web/src/tools-skills.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/settings.css';

// Page used by tools-skills-browser.test.ts: the real 도구·스킬 window content; the start route comes from the location hash.
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
 <MemoryRouter initialEntries={[location.hash.slice(1)||'/tools']}><ToolsSkillsPage/></MemoryRouter>
</QueryClientProvider>);
