import {useEffect,useId,useMemo,useRef,useState,type KeyboardEvent,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {mcpConnectorAuthLabels,mcpConnectorCategoryLabels,mcpConnectorKindLabels,mcpConnectorStateLabels,type McpConnectorCategory,type McpConnectorId} from '@agent-os/contracts/mcp-connectors';
import {mcpTransportLabels,type McpServerView,type McpTransport} from '@agent-os/contracts/mcp-servers';
import {errorText,whenShort} from './format.ts';
import {mcpConnectorsQuery,mcpServersQuery} from './mcp-queries.ts';
import {connectionKindLabels,connectorEntries,serverOrigin,serverOriginLabels,variantConnectionKind,type ConnectionKind,type ConnectorEntry,type ConnectorServerRef,type ServerOrigin} from './mcp-connector-meta.ts';
import {ConnectorIcon,type ConnectorIconId} from './mcp-connector-icons.tsx';
import {AddServerModal,ConnectorModal,ImportModal,ServerModal} from './mcp-connector-modal.tsx';
import {McpRegistrySection} from './mcp-registry.tsx';
import {RetryButton,ConnStateChip,serverCheckedText,serverToolsText} from './mcp-server-parts.tsx';
import './connections.css';

/*
 * 도구·스킬 › MCP 서버, laid out like Notion's 연결 settings (owner, 2026-12-19): tabs 찾아보기 · 연결됨 N · 관리, a search field,
 * category and connection-type filters, and "+ 연결 추가하기" (원격 URL, 로컬 명령, 설정 파일에서 가져오기).
 *  - 찾아보기: the connector catalog (apps/control/src/mcp-connectors.ts) as cards per category, plus 직접 추가. A card opens its dialog
 *    (mcp-connector-modal.tsx), where the setup steps run; nothing unfolds on the page any more.
 *  - 연결됨: every configured server, from the catalog or not: state, service, origin, tools, last test, 관리 (the same dialog).
 *  - 관리: the existing server cards, approvals, project files and imports (mcp-servers.tsx passes them in).
 */

export {mcpConnectorsQuery};
type Tab='browse'|'connected'|'manage';
type Category=McpConnectorCategory|'custom'|'registry';
const categoryOrder:Category[]=['productivity','development','cloud','ads','home','custom'];
const categoryLabels:Record<Category,string>={...mcpConnectorCategoryLabels,custom:'직접 추가',registry:'GitHub MCP 레지스트리'};
export type McpDialog={kind:'connector';entry:McpConnectorId;server?:string|null}|{kind:'server';server:string}|{kind:'add';transport:McpTransport}|{kind:'import'};

/** The 직접 추가 cards and menu items. */
const customItems:{key:string;title:string;description:string;icon:ConnectorIconId;kinds:ConnectionKind[];dialog:McpDialog}[]=[
 {key:'remote',title:'원격 MCP 서버 (URL)',description:'주소로 연결하는 MCP 서버. 토큰 헤더나 OAuth 로그인.',icon:'custom-remote',kinds:['oauth','token'],dialog:{kind:'add',transport:'http'}},
 {key:'stdio',title:'로컬 명령 (stdio)',description:'이 Mac에서 명령으로 실행하는 MCP 서버.',icon:'custom-stdio',kinds:['local'],dialog:{kind:'add',transport:'stdio'}},
 {key:'import',title:'설정 파일에서 가져오기',description:'.mcp.json, Claude Code, Codex에 등록한 서버.',icon:'custom-import',kinds:['oauth','token','local'],dialog:{kind:'import'}},
];

const normal=(text:string)=>text.toLocaleLowerCase('ko-KR');
const entryMatches=(entry:ConnectorEntry,query:string)=>!query||[entry.definition.title,entry.definition.description,...entry.types.map(type=>type.title)].some(text=>normal(text).includes(query));
const entryKinds=(entry:ConnectorEntry)=>new Set(entry.types.map(type=>variantConnectionKind(type.variant)));
const serverKind=(server:McpServerView,ref:ConnectorServerRef|undefined):ConnectionKind=>ref?.variant?variantConnectionKind(ref.variant):server.transport==='stdio'?'local':server.oauth?'oauth':'token';

/** "+ 연결 추가하기": a menu button (Esc and a click outside close it, the arrow keys move). */
function AddMenu({onPick}:{onPick:(dialog:McpDialog)=>void}){
 const id=useId(),[open,setOpen]=useState(false),root=useRef<HTMLDivElement>(null),button=useRef<HTMLButtonElement>(null);
 useEffect(()=>{
  if(!open)return;
  const outside=(event:PointerEvent)=>{if(!root.current?.contains(event.target as Node))setOpen(false);};
  document.addEventListener('pointerdown',outside);
  root.current?.querySelector<HTMLButtonElement>('[role=menuitem]')?.focus();
  return()=>document.removeEventListener('pointerdown',outside);
 },[open]);
 const keydown=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.key==='Escape'){event.preventDefault();setOpen(false);button.current?.focus();return;}
  if(event.key!=='ArrowDown'&&event.key!=='ArrowUp')return;
  const items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]')],at=items.indexOf(document.activeElement as HTMLButtonElement);
  event.preventDefault();items[(at+(event.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();
 };
 return <div className="conn-add" ref={root}>
  <button ref={button} type="button" aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(value=>!value)}>+ 연결 추가하기</button>
  {open&&<div className="conn-menu" role="menu" id={id} aria-label="연결 추가하기" onKeyDown={keydown}>
   {customItems.map(item=><button key={item.key} type="button" role="menuitem" className="conn-menu-item" onClick={()=>{setOpen(false);onPick(item.dialog);}}>
    <ConnectorIcon id={item.icon} size={28}/><span><strong>{item.title}</strong><small>{item.description}</small></span>
   </button>)}
  </div>}
 </div>;
}

