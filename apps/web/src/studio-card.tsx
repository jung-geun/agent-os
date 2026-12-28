import {lazy,Suspense,useId,useState} from 'react';
import {studioConsolePath,type StudioSavedEvent} from '@agent-os/contracts/studio';
import {StudioKindIcon} from './studio-icons.tsx';
import {studioKindLabels} from './studio-model.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './studio-card.css';

const ChatPreview=lazy(()=>import('./studio-chat-preview.tsx'));

/** An artifact the run made or changed (event artifact.saved), in the conversation. The address is made from the id, never taken from the event. */
export function ArtifactCard({saved}:{saved:StudioSavedEvent}){
 const panel=useId(),[expanded,setExpanded]=useState<string|null>(null),key=saved.artifactId+':'+saved.version,open=expanded===key;
 const desktop=useWebDesktop(),path=studioConsolePath(saved.artifactId),text=studioKindLabels[saved.kind]+' · 버전 '+saved.version+(saved.action==='created'?' · 새로 만듦':' · 새 버전');
 return <section className="studio-chat-card" aria-label={'아티팩트: '+saved.title} data-expanded={open||undefined}>
  <div className="studio-chat-card-head">
   <span className="studio-chat-card-mark"><StudioKindIcon kind={saved.kind} size={20}/></span>
   <span className="studio-chat-card-text"><strong>{saved.title}</strong><small>{text}</small></span>
   <div className="studio-chat-card-actions">
    <button type="button" aria-controls={panel} aria-expanded={open} onClick={()=>setExpanded(open?null:key)}>{open?'미리보기 닫기':'미리보기'}</button>
    <a href={path} onClick={event=>{if(desktop&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey){event.preventDefault();desktop.openApp('studio',path);}}}>열기</a>
   </div>
  </div>
  <div className="studio-chat-card-preview" id={panel} hidden={!open}>{open&&<Suspense fallback={<p role="status">미리보기를 불러오는 중…</p>}><ChatPreview key={key} saved={saved}/></Suspense>}</div>
 </section>;
}
