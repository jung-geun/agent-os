import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {installColorSchemeSync} from './color-scheme.ts';
import {ViewerApp} from './viewer-app.tsx';
import './style.css';
import './layout.css';

/* Entry of viewer.html: the page of signed-in viewers of a shared artifact. Not the console: no desktop, no service worker, no owner API. */
installColorSchemeSync();
const root=document.getElementById('root');
if(root)createRoot(root).render(<StrictMode><ViewerApp/></StrictMode>);
// A page the browser kept in memory may show what is no longer shared.
window.addEventListener('pageshow',event=>{if(event.persisted)window.location.reload();});
