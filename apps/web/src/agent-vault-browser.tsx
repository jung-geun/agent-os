import {useEffect,useState,type FormEvent,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {AgentVaultCounts,AgentVaultImportPlan,AgentVaultImportResult,AgentVaultItem,AgentVaultLinks,AgentVaultNote,AgentVaultPage,AgentVaultStatus,WorkJournalHousekeeping,WorkJournalState} from '@agent-os/contracts/agent-vault';
import {api,ApiError} from './api.ts';
import {VaultMarkdown} from './agent-vault-markdown.tsx';

/** The entry the owner has open, shared by every tab: a `memory:<id>` or a vault `.md` path, and where a memory lives. */
export interface VaultSelection {ref:string;space?:'project'|'global';project?:string}
/** Which part of the vault a tab looks at: one project, the global (shared) area, or the owner's `user/` notes. */
export interface VaultScope {space:'project'|'global'|'user';project:string}
type Select=(selection:VaultSelection)=>void;

const base='/api/agent-vault';
const kindLabels:Record<AgentVaultItem['kind'],string>={knowledge:'기억',note:'문서',log:'작업 기록',worktree:'워크트리 기록',handoff:'인계'};
const workLabels:Record<WorkJournalState,string>={pending:'미처리',done:'완료',ignored:'무시',dropped:'폐기'};
const spaceLabel=(item:Pick<AgentVaultItem,'space'|'project'>)=>item.space==='project'?'프로젝트 '+(item.project??''):item.space==='global'?'전역':'사용자';
export const describeVaultError=(error:unknown)=>{
 if(error instanceof ApiError){
  if(error.status===401||error.status===403)return 'Agent Vault를 볼 소유자 권한이 없습니다. 로그인 상태를 확인하세요.';
  if(error.code==='revision_conflict')return error.message.startsWith('Agent Vault:')?'다른 곳에서 먼저 바뀌었습니다. 다시 읽은 뒤 고치세요. ('+error.message+')':error.message;
  return error.message;
 }
 return error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
};
function ErrorNotice({error}:{error:unknown}){return error?<p role="alert" className="error">{describeVaultError(error)}</p>:null;}
const query=(values:Record<string,string|number|undefined|null>)=>{const params=new URLSearchParams();for(const [key,value] of Object.entries(values))if(value!==undefined&&value!==null&&value!=='')params.set(key,String(value));return params.toString();};
const scopeParams=(scope:VaultScope)=>scope.space==='project'?{space:'project',project:scope.project}:{space:scope.space};
const tagList=(value:string)=>value.split(/[\s,]+/).map(tag=>tag.trim()).filter(Boolean);

export function useVaultStatus(){return useQuery({queryKey:['agent-vault','status'],queryFn:()=>api<AgentVaultStatus>(base+'/status'),refetchInterval:60_000});}

/** Choice of project, global or user area. `user` holds Markdown documents only and is offered where documents are listed. */
export function ScopePicker({status,scope,onChange,allowUser=false,label='영역'}:{status?:AgentVaultStatus|undefined;scope:VaultScope;onChange:(scope:VaultScope)=>void;allowUser?:boolean;label?:string}){
 const projects=status?.projects.length?status.projects.map(project=>project.id):[status?.defaultProject??scope.project];
 if(!projects.includes(scope.project))projects.unshift(scope.project);
 const value=scope.space==='project'?'project:'+scope.project:scope.space;
 return <label>{label}<select value={value} onChange={event=>{const next=event.target.value;onChange(next.startsWith('project:')?{space:'project',project:next.slice(8)}:{space:next as 'global'|'user',project:scope.project});}}>
  {projects.map(id=><option key={id} value={'project:'+id}>프로젝트 · {id}</option>)}
  <option value="global">전역 (shared)</option>
  {allowUser&&<option value="user">사용자 (user/ 문서)</option>}
 </select></label>;
}

function ItemList({items,selected,onSelect,empty}:{items:AgentVaultItem[];selected?:string|undefined;onSelect:Select;empty:string}){
 if(!items.length)return <p className="empty">{empty}</p>;
 return <ul className="vault-list">{items.map(item=><li key={item.ref}>
  <button type="button" className="vault-card" aria-current={selected===item.ref?'true':undefined} onClick={()=>onSelect({ref:item.ref,...item.space!=='user'&&!item.ref.endsWith('.md')?{space:item.space,...item.project?{project:item.project}:{}}:{}})}>
   <span className="vault-card-title">{item.title}</span>
   <span className="vault-card-meta"><span className="badge">{kindLabels[item.kind]}</span> {item.date??'날짜 없음'} · {spaceLabel(item)}{item.workState?' · '+workLabels[item.workState]:null}{item.status&&item.status!=='active'?' · '+(item.status==='archived'?'보관':item.status):''}</span>
   {item.excerpt&&item.excerpt!==item.ref&&<span className="vault-card-excerpt">{item.excerpt}</span>}
   <span className="vault-card-ref">{item.ref}</span>
  </button>
 </li>)}</ul>;
}
function Pager({page,onOffset}:{page:AgentVaultPage;onOffset:(offset:number)=>void}){
 if(page.offset===0&&!page.hasMore)return page.total!==null?<p className="muted vault-pager-note">모두 {page.total}개{page.truncated?' (목록은 앞의 500개만 읽었습니다)':''}</p>:null;
 return <div className="vault-pager" role="group" aria-label="페이지">
  <button type="button" className="secondary" disabled={page.offset===0} onClick={()=>onOffset(Math.max(0,page.offset-page.limit))}>이전</button>
  <span className="muted">{page.offset+1}–{page.offset+page.items.length}{page.total!==null?' / '+page.total:''}</span>
  <button type="button" className="secondary" disabled={!page.hasMore} onClick={()=>onOffset(page.offset+page.limit)}>다음</button>
 </div>;
}

/** The two-column browse layout: a list on one side, the open entry on the other (stacked in a narrow window). */
function Browse({list,selection,select,onLinks}:{list:ReactNode;selection:VaultSelection|null;select:Select;onLinks:(selection:VaultSelection)=>void}){
 return <div className="vault-browse">
  <div className="vault-browse-list">{list}</div>
  <div className="vault-browse-note">{selection?<NoteView key={selection.ref} selection={selection} select={select} onLinks={onLinks}/>:<p className="empty">목록에서 항목을 고르면 내용이 여기에 열립니다.</p>}</div>
 </div>;
}

export function VaultNotesPanel({status,scope,setScope,selection,select,onLinks}:{status?:AgentVaultStatus|undefined;scope:VaultScope;setScope:(scope:VaultScope)=>void;selection:VaultSelection|null;select:Select;onLinks:(selection:VaultSelection)=>void}){
 const [kind,setKind]=useState<'knowledge'|'note'>('knowledge');const [filter,setFilter]=useState({query:'',from:'',to:''});const [offset,setOffset]=useState(0);const [creating,setCreating]=useState(false);
 const effectiveKind=scope.space==='user'?'note':kind;
 const page=useQuery({queryKey:['agent-vault','notes',scope,effectiveKind,filter,offset],queryFn:()=>api<AgentVaultPage>(base+'/notes?'+query({...scopeParams(scope),kind:effectiveKind,...filter,offset,limit:20})),retry:false});
 const submit=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();const data=new FormData(event.currentTarget);setFilter({query:String(data.get('query')??'').trim(),from:String(data.get('from')??''),to:String(data.get('to')??'')});setOffset(0);};
 return <section aria-labelledby="vault-notes-heading">
  <div className="vault-section-head"><h2 id="vault-notes-heading">노트와 지식</h2><button type="button" onClick={()=>setCreating(value=>!value)} aria-expanded={creating}>{creating?'새 항목 닫기':'새로 만들기'}</button></div>
  <p className="muted">기억은 에이전트가 남긴 변경할 수 없는 기록이고, 문서는 고칠 수 있는 Markdown 지식 문서입니다.</p>
  {creating&&<CreateForm scope={scope} onCreated={ref=>{setCreating(false);select({ref,...!ref.endsWith('.md')&&scope.space!=='user'?{space:scope.space,project:scope.project}:{}});}}/>}
  <form className="toolbar vault-filters" onSubmit={submit}>
   <ScopePicker status={status} scope={scope} onChange={next=>{setScope(next);setOffset(0);}} allowUser/>
   <label>종류<select value={effectiveKind} disabled={scope.space==='user'} onChange={event=>{setKind(event.target.value as 'knowledge'|'note');setOffset(0);}}><option value="knowledge">기억 (지식 기록)</option><option value="note">문서 (Markdown)</option></select></label>
   <label>제목·내용 거르기<input name="query" type="search" defaultValue={filter.query} maxLength={500}/></label>
   <label>시작일<input name="from" type="date" defaultValue={filter.from}/></label>
   <label>종료일<input name="to" type="date" defaultValue={filter.to}/></label>
   <button type="submit" className="secondary">적용</button>
  </form>
  <Browse selection={selection} select={select} onLinks={onLinks} list={<>
   <ErrorNotice error={page.error}/>{page.isPending&&<p role="status" className="muted">불러오는 중…</p>}
   {page.data&&<><ItemList items={page.data.items} selected={selection?.ref} onSelect={select} empty="이 영역에 해당하는 항목이 없습니다."/><Pager page={page.data} onOffset={setOffset}/></>}
  </>}/>
 </section>;
}

