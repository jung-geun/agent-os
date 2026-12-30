import {parseForwardConnector} from '@agent-os/contracts/report-route';
import {lazy,Suspense,useCallback,useEffect,useId,useMemo,useRef,useState,type FormEvent,type ReactNode,type RefObject} from 'react';
import {useLocation,useNavigate,useParams} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {isStructuredKind,StudioArtifact,StudioDetail,studioFramePath,studioLimits,StudioSaved,StudioVersionContent} from '@agent-os/contracts/studio';
import {api,ApiError,noAutoRetry} from './api.ts';
import {formatTime} from './agent-ui.tsx';
import {MacButton,MacEmptyState,MacIconButton,MacPopup,MacSegmented,MacWindow} from './mac-app/index.ts';
import {UiModal} from './ui-modal.tsx';
import {useWebWindow} from './web-desktop-context.tsx';
import {AskPanel,QuestionBox,useStudioConversation} from './studio-ask.tsx';
import type {LeaveEditor} from './studio-editor.tsx';
import {ExportDialog,saveFile} from './studio-export-dialog.tsx';
import {StudioToolButton,StudioToolIcon} from './studio-icons.tsx';
import {formatStudioSize,readDraft,rememberDraft,studioDownload,studioEditable,studioFirstMode,studioKindLabels,studioPreview,type StudioDraft} from './studio-model.ts';
import {PickArea,StudioFrame,type Picked} from './studio-pick.tsx';
import {CodeView,Diagram,PlantUml,StructuredView,StudioMarkdown} from './studio-render.tsx';
import {ShareDialog} from './studio-share.tsx';
import './studio.css';

/*
 * One artifact (/studio/:id, docs/artifacts.md): its page, document or source, its versions, its editor (studio-editor.tsx for the
 * structured kinds, plain source here for the others), its files and the questions asked about it. Artifact code runs only inside StudioFrame.
 */
const problem=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const itemPath=(id:string)=>'/api/studio/artifacts/'+encodeURIComponent(id);
const itemKey=(id:string)=>['studio','item',id] as const;
const contentQuery=(id:string,version:number)=>({queryKey:['studio','version',id,version] as const,queryFn:async()=>StudioVersionContent.parse(await api(itemPath(id)+'/versions/'+version)),staleTime:Infinity,...noAutoRetry});
const StudioEditor=lazy(()=>import('./studio-editor.tsx'));
const authors={agent:'에이전트',owner:'소유자'} as const;
const isConflict=(reason:unknown)=>reason instanceof ApiError&&reason.status===409&&reason.code==='revision_conflict';

export function StudioViewerPage(){
 const {id=''}=useParams(),frame=useWebWindow(),navigate=useNavigate();
 const detail=useQuery({queryKey:itemKey(id),queryFn:async()=>StudioDetail.parse(await api(itemPath(id))),refetchInterval:frame?.active===false?false:15_000,...noAutoRetry});
 // Another artifact is another viewer: nothing of the last one (a picked part, a question, a mode) carries over.
 if(detail.data)return <Viewer key={id} detail={detail.data} refreshError={detail.error?problem(detail.error):''}/>;
 const missing=detail.error instanceof ApiError&&[404,422].includes(detail.error.status);
 return <MacWindow title="아티팩트" className="studio-viewer" leading={<MacIconButton icon="back" label="아티팩트 목록" onClick={()=>void navigate('/studio')}/>}>
  {detail.isPending?<p role="status">아티팩트를 불러오는 중…</p>
   :<MacEmptyState title={missing?'아티팩트를 찾을 수 없습니다':'아티팩트를 불러오지 못했습니다'} action={<MacButton onClick={()=>missing?void navigate('/studio'):void detail.refetch()}>{missing?'목록으로':'다시 시도'}</MacButton>}>{missing?'삭제되었거나 주소가 잘못되었습니다.':problem(detail.error)}</MacEmptyState>}
 </MacWindow>;
}

