import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {DiscordPanel} from '../../apps/web/src/agent-chat-settings.tsx';
import '../../apps/web/src/agent-chat.css';

// Page used by discord-users-browser.test.ts: the real Discord settings (user picker included) inside the real chat stylesheet.
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient()}><div className="agent-chat-frame"><div className="agent-chat"><DiscordPanel/></div></div></QueryClientProvider>);
