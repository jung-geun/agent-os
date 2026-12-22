import {studioConsolePath,type StudioSavedEvent} from '@agent-os/contracts/studio';
import {StudioKindIcon} from './studio-icons.tsx';
import {studioKindLabels} from './studio-model.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './studio-card.css';

/** An artifact the run made or changed (event artifact.saved), in the conversation. The address is made from the id, never taken from the event. */
export function ArtifactCard({saved}:{saved:StudioSavedEvent}){
 const desktop=useWebDesktop(),path=studioConsolePath(saved.artifactId),text=studioKindLabels[saved.kind]+' · 버전 '+saved.version+(saved.action==='created'?' · 새로 만듦':' · 새 버전');
 return <section className="studio-chat-card" aria-label={'아티팩트: '+saved.title}>
  <span className="studio-chat-card-mark"><StudioKindIcon kind={saved.kind} size={20}/></span>
  <span className="studio-chat-card-text"><strong>{saved.title}</strong><small>{text}</small></span>
  <a href={path} onClick={event=>{if(desktop&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey){event.preventDefault();desktop.openApp('studio',path);}}}>열기</a>
 </section>;
}
