import {useState, type FormEvent} from 'react';
import {useInfiniteQuery, useQuery} from '@tanstack/react-query';
import {OwnerMemoryOverview, OwnerWikiOverview, WikiLog, type KnowledgeGrantList, type WikiIndex, type WikiLint, type WikiLogEntry} from '@agent-os/contracts/memory-view';
import {api, ApiError} from './api.ts';

type SearchResults = {results:{id:string;path:string;title:string;snippet:string}[];degraded?:string};
type Page = {id:string;title:string;body:string;path:string;revision:string};
type Tab = 'overview'|'index'|'log'|'pages'|'health'|'links';
const tabs:readonly (readonly [Tab,string])[] = [['overview','개요'],['index','목록'],['log','작업 기록'],['pages','페이지'],['health','상태 점검'],['links','연결']];
const categoryLabels:Record<string,string> = {note:'메모',concept:'개념',person:'사람',project:'프로젝트',task:'작업',external:'Obsidian 노트'};
const lintLabels:Record<WikiLint['items'][number]['category'],string> = {broken_link:'깨진 [[링크]]',orphan_relation:'끝점이 없는 관계',orphan_page:'다른 페이지와 연결되지 않은 페이지',lineage:'개정 계보 충돌 · 미확정',invalid_source:'필수 항목 누락 · 형식 오류',source_changed:'발행 뒤 바뀐 원본',stale_page:'오래 갱신되지 않은 페이지'};
const logKinds:Record<WikiLogEntry['kind'],string> = {publication:'발행',proposal:'서브에이전트 제안',promotion:'제안 승격',rejection:'제안 거절',grant:'기억 연결',revocation:'연결 해제'};
const actorLabels:Record<WikiLogEntry['actor'],string> = {owner:'소유자',main:'메인 에이전트',subagent:'서브에이전트',external:'외부 클라이언트',unknown:'확인 불가'};

function message(error:unknown):string {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return '메모리를 읽을 소유자 권한이 없습니다. 로그인 상태와 권한을 확인하세요.';
    if (error.code === 'vault_unavailable') return '지식 저장소(vault)를 지금 읽을 수 없습니다. 기억이 없다는 뜻은 아닙니다.';
  }
  return '기억을 불러오지 못했습니다. 연결을 확인한 뒤 다시 불러오세요.';
}

/** Extractive preview only: every displayed word comes from the displayed source text. */
export function memoryExcerpt(text:string):string {
  const plain = text.replace(/\s+/g,' ').trim();
  return plain.length > 180 ? plain.slice(0,180) + '…' : plain;
}

function MemoryText({text}:{text:string}) {
  // Memory is untrusted text, not executable HTML/Markdown or instructions for this UI.
  return <p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxWidth:'75ch'}}>{text}</p>;
}

