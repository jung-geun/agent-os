import {useEffect,useId,useRef,useState,type FormEvent,type RefObject} from 'react';
import {Link,useNavigate} from 'react-router';
import {keepPreviousData,useInfiniteQuery,useQueryClient} from '@tanstack/react-query';
import {studioConsolePath,studioFilesBytes,studioKinds,StudioList,StudioPath,StudioSaved,studioLimits,type StudioArtifact,type StudioKind} from '@agent-os/contracts/studio';
import {api,noAutoRetry} from './api.ts';
import {relativeTime} from './agent-chat-model.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import {FileButton} from './studio-edit-parts.tsx';
import {MacButton,MacEmptyState,MacSearchField,MacSegmented,MacSourceList,MacWindow} from './mac-app/index.ts';
import {UiModal} from './ui-modal.tsx';
import {StudioKindIcon,StudioToolButton} from './studio-icons.tsx';
import {formatStudioSize,studioKindLabels,studioListPath,studioNewBody,type LibraryFilter,type LibraryView} from './studio-model.ts';
import './studio.css';

/*
 * 아티팩트 (/studio, docs/artifacts.md): everything the agent and the owner made. A tile shows its kind, title and dates only; nothing of
 * an artifact's content is loaded or run here.
 */
const layoutKey='agent-os.studio.layout';
const readLayout=():'grid'|'list'=>{try{return localStorage.getItem(layoutKey)==='list'?'list':'grid';}catch{return 'grid';}};
const problem=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
// Back from an artifact, the library is as it was left.
let lastFilter:LibraryFilter={search:'',kind:null,view:'all'};
const pageSize=50;