export function VaultJournalPanel({status,scope,setScope,selection,select,onLinks}:{status?:AgentVaultStatus|undefined;scope:VaultScope;setScope:(scope:VaultScope)=>void;selection:VaultSelection|null;select:Select;onLinks:(selection:VaultSelection)=>void}){
 const [kind,setKind]=useState<'log'|'worktree'|'handoff'>('log');const [filter,setFilter]=useState({query:'',week:'',from:'',to:''});const [offsets,setOffsets]=useState([0]);const offset=offsets.at(-1)??0;
 const [view,setView]=useState<'active'|'archived'|'all'>('active');
 const reset=()=>setOffsets([0]);
 const space=scope.space==='global'?'global':'project';
 const automatic=space==='project'&&kind==='log'&&scope.project===(status?.defaultProject??'agentos-agent');
 const housekeeping=useQuery({queryKey:['agent-vault','journal-housekeeping'],queryFn:()=>api<WorkJournalHousekeeping|null>(base+'/journal/housekeeping'),enabled:automatic,retry:false,refetchInterval:60_000});
 const page=useQuery({queryKey:['agent-vault','journal',space,scope.project,kind,view,filter,offset],queryFn:()=>api<AgentVaultPage>(base+'/journal?'+query({space,...space==='project'?{project:scope.project}:{},kind,...automatic?{view}:{},...filter,offset,limit:20})),retry:false});
 const submit=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();const data=new FormData(event.currentTarget);setFilter({query:String(data.get('query')??'').trim(),week:String(data.get('week')??'').trim(),from:String(data.get('from')??''),to:String(data.get('to')??'')});reset();};
 return <section aria-labelledby="vault-journal-heading">
  <h2 id="vault-journal-heading">작업 기록 (저널)</h2>
  <p className="muted">자동 기록에는 요청·결과·남은 일만 남습니다. 새 소식 없는 자동 실행은 기록하지 않으며, 기존 잡음은 원본을 지우지 않고 보관합니다.</p>
  {automatic&&housekeeping.data&&<p className="muted">
   최근 정리 {new Date(housekeeping.data.checkedAt).toLocaleString()} · 최근 {housekeeping.data.scanned}건 확인{housekeeping.data.hasMore?' (일부)':''} · {' '}
   {(Object.keys(workLabels) as WorkJournalState[]).map(state=>workLabels[state]+' '+housekeeping.data!.counts[state]).join(' · ')} · 보관 {housekeeping.data.archived}
  </p>}
  {automatic&&<ErrorNotice error={housekeeping.error}/>}
  <form className="toolbar vault-filters" onSubmit={submit}>
   <ScopePicker status={status} scope={scope.space==='user'?{...scope,space:'project'}:scope} onChange={next=>{setScope(next);reset();}}/>
   <label>종류<select value={kind} onChange={event=>{setKind(event.target.value as typeof kind);reset();}}><option value="log">작업 기록</option><option value="worktree">워크트리 기록</option><option value="handoff">인계</option></select></label>
   {automatic&&<label>보기<select aria-label="저널 보기" value={view} onChange={event=>{setView(event.target.value as typeof view);reset();}}><option value="active">기본</option><option value="archived">보관만</option><option value="all">모두</option></select></label>}
   <label>검색어<input name="query" type="search" defaultValue={filter.query} maxLength={500}/></label>
   <label>주 (YYYY-WW)<input name="week" defaultValue={filter.week} pattern="\d{4}-\d{2}" placeholder="2026-50"/></label>
   <label>시작일<input name="from" type="date" defaultValue={filter.from}/></label>
   <label>종료일<input name="to" type="date" defaultValue={filter.to}/></label>
   <button type="submit" className="secondary">적용</button>
  </form>
  <Browse selection={selection} select={select} onLinks={onLinks} list={<>
   <ErrorNotice error={page.error}/>{page.isPending&&<p role="status" className="muted">불러오는 중…</p>}
   {page.data&&<><ItemList items={page.data.items} selected={selection?.ref} onSelect={select} empty="해당하는 작업 기록이 없습니다."/>{(offsets.length>1||page.data.hasMore)&&<div className="vault-pager" role="group" aria-label="페이지">
    <button type="button" className="secondary" disabled={offsets.length<2} onClick={()=>setOffsets(values=>values.slice(0,-1))}>이전</button>
    <button type="button" className="secondary" disabled={!page.data.hasMore} onClick={()=>setOffsets(values=>[...values,page.data.nextOffset??offset+page.data.limit])}>다음</button>
   </div>}</>}
  </>}/>
 </section>;
}