/** Overview of the Main-managed memory. Per-agent private scratch is intentionally never part of this window. */
export function MemoryOverviewContents({shared,wiki,filter=''}:{shared?:OwnerMemoryOverview;wiki?:OwnerWikiOverview;filter?:string}) {
  const needle = filter.trim().toLocaleLowerCase();
  const sharedItems = shared?.results.filter(item => !needle || item.text.toLocaleLowerCase().includes(needle)) ?? [];
  const expiredCount = shared?.results.filter(item => item.expired === true).length ?? 0;
  const unknownExpiryCount = shared?.source === 'live' ? shared.results.filter(item => item.expired === undefined).length : 0;
  const pages = wiki?.index.categories.flatMap(category => category.pages) ?? [];
  const findings = wiki ? Object.values(wiki.lint.counts).reduce((sum,count) => sum + count,0) : 0;
  const activeLinks = wiki?.links.items.filter(item => item.state === 'active').length ?? 0;
  const excerpts = [
    ...(shared?.source === 'live' ? shared.results.filter(item => item.expired === false).slice(0,3).map(item => ({key:`shared:${item.memory_id}`,label:'짧은 공유 기억',text:item.text})) : []),
    ...pages.filter(page => page.summary).slice(0,3).map(page => ({key:`page:${page.id}`,label:page.title,text:page.summary})),
  ];
  return <>
    <section aria-labelledby="memory-summary-heading">
      <h2 id="memory-summary-heading">기억 한눈에 보기</h2>
      <p>모든 기억은 메인 에이전트가 관리합니다. 서브에이전트는 메인이 연결해 준 페이지만 연결 기간 동안 읽을 수 있고, 서브에이전트가 남기는 내용은 메인이 검토할 제안으로만 저장됩니다.</p>
      {wiki ? <ul>
        <li>위키 페이지 {wiki.index.page_count}개 · 관계 기록 {wiki.index.relation_count}개{wiki.index.capped && ` (목록에는 앞의 ${wiki.index.limit}개만 표시)`}</li>
        <li>상태 점검에서 확인할 항목 {findings}개{wiki.lint.capped && ' (일부만 점검했습니다. 전체 개수는 알 수 없습니다)'}</li>
        <li>서브에이전트에 연결된 활성 링크 {activeLinks}개{wiki.links.capped && ' (최근 연결만 표시)'}</li>
        <li>메인 검토를 기다리는 제안 {wiki.proposals.pending}개{wiki.proposals.promoting > 0 && ` · 반영 결과를 아직 확인하지 못한 제안 ${wiki.proposals.promoting}개`}</li>
      </ul> : <p role="status">위키 기억은 아직 확인하지 못했습니다. 기억이 없다는 뜻은 아닙니다.</p>}
      {expiredCount > 0 && <p className="muted">만료된 기억 {expiredCount}개는 요약에서 제외했습니다. 아래 원문 목록에서는 만료 표시와 함께 읽을 수 있습니다.</p>}
      {unknownExpiryCount > 0 && <p className="muted">만료 여부를 확인하지 못한 기억 {unknownExpiryCount}개도 요약에서 제외했습니다.</p>}
      {excerpts.length > 0 && <><p className="muted">저장된 내용의 앞부분을 모았습니다. 새로 해석하거나 사실을 검증한 요약이 아닙니다.</p><ul>{excerpts.map(item => <li key={item.key}><strong>{item.label}</strong> — {memoryExcerpt(item.text)}</li>)}</ul></>}
      <p className="muted">이 화면을 읽거나 검색해도 내용을 외부 AI에 보내지 않습니다. 에이전트별 작업 메모는 각 에이전트 안에만 남으며 이 화면에 표시하지 않습니다.</p>
    </section>
    <section aria-labelledby="memory-shared-heading">
      <h2 id="memory-shared-heading">짧은 공유 기억</h2>
      {!shared && <p role="status">짧은 공유 기억은 아직 확인하지 못했습니다.</p>}
      {shared && <>
        {shared.source === 'cached' && <p role="status">{shared.state === 'unconfigured' ? '공유 기억 연결이 설정되지 않았습니다.' : '공유 기억에 연결할 수 없습니다.'} 아래는 이전에 확인한 일부 보관본입니다. 현재 내용·삭제 여부·만료 여부는 확인하지 못했으며 전체 목록이 아닙니다.</p>}
        {shared.source === 'live' && <p className="muted">{shared.completeness === 'complete' ? `현재 연결에서 출처를 확인한 기억 ${shared.total}개입니다. ` : ''}만료된 기록도 보관된 기억으로 포함합니다. 만료된 기억은 에이전트의 일반 검색에 나타나지 않습니다.</p>}
        {/* A cached (offline) listing never evaluated provenance/read failures: its zero counts are unknown, not zero. */}
        {shared.completeness === 'partial' && <p role="status">일부 목록입니다. 전체 개수는 알 수 없습니다. {shared.capped && `한 번에 ${shared.limit}개까지 확인할 수 있고 다음 목록은 제공되지 않습니다. `}{shared.source === 'live' && `출처를 확인하지 못해 제외한 항목 ${shared.excluded_count}개 · 읽기 실패 ${shared.unconfirmed_count}개.`}</p>}
        {shared.pending_operation_count > 0 && <p role="status">처리 결과를 아직 확인하지 못한 요청이 {shared.pending_operation_count}개 있습니다. 아래 목록을 모든 요청의 완료 증거로 해석하지 마세요.</p>}
        {sharedItems.length === 0 && <p className="empty">{needle ? '현재 불러온 기억 중 검색어와 일치하는 내용이 없습니다.' : shared.source === 'cached' ? '표시할 수 있는 보관본이 없습니다. 현재 기억이 비어 있다는 뜻은 아닙니다.' : '현재 표시할 수 있는 짧은 공유 기억이 없습니다.'}</p>}
        <ol className="stack">{sharedItems.map(item => <li key={item.memory_id}>{item.expired && <strong>만료된 기억</strong>}{shared.source === 'live' && item.expired === undefined && <strong>만료 여부 확인 불가</strong>}<MemoryText text={item.text}/>{item.expiration_date && <small>만료일: {item.expiration_date}</small>}</li>)}</ol>
      </>}
    </section>
  </>;
}

