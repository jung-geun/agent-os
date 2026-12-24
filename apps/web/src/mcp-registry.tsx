import {useEffect,useId,useState,type FormEvent} from 'react';
import {keepPreviousData,useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {McpRegistryConnected,McpRegistryList,githubMcpRegistry,mcpRegistryAuthLabels,mcpRegistryBlockLabels,mcpRegistryLimits,registryPlaceholders,
 type McpRegistryAuth,type McpRegistryConnectBody,type McpRegistryEndpoint,type McpRegistryHeader,type McpRegistryItem} from '@agent-os/contracts/mcp-registry';
import {mcpTransportLabels} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import {errorText,when,shortDateTime} from './format.ts';
import {ConnectorIcon} from './mcp-connector-icons.tsx';
import {mcpRegistryKey,refreshMcp} from './mcp-queries.ts';
import {SecretInput} from './secret-input.tsx';
import {UiModal} from './ui-modal.tsx';

/*
 * 연결 찾아보기 › GitHub MCP 레지스트리: the registry's remote endpoints (Streamable HTTP and legacy SSE) from Control's snapshot
 * (apps/control/src/mcp-registry.ts, docs/mcp-registry.md). Browsing reads the snapshot only. Picking an entry opens a dialog
 * where the owner chooses one endpoint and how THIS connection signs in (OAuth, token/headers, or nothing); saving makes an
 * ordinary server, switched off, and hands over to the usual server dialog for 로그인 / 연결 시험. Registry text is shown as plain
 * text, never as markup or links to follow.
 */

type Transport=''|'http'|'sse';
const listQuery=(q:string,transport:Transport,offset:number)=>({queryKey:[...mcpRegistryKey,q,transport,offset] as const,placeholderData:keepPreviousData,staleTime:60_000,
 queryFn:async()=>McpRegistryList.parse(await api('/api/mcp-registry?'+new URLSearchParams({q,transport,offset:String(offset),limit:String(mcpRegistryLimits.pageSize)}).toString()))});
const host=(url:string)=>{const match=/^https?:\/\/([^/?#]+)/.exec(url);return match?match[1]!:url;};

/** The catalog section of the browse tab. `search` is the toolbar's search text. */
export function McpRegistrySection({search,headingId,onConnected}:{search:string;headingId:string;onConnected:(serverId:string,notice:string)=>void}){
 const [transport,setTransport]=useState<Transport>(''),[offset,setOffset]=useState(0),[q,setQ]=useState(search),[picked,setPicked]=useState<McpRegistryItem|null>(null);
 // The toolbar's text is applied a moment after typing stops, and a new search starts at the first page.
 useEffect(()=>{const timer=setTimeout(()=>{setQ(search);setOffset(0);},250);return()=>clearTimeout(timer);},[search]);
 const list=useQuery(listQuery(q,transport,offset));
 const data=list.data,size=mcpRegistryLimits.pageSize;
 const fetched=data?.source?when(data.source.fetchedAt,{empty:'',style:shortDateTime,keepRaw:false}):'';
 return <section className="conn-category conn-registry" aria-labelledby={headingId}>
  <div className="conn-registry-head">
   <h3 id={headingId}>{githubMcpRegistry.label} · 원격 서버</h3>
   <select value={transport} aria-label="레지스트리 전송 방식" onChange={event=>{setTransport(event.target.value as Transport);setOffset(0);}}>
    <option value="">모든 전송 방식</option><option value="http">{mcpTransportLabels.http}</option><option value="sse">{mcpTransportLabels.sse}</option>
   </select>
  </div>
  {list.isPending?<p role="status">레지스트리 목록을 읽는 중…</p>:list.error?<p className="mcp-notice is-error" role="alert">레지스트리 목록을 읽지 못했습니다. {errorText(list.error)}</p>
   :!data?.available?<p className="mcp-notice is-error" role="alert">{data?.problem??'레지스트리 스냅샷이 없습니다.'}</p>:<>
   <p className="mcp-help conn-registry-meta">출처 <code>{host(data.source!.api)}</code> · 저장된 목록(스냅샷) {fetched} 수집 · 등록 서버 {data.counts!.servers}개 중 원격 주소가 있는 {data.counts!.remoteServers}개(주소 {data.counts!.endpoints}개: HTTP {data.counts!.http} · SSE {data.counts!.sse}).
    로컬 실행(stdio)·패키지 전용 서버는 넣지 않았습니다. 목록을 보는 것만으로는 어떤 서버에도 접속하지 않습니다.</p>
   {!data.validation!.complete&&<p className="mcp-notice is-error" role="alert">이 스냅샷은 전체 목록으로 검증되지 않았습니다. 빠진 서버가 있을 수 있습니다.{data.validation!.problems[0]?' ('+data.validation!.problems[0]+')':''}</p>}
   {data.total===0?<p className="mcp-empty">조건에 맞는 레지스트리 서버가 없습니다.</p>
    :<ul className="conn-cards" aria-label="레지스트리 서버">{data.items.map(item=>{const used=item.connections.length>0;
     return <li key={item.id} className="conn-card-item">
      <button type="button" className={'conn-card'+(used?' is-connected':'')} aria-label={item.title+' '+(used?'관리':'연결')} onClick={()=>setPicked(item)}>
       <ConnectorIcon id="custom-remote" connected={used}/>
       <span className="conn-card-body">
        <span className="conn-card-title"><strong>{item.title}</strong><small>{item.id}</small></span>
        <span className="conn-card-description">{item.description||'설명 없음'}</span>
        <span className="conn-card-description">{[...new Set(item.endpoints.map(endpoint=>endpoint.transport==='sse'?'SSE':'HTTP'))].join(' · ')} · {host(item.endpoints[0]!.url)}{item.endpoints.length>1?' 외 '+(item.endpoints.length-1):''}{used&&<span className="conn-card-state"> · 연결 {item.connections.length}개</span>}</span>
       </span>
       <span className={'conn-card-action'+(used?' is-manage':'')} aria-hidden="true">{used?'관리':'연결'}</span>
      </button>
     </li>;})}</ul>}
   {data.total>size&&<nav className="conn-registry-pages" aria-label="레지스트리 페이지">
    <button type="button" className="secondary mac-small" disabled={offset===0||list.isFetching} onClick={()=>setOffset(Math.max(0,offset-size))}>이전</button>
    <span role="status">{data.total}개 중 {data.offset+1}–{Math.min(data.offset+data.items.length,data.total)}</span>
    <button type="button" className="secondary mac-small" disabled={offset+size>=data.total||list.isFetching} onClick={()=>setOffset(offset+size)}>다음</button>
   </nav>}
  </>}
  {picked&&<RegistryModal key={picked.id} item={data?.items.find(item=>item.id===picked.id)??picked} onClose={()=>setPicked(null)} onManage={serverId=>{setPicked(null);onConnected(serverId,'');}}
   onConnected={(serverId,notice)=>{setPicked(null);onConnected(serverId,notice);}}/>}
 </section>;
}

type HeaderDraft={on:boolean;value:string;variables:Record<string,string>};
const wholeSecret=(header:McpRegistryHeader)=>!header.template;
const fixed=(header:McpRegistryHeader)=>!!header.template&&header.variables.length===0;
/** Headers a sign-in choice can send: none of the secret ones without credentials, and not Authorization beside OAuth. */
const headersFor=(endpoint:McpRegistryEndpoint,auth:McpRegistryAuth|'')=>auth===''?[]:endpoint.headers.filter(header=>auth==='headers'||(auth==='none'?!header.secret:!/^authorization$/i.test(header.name)));

function RegistryModal({item,onClose,onManage,onConnected}:{item:McpRegistryItem;onClose:()=>void;onManage:(serverId:string)=>void;onConnected:(serverId:string,notice:string)=>void}){
 const id=useId(),client=useQueryClient();
 const [endpointKey,setEndpointKey]=useState(item.endpoints.find(endpoint=>!endpoint.blocked)?.key??item.endpoints[0]!.key);
 const endpoint=item.endpoints.find(candidate=>candidate.key===endpointKey)??item.endpoints[0]!;
 const [auth,setAuth]=useState<McpRegistryAuth|''>(''),[name,setName]=useState(''),[variables,setVariables]=useState<Record<string,string>>({}),[headers,setHeaders]=useState<Record<string,HeaderDraft>>({});
 // Another endpoint is another connection: what was typed for the first one is dropped, never carried over.
 const pick=(key:string)=>{setEndpointKey(key);setAuth('');setVariables({});setHeaders({});};
 const draft=(header:McpRegistryHeader):HeaderDraft=>headers[header.name]??{on:header.required&&auth==='headers',value:'',variables:{}};
 const setHeader=(header:McpRegistryHeader,change:Partial<HeaderDraft>)=>setHeaders(current=>({...current,[header.name]:{...draft(header),...change}}));
 const shown=headersFor(endpoint,auth);
 const dirty=!!name||Object.values(variables).some(Boolean)||Object.values(headers).some(item=>item.value||Object.values(item.variables).some(Boolean));
 const connect=useMutation({retry:false,mutationFn:async()=>{
  if(!auth)throw new Error('인증 방식을 고르세요.');
  const body:McpRegistryConnectBody={entry:item.id,endpoint:endpoint.key,auth,...name.trim()?{name:name.trim()}:{},variables:Object.fromEntries(endpoint.variables.map(variable=>[variable.name,variables[variable.name]??''])),
   headers:shown.filter(header=>draft(header).on||header.required&&auth==='headers').map(header=>{const value=draft(header);
    return fixed(header)?{name:header.name}:wholeSecret(header)?{name:header.name,value:value.value}:{name:header.name,variables:Object.fromEntries(registryPlaceholders(header.template!).map(place=>[place,value.variables[place]??'']))};})};
  return McpRegistryConnected.parse(await api('/api/mcp-registry/connect',body));
 },onSuccess:async made=>{await refreshMcp(client);onConnected(made.server.id,made.server.name+' 서버를 꺼진 상태로 추가했습니다. 아직 접속하지 않았습니다. '+(made.next==='login'?'“로그인”을 눌러 OAuth 로그인을 시작하세요.':'“연결 시험”으로 확인한 뒤 켜세요.'));}});
 const busy=connect.isPending;
 const submit=(event:FormEvent)=>{event.preventDefault();event.stopPropagation();if(!busy&&!endpoint.blocked)connect.mutate();};
 const authChoices:{key:McpRegistryAuth;help:string;disabled?:boolean}[]=[
  {key:'oauth',help:'서버가 OAuth를 지원할 때. 추가한 뒤 “로그인”을 직접 눌러야 시작하며, 토큰은 이 연결에만 저장됩니다.'},
  {key:'headers',help:endpoint.headers.length?'레지스트리에 선언된 헤더에 토큰·키를 넣습니다. 값은 이 연결에만 저장됩니다.':'이 주소에는 선언된 헤더가 없습니다. 토큰이 필요하면 “+ 연결 추가하기 › 원격 MCP 서버”로 직접 추가하세요.',disabled:endpoint.headers.length===0},
  {key:'none',help:'로그인 없이 쓰는 공개 서버일 때. 비밀 값은 보내지 않습니다.'},
 ];
 return <UiModal labelledBy={id+'-title'} onClose={onClose} confirmClose={dirty?'입력한 내용이 저장되지 않았습니다. 닫을까요?':null} busy={busy} size="md" className="conn-simple">
  <header className="conn-simple-head">
   <ConnectorIcon id="custom-remote" size={40} connected={item.connections.length>0}/>
   <div><h2 id={id+'-title'}>{item.title}</h2>
    <p className="mcp-help"><code>{item.id}</code>{item.version?' · '+item.version:''} · {githubMcpRegistry.label}</p>
    {item.description&&<p className="mcp-help">{item.description}</p>}
    {item.repository&&<p className="mcp-help">저장소 <code>{item.repository}</code></p>}</div>
  </header>
  <form className="mcp-form conn-pane" onSubmit={submit}>
   <div className="conn-pane-body">
    <p className="mcp-notice">레지스트리 정보는 게시자가 적은 것으로 AgentOS가 검증하지 않았습니다. 주소와 게시자를 확인하고, 신뢰하는 서버에만 토큰을 넣으세요.</p>
    {item.connections.length>0&&<section className="conn-section" aria-labelledby={id+'-existing'}>
     <h4 id={id+'-existing'}>이미 있는 연결</h4>
     <ul className="conn-registry-existing">{item.connections.map(connection=><li key={connection.serverId}>
      <span><code>{connection.name}</code> · {connection.linked?'이 카탈로그로 추가':'같은 주소로 직접 추가'}</span>
      <button type="button" className="secondary mac-small" disabled={busy} aria-label={connection.name+' 관리'} onClick={()=>onManage(connection.serverId)}>관리</button>
     </li>)}</ul>
     <p className="mcp-help">아래에서 추가하면 별도의 새 연결이 생깁니다. 기존 연결의 주소·토큰·로그인은 바뀌거나 재사용되지 않습니다.</p>
    </section>}
    <fieldset>
     <legend>연결할 주소</legend>
     {item.endpoints.map(candidate=><label key={candidate.key} className="mcp-check conn-registry-endpoint">
      <input type="radio" name={id+'-endpoint'} checked={candidate.key===endpoint.key} disabled={busy} onChange={()=>pick(candidate.key)}/>
      <span><strong>{mcpTransportLabels[candidate.transport]}</strong> <code>{candidate.url}</code>{candidate.blocked&&<small className="conn-row-error"> {mcpRegistryBlockLabels[candidate.blocked]}</small>}</span>
     </label>)}
    </fieldset>
    {!endpoint.blocked&&<>
     {endpoint.variables.length>0&&<fieldset>
      <legend>주소에 들어갈 값</legend>
      <div className="mcp-fields">{endpoint.variables.map(variable=><div key={variable.name} className="mcp-field">
       <label htmlFor={id+'-var-'+variable.name}>{variable.name}</label>
       {variable.choices?<select id={id+'-var-'+variable.name} required value={variables[variable.name]??''} disabled={busy} onChange={event=>setVariables(current=>({...current,[variable.name]:event.target.value}))}><option value="">고르기</option>{variable.choices.map(choice=><option key={choice} value={choice}>{choice}</option>)}</select>
        :<input id={id+'-var-'+variable.name} type="text" required value={variables[variable.name]??''} maxLength={253} placeholder={variable.hint??undefined} autoComplete="off" spellCheck={false} disabled={busy} onChange={event=>setVariables(current=>({...current,[variable.name]:event.target.value}))}/>}
       {variable.description&&<small>{variable.description}</small>}
      </div>)}</div>
      <p className="mcp-help">주소에는 비밀 값을 넣지 않습니다. 호스트 자리에는 공개 호스트 이름만 넣을 수 있습니다.</p>
     </fieldset>}
     <fieldset>
      <legend>이 연결의 인증 방식</legend>
      {authChoices.map(choice=><label key={choice.key} className="mcp-check conn-registry-endpoint">
       <input type="radio" name={id+'-auth'} required checked={auth===choice.key} disabled={busy||choice.disabled} onChange={()=>{setAuth(choice.key);setHeaders({});}}/>
       <span><strong>{mcpRegistryAuthLabels[choice.key]}</strong><small> {choice.help}</small></span>
      </label>)}
     </fieldset>
     {shown.length>0&&<fieldset>
      <legend>헤더</legend>
      {shown.map(header=>{const value=draft(header),must=header.required&&auth==='headers',on=value.on||must,key=id+'-h-'+header.name;
       return <div key={header.name} className="mcp-field conn-registry-header">
        <label className="mcp-check"><input type="checkbox" checked={on} disabled={busy||must} onChange={event=>setHeader(header,{on:event.target.checked})}/><code>{header.name}</code>{must?' (필수)':' 보내기'}</label>
        {header.description&&<small>{header.description}</small>}
        {on&&(fixed(header)?<small>고정 값 <code>{header.template}</code> (레지스트리에 선언된 값 그대로 보냅니다)</small>
         :wholeSecret(header)?(header.secret?<SecretInput id={key} label={header.name+' 값'} value={value.value} required disabled={busy} maxLength={8192} onChange={text=>setHeader(header,{value:text})}/>
          :<input id={key} type="text" aria-label={header.name+' 값'} required value={value.value} maxLength={8192} autoComplete="off" spellCheck={false} disabled={busy} onChange={event=>setHeader(header,{value:event.target.value})}/>)
         :<>{header.variables.map(variable=><div key={variable.name} className="mcp-field">
           <label htmlFor={key+'-'+variable.name}>{variable.name}</label>
           <input id={key+'-'+variable.name} type={variable.secret?'password':'text'} required value={value.variables[variable.name]??''} maxLength={8192} placeholder={variable.secret?undefined:variable.hint??undefined} autoComplete={variable.secret?'new-password':'off'} spellCheck={false} disabled={busy}
            onChange={event=>setHeader(header,{variables:{...value.variables,[variable.name]:event.target.value}})}/>
           {variable.description&&<small>{variable.description}</small>}
          </div>)}<small>보내는 형식 <code>{header.template}</code></small></>)}
       </div>;})}
     </fieldset>}
     <div className="mcp-field">
      <label htmlFor={id+'-name'}>서버 이름 (선택)</label>
      <input id={id+'-name'} type="text" value={name} maxLength={24} pattern="[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,23}" placeholder="비우면 자동으로 정합니다" autoComplete="off" spellCheck={false} disabled={busy} onChange={event=>setName(event.target.value)}/>
      <small>도구 이름 <code>mcp__이름__도구</code>에 쓰입니다. 영문 소문자·숫자·하이픈.</small>
     </div>
     <p className="mcp-help">추가하면 서버가 <strong>꺼진 상태 · 승인 필요</strong>로 저장됩니다. 저장만으로는 접속하지 않으며, 다음 화면에서 직접 로그인하거나 연결 시험을 눌러야 서버에 닿습니다.</p>
    </>}
    {connect.error&&<p className="mcp-notice is-error" role="alert">{errorText(connect.error)}</p>}
   </div>
   <div className="conn-pane-footer">
    <span className="conn-footer-start"/>
    <button type="button" className="secondary" disabled={busy} onClick={onClose}>닫기</button>
    <button type="submit" disabled={busy||!!endpoint.blocked||!auth}>{busy?'추가하는 중…':item.connections.length?'새 연결 추가':'연결 추가'}</button>
   </div>
  </form>
 </UiModal>;
}