export function StudioLibraryPage(){
 const navigate=useNavigate(),cache=useQueryClient(),[filter,setFilterState]=useState(lastFilter),[typed,setTyped]=useState(filter.search),[layout,setLayoutState]=useState(readLayout);
 const [busy,setBusy]=useState<string|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[naming,setNaming]=useState(false);
 const setFilter=(change:Partial<LibraryFilter>)=>setFilterState(current=>lastFilter={...current,...change});
 const setLayout=(next:'grid'|'list')=>{setLayoutState(next);try{localStorage.setItem(layoutKey,next);}catch{/* private mode: this window only */}};
 useEffect(()=>{if(typed.trim()===filter.search)return;const timer=setTimeout(()=>setFilter({search:typed.trim()}),250);return()=>clearTimeout(timer);},[typed,filter.search]);
 const list=useInfiniteQuery({queryKey:['studio','list',filter] as const,initialPageParam:0,placeholderData:keepPreviousData,
  queryFn:async({pageParam})=>StudioList.parse(await api(studioListPath(filter,pageParam,pageSize))),
  getNextPageParam:(last,pages)=>{const seen=pages.reduce((sum,page)=>sum+page.items.length,0);return last.items.length&&seen<last.total?seen:undefined;},refetchInterval:30_000,...noAutoRetry});
 // A change between two pages can list an artifact twice: the first place counts.
 const items=[...new Map((list.data?.pages.flatMap(page=>page.items)??[]).toReversed().map(item=>[item.id,item])).values()].toReversed(),total=list.data?.pages[0]?.total??0,filtered=!!filter.search||!!filter.kind;
 const act=async(id:string,work:()=>Promise<string>)=>{setBusy(id);setError('');setNotice('');try{setNotice(await work());}catch(reason){setError(problem(reason));}finally{setBusy(null);}};
 const patch=(item:StudioArtifact,body:{pinned?:boolean;archived?:boolean},said:string)=>act(item.id,async()=>{await api('/api/studio/artifacts/'+item.id,body,'PATCH');await cache.invalidateQueries({queryKey:['studio']});return '“'+item.title+'” '+said;});
 const create=(kind:StudioKind,entry?:string)=>act('new-'+kind,async()=>{const saved=StudioSaved.parse(await api('/api/studio/artifacts',studioNewBody(kind,entry)));void cache.invalidateQueries({queryKey:['studio','list']});void navigate(studioConsolePath(saved.artifact.id));return '';});
 /** A file becomes an artifact of its own; what was read differently is said on its page. The readers are loaded when a file is picked. */
 const bring=(file:File)=>act('import',async()=>{
  const {importedArtifact}=await import('./studio-import-file.ts'),{notes,...body}=await importedArtifact(file);
  if(studioFilesBytes({[body.entry]:body.content})>studioLimits.versionBytes)throw new Error('가져온 내용이 한 버전의 한도('+studioLimits.versionBytes/1024/1024+' MB)를 넘습니다.');
  const saved=StudioSaved.parse(await api('/api/studio/artifacts',body));void cache.invalidateQueries({queryKey:['studio','list']});
  void navigate(studioConsolePath(saved.artifact.id),{state:{studioNotice:['“'+file.name+'”에서 가져왔습니다.',...notes].join(' ')}});return '';
 });
 const now=Date.now(),icon=(name:'grid'|'tag'|'folder')=><DesktopIcon name={name} size={15}/>;
 const sidebar=<MacSourceList label="아티팩트 구분" selected={filter.kind?'kind-'+filter.kind:'view-'+filter.view} onSelect={value=>value.startsWith('kind-')?setFilter({kind:value.slice(5) as StudioKind,view:filter.view==='archived'?'archived':'all'}):setFilter({kind:null,view:value.slice(5) as LibraryView})} groups={[
  {id:'views',title:'보기',items:[{id:'view-all',label:'모든 아티팩트',icon:icon('grid')},{id:'view-pinned',label:'고정됨',icon:icon('tag')},{id:'view-archived',label:'보관함',icon:icon('folder')}]},
  {id:'kinds',title:'종류',items:studioKinds.map(kind=>({id:'kind-'+kind,label:studioKindLabels[kind],icon:<StudioKindIcon kind={kind} size={15}/>}))}]}/>;
 const heading=(filter.view==='archived'?'보관함':filter.view==='pinned'?'고정됨':'모든 아티팩트')+(filter.kind?' · '+studioKindLabels[filter.kind]:'');
 return <MacWindow title="아티팩트" subtitle={list.data?heading+' '+total.toLocaleString('ko-KR')+'개':undefined} sidebar={sidebar} sidebarLabel="아티팩트 사이드바" className="studio-library"
  toolbar={<><MacSegmented label="표시 방식" options={[{value:'grid',label:'격자'},{value:'list',label:'목록'}]} value={layout} onChange={setLayout}/><MacSearchField label="아티팩트 검색" placeholder="제목 검색" value={typed} onChange={setTyped}/></>}>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status" className="studio-line-note">{notice}</p>}
  {filter.view!=='archived'&&<section aria-label="새 아티팩트"><div className="studio-new-head"><h2>새로 만들기</h2><FileButton accept=".docx,.pptx,.csv,.tsv,.xlsx,.xlsm,.md,.markdown" disabled={busy !== null} onFile={file=>void bring(file)}>{busy==='import'?'가져오는 중…':'파일 가져오기'}</FileButton></div><ul className="studio-new">{studioKinds.map(kind=><li key={kind}><button type="button" className="studio-new-card" disabled={busy!==null} aria-label={'새 '+studioKindLabels[kind]} onClick={()=>kind==='code'?setNaming(true):void create(kind)}><StudioKindIcon kind={kind} size={22}/><span>{studioKindLabels[kind]}</span></button></li>)}</ul></section>}
  <section aria-label={heading} aria-busy={list.isFetching}><h2>{heading}</h2>
   {list.isPending?<p role="status">아티팩트를 불러오는 중…</p>
    :list.error&&!list.data?<MacEmptyState title="아티팩트를 불러오지 못했습니다" action={<MacButton onClick={()=>void list.refetch()}>다시 시도</MacButton>}>{problem(list.error)}</MacEmptyState>
    :!items.length?<Empty filter={filter} filtered={filtered} onClear={()=>{setTyped('');setFilter({search:'',kind:null});}}/>
    :<>{list.error&&<p role="alert" className="error">목록을 새로 읽지 못했습니다: {problem(list.error)}</p>}
     <ul className="studio-items" data-layout={layout}>{items.map(item=><li key={item.id} data-kind={item.kind}>
      <Link className="studio-item" to={studioConsolePath(item.id)}>
       <span className="studio-item-mark"><StudioKindIcon kind={item.kind} size={layout==='grid'?34:20}/></span>
       <span className="studio-item-text"><strong>{item.title}</strong><small>{studioKindLabels[item.kind]} · 버전 {item.currentVersion} · {formatStudioSize(item.size)}</small><small><time dateTime={item.updatedAt} title={new Date(item.updatedAt).toLocaleString('ko-KR')}>{relativeTime(item.updatedAt,now)} 수정</time></small></span>
      </Link>
      <span className="studio-item-actions">
       <StudioToolButton tool="pin" label={(item.pinned?'고정 해제: ':'고정: ')+item.title} pressed={item.pinned} disabled={busy!==null} onClick={()=>void patch(item,{pinned:!item.pinned},item.pinned?'고정을 해제했습니다.':'항목을 고정했습니다.')}/>
       <StudioToolButton tool="archive" label={(item.archivedAt?'보관 해제: ':'보관: ')+item.title} pressed={!!item.archivedAt} disabled={busy!==null} onClick={()=>void patch(item,{archived:!item.archivedAt},item.archivedAt?'항목을 다시 목록에 넣었습니다.':'항목을 보관했습니다.')}/>
      </span>
     </li>)}</ul>
     {list.hasNextPage&&<p className="studio-more"><MacButton role="secondary" disabled={list.isFetchingNextPage} onClick={()=>void list.fetchNextPage()}>{list.isFetchingNextPage?'불러오는 중…':'더 보기 ('+items.length+' / '+total+')'}</MacButton></p>}</>}
  </section>
  {naming&&<NewCodeDialog onClose={()=>setNaming(false)} onCreate={entry=>{setNaming(false);void create('code',entry);}}/>}
 </MacWindow>;
}