type Panel='ask'|'versions'|null;
function Viewer({detail,refreshError}:{detail:StudioDetail;refreshError:string}){
 const location=useLocation(),requestedTarget=new URLSearchParams(location.search).get('shareTo');
 const reviewTarget=requestedTarget&&requestedTarget.length<=100&&requestedTarget.trim()===requestedTarget&&parseForwardConnector(requestedTarget)?requestedTarget:null;
 const closeReview=()=>{const search=new URLSearchParams(location.search);search.delete('shareTo');void navigate({search:search.toString()},{replace:true});};
 const {artifact,versions}=detail,{id,currentVersion}=artifact,cache=useQueryClient(),navigate=useNavigate(),said=(useLocation().state as {studioNotice?:unknown}|null)?.studioNotice,structured=isStructuredKind(artifact.kind);
 const [shown,setShown]=useState(()=>{const kept=structured?readDraft(id):null;return kept&&versions.some(item=>item.version===kept.baseVersion)?kept.baseVersion:currentVersion;}),[older,setOlder]=useState(false),[draft,setDraftState]=useState<StudioDraft|null>(()=>structured?null:readDraft(id)),[changing,setChanging]=useState(()=>structured&&readDraft(id)!==null);
 const [mode,setMode]=useState<'preview'|'code'>(()=>draft?'code':studioFirstMode(artifact.kind,artifact.entry)),[file,setFile]=useState<string|null>(draft?.path??null),[panel,setPanel]=useState<Panel>(null);
 const [picking,setPicking]=useState(false),[picked,setPicked]=useState<Picked|null>(null),[reloads,setReloads]=useState(0),[errors,setErrors]=useState<string[]>([]);
 const [busy,setBusy]=useState(false),[notice,setNotice]=useState(typeof said==='string'?said.slice(0,1_000):''),[error,setError]=useState(''),[dialog,setDialog]=useState<'delete'|'rename'|'export'|'share'|null>(null);
 const root=useRef<HTMLDivElement>(null),pickButton=useRef<HTMLButtonElement>(null),editButton=useRef<HTMLButtonElement>(null),leaving=useRef<LeaveEditor|null>(null);
 const content=useQuery(contentQuery(id,shown)),version=versions.find(item=>item.version===shown);
 const refresh=useCallback(()=>{void cache.invalidateQueries({queryKey:itemKey(id)});void cache.invalidateQueries({queryKey:['studio','list']});},[cache,id]);
 const conversation=useStudioConversation(artifact,shown,refresh);
 const entry=content.data?.entry??version?.entry??artifact.entry,preview=studioPreview(artifact.kind,entry),view=preview==='source'?'code':mode;
 const path=content.data&&file!==null&&Object.hasOwn(content.data.files,file)?file:entry,source=content.data?.files[path]??'';
 useEffect(()=>{void api(itemPath(id)+'/opened',{}).catch(()=>undefined);},[id]);
 // What was picked or reported belongs to the page that was shown.
 useEffect(()=>{setPicked(null);setPicking(false);setErrors([]);},[shown,view,path,reloads]);

 // In a narrow window the panel is below the artifact: bring it into view when it opens.
 useEffect(()=>{if(panel)root.current?.closest('.mac-app')?.querySelector('.mac-inspector')?.scrollIntoView({block:'nearest'});},[panel]);
 const setDraft=(next:StudioDraft|null)=>{rememberDraft(id,next);setDraftState(next);};
 const show=(next:number)=>{setShown(next);setOlder(next!==currentVersion);setNotice('');setError('');};
 const run=async(work:()=>Promise<string|void>)=>{setBusy(true);setError('');setNotice('');try{setNotice(await work()??'');}catch(reason){setError(isConflict(reason)?'그 사이 새 버전이 저장되어 되돌리지 않았습니다. 최신 버전을 확인한 뒤 다시 시도하세요.':problem(reason));if(isConflict(reason))refresh();}finally{setBusy(false);}};
 /** After a save or a restore: the new version is the one shown. */
 const accept=(saved:StudioSaved)=>{
  cache.setQueryData<StudioDetail>(itemKey(id),old=>old&&{artifact:saved.artifact,versions:old.versions.some(item=>item.version===saved.version.version)?old.versions:[saved.version,...old.versions]});
  setShown(saved.version.version);setOlder(false);refresh();
 };
 const patch=(body:{title?:string;pinned?:boolean;archived?:boolean},said:string)=>run(async()=>{const saved=StudioArtifact.parse(await api(itemPath(id),body,'PATCH'));cache.setQueryData<StudioDetail>(itemKey(id),old=>old&&{...old,artifact:saved});void cache.invalidateQueries({queryKey:['studio','list']});return said;});
 const restore=(from:number)=>run(async()=>{const saved=StudioSaved.parse(await api(itemPath(id)+'/versions/'+from+'/restore',{baseVersion:currentVersion}));accept(saved);return saved.changed?'버전 '+from+'의 내용을 버전 '+saved.version.version+'(으)로 저장했습니다.':'최신 버전과 내용이 같아 새 버전을 만들지 않았습니다.';});
 const copy=()=>run(async()=>{await navigator.clipboard.writeText(source);return path+' 내용을 복사했습니다.';});
 const download=()=>{if(!content.data)return;const {name,blob}=studioDownload(artifact,content.data);saveFile(name,blob);};
 const reload=()=>{setReloads(value=>value+1);refresh();void content.refetch();};
 const canFull=typeof document!=='undefined'&&document.fullscreenEnabled;
 // The whole window content, so that dialogs (drawn beside this page, ui-modal.tsx) stay visible.
 const fullscreen=()=>{if(document.fullscreenElement)void document.exitFullscreen();else void (root.current?.closest<HTMLElement>('.desktop-window-content')??document.documentElement).requestFullscreen().catch(()=>setError('전체 화면을 열 수 없습니다.'));};
 const pick=useCallback((next:Picked)=>{setPicked(next);setPicking(false);},[]);
 const stopPicking=useCallback(()=>{setPicking(false);setPicked(null);pickButton.current?.focus();},[]);
 const noteError=useCallback((message:string)=>setErrors(list=>list.length<20&&!list.includes(message)?[...list,message]:list),[]);
 const editing=draft!==null&&view==='code',edited=changing&&structured&&!!content.data;
 /** Goes on at once, or after the editor has asked about unsaved changes. */
 const leave=(go:()=>void)=>leaving.current?leaving.current(go):go();
 const stopEditing=()=>{setChanging(false);if(shown!==currentVersion)setOlder(false);giveBack.current=true;};
 // The button that opened the editor gets the focus back once it can take it: after a save it waits for the new version to load.
 const giveBack=useRef(false),canEdit=!changing&&!!content.data&&shown===currentVersion;
 useEffect(()=>{if(!giveBack.current||!canEdit)return;giveBack.current=false;const now=document.activeElement;if(!now||now===document.body)editButton.current?.focus({preventScroll:true});},[canEdit]);
 const startEditing=()=>{const kept=readDraft(id);if(kept&&versions.some(item=>item.version===kept.baseVersion))setShown(kept.baseVersion);setPanel(value=>value==='versions'?null:value);setPicking(false);setPicked(null);setNotice('');setError('');setMode('preview');setChanging(true);};
 const subtitle=studioKindLabels[artifact.kind]+' · 버전 '+shown+(shown===currentVersion?'':' / '+currentVersion)+(artifact.archivedAt?' · 보관됨':'');

 const toolbar=<>
  {structured&&<button ref={editButton} type="button" className="secondary studio-tool" aria-pressed={changing} disabled={!canEdit} title={shown!==currentVersion?'최신 버전에서만 편집할 수 있습니다':undefined} onClick={startEditing}><StudioToolIcon tool="edit"/>편집</button>}
  {preview!=='source'&&!changing&&<MacSegmented label="보기 방식" options={[{value:'preview',label:'미리보기'},{value:'code',label:'코드'}]} value={view} onChange={setMode}/>}
  <button ref={pickButton} type="button" className="secondary studio-tool" aria-pressed={picking||!!picked} disabled={editing||changing||!content.data} onClick={()=>{if(picked){setPicked(null);setPicking(false);}else setPicking(value=>!value);}}><StudioToolIcon tool="pick"/>부분 선택</button>
  <button type="button" className="secondary studio-tool" aria-pressed={panel==='ask'} onClick={()=>setPanel(panel==='ask'?null:'ask')}><StudioToolIcon tool="ask"/>질문{conversation.working&&<i className="chat-dot" role="img" aria-label="답하는 중"/>}</button>
  <button type="button" className="secondary studio-tool" aria-pressed={panel==='versions'} disabled={changing} onClick={()=>setPanel(panel==='versions'?null:'versions')}><StudioToolIcon tool="versions"/>버전 {versions.length}</button>
  <button type="button" className="secondary studio-tool" onClick={()=>setDialog('share')}><StudioToolIcon tool="people"/>공유</button>
  <span className="studio-tools" role="group" aria-label="아티팩트 작업">
   <StudioToolButton tool="copy" label="소스 복사" disabled={!content.data} onClick={()=>void copy()}/>
   <StudioToolButton tool="download" label="소스 다운로드" disabled={!content.data} onClick={download}/>
   {structured&&<StudioToolButton tool="share" label="내보내기" disabled={!content.data||changing} onClick={()=>setDialog('export')}/>}
   <StudioToolButton tool="reload" label="다시 불러오기" disabled={changing} onClick={reload}/>
   {canFull&&<StudioToolButton tool="fullscreen" label="전체 화면" onClick={fullscreen}/>}
   <StudioToolButton tool="rename" label="이름 바꾸기" onClick={()=>setDialog('rename')}/>
   <StudioToolButton tool="pin" label={artifact.pinned?'고정 해제':'고정'} pressed={artifact.pinned} disabled={busy} onClick={()=>void patch({pinned:!artifact.pinned},artifact.pinned?'고정을 해제했습니다.':'목록 맨 앞에 고정했습니다.')}/>
   <StudioToolButton tool="archive" label={artifact.archivedAt?'보관 해제':'보관'} pressed={!!artifact.archivedAt} disabled={busy} onClick={()=>void patch({archived:!artifact.archivedAt},artifact.archivedAt?'보관을 해제했습니다.':'보관했습니다. 목록의 “보관함”에 있습니다.')}/>
   <StudioToolButton tool="trash" label="삭제" className="is-danger" disabled={changing} onClick={()=>setDialog('delete')}/>
  </span>
 </>;
 const label=artifact.title+' '+(view==='code'?path+' 소스':'미리보기');
 const area=(children:ReactNode,className?:string,still=false)=><PickArea still={still} picking={picking} onPick={pick} onCancel={stopPicking} label={label} {...className?{className}:{}}>{children}</PickArea>;
 return <MacWindow title={artifact.title} subtitle={subtitle} className="studio-viewer" contentLabel={artifact.title} toolbar={toolbar}
  leading={<MacIconButton icon="back" label="아티팩트 목록" onClick={()=>leave(()=>void navigate('/studio'))}/>}
  inspector={panel==='ask'?<AskPanel conversation={conversation}/>:panel==='versions'?<Versions detail={detail} shown={shown} busy={busy} onShow={show} onRestore={from=>void restore(from)}/>:undefined} inspectorLabel={panel==='ask'?'질문과 답':'버전 목록'}>
  <div ref={root} hidden/>
  {(error||refreshError)&&<p role="alert" className="error studio-line-note">{error||refreshError}</p>}
  {notice&&<p role="status" className="studio-line-note">{notice}</p>}
  {changing&&shown!==currentVersion&&<div className="studio-banner" role="status"><span>편집하는 동안 새 버전({currentVersion})이 저장되었습니다. 저장할 때 어떻게 할지 고를 수 있습니다.</span></div>}
  {!changing&&shown!==currentVersion&&(older
   ?<div className="studio-banner" role="status"><span>이전 버전({shown})을 보고 있습니다. 최신은 버전 {currentVersion}입니다.</span><MacButton small role="secondary" onClick={()=>show(currentVersion)}>최신 버전 보기</MacButton><MacButton small role="secondary" disabled={busy} onClick={()=>void restore(shown)}>이 버전으로 되돌리기</MacButton></div>
   :<div className="studio-banner" role="status"><span>{versions[0]?.author==='agent'?'에이전트가 ':''}새 버전({currentVersion})을 저장했습니다.</span><MacButton small role="secondary" onClick={()=>show(currentVersion)}>새 버전 보기</MacButton></div>)}
  {picking&&<p className="studio-line-note" role="status">질문할 부분을 누르세요. {preview==='frame'&&view==='preview'?'':'화살표 키로 옮기고 Enter로 고를 수도 있습니다. '}Esc 또는 “부분 선택”을 다시 누르면 끝납니다.</p>}
  {view==='code'&&content.data&&<SourceBar key={shown} artifact={artifact} content={content.data} path={path} latest={shown===currentVersion} draft={draft} onFile={setFile} onDraft={setDraft} onSaved={(saved,said)=>{setDraft(null);accept(saved);setNotice(said);}}/>}
  <div className="studio-stage" data-view={edited?'edit':view} onKeyDown={event=>{if(event.key==='Escape'&&picking){event.preventDefault();stopPicking();}}}>
   {content.isPending?<p role="status" className="muted studio-note">버전 {shown}을 불러오는 중…</p>
    :!content.data?<div className="muted studio-note"><p role="alert" className="error">{problem(content.error)}</p><MacButton role="secondary" onClick={()=>void content.refetch()}>다시 시도</MacButton></div>
    :editing?<textarea className="studio-editor" aria-label={draft.path+' 편집'} spellCheck={false} autoCapitalize="off" autoCorrect="off" value={draft.text} onChange={event=>setDraft({...draft,text:event.target.value})}/>
    :view==='code'?area(<CodeView source={source} path={path}/>,'is-code',true)
    :preview==='frame'?<StudioFrame key={shown+'-'+reloads} src={studioFramePath(id,shown)} title={artifact.title} picking={picking} onPick={pick} onError={noteError}/>
    :edited?<Suspense fallback={<p role="status" className="muted studio-note">편집기를 불러오는 중…</p>}><StudioEditor key={shown} artifact={artifact} content={content.data} leaveRef={leaving} onSaved={(saved,done)=>{accept(saved);setNotice(done);stopEditing();}} onClose={stopEditing} onOther={other=>void navigate('/studio/'+other,{state:{studioNotice:'내 편집을 새 아티팩트로 저장했습니다. 원래 아티팩트는 그대로입니다.'}})}/></Suspense>
    :preview==='structured'&&isStructuredKind(artifact.kind)?area(<StructuredView key={shown} kind={artifact.kind} source={content.data.files[entry]??''}/>,'is-'+artifact.kind,artifact.kind==='spreadsheet'||artifact.kind==='whiteboard')
    :area(<div className="studio-page"><div className="studio-paper">{preview==='markdown'?<StudioMarkdown text={content.data.files[entry]??''} path={entry}/>:preview==='mermaid'?<Diagram source={content.data.files[entry]??''} path={entry}/>:<PlantUml source={content.data.files[entry]??''} path={entry}/>}</div></div>)}
   {picked&&<QuestionBox allowCellRange={artifact.kind==='spreadsheet'} picked={picked} conversation={conversation} onClose={stopPicking} onAgain={()=>{setPicked(null);setPicking(true);}} onSent={()=>{setPicked(null);setPanel('ask');pickButton.current?.focus({preventScroll:true});}}/>}
  </div>
  {errors.length>0&&view==='preview'&&<details className="studio-errors"><summary>아티팩트 오류 {errors.length}건</summary><ul>{errors.map(message=><li key={message}><code>{message}</code></li>)}</ul></details>}
  {dialog==='export'&&content.data&&isStructuredKind(artifact.kind)&&<ExportDialog artifact={{...artifact,kind:artifact.kind}} content={content.data} onClose={()=>setDialog(null)} onDone={done=>{setDialog(null);setError('');setNotice(done);}}/>}
  {reviewTarget&&<ShareDialog key={reviewTarget} artifact={artifact} versions={versions} reviewTarget={reviewTarget} onClose={closeReview}/>}
  {!reviewTarget&&dialog==='share'&&<ShareDialog artifact={artifact} versions={versions} onClose={()=>setDialog(null)}/>}
  {dialog==='delete'&&<DeleteDialog artifact={artifact} versions={versions.length} onClose={()=>setDialog(null)} onDeleted={()=>{rememberDraft(id,null);cache.removeQueries({queryKey:itemKey(id)});void cache.invalidateQueries({queryKey:['studio','list']});void navigate('/studio',{replace:true});}}/>}
  {dialog==='rename'&&<RenameDialog title={artifact.title} onClose={()=>setDialog(null)} onRename={title=>{setDialog(null);void patch({title},'이름을 바꿨습니다.');}}/>}
 </MacWindow>;
}

