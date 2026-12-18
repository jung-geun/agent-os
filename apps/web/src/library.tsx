import {useEffect,useMemo,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {LibraryResourceList,MarketplaceDetachResult,type LibraryResourceEntry} from '@agent-os/contracts/library-marketplace';
import {api} from './api.ts';
import {MacSourceList,MacWindow} from './mac-app/index.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import {FacetSelect,LibraryMarketplace,MARKET_LABELS,SORT_LABELS,facetQuery,queryString,type SortKey} from './library-marketplace.tsx';
import './library-marketplace.css';
import {SkillWorkshopPanel} from './skill-workshop.tsx';
import {CustomCommandsPanel} from './custom-commands-panel.tsx';

type Kind='tool'|'skill'|'prompt'|'agent_template';
interface Version{content_hash:string;version:number;content:string;metadata:Record<string,unknown>;created_at:string}
interface Detail{resource:{id:string;name:string;kind:Kind};versions:Version[]}
interface Agent{id:string;name:string;profile_version:number;harness:string}
interface AgentLibrary{version:number;profile_hash:string;profile:{tools:{id:string;hash:string}[];skills:{id:string;hash:string}[];prompts:{id:string;hash:string}[];permissions:string[]}}
const labels:Record<Kind,string>={tool:'도구',skill:'스킬',prompt:'프롬프트',agent_template:'에이전트 템플릿'};
const presets:Record<Kind,Record<string,unknown>>={tool:{description:'',toolId:'',location:'sandbox',inputSchema:{type:'object',properties:{},additionalProperties:false},requiredPermissions:[]},skill:{description:'',requiredPermissions:[],files:{}},prompt:{description:'',requiredPermissions:[]},agent_template:{description:'',harness:'pi',permissions:[],delegablePermissions:[],tools:[],skills:[],prompts:[],delegateTargets:[]}};

/** Provenance state; `null` means the upstream state is unknown (source removed or item no longer catalogued). */
function resourceState(resource:LibraryResourceEntry):{rank:number;text:string}{
 const provenance=resource.provenance;
 if(!provenance)return {rank:3,text:'직접 등록'};
 if(provenance.state==='detached')return {rank:2,text:'관리 해제됨'};
 if(provenance.updateAvailable===null)return {rank:0,text:'상류 상태 알 수 없음'};
 return provenance.updateAvailable?{rank:1,text:'업데이트 있음'}:{rank:4,text:'최신'};
}
function resourceSort(sort:SortKey):(a:LibraryResourceEntry,b:LibraryResourceEntry)=>number{
 const text=(a:string|null|undefined,b:string|null|undefined)=>(a??'\uffff').localeCompare(b??'\uffff','ko');
 const market=(resource:LibraryResourceEntry)=>resource.provenance?MARKET_LABELS[resource.provenance.sourceKind]+resource.provenance.sourceLabel:null;
 if(sort==='marketplace')return (a,b)=>text(market(a),market(b))||text(a.name,b.name);
 if(sort==='category')return (a,b)=>text(a.category,b.category)||text(a.name,b.name);
 if(sort==='kind')return (a,b)=>text(labels[a.kind],labels[b.kind])||text(a.name,b.name);
 if(sort==='health')return (a,b)=>resourceState(a).rank-resourceState(b).rank||text(a.name,b.name);
 if(sort==='recent')return (a,b)=>b.updatedAt.localeCompare(a.updatedAt)||text(a.name,b.name);
 return (a,b)=>text(a.name,b.name)||text(a.kind,b.kind);
}

export function LibraryPage(){
 const cache=useQueryClient();const [tab,setTab]=useState<'resources'|'marketplace'|'workshop'|'commands'>('resources');
 const [q,setQ]=useState('');const [kindFilter,setKindFilter]=useState('');const [category,setCategory]=useState('');const [source,setSource]=useState('');const [sort,setSort]=useState<SortKey>('name');
 const list=useQuery({queryKey:['library-resources',q,kindFilter,category,source],queryFn:async()=>LibraryResourceList.parse(await api('/api/library-marketplace/resources'+queryString({q:q.trim()||undefined,kind:facetQuery(kindFilter),category:facetQuery(category),source:facetQuery(source)})))});
 const sorted=useMemo(()=>list.data?[...list.data.items].sort(resourceSort(sort)):[],[list.data,sort]);
 const [selectedId,setSelectedId]=useState('');const detail=useQuery({queryKey:['library-detail',selectedId],queryFn:()=>api<Detail>('/api/library/'+selectedId),enabled:Boolean(selectedId)});
 const agents=useQuery({queryKey:['agents'],queryFn:()=>api<{items:Agent[]}>('/api/agents')});
 const [agentId,setAgentId]=useState('');const agentLibrary=useQuery({queryKey:['agent-library',agentId],queryFn:()=>api<AgentLibrary>('/api/agents/'+agentId+'/library'),enabled:Boolean(agentId)});
 const [kind,setKind]=useState<Kind>('prompt');const [name,setName]=useState('');const [content,setContent]=useState('');const [manifest,setManifest]=useState(JSON.stringify(presets.prompt,null,2));const [expectedHash,setExpectedHash]=useState<string|null>(null);
 const [bindings,setBindings]=useState<Record<string,string>>({});const [permissions,setPermissions]=useState('');const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');
 // Each tab owns its feedback: a resource/binding result never shows above marketplace actions, nor the reverse.
 const [marketError,setMarketError]=useState('');const [marketNotice,setMarketNotice]=useState('');
 function switchTab(next:'resources'|'marketplace'|'workshop'|'commands'){setTab(next);setError('');setNotice('');setMarketError('');setMarketNotice('');}
 const editorUnavailable=!!selectedId&&(!detail.data||detail.isFetching||!!detail.error);
 useEffect(()=>{if(!detail.data)return;const value=detail.data.versions[0]!;setKind(detail.data.resource.kind);setName(detail.data.resource.name);setContent(value.content);setManifest(JSON.stringify(value.metadata,null,2));setExpectedHash(value.content_hash);},[detail.data]);
 useEffect(()=>{if(!agentLibrary.data)return;const profile=agentLibrary.data.profile;setBindings(Object.fromEntries([...profile.tools,...profile.skills,...profile.prompts].map(binding=>[binding.id,binding.hash])));setPermissions(profile.permissions.join('\n'));},[agentLibrary.data]);
 function startNew(){switchTab('resources');setSelectedId('');setName('');setContent('');setExpectedHash(null);setManifest(JSON.stringify(presets[kind],null,2));}
 async function publish(event:FormEvent){event.preventDefault();setBusy(true);setError('');setNotice('');try{const result=await api<{id:string;version:number;hash:string;unchanged:boolean}>('/api/library',{...(selectedId?{id:selectedId}:{}),kind,name,expectedHash,content,manifest:JSON.parse(manifest)});setSelectedId(result.id);setExpectedHash(result.hash);await cache.invalidateQueries({queryKey:['library-resources']});await cache.invalidateQueries({queryKey:['library-detail',result.id]});setNotice(result.unchanged?'동일한 불변 버전입니다.':`버전 ${result.version}을 발행했습니다. 기존 세션은 변경되지 않습니다.`);}catch(reason){setError(reason instanceof Error?reason.message:'발행 실패');}finally{setBusy(false);}}
 async function bind(event:FormEvent){event.preventDefault();if(!agentLibrary.data)return;setBusy(true);setError('');setNotice('');try{const result=await api<{profileVersion:number}>('/api/agents/'+agentId+'/bindings',{expectedProfileVersion:agentLibrary.data.version,bindings:Object.entries(bindings).map(([id,hash])=>({id,hash})),profile:{permissions:permissions.split('\n').map(permission=>permission.trim()).filter(Boolean)}});await cache.invalidateQueries({queryKey:['agent-library',agentId]});await cache.invalidateQueries({queryKey:['agents']});setNotice(`프로필 V${result.profileVersion} 생성 완료. 새 세션부터 사용하며 기존 세션의 자원 경로는 보존됩니다.`);}catch(reason){setError(reason instanceof Error?reason.message:'프로필 바인딩 실패');}finally{setBusy(false);}}
 async function detach(resource:LibraryResourceEntry){setBusy(true);setError('');setNotice('');try{const result=MarketplaceDetachResult.parse(await api('/api/library-marketplace/resources/'+resource.id+'/detach',{}));await Promise.all(['library-resources','library-market-items','library-market-sources'].map(key=>cache.invalidateQueries({queryKey:[key]})));setNotice(`${resource.name} 마켓플레이스 관리를 해제했습니다. 불변 버전은 유지되며 ${result.boundProfiles}개 프로필 바인딩이 계속 참조합니다.`);}catch(reason){setError(reason instanceof Error?reason.message:'관리 해제 실패');}finally{setBusy(false);}}
 function toggleBinding(id:string,hash:string,checked:boolean){setBindings(current=>{const next={...current};if(checked)next[id]=hash;else delete next[id];return next;});}
 const views=[['resources','자원','library'],['marketplace','마켓플레이스','download'],['workshop','스킬 워크숍','tools-skills'],['commands','명령','terminal']] as const;
 const sidebar=<MacSourceList label="라이브러리 보기" selected={tab} onSelect={value=>switchTab(value as typeof tab)} tabs={{id:key=>'library-tab-'+key,panel:key=>'library-panel-'+key}}
  groups={[{id:'library',items:views.map(([key,label,icon])=>({id:key,label,icon:<DesktopIcon name={icon} size={16}/>}))}]}/>;
 return <MacWindow title="라이브러리" subtitle={views.find(([key])=>key===tab)?.[1]} toolbar={<button type="button" onClick={startNew} disabled={busy}>새 자원 등록</button>} sidebar={sidebar} sidebarLabel="라이브러리 사이드바">
  <div className="library-page">
  {tab!=='resources'?<>{marketError&&<p role="alert" className="error">{marketError}</p>}{marketNotice&&<p role="status">{marketNotice}</p>}</>:<>{error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}</>}
  {tab==='commands'?<div role="tabpanel" id="library-panel-commands" aria-labelledby="library-tab-commands"><CustomCommandsPanel/></div>:tab==='workshop'?<div role="tabpanel" id="library-panel-workshop" aria-labelledby="library-tab-workshop"><SkillWorkshopPanel onError={setMarketError} onNotice={setMarketNotice}/></div>:tab==='marketplace'?<div role="tabpanel" id="library-panel-marketplace" aria-labelledby="library-tab-marketplace"><LibraryMarketplace onError={setMarketError} onNotice={setMarketNotice}/></div>:<div role="tabpanel" id="library-panel-resources" aria-labelledby="library-tab-resources">
  <p>도구·스킬·프롬프트·템플릿을 검토한 뒤 불변 버전으로 발행합니다. 새 버전은 에이전트 프로필에 명시적으로 연결해야 하며, 실행 중 작업이나 기존 세션은 바뀌지 않습니다. 마켓플레이스에서 가져온 자원도 같은 규칙을 따릅니다.</p>
  <section><h2>등록된 자원</h2>
   <div className="market-toolbar">
    <label className="market-filter market-search">검색<input type="search" value={q} onChange={event=>setQ(event.target.value)} maxLength={200} placeholder="이름·설명·카테고리·출처"/></label>
    <FacetSelect label="종류" facets={list.data?.facets.kind} value={kindFilter} onChange={setKindFilter}/>
    <FacetSelect label="카테고리" facets={list.data?.facets.category} value={category} onChange={setCategory}/>
    <FacetSelect label="출처" facets={list.data?.facets.source} value={source} onChange={setSource}/>
    <label className="market-filter">정렬<select value={sort} onChange={event=>setSort(event.target.value as SortKey)}>{Object.entries(SORT_LABELS).map(([value,text])=><option key={value} value={value}>{text}</option>)}</select></label>
   </div>
   {list.isPending?<p role="status">자원 불러오는 중…</p>:list.error?<p role="alert">{list.error.message}</p>:sorted.length?<>
   {list.data?.truncated&&<p role="status">자원이 많아 처음 2000개만 표시합니다. 필터를 좁혀 주세요.</p>}
   <div className="table-scroll"><table className="table-stack-early library-resources"><thead><tr><th>이름</th><th>종류 / 버전</th><th>카테고리</th><th>출처 / 상태</th><th>실행 위치</th><th>필요 권한</th><th>내용</th></tr></thead><tbody>{sorted.map(resource=>{const state=resourceState(resource);return <tr key={resource.id}>
    <td className="cell-wide" data-label="이름"><strong className="cell-title">{resource.name}</strong><small><code title={resource.contentHash}>{resource.contentHash.slice(0,16)}</code></small>{resource.description&&<p className="market-detail">{resource.description}</p>}</td>
    <td className="nowrap" data-label="종류 / 버전">{labels[resource.kind]} V{resource.version}</td>
    <td className="nowrap" data-label="카테고리">{resource.category??(resource.provenance?'미분류':'—')}</td>
    <td data-label="출처 / 상태">{resource.provenance?<><span className="cell-source">{MARKET_LABELS[resource.provenance.sourceKind]} · {resource.provenance.sourceLabel}{resource.provenance.sourceId===null&&' (소스 삭제됨)'}</span>{resource.provenance.upstreamVersion&&<small>상류 {resource.provenance.upstreamVersion}</small>}</>:null}<span className={'market-state market-state-'+state.rank}>{state.text}</span></td>
    <td className="nowrap" data-label="실행 위치">{resource.location??'컨텍스트 자원'}</td>
    <td data-label="필요 권한">{resource.requiredPermissions.length?<ul className="cell-tags" aria-label="필요 권한">{resource.requiredPermissions.map(permission=><li key={permission}><code>{permission}</code></li>)}</ul>:<span className="muted">추가 권한 없음</span>}</td>
    <td data-label="내용"><div className="cell-actions"><button type="button" className="secondary" onClick={()=>setSelectedId(resource.id)} aria-pressed={selectedId===resource.id}>열람 / 편집</button>{agentId&&resource.kind!=='agent_template'&&<label className="cell-check"><input type="checkbox" checked={bindings[resource.id]===resource.contentHash} onChange={event=>toggleBinding(resource.id,resource.contentHash,event.target.checked)}/>최신 버전 연결</label>}{resource.provenance?.state==='installed'&&<button type="button" className="secondary" disabled={busy} onClick={()=>void detach(resource)}>관리 해제</button>}</div></td>
   </tr>;})}</tbody></table></div>
  </>:<p>{list.data?.items.length===0&&!q&&!kindFilter&&!category&&!source?'등록된 자원이 없습니다. 새 자원을 등록하거나 마켓플레이스에서 가져오세요.':'조건에 맞는 자원이 없습니다.'}</p>}</section>
  <section><h2>{selectedId?'자원 편집 → 새 불변 버전 발행':'새 자원 등록'}</h2>{detail.isFetching&&selectedId&&<p role="status">버전 불러오는 중…</p>}{detail.error&&<p role="alert">{detail.error.message}</p>}
   <form onSubmit={publish}><fieldset disabled={busy||editorUnavailable} className="library-editor"><legend>{selectedId?'선택 자원 편집':'새 자원 내용'}</legend><label>종류<select value={kind} disabled={Boolean(selectedId)||busy} onChange={event=>{const value=event.target.value as Kind;setKind(value);setManifest(JSON.stringify(presets[value],null,2));}}>{Object.entries(labels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
    <label>고정 이름<input value={name} onChange={event=>setName(event.target.value)} disabled={Boolean(selectedId)||busy} pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={64} required/></label>
    <label>{kind==='skill'?'SKILL.md (YAML name / description 필수)':'본문 / 시스템 프롬프트'}<textarea rows={10} value={content} onChange={event=>setContent(event.target.value)} maxLength={1000000} required disabled={busy}/></label>
    <label>Manifest JSON<textarea rows={12} value={manifest} onChange={event=>setManifest(event.target.value)} required disabled={busy} spellCheck={false}/></label>
    <p className="muted">tool: toolId, description, inputSchema(object), location(sandbox/host/remote), requiredPermissions. 실행 파일은 owner가 검토한 executable과 files로만 등록합니다. skill: description, requiredPermissions, files. 새 template: harness는 pi, 선택적 model/provider, authMode(connection / api_key), modelConnectionId, 고정 자원 hash와 권한. 구독은 지원되는 중앙 공급자 connection으로 연결하고 모델을 선택합니다. 기존 native 템플릿·프로필·세션 이력은 보존되며 새 실행에 사용하지 않습니다. 모델 / 인증과 자원 바인딩 변경은 새 프로필·새 세션부터 적용됩니다.</p>
    {kind==='tool'&&<p>host 도구는 macOS 사용자 권한으로 실행됩니다. 이 manifest 등록이나 프로필 연결만으로 host grant가 생기지 않으며 실제 도구·대상·작업 범위는 별도 승인이 필요합니다. remote 도구도 등록된 dispatcher의 권한 검사를 거칩니다.</p>}
    <button type="submit" disabled={busy||editorUnavailable}>{busy?'저장 중…':selectedId?'새 버전 발행':'등록 및 발행'}</button>{expectedHash&&<p>비교 기준 hash: <code>{expectedHash}</code></p>}
   </fieldset></form>
   {detail.data&&<details><summary>불변 버전 이력 ({detail.data.versions.length})</summary><ul>{detail.data.versions.map(version=><li key={version.content_hash}><strong>V{version.version}</strong> <code>{version.content_hash}</code> · {new Date(version.created_at).toLocaleString('ko-KR')}<button type="button" disabled={busy} onClick={()=>{setContent(version.content);setManifest(JSON.stringify(version.metadata,null,2));setNotice('이 버전 내용을 편집기에 불러왔습니다. 발행 시 최신 hash와 비교하여 새 버전으로 만듭니다.');}}>본문 불러오기</button>{agentId&&detail.data.resource.kind!=='agent_template'&&<label><input type="checkbox" checked={bindings[detail.data.resource.id]===version.content_hash} onChange={event=>toggleBinding(detail.data!.resource.id,version.content_hash,event.target.checked)}/>이 버전 연결</label>}</li>)}</ul></details>}
  </section>
  <section><h2>에이전트 프로필 바인딩</h2><p>에이전트를 선택하고 위 자원 목록 또는 버전 이력에서 연결할 버전을 고르세요. 권한은 고정 프로필 ∩ 현재 owner grant ∩ 위임 범위로 실행 시 다시 제한됩니다.</p>
   {agents.error&&<p role="alert">{agents.error.message}</p>}<label>대상 에이전트<select value={agentId} onChange={event=>{setAgentId(event.target.value);setBindings({});}} disabled={busy}><option value="">선택하세요</option>{agents.data?.items.map(agent=><option key={agent.id} value={agent.id}>{agent.name} · {agent.harness} · V{agent.profile_version}</option>)}</select></label>
   {agentLibrary.isFetching&&agentId&&<p role="status">프로필 확인 중…</p>}{agentLibrary.error&&<p role="alert">{agentLibrary.error.message}</p>}
   {agentId&&agentLibrary.data&&<form onSubmit={bind}><p>현재 프로필 V{agentLibrary.data.version} · <code>{agentLibrary.data.profile_hash}</code></p><ul>{Object.entries(bindings).map(([id,hash])=><li key={id}><code>{id}</code> · <code>{hash}</code> <button type="button" onClick={()=>toggleBinding(id,hash,false)} disabled={busy}>연결 해제</button></li>)}</ul>{!Object.keys(bindings).length&&<p>선택한 자원이 없습니다. 이대로 저장하면 새 프로필은 추가 자원 없이 생성됩니다.</p>}<label>프로필 요청 권한 (줄마다 하나)<textarea rows={5} value={permissions} onChange={event=>setPermissions(event.target.value)} disabled={busy}/></label><p className="muted">권한을 적는 것만으로 새 grant가 발급되지 않습니다. revoke는 기존 세션에도 적용됩니다.</p><button type="submit" disabled={busy||agentLibrary.isFetching}>새 프로필 버전 생성</button></form>}
  </section>
  </div>}
  </div>
 </MacWindow>;
}