function ConnectorCard({icon,title,source,description,action,connected,state,onOpen}:{icon:ConnectorIconId;title:string;source:string;description:string;action:string;connected:boolean;state?:string|undefined;onOpen:()=>void}){
 const id=useId();
 return <li className="conn-card-item">
  <button type="button" className={'conn-card'+(connected?' is-connected':'')} aria-label={title+' '+action} aria-describedby={id} onClick={onOpen}>
   <ConnectorIcon id={icon} connected={connected}/>
   <span className="conn-card-body">
    <span className="conn-card-title"><strong>{title}</strong><small>{source}</small></span>
    <span className="conn-card-description" id={id}>{description}{state&&<span className="conn-card-state"> · {state}</span>}</span>
   </span>
   <span className={'conn-card-action'+(connected?' is-manage':'')} aria-hidden="true">{action}</span>
  </button>
 </li>;
}

export function McpConnectorsPanel({manage,onNotice}:{manage:(open:(dialog:McpDialog)=>void)=>ReactNode;onNotice:(text:string)=>void}){
 const base=useId();
 const connectors=useQuery(mcpConnectorsQuery),servers=useQuery(mcpServersQuery);
 const [tab,setTab]=useState<Tab>('browse'),[query,setQuery]=useState(''),[category,setCategory]=useState<Category|''>(''),[kind,setKind]=useState<ConnectionKind|''>('');
 const [dialog,setDialog]=useState<McpDialog|null>(null);
 const entries=useMemo(()=>connectors.data?connectorEntries(connectors.data):[],[connectors.data]);
 const refs=useMemo(()=>new Map(entries.flatMap(entry=>entry.servers.map(ref=>[ref.server.id,{entry,ref}] as const))),[entries]);
 const search=normal(query.trim());
 // 연결됨: every configured server, the catalog's first in catalog order, then the rest by name.
 const connected=useMemo(()=>(servers.data?.items??[]).map(server=>{const found=refs.get(server.id);const origin:ServerOrigin=serverOrigin(server,!!found);
  // Only the exact generated Afterglow labels are service names; never mask a customized label.
  const afterglowCustom=found?.entry.definition.id==='afterglow'&&server.label&&(!found.ref.variant||
   !['OpenStack','Afterglow'].some(title=>server.label===(title+' · '+found.ref.variant!.title).slice(0,80)));
  return {server,found,origin,title:afterglowCustom?server.label!:found?found.entry.definition.title:server.label||server.name,
   // The service's rows say how they connect (원격 서버 · OAuth 로그인), not the tool behind it (owner: the card is Google Workspace, gog is only a type).
   detail:found?(found.ref.variant?mcpConnectorKindLabels[found.ref.variant.kind]+' · '+mcpConnectorAuthLabels[found.ref.variant.auth]:found.ref.title):mcpTransportLabels[server.transport]+' · '+(server.transport==='stdio'?[server.command,...server.args].join(' '):server.url),
   category:(found?found.entry.definition.category:'custom') as Category,kind:serverKind(server,found?.ref)};})
  .sort((a,b)=>(a.found?entries.indexOf(a.found.entry):99)-(b.found?entries.indexOf(b.found.entry):99)||a.title.localeCompare(b.title,'ko')),[servers.data,refs,entries]);
 // Two servers of one service are numbered (Google Workspace, Google Workspace 2), in list order.
 const ordinal=new Map<string,number>(),seen=new Map<string,number>();
 for(const row of connected){const n=(seen.get(row.title)??0)+1;seen.set(row.title,n);ordinal.set(row.server.id,n);}
 const shownConnected=connected.filter(row=>(!search||normal(row.title+' '+row.detail+' '+row.server.name).includes(search))&&(!category||row.category===category)&&(!kind||row.kind===kind));
 const open=(next:McpDialog)=>setDialog(next);
 const tabs:{key:Tab;label:string}[]=[{key:'browse',label:'연결 찾아보기'},{key:'connected',label:'연결됨 ('+connected.length+')'},{key:'manage',label:'관리'}];
 const tabKey=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.key!=='ArrowRight'&&event.key!=='ArrowLeft')return;
  const at=tabs.findIndex(item=>item.key===tab),next=tabs[(at+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length]!;
  event.preventDefault();setTab(next.key);document.getElementById(base+'-tab-'+next.key)?.focus();
 };
 const dialogEntry=dialog?.kind==='connector'?entries.find(entry=>entry.definition.id===dialog.entry):undefined;
 const dialogServer=dialog?.kind==='server'?connected.find(row=>row.server.id===dialog.server):undefined;
 const loading=connectors.isPending?<p role="status">커넥터 목록을 확인하는 중…</p>:connectors.error?<p className="mcp-notice is-error" role="alert">커넥터 목록을 읽지 못했습니다. {errorText(connectors.error)}</p>:null;

 const browse=()=>{
  const sections=categoryOrder.filter(item=>!category||item===category).map(item=>{
   if(item==='custom'){
    const cards=customItems.filter(card=>(!search||normal(card.title+' '+card.description).includes(search))&&(!kind||card.kinds.includes(kind)));
    return {item,cards:cards.map(card=><ConnectorCard key={card.key} icon={card.icon} title={card.title} source="직접 추가" description={card.description} action="추가" connected={false} onOpen={()=>open(card.dialog)}/>)};
   }
   const cards=entries.filter(entry=>entry.definition.category===item&&entryMatches(entry,search)&&(!kind||entryKinds(entry).has(kind)));
   return {item,cards:cards.map(entry=>{const used=entry.servers.length>0,state=entry.state;
    return <ConnectorCard key={entry.definition.id} icon={entry.definition.id as ConnectorIconId} title={entry.definition.title} source={entry.types.every(type=>type.variant.kind==='builtin')?'AgentOS 내장':'AgentOS 제공'}
     description={entry.definition.description} action={used?'관리':'연결'} connected={state==='connected'}
     state={state==='needs-login'||state==='error'||state==='missing'?mcpConnectorStateLabels[state]:undefined} onOpen={()=>open({kind:'connector',entry:entry.definition.id})}/>;})};
  }).filter(section=>section.cards.length);
  // The registry's remote servers (mcp-registry.tsx): remote only, so hidden when the filter asks for local or built-in connections.
  const registry=(!category||category==='registry')&&(!kind||kind==='oauth'||kind==='token');
  return <>
   {loading}
   {!loading&&sections.length===0&&<p className="mcp-empty">찾는 연결이 없습니다. 검색어나 필터를 바꾸거나 “+ 연결 추가하기”로 직접 추가하세요.</p>}
   {sections.map(section=><section key={section.item} className="conn-category" aria-labelledby={base+'-cat-'+section.item}>
    <h3 id={base+'-cat-'+section.item}>{categoryLabels[section.item]}</h3>
    <ul className="conn-cards">{section.cards}</ul>
   </section>)}
   {registry&&<McpRegistrySection search={query.trim()} headingId={base+'-cat-registry'} onConnected={(serverId,notice)=>{if(notice)onNotice(notice);open({kind:'server',server:serverId});}}/>}
  </>;
 };
 const connectedList=()=>servers.isPending?<p role="status">MCP 서버 목록을 확인하는 중…</p>:servers.error?<p className="mcp-notice is-error" role="alert">MCP 서버 목록을 읽지 못했습니다. {errorText(servers.error)}</p>
  :connected.length===0?<p className="mcp-empty">아직 연결된 서버가 없습니다. 찾아보기에서 서비스를 골라 연결하세요.</p>
  :shownConnected.length===0?<p className="mcp-empty">조건에 맞는 연결이 없습니다.</p>
  :<ul className="conn-rows" aria-label="연결된 서버">{shownConnected.map(row=>{const at=ordinal.get(row.server.id)??1,name=row.title+(at>1?' '+at:'');
   return <li key={row.server.id} className="conn-row">
    <ConnStateChip server={row.server}/>
    <ConnectorIcon id={row.found?row.found.entry.definition.id as ConnectorIconId:row.origin==='imported'?'custom-import':row.server.transport==='stdio'?'custom-stdio':'custom-remote'} size={32}/>
    <span className="conn-row-name"><strong>{name}</strong><small>{serverOriginLabels[row.origin]}</small></span>
    <span className="conn-row-detail">{row.detail}{row.server.status.state==='error'&&row.server.status.detail&&<small className="conn-row-error">{row.server.status.detail}{row.server.status.lastSuccessAt?' 마지막 성공 '+whenShort(row.server.status.lastSuccessAt):''}</small>}</span>
    <span className="conn-row-meta"><span>{serverToolsText(row.server)}</span><small>{serverCheckedText(row.server)}</small></span>
    <span className="conn-row-actions">{row.server.status.state==='error'&&<RetryButton server={row.server} name={name}/>}<button type="button" className="secondary mac-small" aria-label={name+' 관리'} onClick={()=>open(row.found?{kind:'connector',entry:row.found.entry.definition.id,server:row.server.id}:{kind:'server',server:row.server.id})}>관리</button></span>
   </li>;})}</ul>;

 return <section className="mcp-connectors conn-panel" aria-label="연결">
  <div className="conn-tabs" role="tablist" aria-label="연결 보기" onKeyDown={tabKey}>
   {tabs.map(item=><button key={item.key} type="button" role="tab" id={base+'-tab-'+item.key} aria-selected={tab===item.key} aria-controls={base+'-panel'} tabIndex={tab===item.key?0:-1} className="conn-tab" onClick={()=>setTab(item.key)}>{item.label}</button>)}
  </div>
  {tab!=='manage'&&<div className="conn-toolbar">
   <input type="search" className="conn-search" value={query} aria-label="연결 검색" placeholder="이름·설명 검색" autoComplete="off" onChange={event=>setQuery(event.target.value)}/>
   <select value={category} aria-label="카테고리" onChange={event=>setCategory(event.target.value as Category|'')}><option value="">모든 카테고리</option>{[...categoryOrder,'registry' as const].map(item=><option key={item} value={item}>{categoryLabels[item]}</option>)}</select>
   <select value={kind} aria-label="연결 방식" onChange={event=>setKind(event.target.value as ConnectionKind|'')}><option value="">모든 연결 방식</option>{(Object.keys(connectionKindLabels) as ConnectionKind[]).map(item=><option key={item} value={item}>{connectionKindLabels[item]}</option>)}</select>
   <AddMenu onPick={open}/>
  </div>}
  <div role="tabpanel" id={base+'-panel'} aria-labelledby={base+'-tab-'+tab} className="conn-tabpanel">
   {tab==='browse'?browse():tab==='connected'?connectedList():manage(open)}
  </div>
  {dialog?.kind==='connector'&&dialogEntry&&connectors.data&&<ConnectorModal key={dialog.entry+(dialog.server??'')} entry={dialogEntry} google={connectors.data.google} initialServerId={dialog.server??null} onClose={()=>setDialog(null)}/>}
  {dialog?.kind==='server'&&dialogServer&&<ServerModal key={dialog.server} server={dialogServer.server} origin={dialogServer.origin} onClose={()=>setDialog(null)}/>}
  {dialog?.kind==='add'&&<AddServerModal transport={dialog.transport} onClose={text=>{setDialog(null);if(text)onNotice(text);}}/>}
  {dialog?.kind==='import'&&<ImportModal onClose={text=>{setDialog(null);if(text)onNotice(text);}}/>}
 </section>;
}
