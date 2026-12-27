import {createRoot} from 'react-dom/client';
import {MeetListen} from '../../apps/web/src/meet-listen.tsx';
import '../../apps/web/src/style.css';
import '../../apps/web/src/meet.css';
createRoot(document.getElementById('root')!).render(<div style={{container:'app-window / inline-size'}}><MeetListen event={{id:'tarsus-meet',title:'가짜 회의',start:'2026-12-27T08:00:00Z',end:'2026-12-27T09:00:00Z',link:'https://meet.google.com/abc-defg-hij'}} close={()=>undefined}/></div>);
