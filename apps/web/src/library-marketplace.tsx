import {useMemo,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {MarketplaceSourceList,MarketplaceItemList,MarketplaceInstallResult,MarketplaceDetachResult,type MarketplaceFacet,type MarketplaceHealth,type MarketplaceItem,type MarketplaceKind,type MarketplaceSource} from '@agent-os/contracts/library-marketplace';
import {api} from './api.ts';
import './library-marketplace.css';

export const MARKET_LABELS:Record<MarketplaceKind,string>={'claude-code':'Claude Code','codex':'Codex','pi':'Pi'};
export const ITEM_KIND_LABELS:Record<string,string>={tool:'도구',skill:'스킬',prompt:'프롬프트',agent_template:'에이전트 템플릿',extension:'확장',plugin:'플러그인'};
const HEALTH_LABELS:Record<MarketplaceHealth,string>={ok:'정상',stale:'오래됨',unreachable:'접근 불가',invalid:'오류',digest_changed:'내용 변경',unsupported:'미지원',unchecked:'미점검'};
/** Lower is worse, so a health sort surfaces problems first. */
export const HEALTH_RANK:Record<MarketplaceHealth,number>={unreachable:0,invalid:1,digest_changed:2,unsupported:3,stale:4,unchecked:5,ok:6};
export const NONE='__none__';
export type SortKey='name'|'marketplace'|'category'|'kind'|'health'|'recent';
export const SORT_LABELS:Record<SortKey,string>={name:'이름',marketplace:'마켓플레이스',category:'카테고리',kind:'종류',health:'상태',recent:'최근 동기화/갱신'};
const dateTime=(value:string|null,missing:string)=>value?new Date(value).toLocaleString('ko-KR'):missing;

export function HealthBadge({health,detail}:{health:MarketplaceHealth;detail?:string|null}){
 return <span className={'market-health market-health-'+health} title={detail??undefined}>{HEALTH_LABELS[health]}</span>;
}
/** `value` is '' for all, NONE for the null (uncategorized) facet, otherwise the facet value. */
export function FacetSelect({label,facets,value,onChange,allLabel='전체'}:{label:string;facets:MarketplaceFacet[]|undefined;value:string;onChange:(value:string)=>void;allLabel?:string}){
 return <label className="market-filter">{label}<select value={value} onChange={event=>onChange(event.target.value)}><option value="">{allLabel}</option>{facets?.map(facet=><option key={facet.value??NONE} value={facet.value??NONE}>{facet.label} ({facet.count})</option>)}</select></label>;
}
export function queryString(values:Record<string,string|undefined>):string{
 const params=new URLSearchParams();for(const [key,value] of Object.entries(values))if(value!==undefined&&value!=='')params.set(key,value===NONE?'':value);
 const text=params.toString();return text?'?'+text:'';
}
export const facetQuery=(value:string)=>value===''?undefined:value;

function itemSort(sort:SortKey):(a:MarketplaceItem,b:MarketplaceItem)=>number{
 const text=(a:string|null,b:string|null)=>(a??'\uffff').localeCompare(b??'\uffff','ko');
 if(sort==='marketplace')return (a,b)=>text(MARKET_LABELS[a.sourceKind]+a.sourceLabel,MARKET_LABELS[b.sourceKind]+b.sourceLabel)||text(a.name,b.name);
 if(sort==='category')return (a,b)=>text(a.category,b.category)||text(a.name,b.name);
 if(sort==='kind')return (a,b)=>text(ITEM_KIND_LABELS[a.kind]!,ITEM_KIND_LABELS[b.kind]!)||text(a.name,b.name);
 if(sort==='health')return (a,b)=>HEALTH_RANK[a.health]-HEALTH_RANK[b.health]||text(a.name,b.name);
 if(sort==='recent')return (a,b)=>b.syncedAt.localeCompare(a.syncedAt)||text(a.name,b.name);
 return (a,b)=>text(a.name,b.name)||text(a.plugin,b.plugin);
}

export function LibraryMarketplace({onError,onNotice}:{onError:(message:string)=>void;onNotice:(message:string)=>void}){
 const cache=useQueryClient();
 const sources=useQuery({queryKey:['library-market-sources'],queryFn:async()=>MarketplaceSourceList.parse(await api('/api/library-marketplace/sources'))});
 const [kind,setKind]=useState<MarketplaceKind>('claude-code');const [locationType,setLocationType]=useState<'local'|'remote'>('local');const [location,setLocation]=useState('');const [label,setLabel]=useState('');
 const [sourceSort,setSourceSort]=useState<'name'|'health'|'recent'>('name');
 const [q,setQ]=useState('');const [sourceFilter,setSourceFilter]=useState('');const [kindFilter,setKindFilter]=useState('');const [category,setCategory]=useState('');const [sort,setSort]=useState<SortKey>('marketplace');
 const [busy,setBusy]=useState<string|null>(null);
 const items=useQuery({queryKey:['library-market-items',q,sourceFilter,kindFilter,category],queryFn:async()=>MarketplaceItemList.parse(await api('/api/library-marketplace/items'+queryString({q:q.trim()||undefined,source:facetQuery(sourceFilter),kind:facetQuery(kindFilter),category:facetQuery(category)})))});
 const sortedItems=useMemo(()=>items.data?[...items.data.items].sort(itemSort(sort)):[],[items.data,sort]);
 const grouped=useMemo(()=>{
  const list=[...(sources.data?.items??[])].sort(sourceSort==='health'?(a,b)=>HEALTH_RANK[a.health]-HEALTH_RANK[b.health]||a.label.localeCompare(b.label,'ko'):sourceSort==='recent'?(a,b)=>(b.lastSyncedAt??'').localeCompare(a.lastSyncedAt??'')||a.label.localeCompare(b.label,'ko'):(a,b)=>a.label.localeCompare(b.label,'ko'));
  return (Object.keys(MARKET_LABELS) as MarketplaceKind[]).map(market=>({market,sources:list.filter(source=>source.kind===market)}));
 },[sources.data,sourceSort]);
 async function refresh(){await Promise.all(['library-market-sources','library-market-items','library-resources'].map(key=>cache.invalidateQueries({queryKey:[key]})));}
 async function run(key:string,action:()=>Promise<string>){setBusy(key);onError('');onNotice('');try{onNotice(await action());await refresh();}catch(reason){onError(reason instanceof Error?reason.message:'요청 실패');}finally{setBusy(null);}}
 function add(event:FormEvent){event.preventDefault();void run('add',async()=>{await api('/api/library-marketplace/sources',{kind,...(label.trim()?{label:label.trim()}:{}),location:locationType==='local'?{type:'local',path:location.trim()}:{type:'remote',url:location.trim()}});setLocation('');setLabel('');return '소스를 추가했습니다. 동기화하면 항목을 읽어 옵니다.';});}
 function network(source:MarketplaceSource,verb:string):boolean{return source.location.type==='local'||window.confirm(`${source.label}: 원격 색인 ${source.location.url}에 접속해 ${verb}합니다. 자격 증명은 보내지 않습니다. 계속할까요?`);}
 function sync(source:MarketplaceSource){if(!network(source,'동기화'))return;void run('sync:'+source.id,async()=>{const result=await api<{synced:boolean;source:MarketplaceSource}>('/api/library-marketplace/sources/'+source.id+'/sync',{confirmRemote:source.location.type==='remote'});return result.synced?`${source.label} 동기화 완료.`:`${source.label} 동기화 실패: ${result.source.healthDetail??HEALTH_LABELS[result.source.health]}. 이전 카탈로그를 유지합니다.`;});}
 function check(source:MarketplaceSource){if(!network(source,'상태를 점검'))return;void run('check:'+source.id,async()=>{const result=await api<{source:MarketplaceSource}>('/api/library-marketplace/sources/'+source.id+'/check',{confirmRemote:source.location.type==='remote'});return `${source.label} 점검: ${HEALTH_LABELS[result.source.health]}${result.source.healthDetail?' — '+result.source.healthDetail:''}`;});}
 function remove(source:MarketplaceSource){if(!window.confirm(`${source.label} 소스를 삭제할까요? 이미 가져온 자원과 출처 기록은 남습니다.`))return;void run('remove:'+source.id,async()=>{await api('/api/library-marketplace/sources/'+source.id,undefined,'DELETE');if(sourceFilter===source.id)setSourceFilter('');return '소스를 삭제했습니다. 가져온 불변 자원은 유지됩니다.';});}
 function install(item:MarketplaceItem){void run('install:'+item.itemKey,async()=>{const result=MarketplaceInstallResult.parse(await api('/api/library-marketplace/install',{sourceId:item.sourceId,itemKey:item.itemKey}));return result.unchanged?`${item.name}: 동일한 불변 버전 V${result.version}이 이미 있습니다.`:`${item.name}을(를) 불변 버전 V${result.version}으로 가져왔습니다. 에이전트에는 자동 연결되지 않습니다.`;});}
 function detach(item:MarketplaceItem){void run('detach:'+item.itemKey,async()=>{const result=MarketplaceDetachResult.parse(await api('/api/library-marketplace/resources/'+item.installed!.resourceId+'/detach',{}));return `${item.name} 마켓플레이스 관리를 해제했습니다. 불변 버전은 유지되며 ${result.boundProfiles}개 프로필 바인딩이 이를 계속 참조합니다.`;});}
 return <div className="library-market">
  <p>Claude Code·Codex·Pi 마켓플레이스를 소스로 추가해 카테고리별로 둘러보고 상태를 점검합니다. 스킬·프롬프트·에이전트 정의 같은 내용 항목만 검토 후 불변 라이브러리 버전으로 가져오며, 어떤 에이전트에도 자동 연결하거나 권한을 부여하지 않습니다. hooks·MCP 서버·확장·스크립트처럼 코드를 실행하는 항목은 목록에만 표시합니다.</p>
  <section aria-labelledby="market-add"><h2 id="market-add">소스 추가</h2>
   <form className="market-add" onSubmit={add}><fieldset disabled={busy!==null}>
    <label>마켓플레이스<select value={kind} onChange={event=>setKind(event.target.value as MarketplaceKind)}>{Object.entries(MARKET_LABELS).map(([value,text])=><option key={value} value={value}>{text}</option>)}</select></label>
    <label>위치<select value={locationType} onChange={event=>setLocationType(event.target.value as 'local'|'remote')}><option value="local">로컬 디렉터리</option><option value="remote">원격 색인 (https)</option></select></label>
    <label className="market-add-location">{locationType==='local'?'절대 경로':'색인 URL'}<input value={location} onChange={event=>setLocation(event.target.value)} required maxLength={locationType==='local'?1024:2048} placeholder={locationType==='local'?(kind==='claude-code'?'/Users/me/.claude/plugins/marketplaces':kind==='codex'?'/Users/me/.agents/skills':'/Users/me/pi-packages'):(kind==='pi'?'https://registry.npmjs.org/-/v1/search?text=keywords:pi-package':'https://raw.githubusercontent.com/org/repo/main/.claude-plugin/marketplace.json')}/></label>
    <label>표시 이름 (선택)<input value={label} onChange={event=>setLabel(event.target.value)} maxLength={100}/></label>
    <button type="submit">{busy==='add'?'추가 중…':'소스 추가'}</button>
   </fieldset></form>
   <p className="muted">로컬 소스는 호스트 사용자가 이미 가진 디렉터리를 읽기 전용으로 읽고, 소스 밖을 가리키는 링크와 AgentOS 내부·자격 증명 디렉터리는 거부합니다. 원격 색인은 공개 주소의 https만 허용하며 동기화·점검 때마다 확인을 받습니다. 원격 항목은 목록만 제공하므로 설치하려면 로컬에 받은 경로를 소스로 추가하세요.</p>
  </section>
  <section aria-labelledby="market-sources"><div className="market-heading"><h2 id="market-sources">마켓플레이스별 소스</h2><label className="market-filter">정렬<select value={sourceSort} onChange={event=>setSourceSort(event.target.value as typeof sourceSort)}><option value="name">이름</option><option value="health">상태</option><option value="recent">최근 동기화</option></select></label></div>
   {sources.isPending?<p role="status">소스 불러오는 중…</p>:sources.error?<p role="alert">{sources.error.message}</p>:grouped.map(({market,sources:list})=><div key={market} className="market-group"><h3>{MARKET_LABELS[market]} <small>({list.length})</small></h3>
    {list.length?<ul className="market-sources">{list.map(source=><li key={source.id} className="market-source">
     <div className="market-source-title"><strong>{source.label}</strong><HealthBadge health={source.health} detail={source.healthDetail}/>{source.marketplaceName&&<small>marketplace: {source.marketplaceName}</small>}</div>
     <code>{source.location.type==='local'?source.location.path:source.location.url}</code>
     {source.healthDetail&&<p className="market-detail">{source.healthDetail}</p>}
     <dl><div><dt>항목</dt><dd>{source.itemCount===null?'동기화 전 (알 수 없음)':source.itemCount+'개'}</dd></div><div><dt>설치됨</dt><dd>{source.installedCount}개</dd></div><div><dt>마지막 동기화</dt><dd>{dateTime(source.lastSyncedAt,'기록 없음')}</dd></div><div><dt>마지막 점검</dt><dd>{dateTime(source.lastCheckedAt,'기록 없음')}</dd></div></dl>
     <div className="market-actions"><button type="button" disabled={busy!==null} onClick={()=>sync(source)}>{busy==='sync:'+source.id?'동기화 중…':'동기화'}</button><button type="button" disabled={busy!==null} onClick={()=>check(source)}>{busy==='check:'+source.id?'점검 중…':'상태 점검'}</button><button type="button" disabled={busy!==null} aria-pressed={sourceFilter===source.id} onClick={()=>setSourceFilter(sourceFilter===source.id?'':source.id)}>항목 보기</button><button type="button" disabled={busy!==null} onClick={()=>remove(source)}>삭제</button></div>
    </li>)}</ul>:<p className="muted">등록된 {MARKET_LABELS[market]} 소스가 없습니다.</p>}
   </div>)}
  </section>
  <section aria-labelledby="market-items"><h2 id="market-items">항목 둘러보기</h2>
   <div className="market-toolbar">
    <label className="market-filter market-search">검색<input type="search" value={q} onChange={event=>setQ(event.target.value)} maxLength={200} placeholder="이름·설명·플러그인·카테고리"/></label>
    <FacetSelect label="소스" facets={items.data?.facets.source} value={sourceFilter} onChange={setSourceFilter}/>
    <FacetSelect label="종류" facets={items.data?.facets.kind} value={kindFilter} onChange={setKindFilter}/>
    <label className="market-filter">정렬<select value={sort} onChange={event=>setSort(event.target.value as SortKey)}>{Object.entries(SORT_LABELS).map(([value,text])=><option key={value} value={value}>{text}</option>)}</select></label>
   </div>
   {items.data&&<div className="market-categories" role="group" aria-label="카테고리"><button type="button" aria-pressed={category===''} onClick={()=>setCategory('')}>전체</button>{items.data.facets.category.map(facet=><button type="button" key={facet.value??NONE} aria-pressed={category===(facet.value??NONE)} onClick={()=>setCategory(facet.value??NONE)}>{facet.label} <small>{facet.count}</small></button>)}</div>}
   {items.isPending?<p role="status">항목 불러오는 중…</p>:items.error?<p role="alert">{items.error.message}</p>:!sortedItems.length?<p>조건에 맞는 항목이 없습니다. 소스를 동기화했는지 확인하세요.</p>:<>
    {items.data?.truncated&&<p role="status">항목이 많아 처음 2000개만 표시합니다. 필터를 좁혀 주세요.</p>}
    <div className="table-scroll"><table className="table-stack-early market-items"><thead><tr><th>이름</th><th>마켓플레이스 / 플러그인</th><th>종류 · 버전</th><th>카테고리</th><th>상태</th><th>설치</th></tr></thead><tbody>{sortedItems.map(item=>{
     const update=item.installed?.state==='installed'&&item.installed.upstreamDigest!==item.digest;
     return <tr key={item.sourceId+item.itemKey}>
      <td className="cell-wide" data-label="이름"><strong className="cell-title">{item.name}</strong>{item.description&&<p className="market-detail">{item.description}</p>}<small><code title={item.digest}>{item.digest.slice(0,12)}</code></small></td>
      <td data-label="마켓플레이스 / 플러그인"><span className="cell-source">{MARKET_LABELS[item.sourceKind]} · {item.sourceLabel}</span>{item.plugin&&<small className="cell-source">{item.plugin}</small>}</td>
      <td className="nowrap" data-label="종류 · 버전">{ITEM_KIND_LABELS[item.kind]}{item.version?' · '+item.version:''}</td>
      <td className="nowrap" data-label="카테고리">{item.category??'미분류'}</td>
      <td data-label="상태"><HealthBadge health={item.health} detail={item.healthDetail}/>{item.healthDetail&&<p className="market-detail">{item.healthDetail}</p>}</td>
      <td data-label="설치">{item.installed?.state==='installed'?<><span>설치됨{item.installed.installedVersion?' ('+item.installed.installedVersion+')':''}{update?' · 업데이트 있음':''}</span><div className="market-actions">{update&&item.installable&&<button type="button" disabled={busy!==null} onClick={()=>install(item)}>새 버전 가져오기</button>}<button type="button" disabled={busy!==null} onClick={()=>detach(item)}>관리 해제</button></div></>
       :item.installable?<button type="button" disabled={busy!==null} onClick={()=>install(item)}>{busy==='install:'+item.itemKey?'가져오는 중…':item.installed?'다시 가져오기':'가져오기'}</button>
       :<p className="market-blocker">{item.installBlocker}</p>}</td>
     </tr>;})}</tbody></table></div>
   </>}
  </section>
 </div>;
}