export function WikiIndexContents({index,filter='',onOpen}:{index:WikiIndex;filter?:string;onOpen?:(id:string) => void}) {
  const needle = filter.trim().toLocaleLowerCase();
  const categories = index.categories.map(category => ({...category,pages:category.pages.filter(page => !needle || `${page.title}\n${page.summary}\n${page.path}`.toLocaleLowerCase().includes(needle))})).filter(category => category.pages.length > 0);
  return <section aria-labelledby="memory-index-heading">
    <h2 id="memory-index-heading">위키 목록</h2>
    <p className="muted">저장된 기록에서 열 때마다 새로 만든 목차입니다. 별도의 index.md 파일을 쓰거나 고치지 않습니다. 한 줄 설명은 각 페이지 본문의 첫 줄을 그대로 옮긴 것입니다.</p>
    {index.capped && <p role="status">페이지가 많아 앞의 {index.limit}개만 표시합니다. 전체 {index.page_count}개 중 일부입니다.</p>}
    {categories.length === 0 && <p className="empty">{needle ? '검색어와 일치하는 페이지가 없습니다.' : '아직 위키 페이지가 없습니다.'}</p>}
    {categories.map(category => <article key={category.category}>
      <h3>{categoryLabels[category.category] ?? category.category} ({category.count})</h3>
      <ul className="stack">{category.pages.map(page => <li key={page.id}>
        {onOpen ? <button type="button" className="secondary" onClick={() => onOpen(page.id)}>{page.title}</button> : <strong>{page.title}</strong>}
        {page.summary && <> — {page.summary}</>}
        <br/><small>{page.path} · 나가는 링크 {page.links_out} · 들어오는 링크 {page.links_in}{page.updated_at ? ` · ${page.updated_at}` : ' · 수정 시각 확인 불가'}</small>
      </li>)}</ul>
    </article>)}
  </section>;
}

export function WikiLogContents({entries}:{entries:WikiLogEntry[]}) {
  if (entries.length === 0) return <p className="empty">기록된 기억 작업이 없습니다.</p>;
  return <ol className="stack">{entries.map(entry => <li key={entry.key}>
    <strong>{logKinds[entry.kind]}</strong> · {entry.actor === 'subagent' ? `서브에이전트 ${entry.agent_name ?? entry.agent_id ?? ''}`.trim() : actorLabels[entry.actor]} · <time dateTime={entry.at}>{entry.at}</time>
    <br/>{entry.subject || entry.path || entry.record_id || '제목 없음'}{entry.state && <small> ({entry.state})</small>}
  </li>)}</ol>;
}

export function WikiHealthContents({lint}:{lint:WikiLint}) {
  const categories = Object.keys(lintLabels) as WikiLint['items'][number]['category'][];
  return <section aria-labelledby="memory-health-heading">
    <h2 id="memory-health-heading">상태 점검</h2>
    <p className="muted">저장소 조정 결과와 페이지 연결을 규칙으로 검사합니다. AI가 내용을 판단하지 않습니다. 마지막 전체 조정: {lint.reconciliation_completed_at ?? '완료 이력 없음'} · 저장소 상태 {lint.vault_state}</p>
    {lint.capped && <p role="status">일부만 점검했습니다. 아래 개수는 전체 개수가 아닙니다.</p>}
    <ul>{categories.map(category => <li key={category}>{category === 'stale_page' ? `${lint.stale_after_days}일 이상 갱신되지 않은 페이지` : lintLabels[category]}: {lint.counts[category]}개</li>)}</ul>
    {lint.stale_unknown_count > 0 && <p className="muted">수정 시각을 확인할 수 없는 페이지 {lint.stale_unknown_count}개(주로 Obsidian 노트)는 오래됨 여부를 판단하지 않았습니다.</p>}
    {lint.items.length === 0 ? <p className="empty">확인할 항목이 없습니다.</p> : <ol className="stack">{lint.items.map((item,index) => <li key={`${item.code}:${item.path ?? ''}:${index}`}>
      <strong>{lintLabels[item.category]}</strong> · {item.path ?? '경로 확인 불가'}{item.detail && <MemoryText text={item.detail}/>}
    </li>)}</ol>}
  </section>;
}

