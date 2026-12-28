import {useId,useRef,useState,type RefObject} from 'react';
import type {StudioArtifact,StudioStructuredKind,StudioVersionContent} from '@agent-os/contracts/studio';
import type {ExportFormat} from './studio-export.ts';
import {StudioPrint} from './studio-print.tsx';
import {UiModal} from './ui-modal.tsx';

/* "내보내기" of a structured artifact (docs/artifacts.md). The writers are loaded when the first file is asked for; nothing leaves this browser. */
interface Choice {format:ExportFormat|'pdf';label:string;text:string}
const pdf:Choice={format:'pdf',label:'PDF',text:'브라우저의 인쇄 창이 열립니다. 대상에서 “PDF로 저장”을 고르세요. 화면에 보이는 글꼴과 모양 그대로 나옵니다.'};
export const exportChoices:Readonly<Record<StudioStructuredKind,readonly Choice[]>>={
 document:[{format:'docx',label:'Word (DOCX)',text:'제목·목록·표·인용·코드를 편집할 수 있습니다. 다이어그램은 소스 글로 들어갑니다.'},{format:'md',label:'Markdown',text:'원본 글 그대로입니다.'},{format:'html',label:'HTML',text:'스크립트가 없는 한 파일입니다. 다이어그램은 소스 글로 들어갑니다.'},pdf],
 slides:[{format:'pptx',label:'PowerPoint (PPTX)',text:'글·도형·차트와 발표 메모를 편집할 수 있습니다. 슬라이드 안의 표는 줄글로 들어갑니다.'},{...pdf,text:'슬라이드 한 장이 한 쪽입니다. 인쇄 창의 대상에서 “PDF로 저장”을 고르세요. 발표 메모는 들어가지 않습니다.'}],
 spreadsheet:[{format:'xlsx',label:'Excel (XLSX)',text:'수식과 서식을 담습니다. AgentOS가 계산하지 못하는 수식은 저장된 값으로 바꿉니다.'},{format:'csv',label:'CSV',text:'계산한 값만 담습니다. 시트가 여럿이면 ZIP입니다. =, +, -, @로 시작하는 글 앞에는 작은따옴표를 붙입니다.'}],
 data:[{format:'csv',label:'CSV',text:'표 전체입니다. =, +, -, @로 시작하는 글 앞에는 작은따옴표를 붙입니다.'},{format:'svg',label:'차트 SVG',text:'차트 그림입니다. 여럿이면 ZIP입니다.'}],
 whiteboard:[{format:'svg',label:'SVG',text:'크기를 바꿔도 선명한 그림입니다.'},{format:'png',label:'PNG',text:'흰 바탕의 그림입니다.'}],
};
export function saveFile(name:string,blob:Blob){const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),10_000);}

export function ExportDialog({artifact,content,onClose,onDone}:{artifact:StudioArtifact&{kind:StudioStructuredKind};content:StudioVersionContent;onClose:()=>void;onDone:(said:string)=>void}){
 const title=useId(),first=useRef<HTMLButtonElement>(null),[busy,setBusy]=useState<string|null>(null),[error,setError]=useState(''),[printing,setPrinting]=useState(false),source=content.files[content.entry]??'';
 const pick=async(format:Choice['format'])=>{
  setError('');
  if(format==='pdf'){setPrinting(true);return;}
  setBusy(format);
  try{const {exportFile}=await import('./studio-export.ts'),{name,blob,notes}=await exportFile(artifact.kind,source,artifact.title,format);saveFile(name,blob);onDone([name+' 파일을 만들었습니다.',...notes].join(' '));}
  catch(reason){setError('파일을 만들지 못했습니다: '+(reason instanceof Error?reason.message:'알 수 없는 오류'));setBusy(null);}
 };
 return <UiModal labelledBy={title} size="md" className="studio-dialog" busy={busy !== null||printing} onClose={onClose} initialFocus={first as RefObject<HTMLElement|null>}>
  <h2 id={title}>버전 {content.version} 내보내기</h2>
  <div className="ui-modal-body studio-dialog-fields">
   <p className="muted studio-note">파일은 이 브라우저에서 만들어집니다. 매크로, 스크립트, 외부에서 불러오는 내용은 들어가지 않습니다.</p>
   {error&&<p role="alert" className="error">{error}</p>}
   <ul className="studio-exports">{exportChoices[artifact.kind].map((choice,index)=><li key={choice.format}><button ref={index?undefined:first} type="button" className="secondary" disabled={busy !== null||printing} onClick={()=>void pick(choice.format)}>{busy===choice.format?'만드는 중…':choice.label}</button><p>{choice.text}</p></li>)}</ul>
  </div>
  {printing&&(artifact.kind==='document'||artifact.kind==='slides')&&<StudioPrint kind={artifact.kind} source={source} title={artifact.title} onDone={()=>{setPrinting(false);onDone('인쇄 창을 닫았습니다. “PDF로 저장”을 골랐다면 파일이 저장되었습니다.');}}/>}
 </UiModal>;
}