/** Above the source: which file, and the plain editor's actions. A draft belongs to the version it was started from. */
function SourceBar({artifact,content,path,latest,draft,onFile,onDraft,onSaved}:{artifact:StudioArtifact;content:StudioVersionContent;path:string;latest:boolean;draft:StudioDraft|null;onFile:(path:string)=>void;onDraft:(draft:StudioDraft|null)=>void;onSaved:(saved:StudioSaved,said:string)=>void}){
 const cache=useQueryClient(),paths=Object.keys(content.files),[note,setNote]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[newer,setNewer]=useState<number|null>(null),[leaving,setLeaving]=useState(false),field=useId();
 const {id}=artifact,changed=draft!==null&&!(content.version===draft.baseVersion&&content.files[draft.path]===draft.text);
 const save=async(base:number)=>{
  if(!draft)return;
  setBusy(true);setError('');
  try{
   // The other files are those of the version this one is saved on top of.
   const under=await cache.fetchQuery(contentQuery(id,base));
   const saved=StudioSaved.parse(await api(itemPath(id)+'/versions',{files:{...under.files,[draft.path]:draft.text},entry:under.entry,baseVersion:base,...note.trim()?{note:note.trim()}:{}}));
   setNewer(null);setNote('');onSaved(saved,saved.changed?'버전 '+saved.version.version+'(으)로 저장했습니다.':'바뀐 내용이 없어 새 버전을 만들지 않았습니다.');
  }catch(reason){
   if(isConflict(reason)){try{setNewer(StudioDetail.parse(await api(itemPath(id))).artifact.currentVersion);void cache.invalidateQueries({queryKey:itemKey(id)});}catch(again){setError(problem(again));}}
   else setError(problem(reason));
  }finally{setBusy(false);}
 };
 if(!draft)return <div className="studio-source-bar">
  {paths.length>1?<MacPopup label="파일" value={path} onChange={onFile} options={paths.map(value=>({value,label:value}))}/>:<code>{path}</code>}
  <span>{formatStudioSize(new TextEncoder().encode(content.files[path]).length)}</span>
  {studioEditable(artifact.kind)&&(latest?<MacButton small role="secondary" onClick={()=>onDraft({path,text:content.files[path]!,baseVersion:content.version})}>편집</MacButton>:<span>편집하려면 최신 버전을 보거나 이 버전으로 되돌리세요.</span>)}
 </div>;
 return <div className="studio-source-bar" data-editing="">
  <code>{draft.path}</code><span>버전 {draft.baseVersion}에서 편집 중</span>
  <label htmlFor={field}>메모</label><input id={field} type="text" maxLength={studioLimits.noteChars} value={note} onChange={event=>setNote(event.target.value)} placeholder="무엇을 바꿨는지 (선택)"/>
  {leaving&&changed?<span className="studio-leave" role="alert">편집한 내용을 버릴까요? <MacButton small role="destructive" onClick={()=>onDraft(null)}>버리기</MacButton><MacButton small role="secondary" onClick={()=>setLeaving(false)}>계속 편집</MacButton></span>
   :<><MacButton role="secondary" disabled={busy} onClick={()=>changed?setLeaving(true):onDraft(null)}>취소</MacButton><MacButton disabled={busy||!changed} onClick={()=>void save(draft.baseVersion)}>{busy?'저장 중…':'새 버전으로 저장'}</MacButton></>}
  {error&&<p role="alert" className="error">{error}</p>}
  {newer!==null&&<div className="studio-banner" role="alert"><span>편집을 시작한 뒤 새 버전({newer})이 저장되어 바로 저장하지 않았습니다. 편집한 내용은 그대로 있습니다. 최신 버전 위에 저장하면 이 파일은 내 내용으로 바뀌고, 그 버전도 버전 목록에 남습니다.</span><MacButton small role="secondary" disabled={busy} onClick={()=>void save(newer)}>버전 {newer} 위에 저장</MacButton><MacButton small role="secondary" onClick={()=>setNewer(null)}>계속 편집</MacButton></div>}
 </div>;
}

