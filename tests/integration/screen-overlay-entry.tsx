import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {useSharedDesktop} from '../../apps/web/src/use-shared-desktop.ts';
import {feedScreenOverlay} from '../../apps/web/src/screen-overlay-store.ts';
import {ScreenOverlayLayer} from '../../apps/web/src/screen-overlay-layer.tsx';
import '../../apps/web/src/agent-screen-monitor.css';

// Page used by screen-overlay-browser.test.ts: the real overlay layer inside the real viewer containers, fed by the real shared desktop client.
const picture=(width:number,height:number,fill:string)=>'data:image/svg+xml,'+encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${fill}"/><rect x="40" y="40" width="300" height="60" fill="#fff"/></svg>`);
export const guestId='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a0c';
function Harness(){
 const [clientId]=useState(()=>crypto.randomUUID());
 useSharedDesktop(clientId,{onEvent:feedScreenOverlay});
 return <main style={{padding:8,maxWidth:900}}>
  <figure className="agent-screen-viewport" id="screen-view"><div className="agent-screen-image"><img src={picture(1280,720,'#d9e6f2')} width={1280} height={720} alt="화면"/><ScreenOverlayLayer target="screen" width={1280} height={720}/></div><figcaption>AgentOS 화면</figcaption></figure>
  <figure className="agent-screen-viewport" id="guest-view"><div className="guest-computer-surface" data-owner-control="true" tabIndex={0}><img src={picture(1280,800,'#e8dfd0')} width={1280} height={800} alt="게스트"/><ScreenOverlayLayer target="computer" computerId={guestId} width={1280} height={800} humanInput/></div><figcaption>게스트 컴퓨터</figcaption></figure>
 </main>;
}
createRoot(document.getElementById('root')!).render(<Harness/>);
