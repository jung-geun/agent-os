import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createRoot} from 'react-dom/client';
import {BrowserRouter,Route,Routes} from 'react-router';
import {SignIn} from '../../apps/web/src/sign-in.tsx';
import {LoginSecuritySettings} from '../../apps/web/src/login-security.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/layout.css';
import '../../apps/web/src/desktop.css';
import '../../apps/web/src/sign-in.css';
import '../../apps/web/src/responsive-shell.css';
import '../../apps/web/src/settings.css';

// Page used by auth-login-ui.test.ts: the real sign-in page (/sign-in) or the real 로그인 보안 settings (/settings) inside a container named
// like a desktop window (app-window), with the real stylesheets. The server routes are scripted by the test.
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
const settings=window.location.pathname==='/settings';
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}>{settings
 ?<div id="window" style={{containerType:'inline-size',containerName:'app-window',boxSizing:'border-box',width:'100%',padding:'16px'}}><div className="settings-page"><LoginSecuritySettings/></div></div>
 :<BrowserRouter><Routes><Route path="*" element={<SignIn/>}/></Routes></BrowserRouter>}</QueryClientProvider>);