function Versions({detail:{versions,artifact},shown,busy,onShow,onRestore}:{detail:StudioDetail;shown:number;busy:boolean;onShow:(version:number)=>void;onRestore:(version:number)=>void}){
 return <section className="studio-versions" aria-label="버전"><h2>버전</h2>
  <ol>{versions.map(item=><li key={item.version} aria-current={item.version===shown||undefined}>
   <div><strong>버전 {item.version}</strong>{item.version===artifact.currentVersion&&<span className="studio-badge">최신</span>}{item.version===shown&&<span className="studio-badge">보는 중</span>}</div>
   <small>{authors[item.author]} · <time dateTime={item.createdAt}>{formatTime(item.createdAt)}</time> · {formatStudioSize(item.size)}</small>
   {item.note&&<p>{item.note}</p>}
   <div className="studio-version-actions">
    {item.version!==shown&&<MacButton small role="secondary" aria-label={'버전 '+item.version+' 보기'} onClick={()=>onShow(item.version)}>보기</MacButton>}
    {item.version!==artifact.currentVersion&&<MacButton small role="secondary" disabled={busy} aria-label={'버전 '+item.version+'(으)로 되돌리기'} onClick={()=>onRestore(item.version)}>되돌리기</MacButton>}
   </div>
  </li>)}</ol>
  <p className="muted studio-note">되돌리면 그 내용이 새 버전으로 저장됩니다. 지난 버전은 지워지지 않습니다.</p>
 </section>;
}