function Empty({filter,filtered,onClear}:{filter:LibraryFilter;filtered:boolean;onClear:()=>void}){
 if(filtered)return <MacEmptyState icon="search" title="조건에 맞는 아티팩트가 없습니다" action={<MacButton role="secondary" onClick={onClear}>검색·종류 지우기</MacButton>}/>;
 if(filter.view==='archived')return <MacEmptyState icon="folder" title="보관한 아티팩트가 없습니다">보관하면 목록에서 빠지고 여기에 남습니다.</MacEmptyState>;
 if(filter.view==='pinned')return <MacEmptyState icon="tag" title="고정한 아티팩트가 없습니다">자주 보는 아티팩트를 고정하면 목록 맨 앞에 옵니다.</MacEmptyState>;
 return <MacEmptyState icon="studio" title="아직 아티팩트가 없습니다">에이전트에게 “웹 페이지로 설명해 줘”처럼 부탁하거나 위에서 새로 만드세요.</MacEmptyState>;
}

const samples=['index.html','script.js','style.css','README.md','diagram.mmd','diagram.puml','main.py'];
/** A code artifact is shown by its file name (HTML runs, Markdown and diagrams are drawn), so the name is asked for first. */
function NewCodeDialog({onClose,onCreate}:{onClose:()=>void;onCreate:(entry:string)=>void}){
 const title=useId(),field=useId(),list=useId(),input=useRef<HTMLInputElement>(null),[value,setValue]=useState(''),[error,setError]=useState('');
 const submit=(event:FormEvent)=>{event.preventDefault();const parsed=StudioPath.safeParse(value.trim());if(parsed.success)onCreate(parsed.data);else setError(parsed.error.issues.at(-1)!.message);};
 return <UiModal labelledBy={title} size="md" className="studio-dialog" onClose={onClose} initialFocus={input as RefObject<HTMLElement|null>}>
  <h2 id={title}>새 코드</h2>
  <form onSubmit={submit}>
   <div className="ui-modal-body studio-dialog-fields">
    <label htmlFor={field}>파일 이름</label><input ref={input} id={field} type="text" list={list} maxLength={studioLimits.pathChars} value={value} placeholder="예: README.md" autoComplete="off" onChange={event=>{setValue(event.target.value);setError('');}}/>
    <datalist id={list}>{samples.map(name=><option key={name} value={name}/>)}</datalist>
    <p className="muted studio-note">확장자에 따라 보여 줍니다. .html·.js·.css는 격리된 화면에서 실행하고, .md·.mmd·.puml은 그려서 보여 줍니다.</p>
    {error&&<p role="alert" className="error">{error}</p>}
   </div>
   <div className="studio-dialog-actions"><button type="button" className="secondary" onClick={onClose}>취소</button><button type="submit" disabled={!value.trim()}>만들기</button></div></form>
 </UiModal>;
}
