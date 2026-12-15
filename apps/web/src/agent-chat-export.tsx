import {useRef} from 'react';

const formats=[
 {format:'md',label:'Markdown',hint:'.md · 문서·메모용'},
 {format:'html',label:'HTML',hint:'.html · 브라우저에서 열기'},
 {format:'pdf',label:'PDF',hint:'.pdf · 공유·보관용'},
 {format:'json',label:'JSON',hint:'.json · 모든 기록 원본'},
 {format:'trajectory',label:'Trajectory',hint:'.jsonl · 단계별 도구 호출 기록'},
] as const;

/** Downloads the conversation as a file. The server builds it, so the file holds the whole conversation, not just what is on screen. */
export function ExportMenu({sessionId}:{sessionId:string}){
 const menu=useRef<HTMLDetailsElement>(null);
 return <details ref={menu} className="chat-export" onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false;}}>
  <summary className="chat-icon-button" title="이 대화를 파일로 내보냅니다">내보내기</summary>
  <ul role="menu" aria-label="내보내기 형식">
   {formats.map(({format,label,hint})=><li key={format} role="none">
    <a role="menuitem" href={'/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/export?format='+format} download onClick={()=>{if(menu.current)menu.current.open=false;}}>
     <strong>{label}</strong><small>{hint}</small>
    </a>
   </li>)}
  </ul>
 </details>;
}
