import {MemberHome} from './member-home.tsx';
import React,{useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {BrowserRouter,Routes,Route,useLocation} from 'react-router';
import {SignIn} from './sign-in.tsx';
import {Consent} from './consent.tsx';
import {installStaleChunkListener} from './stale-chunk.ts';
import {installColorSchemeSync} from './color-scheme.ts';
import {WebDesktop} from './web-desktop.tsx';
import './style.css';
import './layout.css';
import './desktop.css';
import './sign-in.css';
import './responsive-shell.css';
import './mobile-shell.css';
installStaleChunkListener();
// The root's data-color-scheme was set by index.html before the first paint; this keeps it in step with the setting and the system.
installColorSchemeSync();
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
function EnterDesktop(){const location=useLocation();useEffect(()=>window.location.replace(location.pathname+location.search),[location.pathname,location.search]);return <p role="status">데스크톱 여는 중…</p>;}
const root=document.getElementById('root');if(root){const authenticationPage=['/sign-in','/consent'].includes(window.location.pathname);createRoot(root).render(<React.StrictMode><QueryClientProvider client={client}>{window.location.pathname==='/member'?<MemberHome/>:authenticationPage?<BrowserRouter><Routes><Route path="/sign-in" element={<SignIn/>}/><Route path="/consent" element={<Consent/>}/><Route path="*" element={<EnterDesktop/>}/></Routes></BrowserRouter>:<WebDesktop/>}</QueryClientProvider></React.StrictMode>);}
if(location.pathname!=='/member'&&import.meta.env.PROD&&'serviceWorker' in navigator&&window.isSecureContext)window.addEventListener('load',()=>{void navigator.serviceWorker.register('/sw.js').catch(()=>undefined);});