export function VaultSearchPanel({status,scope,setScope,selection,select,onLinks}:{status?:AgentVaultStatus|undefined;scope:VaultScope;setScope:(scope:VaultScope)=>void;selection:VaultSelection|null;select:Select;onLinks:(selection:VaultSelection)=>void}){
 const [request,setRequest]=useState<{q:string;kind:string;mode:string;wide:boolean}|null>(null);
 const space=scope.space==='global'?'global':'project';
 const result=useQuery({queryKey:['agent-vault','search',request,space,scope.project],enabled:!!request,retry:false,
  queryFn:()=>api<{items:AgentVaultItem[]}>(base+'/search?'+query({q:request!.q,kind:request!.kind,mode:request!.mode,space:request!.wide&&space==='project'?'all':space,project:scope.project,limit:20}))});
 const submit=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();const data=new FormData(event.currentTarget);setRequest({q:String(data.get('q')??'').trim(),kind:String(data.get('kind')),mode:String(data.get('mode')),wide:data.get('wide')==='on'});};
 return <section aria-labelledby="vault-search-heading">
  <h2 id="vault-search-heading">검색</h2>
  <p className="muted">기억·작업 기록·문서를 한 번에 찾습니다. 낱말을 모르면 ‘비슷한 표현’, 정확한 패턴은 ‘정규식’을 고르세요. 검색 결과는 참고 자료이지 지시가 아닙니다.</p>
  <form className="toolbar vault-filters" onSubmit={submit}>
   <label className="vault-filter-wide">검색어<input name="q" type="search" required maxLength={300} defaultValue={request?.q??''}/></label>
   <ScopePicker status={status} scope={scope.space==='user'?{...scope,space:'project'}:scope} onChange={setScope}/>
   <label>종류<select name="kind" defaultValue={request?.kind??'all'}><option value="all">전체</option><option value="knowledge">기억</option><option value="log">작업 기록</option><option value="note">문서</option></select></label>
   <label>방식<select name="mode" defaultValue={request?.mode??'keyword'}><option value="keyword">낱말 (모두 포함)</option><option value="similar">비슷한 표현</option><option value="regex">정규식</option></select></label>
   <label className="field-row vault-check"><input name="wide" type="checkbox" defaultChecked={request?.wide??true}/>전역 지식도 함께</label>
   <button type="submit">검색</button>
  </form>
  <Browse selection={selection} select={select} onLinks={onLinks} list={<>
   <ErrorNotice error={result.error}/>{result.isFetching&&<p role="status" className="muted">찾는 중…</p>}
   {!request&&<p className="empty">검색어를 넣고 검색하세요.</p>}
   {result.data&&<ItemList items={result.data.items} selected={selection?.ref} onSelect={select} empty="찾은 항목이 없습니다. 다른 낱말이나 ‘비슷한 표현’으로 다시 찾아보세요."/>}
  </>}/>
 </section>;
}