export function WikiLinksContents({links}:{links:KnowledgeGrantList}) {
  return <section aria-labelledby="memory-links-heading">
    <h2 id="memory-links-heading">서브에이전트 연결</h2>
    <p className="muted">메인 에이전트가 어떤 서브에이전트에게 어떤 페이지를 언제까지 연결했는지 보여주는 읽기 전용 기록입니다. 연결이 없으면 서브에이전트는 위키를 전혀 볼 수 없습니다.</p>
    {links.capped && <p role="status">최근 연결 {links.limit}개만 표시합니다.</p>}
    {links.items.length === 0 ? <p className="empty">서브에이전트에 연결된 기억이 없습니다.</p> : <div className="table-scroll"><table className="table-stack">
      <thead><tr><th>서브에이전트</th><th>대상</th><th>권한</th><th>기한</th><th>상태</th><th>연결한 주체</th></tr></thead>
      <tbody>{links.items.map(item => <tr key={item.id}>
        <td className="cell-wide"><strong className="cell-title">{item.agent_name ?? item.agent_id}</strong></td>
        <td data-label="대상">{item.path_prefix ? `폴더 ${item.path_prefix}` : `페이지 ${item.record_id}`}</td>
        <td className="nowrap" data-label="권한">{item.permissions.map(permission => permission === 'read' ? '읽기' : '제안').join(' · ')}</td>
        <td data-label="기한"><time dateTime={item.expires_at}>{item.expires_at}</time></td>
        <td data-label="상태">{item.state === 'active' ? '활성' : item.state === 'expired' ? '만료됨' : `해제됨 (${item.revoked_at})`}</td>
        <td className="nowrap" data-label="연결한 주체">{actorLabels[item.grantor.startsWith('main:') ? 'main' : item.grantor.startsWith('owner:') ? 'owner' : 'unknown']}</td>
      </tr>)}</tbody>
    </table></div>}
  </section>;
}

function WikiLogTab() {
  const log = useInfiniteQuery({queryKey:['owner-memory-log'],initialPageParam:undefined as string|undefined,retry:false,
    queryFn:async ({pageParam}) => WikiLog.parse(await api(`/api/knowledge/wiki/log?limit=50${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`)),
    getNextPageParam:last => last.next_before});
  return <section aria-labelledby="memory-log-heading">
    <h2 id="memory-log-heading">기억 작업 기록</h2>
    <p className="muted">발행, 서브에이전트 제안과 메인의 결정, 연결과 해제를 최신순으로 보여줍니다.</p>
    {log.isPending && <p role="status">기록을 불러오는 중…</p>}
    {log.error && <p role="alert" className="error">{message(log.error)}</p>}
    {log.data && <WikiLogContents entries={log.data.pages.flatMap(page => page.items)}/>}
    {log.hasNextPage && <button className="secondary" disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>더 오래된 기록</button>}
  </section>;
}

