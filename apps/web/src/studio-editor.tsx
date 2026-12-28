import {useCallback,useEffect,useId,useMemo,useRef,useState,type ComponentType,type RefObject} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {isStructuredKind,studioContentProblem,studioContentSchemas,StudioDetail,studioFilesBytes,studioLimits,StudioSaved,type StudioArtifact,type StudioDocument,type StudioStructuredKind,type StudioVersionContent} from '@agent-os/contracts/studio';
import {api,ApiError} from './api.ts';
import {MacButton} from './mac-app/index.ts';
import {readDocument,writeDocument,type DocBlock} from './studio-document.ts';
import {BoardEditor} from './studio-edit-board.tsx';
import {DataEditor} from './studio-edit-data.tsx';
import {DocumentEditor} from './studio-edit-document.tsx';
import type {EditorProps} from './studio-edit-parts.tsx';
import {SheetEditor} from './studio-edit-sheet.tsx';
import {SlidesEditor} from './studio-edit-slides.tsx';
import {historyOf,useHistory} from './studio-history.ts';
import {StudioToolButton} from './studio-icons.tsx';
import {readDraft,rememberDraft} from './studio-model.ts';
import {UiModal} from './ui-modal.tsx';
import {useWebWindow,useWindowCloseGuard} from './web-desktop-context.tsx';

/*
 * Editing a structured artifact in its window (docs/artifacts.md): undo and redo, one new version for a save, what to do when someone else
 * saved meanwhile, and a question before anything unsaved is left. What is not saved is also kept as a draft of this tab, so a closed
 * window or a reload loses nothing. Loaded when the first editor opens.
 */
type Props=EditorProps<unknown>;
interface Kind {read(content:unknown):unknown;write(value:unknown):unknown;Editor:ComponentType<Props>}
/** Each kind's content (checked by its schema), what its editor works on, and back. */
const kindOf=<Content,Value>(read:(content:Content)=>Value,write:(value:Value)=>Content,Editor:ComponentType<EditorProps<Value>>):Kind=>({read,write,Editor} as unknown as Kind);
const plain=<Value,>(Editor:ComponentType<EditorProps<Value>>)=>kindOf<Value,Value>(value=>value,value=>value,Editor);
const kinds:Readonly<Record<StudioStructuredKind,Kind>>={
 document:kindOf<StudioDocument,readonly DocBlock[]>(readDocument,writeDocument,DocumentEditor),
 slides:plain(SlidesEditor),spreadsheet:plain(SheetEditor),data:plain(DataEditor),whiteboard:plain(BoardEditor),
};
const problem=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const parse=(kind:StudioStructuredKind,source:string)=>{try{const parsed=studioContentSchemas[kind].safeParse(JSON.parse(source));return parsed.success?parsed.data:null;}catch{return null;}};
/** Indented like the agent writes it, or without spaces when only that fits. */
const textOf=(content:unknown,entry:string)=>{const text=JSON.stringify(content,null,1);return studioFilesBytes({[entry]:text})>studioLimits.versionBytes?JSON.stringify(content):text;};
const itemPath=(id:string)=>'/api/studio/artifacts/'+encodeURIComponent(id);
/** Asks before the editor is left with unsaved changes, then goes on; at once when there are none. */
export type LeaveEditor=(go:()=>void)=>void;

export interface StudioEditorProps {artifact:StudioArtifact;/** The version edited; `content.version` is what a save is based on. */content:StudioVersionContent;leaveRef:RefObject<LeaveEditor|null>;onSaved:(saved:StudioSaved,said:string)=>void;onClose:()=>void;onOther:(id:string)=>void}
export default function StudioEditor(props:StudioEditorProps){
 const {artifact,content}=props,kind=artifact.kind,[restored,setRestored]=useState(()=>{const draft=readDraft(artifact.id);return draft&&draft.baseVersion===content.version?draft:null;});
 if(!isStructuredKind(kind))return null;
 const base=parse(kind,content.files[content.entry]??''),draft=restored?parse(kind,restored.text):null;
 if(!base)return <div className="studio-edit-problem"><p role="alert" className="error">내용이 형식에 맞지 않아 편집할 수 없습니다. 코드 보기에서 원본을 확인하세요.</p><MacButton role="secondary" onClick={props.onClose}>닫기</MacButton></div>;
 if(restored&&!draft)return <div className="studio-edit-problem"><p role="alert" className="error">저장하지 않은 편집을 다시 열 수 없습니다. 내용은 아래에 그대로 있습니다. 필요하면 복사해 두세요.</p><textarea readOnly rows={8} aria-label="저장하지 않은 편집의 원본" value={restored.text}/><MacButton role="destructive" onClick={()=>{rememberDraft(artifact.id,null);setRestored(null);}}>이 편집을 버리고 버전 {content.version}에서 시작</MacButton></div>;
 return <Editing {...props} kind={kind} base={base} draft={draft}/>;
}