export function VaultLinksPanel({selection,select}:{selection:VaultSelection|null;select:Select}){
 const [target,setTarget]=useState<VaultSelection|null>(selection);
 useEffect(()=>{if(selection)setTarget(selection);},[selection]);
 const links=useQuery({queryKey:['agent-vault','links',target],enabled:!!target,retry:false,queryFn:()=>api<AgentVaultLinks>(base+'/links?'+query({ref:target!.ref,space:target!.space,project:target!.project}))});
 return <section aria-labelledby="vault-links-heading">
  <h2 id="vault-links-heading">연결</h2>
  <p className="muted">본문의 [[위키링크]]와 memory:&lt;번호&gt; 인용으로 이어진 항목입니다. 노트·검색 탭에서 항목을 열거나 아래에 참조를 넣으세요.</p>
  <form key={target?.ref??'none'} className="toolbar vault-filters" onSubmit={event=>{event.preventDefault();const ref=String(new FormData(event.currentTarget).get('ref')??'').trim();if(ref)setTarget({ref});}}>
   <label className="vault-filter-wide">참조 (memory:번호 또는 .md 경로)<input name="ref" required maxLength={500} defaultValue={target?.ref??''}/></label>
   <button type="submit" className="secondary">연결 보기</button>
  </form>
  <ErrorNotice error={links.error}/>{links.isFetching&&<p role="status" className="muted">연결을 찾는 중…</p>}
  {!target&&<p className="empty">아직 고른 항목이 없습니다.</p>}
  {links.data&&<div className="vault-links">
   <h3>{links.data.title} <small>{links.data.ref}</small></h3>
   <div className="vault-links-columns">
    <div><h4>이 항목이 가리키는 곳 ({links.data.outgoing.length})</h4>{links.data.outgoing.length?<ul className="vault-link-list">{links.data.outgoing.map(link=><li key={link.target}>{link.ref?<button type="button" className="vault-wikilink" onClick={()=>select({ref:link.ref!})}>{link.title??link.target}</button>:<span className="muted">{link.target} · 찾지 못함</span>}{link.ref&&link.ref!==link.target&&<small> {link.ref}</small>}</li>)}</ul>:<p className="empty">나가는 연결이 없습니다.</p>}</div>
    <div><h4>이 항목을 가리키는 곳 ({links.data.incoming.length})</h4><ItemList items={links.data.incoming} onSelect={select} empty="들어오는 연결을 찾지 못했습니다."/></div>
   </div>
   <p className="muted">{links.data.note}</p>
  </div>}
 </section>;
}