function DeleteDialog({artifact,versions,onClose,onDeleted}:{artifact:StudioArtifact;versions:number;onClose:()=>void;onDeleted:()=>void}){
 const title=useId(),text=useId(),keep=useRef<HTMLButtonElement>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const remove=async()=>{setBusy(true);setError('');try{await api(itemPath(artifact.id)+'?confirm=1',undefined,'DELETE');onDeleted();}catch(reason){setError(problem(reason));setBusy(false);}};
 return <UiModal labelledBy={title} describedBy={text} size="md" className="studio-dialog" busy={busy} onClose={onClose} initialFocus={keep as RefObject<HTMLElement|null>}>
  <h2 id={title}>아티팩트 삭제</h2>
  <div className="ui-modal-body studio-dialog-fields">
   <p id={text}><strong>{artifact.title}</strong>의 버전 {versions}개를 모두 영구히 지웁니다. 되돌릴 수 없습니다. 목록에서만 치우려면 보관하세요.</p>
   {error&&<p role="alert" className="error">{error}</p>}
  </div>
  <div className="studio-dialog-actions"><button ref={keep} type="button" className="secondary" disabled={busy} onClick={onClose}>취소</button><button type="button" className="danger" disabled={busy} onClick={()=>void remove()}>{busy?'지우는 중…':'버전 '+versions+'개 모두 삭제'}</button></div>
 </UiModal>;
}
function RenameDialog({title,onClose,onRename}:{title:string;onClose:()=>void;onRename:(title:string)=>void}){
 const heading=useId(),field=useId(),input=useRef<HTMLInputElement>(null),[value,setValue]=useState(title);
 const submit=(event:FormEvent)=>{event.preventDefault();if(value.trim()&&value.trim()!==title)onRename(value.trim());else onClose();};
 return <UiModal labelledBy={heading} size="md" className="studio-dialog" onClose={onClose} initialFocus={input as RefObject<HTMLElement|null>}>
  <h2 id={heading}>이름 바꾸기</h2>
  <form onSubmit={submit}>
   <div className="ui-modal-body studio-dialog-fields">
    <label htmlFor={field}>아티팩트 이름</label><input ref={input} id={field} type="text" maxLength={studioLimits.titleChars} value={value} onChange={event=>setValue(event.target.value)}/>
   </div>
   <div className="studio-dialog-actions"><button type="button" className="secondary" onClick={onClose}>취소</button><button type="submit" disabled={!value.trim()}>저장</button></div></form>
 </UiModal>;
}
