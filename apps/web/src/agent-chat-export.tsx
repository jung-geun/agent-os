import {useRef} from 'react';

const formats=[
 {format:'md',label:'Markdown',hint:'.md · 문서·메모용'},
 {format:'html',label:'HTML',hint:'.html · 브라우저에서 열기'},
 {format:'pdf',label:'PDF',hint:'.pdf · 공유·보관용'},
 {format:'json',label:'JSON',hint:'.json · 모든 기록 원본'},
 {format:'trajectory',label:'Trajectory',hint:'.jsonl · 단계별 도구 호출 기록'},
] as const;
/** The redacted copies for handing to someone else (native-share.ts): secrets masked, no reasoning. */
const redacted=[
 {format:'md',label:'Markdown',hint:'.md · 비밀값 가림'},
 {format:'html',label:'HTML',hint:'.html · 비밀값 가림'},
] as const;

/**
 * Downloads the conversation as a file. The server builds it, so the file holds the whole conversation, not just what is on screen.
 * The one export place of the chat: the full record in five formats, and the redacted copies for sharing (these used to be in the
 * session list's ⋯ menu as well).
 */
export function ExportMenu({sessionId}:{sessionId:string}){
 const menu=useRef<HTMLDetailsElement>(null),base='/api/native-agent/sessions/'+encodeURIComponent(sessionId);
 const close=()=>{if(menu.current)menu.current.open=false;};
 return <details ref={menu} className="chat-export" onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false;}}>
  <summary className="chat-icon-button chat-header-symbol" aria-label="내보내기" title="내보내기"><svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13V2.5M6.5 6 10 2.5 13.5 6M4 11v5a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 16 16v-5"/></svg></summary>
  <ul role="menu" aria-label="내보내기 형식">
   <li role="presentation" className="chat-export-group">전체 기록</li>
   {formats.map(({format,label,hint})=><li key={format} role="none">
    <a role="menuitem" href={base+'/export?format='+format} download onClick={close}><strong>{label}</strong><small>{hint}</small></a>
   </li>)}
   <li role="separator" className="chat-export-separator"/>
   <li role="presentation" className="chat-export-group">공유용 · 비밀값 가림</li>
   {redacted.map(({format,label,hint})=><li key={'share-'+format} role="none">
    <a role="menuitem" href={base+'/share/export?format='+format} download onClick={close}><strong>{label}</strong><small>{hint}</small></a>
   </li>)}
  </ul>
 </details>;
}