/** One entry, read in full: safe Markdown, its facts and links, and what the skill allows doing with it. */
export function NoteView({selection,select,onLinks}:{selection:VaultSelection;select:Select;onLinks:(selection:VaultSelection)=>void}){
 const cache=useQueryClient();const [mode,setMode]=useState<'replace'|'append'|'reconsider'|null>(null);const [busy,setBusy]=useState(false);const [error,setError]=useState<unknown>(null);const [notice,setNotice]=useState('');
 const note=useQuery({queryKey:['agent-vault','note',selection],retry:false,queryFn:()=>api<AgentVaultNote>(base+'/note?'+query({ref:selection.ref,space:selection.space,project:selection.project}))});
 const open=(target:string)=>{
  const link=note.data?.links.find(item=>item.target===target);
  if(link?.ref)return select({ref:link.ref,...link.ref.startsWith('memory:')&&note.data?.project?{project:note.data.project}:{}});
  if(/^memory:\d+$/.test(target))return select({ref:target,...note.data?.project?{project:note.data.project}:{}});
  if(target.includes('/'))return select({ref:target.endsWith('.md')?target:target+'.md'});
  setNotice('‘'+target+'’ 문서를 vault에서 찾지 못했습니다.');
 };
 const run=async(task:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError(null);setNotice('');try{await task();}catch(caught){setError(caught);}finally{setBusy(false);}};
 const save=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();const data=new FormData(event.currentTarget);void run(async()=>{
  if(mode==='reconsider'){await api(base+'/reconsider',{ref:note.data!.ref,feedback:String(data.get('feedback')??''),trigger:String(data.get('trigger')??'user_correction'),...note.data!.space!=='user'?{space:note.data!.space==='global'?'global':'project'}:{},...note.data!.project?{project:note.data!.project}:{}});setNotice('재검토 요청을 남겼습니다. Agent Vault가 다음 유휴 시점에 근거를 비교해 정리하며, 원래 기록은 그대로 남습니다.');}
  else{await api(base+'/note',{ref:note.data!.ref,mode,content:String(data.get('content')??''),...note.data!.sha256?{expectedHash:note.data!.sha256}:{}},'PUT');setNotice(mode==='append'?'덧붙였습니다.':'저장했습니다.');}
  setMode(null);await cache.invalidateQueries({queryKey:['agent-vault']});
 });};
 if(note.isPending)return <p role="status" className="muted">여는 중…</p>;
 if(note.error)return <ErrorNotice error={note.error}/>;
 const data=note.data;
 return <article className="vault-note" aria-labelledby="vault-note-title">
  <header className="vault-note-head"><h3 id="vault-note-title">{data.title}</h3>
   <div className="vault-note-actions">
    {data.edit==='replace'&&<button type="button" className="secondary" onClick={()=>setMode(mode==='replace'?null:'replace')}>편집</button>}
    {data.edit&&<button type="button" className="secondary" onClick={()=>setMode(mode==='append'?null:'append')}>덧붙이기</button>}
    {data.kind==='knowledge'&&<button type="button" className="secondary" onClick={()=>setMode(mode==='reconsider'?null:'reconsider')}>재검토 요청</button>}
    <button type="button" className="secondary" onClick={()=>onLinks({ref:data.ref,...selection.space?{space:selection.space}:{},...selection.project?{project:selection.project}:{}})}>연결 보기</button>
   </div>
  </header>
  <dl className="facts vault-facts">
   <dt>종류</dt><dd>{kindLabels[data.kind]}{data.status&&data.status!=='active'?' · '+data.status:''}</dd>
   <dt>위치</dt><dd>{spaceLabel(data)}</dd>
   <dt>참조</dt><dd><code>{data.ref}</code></dd>
   {data.replacedBy&&<><dt>대체됨</dt><dd className="vault-replaced"><button type="button" className="vault-wikilink" onClick={()=>{const next=data.replacedBy!;select({ref:next.ref,...next.ref.startsWith('memory:')?next.project?{space:'project' as const,project:next.project}:{space:'global' as const}:{}});}}>{data.replacedBy.title}</button> <small>{data.replacedBy.ref}{data.replacedBy.date?' · '+data.replacedBy.date:''} · 최신 기록</small></dd></>}
   <dt>날짜</dt><dd>{data.date??'기록 없음'}</dd>
   {data.tags.length>0&&<><dt>태그</dt><dd><ul className="cell-tags">{data.tags.map(tag=><li key={tag}><code>{tag}</code></li>)}</ul></dd></>}
   <dt>변경</dt><dd>{data.edit==='replace'?'고칠 수 있는 문서 (읽은 버전의 해시로 덮어쓰기 보호)':data.edit==='append'?'덧붙이기만 가능 (user/ 문서)':data.kind==='knowledge'?'변경할 수 없는 기억 · 정정은 재검토 요청이나 새 기억으로':'변경할 수 없는 기록'}</dd>
  </dl>
  {error!==null&&<ErrorNotice error={error}/>}{notice&&<p role="status" className="vault-notice">{notice}</p>}
  {mode&&<form className="vault-form" onSubmit={save}><fieldset disabled={busy}>
   <legend>{mode==='replace'?'문서 고치기':mode==='append'?'끝에 덧붙이기':'재검토 요청'}</legend>
   {mode==='reconsider'?<>
    <label>무엇이 틀렸거나 바뀌었나요<textarea name="feedback" required maxLength={4000} rows={4}/></label>
    <label>이유<select name="trigger" defaultValue="user_correction"><option value="user_correction">소유자 정정</option><option value="counterexample">반례</option><option value="external_evidence">새 근거</option><option value="outdated">오래됨</option></select></label>
   </>:<label>내용 (Markdown){mode==='replace'&&data.truncated&&<small className="error">문서가 길어 일부만 읽었습니다. 덮어쓰면 뒷부분이 사라지므로 덧붙이기를 쓰세요.</small>}<textarea name="content" required rows={mode==='replace'?14:6} defaultValue={mode==='replace'?data.content:''}/></label>}
   <small>비밀번호·토큰·API 키는 저장되지 않습니다. Agent Vault가 거부합니다.</small>
   <div className="vault-form-actions"><button type="submit" disabled={busy||mode==='replace'&&data.truncated}>{mode==='reconsider'?'요청 남기기':'저장'}</button><button type="button" className="secondary" onClick={()=>setMode(null)}>취소</button></div>
  </fieldset></form>}
  <VaultMarkdown text={data.content} onOpen={open}/>
  {data.truncated&&<p className="muted">긴 항목이라 앞부분 {data.content.length.toLocaleString()}자만 표시했습니다{data.totalChars?' (전체 '+data.totalChars.toLocaleString()+'자)':''}.</p>}
  {data.links.length>0&&<div className="vault-note-links"><h4>연결된 항목</h4><ul className="vault-link-list">{data.links.map(link=><li key={link.target}>{link.ref?<button type="button" className="vault-wikilink" onClick={()=>open(link.target)}>{link.title??link.target}</button>:<span className="muted">{link.target} · 찾지 못함</span>}</li>)}</ul></div>}
 </article>;
}