function WikiPagesTab({opened,onOpen}:{opened?:string;onOpen:(id:string) => void}) {
  const [query,setQuery] = useState(''), [submitted,setSubmitted] = useState('');
  const results = useQuery({queryKey:['owner-memory-search',submitted],queryFn:() => api<SearchResults>(`/api/knowledge/search?mode=keyword&limit=50&query=${encodeURIComponent(submitted)}`),enabled:submitted.length > 0,retry:false});
  const page = useQuery({queryKey:['owner-memory-page',opened],queryFn:() => api<Page>(`/api/knowledge/records/${encodeURIComponent(opened!)}`),enabled:Boolean(opened),retry:false});
  function submit(event:FormEvent<HTMLFormElement>) { event.preventDefault(); setSubmitted(query.trim()); }
  return <section aria-labelledby="memory-pages-heading">
    <h2 id="memory-pages-heading">페이지</h2>
    <form className="toolbar" onSubmit={submit}><label>페이지 검색<input type="search" value={query} maxLength={4000} onChange={event => setQuery(event.target.value)} placeholder="제목 또는 본문 단어"/></label><button type="submit" disabled={!query.trim()}>찾기</button></form>
    {results.isFetching && <p role="status">검색하는 중…</p>}
    {results.error && <p role="alert" className="error">{message(results.error)}</p>}
    {results.data && (results.data.results.length === 0 ? <p className="empty">일치하는 페이지가 없습니다.</p> : <ul className="stack">{results.data.results.map(item => <li key={item.id}><button type="button" className="secondary" onClick={() => onOpen(item.id)}>{item.title}</button><br/><small>{item.path}</small><MemoryText text={memoryExcerpt(item.snippet)}/></li>)}</ul>)}
    {opened && <article aria-label="열린 페이지">
      {page.isPending && <p role="status">페이지를 불러오는 중…</p>}
      {page.error && <p role="alert" className="error">{message(page.error)}</p>}
      {page.data && <><h3>{page.data.title}</h3><small>{page.data.path}</small><MemoryText text={page.data.body}/></>}
    </article>}
  </section>;
}

/** The memory tab of Agent Vault: the Main-managed memory read like a wiki. Reloading lives in the vault header. */
export function MemoryVaultPanel() {
  const [tab,setTab] = useState<Tab>('overview'), [filter,setFilter] = useState(''), [opened,setOpened] = useState<string>();
  const shared = useQuery({queryKey:['owner-memory-overview'],queryFn:async () => OwnerMemoryOverview.parse(await api('/api/memory/overview')),retry:false});
  const wiki = useQuery({queryKey:['owner-memory-wiki'],queryFn:async () => OwnerWikiOverview.parse(await api('/api/memory/wiki')),retry:false});
  const open = (id:string) => { setOpened(id); setTab('pages'); };
  const wikiError = wiki.error && <p role="alert" className="error">위키 기억: {message(wiki.error)}</p>;
  return <div style={{minWidth:0,overflowWrap:'anywhere'}}>
    <p>메인 에이전트가 관리하는 기억을 위키처럼 읽습니다.</p>
    <div className="toolbar">
      <label>불러온 기억에서 찾기<input type="search" value={filter} maxLength={4000} onChange={event => setFilter(event.target.value)} placeholder="기억 내용 또는 페이지 제목"/></label>
    </div>
    <div role="tablist" className="tabs vault-subtabs" aria-label="기억 보기">{tabs.map(([value,label]) => <button type="button" role="tab" key={value} id={'memory-tab-'+value} aria-selected={tab === value} aria-controls={'memory-panel-'+value} onClick={() => setTab(value)}>{label}</button>)}</div>
    <div role="tabpanel" id={'memory-panel-'+tab} aria-labelledby={'memory-tab-'+tab} tabIndex={0}>
      {(shared.isPending || wiki.isPending) && tab !== 'log' && tab !== 'pages' && <p role="status">저장된 기억을 불러오는 중…</p>}
      {tab === 'overview' && <>{shared.error && <p role="alert" className="error">짧은 공유 기억: {message(shared.error)}</p>}{wikiError}<MemoryOverviewContents shared={shared.error ? undefined : shared.data} wiki={wiki.error ? undefined : wiki.data} filter={filter}/></>}
      {tab === 'index' && (wikiError || (wiki.data && <WikiIndexContents index={wiki.data.index} filter={filter} onOpen={open}/>))}
      {tab === 'log' && <WikiLogTab/>}
      {tab === 'pages' && <WikiPagesTab opened={opened} onOpen={setOpened}/>}
      {tab === 'health' && (wikiError || (wiki.data && <WikiHealthContents lint={wiki.data.lint}/>))}
      {tab === 'links' && (wikiError || (wiki.data && <WikiLinksContents links={wiki.data.links}/>))}
    </div>
  </div>;
}