function Editing({artifact,content,leaveRef,onSaved,onClose,onOther,kind,base,draft}:StudioEditorProps&{kind:StudioStructuredKind;base:unknown;draft:unknown}){
 const cache=useQueryClient(),frame=useWebWindow(),{id}=artifact,{entry,version}=content,{read,write,Editor}=kinds[kind],first=useRef<unknown>(null);
 const {history,latest,change,undo,redo}=useHistory<unknown>(()=>{first.current=read(base);return draft?historyOf(read(draft),[first.current]):historyOf(first.current);});
 const dirty=history.now!==first.current,root=useRef<HTMLElement>(null),settled=useRef(false),field=useId();
 const [note,setNote]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[said,setSaid]=useState(draft?'저장하지 않은 편집을 이어서 엽니다.':''),[newer,setNewer]=useState<number|null>(null),[leaving,setLeaving]=useState<{go:()=>void;stay:()=>void}|null>(null);
 const store=useCallback(()=>{if(!settled.current)rememberDraft(id,latest.current.now===first.current?null:{path:entry,text:textOf(write(latest.current.now),entry),baseVersion:version});},[id,entry,version,latest,write]);
 // The draft follows a short while behind; leaving the page or the window writes it at once.
 useEffect(()=>{const timer=setTimeout(store,500);return()=>clearTimeout(timer);},[history.now,store]);
 useEffect(()=>{window.addEventListener('pagehide',store);return()=>{window.removeEventListener('pagehide',store);store();};},[store]);
 useEffect(()=>{if(!dirty)return;const warn=(event:BeforeUnloadEvent)=>{store();event.preventDefault();};window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);},[dirty,store]);
 // The editor takes the focus of the button that opened it.
 useEffect(()=>{root.current?.focus({preventScroll:true});},[]);
 const finish=()=>{settled.current=true;rememberDraft(id,null);};
 const leave=useCallback<LeaveEditor>(go=>{if(latest.current.now===first.current)go();else setLeaving({go,stay:()=>undefined});},[latest]);
 useEffect(()=>{leaveRef.current=leave;return()=>{if(leaveRef.current===leave)leaveRef.current=null;};},[leave,leaveRef]);
 // Closing the window asks too, unless nobody can see the question: then the draft stays and is opened again next time.
 useWindowCloseGuard(()=>new Promise<void>((done,fail)=>{
  if(latest.current.now===first.current||frame?.active===false){store();done();return;}
  setLeaving({go:done,stay:()=>fail(new Error('저장하지 않은 편집이 있어 창을 열어 두었습니다.'))});
 }));

 const save=async(baseVersion:number)=>{
  // A cell being typed into gives up its text first.
  const focused=document.activeElement;if(focused instanceof HTMLElement&&root.current?.contains(focused)&&focused.matches('input,textarea')){focused.blur();focused.focus({preventScroll:true});}
  if(latest.current.now===first.current){setSaid('바뀐 내용이 없습니다.');return;}
  const text=textOf(write(latest.current.now),entry),wrong=studioContentProblem(kind,{[entry]:text},entry);
  if(studioFilesBytes({[entry]:text})>studioLimits.versionBytes){setError('한 버전은 '+studioLimits.versionBytes/1024/1024+' MB까지입니다. 그림이나 내용을 줄여 주세요. 편집한 내용은 그대로 있습니다.');return;}
  if(wrong){setError(wrong.split(' 형식: ')[0]!);return;}
  setBusy(true);setError('');
  try{
   const saved=StudioSaved.parse(await api(itemPath(id)+'/versions',{files:{[entry]:text},entry,baseVersion,...note.trim()?{note:note.trim()}:{}}));
   finish();onSaved(saved,saved.changed?'버전 '+saved.version.version+'(으)로 저장했습니다.':'바뀐 내용이 없어 새 버전을 만들지 않았습니다.');
  }catch(reason){
   store();
   if(reason instanceof ApiError&&reason.status===409&&reason.code==='revision_conflict')try{setNewer(StudioDetail.parse(await api(itemPath(id))).artifact.currentVersion);void cache.invalidateQueries({queryKey:['studio','item',id]});}catch(again){setError(problem(again));}
   else setError(problem(reason));
  }finally{setBusy(false);}
 };
 const saveApart=async()=>{
  setBusy(true);setError('');
  try{
   const saved=StudioSaved.parse(await api('/api/studio/artifacts',{title:artifact.title.slice(0,studioLimits.titleChars-8)+' (내 편집)',kind,entry,content:textOf(write(latest.current.now),entry),note:'버전 '+version+'에서 편집한 내용을 따로 저장함'}));
   finish();void cache.invalidateQueries({queryKey:['studio','list']});onOther(saved.artifact.id);
  }catch(reason){setError(problem(reason));}finally{setBusy(false);}
 };
 const notify=useCallback((text:string)=>setSaid(text),[]);
 const body=useMemo(()=><Editor value={history.now} change={change} notify={notify}/>,[Editor,history.now,change,notify]);
 return <section ref={root} className="studio-editing" aria-label={artifact.title+' 편집'} tabIndex={-1} onKeyDown={event=>{
  if(event.defaultPrevented||event.nativeEvent.isComposing||!(event.ctrlKey||event.metaKey)||event.altKey||leaving)return;
  const key=event.key.toLowerCase();
  // The note is not part of the content: it keeps the browser's own undo.
  if((event.target as Element).id===field&&key!=='s')return;
  if(key==='z'){event.preventDefault();if(event.shiftKey)redo();else undo();}
  else if(key==='y'){event.preventDefault();redo();}
  else if(key==='s'){event.preventDefault();if(!busy&&newer === null)void save(version);}
 }}>
  <div className="studio-edit-head">
   <StudioToolButton tool="undo" label="실행 취소" disabled={!history.past.length} onClick={undo}/><StudioToolButton tool="redo" label="다시 실행" disabled={!history.future.length} onClick={redo}/>
   <span className="studio-edit-state">버전 {version}에서 편집 중{dirty?' · 저장하지 않은 변경 있음':''}</span>
   <label htmlFor={field}>메모</label><input id={field} type="text" maxLength={studioLimits.noteChars} value={note} placeholder="무엇을 바꿨는지 (선택)" onChange={event=>setNote(event.target.value)}/>
   <MacButton role="secondary" disabled={busy} onClick={()=>leave(onClose)}>편집 끝내기</MacButton><MacButton disabled={busy} onClick={()=>void save(version)}>{busy?'저장 중…':'새 버전으로 저장'}</MacButton>
  </div>
  {error&&<p role="alert" className="error studio-line-note">{error}</p>}
  {newer !== null&&<div className="studio-banner" role="alert"><span>편집을 시작한 뒤 새 버전({newer})이 저장되어 바로 저장하지 않았습니다. 편집한 내용은 그대로 있습니다. 버전 {newer} 위에 저장하면 내 내용이 최신이 되고, 그 버전도 버전 목록에 남습니다.</span>
   <MacButton small role="secondary" disabled={busy} onClick={()=>void save(newer)}>버전 {newer} 위에 저장</MacButton><MacButton small role="secondary" disabled={busy} onClick={()=>void saveApart()}>새 아티팩트로 저장</MacButton><MacButton small role="secondary" disabled={busy} onClick={()=>setNewer(null)}>계속 편집</MacButton></div>}
  {said&&<p role="status" className="studio-line-note studio-edit-said"><span>{said}</span> <button type="button" className="link" onClick={()=>setSaid('')}>알림 닫기</button></p>}
  <div className="studio-edit-body">{body}</div>
  {leaving&&<LeaveDialog onStay={()=>{leaving.stay();setLeaving(null);}} onKeep={()=>{store();setLeaving(null);leaving.go();}} onDrop={()=>{finish();setLeaving(null);leaving.go();}}/>}
 </section>;
}
function LeaveDialog({onStay,onKeep,onDrop}:{onStay:()=>void;onKeep:()=>void;onDrop:()=>void}){
 const title=useId(),text=useId(),stay=useRef<HTMLButtonElement>(null);
 return <UiModal labelledBy={title} describedBy={text} size="md" className="studio-dialog" onClose={onStay} initialFocus={stay as RefObject<HTMLElement|null>}>
  <h2 id={title}>저장하지 않은 편집</h2>
  <p className="ui-modal-body studio-dialog-fields" id={text}>아직 새 버전으로 저장하지 않은 변경이 있습니다. 초안으로 두면 이 탭에서 다시 열 때 이어서 편집할 수 있습니다.</p>
  <div className="studio-dialog-actions"><button type="button" className="danger" onClick={onDrop}>변경 버리기</button><button type="button" className="secondary" onClick={onKeep}>초안으로 두고 나가기</button><button ref={stay} type="button" onClick={onStay}>계속 편집</button></div>
 </UiModal>;
}