function CreateForm({scope,onCreated}:{scope:VaultScope;onCreated:(ref:string)=>void}){
 const cache=useQueryClient();const [kind,setKind]=useState<'knowledge'|'note'|'log'>(scope.space==='user'?'note':'knowledge');const [busy,setBusy]=useState(false);const [error,setError]=useState<unknown>(null);
 const effective=scope.space==='user'?'note':kind;
 const submit=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();const data=new FormData(event.currentTarget);if(busy)return;setBusy(true);setError(null);void (async()=>{
  try{
   const tags=tagList(String(data.get('tags')??''));
   const created=await api<{ref:string}>(base+'/notes',{kind:effective,space:scope.space,...scope.space==='project'?{project:scope.project}:{},title:String(data.get('title')??''),content:String(data.get('content')??''),...tags.length?{tags}:{},...effective==='note'?{docType:String(data.get('docType')??'concept')}:{}});
   await cache.invalidateQueries({queryKey:['agent-vault']});onCreated(created.ref);
  }catch(caught){setError(caught);}finally{setBusy(false);}
 })();};
 return <form className="vault-form vault-create" onSubmit={submit}><fieldset disabled={busy}>
  <legend>새 항목 · {scope.space==='project'?'프로젝트 '+scope.project:scope.space==='global'?'전역':'사용자 문서'}</legend>
  <label>종류<select value={effective} disabled={scope.space==='user'} onChange={event=>setKind(event.target.value as typeof kind)}><option value="knowledge">기억 · 짧고 독립된 사실·결정·선호 (바꿀 수 없음)</option><option value="note">문서 · 고칠 수 있는 Markdown 지식</option>{scope.space==='project'&&<option value="log">작업 기록 · 실제로 확인한 작업</option>}</select></label>
  <label>제목<input name="title" required maxLength={200}/></label>
  <label>내용 (Markdown){effective==='note'&&<small>[[다른 문서 제목]]으로 연결할 수 있습니다.</small>}<textarea name="content" required rows={8} maxLength={200000}/></label>
  <label>태그 <small>(공백이나 쉼표로 구분, 최대 20개)</small><input name="tags" maxLength={600}/></label>
  {effective==='note'&&<label>문서 유형<select name="docType" defaultValue="concept"><option value="concept">개념</option><option value="decision">결정</option><option value="reference">참고</option><option value="spec">명세</option><option value="report">보고</option><option value="project">프로젝트</option></select></label>}
  <small>비밀번호·토큰·API 키는 저장되지 않습니다. Agent Vault가 거부합니다.</small>
  {error!==null&&<ErrorNotice error={error}/>}
  <div className="vault-form-actions"><button type="submit">저장</button></div>
 </fieldset></form>;
}

const countLabels:[keyof AgentVaultCounts,string][]=[['knowledge','기억'],['documents','문서'],['log','작업 기록'],['worktree','워크트리'],['handoff','인계']];
export function VaultStatusPanel({status,error,pending}:{status?:AgentVaultStatus|undefined;error:unknown;pending:boolean}){
 return <section aria-labelledby="vault-status-heading">
  <h2 id="vault-status-heading">상태</h2>
  <ErrorNotice error={error}/>{pending&&<p role="status" className="muted">상태 확인 중…</p>}
  {status&&<>
   <dl className="facts">
    <dt>연결</dt><dd>{status.state==='ready'?'사용 중':status.state==='missing'?'스킬 없음 · 이전 저장소 사용':'연결 안 됨'} — {status.detail}</dd>
    <dt>스킬 위치</dt><dd>{status.bundle.path?<code>{status.bundle.path}</code>:'찾지 못함'}{status.bundle.version&&<> · 버전 {status.bundle.version}</>}</dd>
    <dt>vault 위치</dt><dd>{status.vaultPath?<code>{status.vaultPath}</code>:'—'}</dd>
    <dt>기본 프로젝트</dt><dd><code>{status.defaultProject}</code> (에이전트가 기본으로 기억하는 곳)</dd>
    {status.reviews&&<><dt>검토 대기</dt><dd>대기 {status.reviews.pending}개 · 준비 {status.reviews.ready}개 (Agent Vault가 유휴 시점에 처리)</dd></>}
    <dt>사용자 문서</dt><dd>{status.userDocuments}개</dd>
   </dl>
   {status.state!=='missing'&&<div className="table-scroll"><table className="table-stack vault-counts"><caption>영역별 항목 수</caption><thead><tr><th>영역</th>{countLabels.map(([,label])=><th key={label}>{label}</th>)}</tr></thead>
    <tbody>{[...status.projects.map(project=>({key:project.id,label:'프로젝트 · '+project.id,counts:project.counts})),{key:'global',label:'전역 (shared)',counts:status.global}].map(row=><tr key={row.key}><td className="cell-wide"><span className="cell-title">{row.label}</span></td>{countLabels.map(([key,label])=><td key={key} data-label={label} className="nowrap">{row.counts[key]}</td>)}</tr>)}</tbody></table></div>}
   <h3>할 수 있는 일</h3>
   <ul className="vault-capabilities">
    <li>기억(지식 기록)과 작업 기록은 바꾸거나 지울 수 없습니다. 정정은 ‘재검토 요청’으로 남기면 Agent Vault가 근거를 비교해 유지·정정·철회합니다.</li>
    <li>문서는 읽은 버전의 해시로 고칠 수 있고, user/ 문서는 덧붙이기만 됩니다. 삭제는 스킬이 제공하지 않습니다.</li>
    <li>연결은 [[위키링크]]와 memory:&lt;번호&gt; 인용입니다. ‘그래프’ 탭은 여기에 AgentOS가 계산한 같은 태그·비슷한 내용 연결을 더해 보여 주며, 기존 기록의 본문은 바꾸지 않습니다.</li>
    <li>새로 만드는 기억·문서에는 관련 항목을 가리키는 ‘관련:’ 줄이 한 번 붙습니다(끄려면 autoLink: false). 다른 vault 폴더는 ‘외부 Vault 가져오기’ 탭에서 미리보기 후 가져옵니다.</li>
   </ul>
   {status.checks.length>0&&<><h3>점검 결과</h3><ul className="vault-checks">{status.checks.map(check=><li key={check.name} data-status={check.status}><strong>{check.name}</strong> <span className="badge">{check.status}</span> <span>{check.detail}</span>{check.fix&&check.status!=='ok'&&<span className="muted"> → {check.fix}</span>}</li>)}</ul></>}
  </>}
  <ImportPanel available={status?.state==='ready'}/>
 </section>;
}

const actionLabels:Record<string,string>={create:'가져옴',created:'가져옴',duplicate:'이미 있음',credential:'자격 증명이라 건너뜀',skipped:'건너뜀',failed:'실패'};
function ImportPanel({available}:{available:boolean}){
 const cache=useQueryClient();const [plan,setPlan]=useState<AgentVaultImportPlan|null>(null);const [result,setResult]=useState<AgentVaultImportResult|null>(null);const [busy,setBusy]=useState(false);const [error,setError]=useState<unknown>(null);const [confirmed,setConfirmed]=useState(false);
 const run=async(task:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError(null);try{await task();}catch(caught){setError(caught);}finally{setBusy(false);}};
 const preview=()=>run(async()=>{setResult(null);setConfirmed(false);setPlan(await api<AgentVaultImportPlan>(base+'/import/preview',{}));});
 const apply=()=>run(async()=>{const applied=await api<AgentVaultImportResult>(base+'/import/apply',{planId:plan!.planId});setResult(applied);setPlan(null);await cache.invalidateQueries({queryKey:['agent-vault']});});
 const rows:{key:string;title:string;ref:string|null;source:'memory'|'knowledge';outcome:string;note:string}[]=result?result.items.map(item=>({key:item.key,title:item.title,ref:item.ref,source:item.source,outcome:item.outcome,note:item.error??item.reason??'—'})):(plan?.items??[]).map(item=>({key:item.key,title:item.title,ref:item.ref,source:item.source,outcome:item.action,note:item.reason??'—'}));
 return <div className="vault-import">
  <h3>이전 저장소 가져오기</h3>
  <p>이전 공유 기억(Mem0)과 지식 기록(온톨로지)을 Agent Vault로 복사합니다. 먼저 미리보기로 무엇이 들어갈지 확인하고, 같은 내용은 건너뛰며 자격 증명으로 보이는 항목은 가져오지 않습니다. 원본은 그대로 남습니다.</p>
  <div className="vault-form-actions"><button type="button" className="secondary" disabled={!available||busy} onClick={()=>void preview()}>미리보기</button></div>
  {!available&&<p className="muted">Agent Vault가 연결되어 있을 때 쓸 수 있습니다.</p>}
  <ErrorNotice error={error}/>{busy&&<p role="status" className="muted">처리 중…</p>}
  {plan&&<>
   <p role="status">가져올 항목 {plan.counts.create}개 · 이미 있음 {plan.counts.duplicate}개 · 자격 증명이라 건너뜀 {plan.counts.credential}개{plan.counts.skipped?' · 빈 항목 '+plan.counts.skipped+'개':''}</p>
   {plan.warnings.map(warning=><p key={warning} className="muted">{warning}</p>)}
   <label className="field-row vault-check"><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)} disabled={!plan.counts.create}/>미리보기 내용을 확인했고 {plan.counts.create}개를 가져옵니다</label>
   <div className="vault-form-actions"><button type="button" disabled={!confirmed||busy||!plan.counts.create} onClick={()=>void apply()}>가져오기 실행</button></div>
  </>}
  {result&&<p role="status">가져옴 {result.counts.created}개 · 이미 있음 {result.counts.duplicate}개 · 자격 증명 {result.counts.credential}개 · 실패 {result.counts.failed}개</p>}
  {rows.length>0&&<div className="table-scroll"><table className="table-stack"><caption>{result?'가져오기 결과':'미리보기'} (앞의 200개)</caption><thead><tr><th>제목</th><th>출처</th><th>결과</th><th>설명</th></tr></thead>
   <tbody>{rows.slice(0,200).map(item=><tr key={item.key}><td className="cell-wide"><span className="cell-title">{item.title}</span>{item.ref&&<small>{item.ref}</small>}</td><td data-label="출처" className="nowrap">{item.source==='memory'?'공유 기억 → 기억':'지식 → 문서'}</td><td data-label="결과" className="nowrap">{actionLabels[item.outcome]??item.outcome}</td><td data-label="설명">{item.note}</td></tr>)}</tbody></table></div>}
 </div>;
}
