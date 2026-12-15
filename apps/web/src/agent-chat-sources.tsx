import {useId,useState,type KeyboardEvent} from 'react';
import type {CitedLink,FileSource,SessionSources,SourceVisit,WebLink} from './agent-chat-model.ts';
import {roleNames} from './agent-chat-message.tsx';

type Tab='search'|'page'|'file'|'cited';
const tabLabels:Record<Tab,string>={search:'검색',page:'웹 페이지',file:'파일',cited:'답변 인용'};
const stateLabels={running:'여는 중',done:'',failed:'실패'} as const;
const emptyNotes:Record<Tab,string>={
 search:'아직 웹 검색이 없습니다. 에이전트가 브라우저로 검색 페이지를 열면 검색어와 결과가 여기에 쌓입니다.',
 page:'아직 방문한 웹 페이지가 없습니다.',
 file:'아직 읽은 파일이 없습니다. 에이전트가 파일을 읽으면 경로가 여기에 쌓입니다.',
 cited:'답변에 인용된 링크가 없습니다.',
};

/** A link to a page an agent saw. The title is the page's own text, so it stays text; the site is always shown and the full address on hover. */
function SourceLink({link}:{link:WebLink}){
 return <a className="chat-source-link" href={link.url} title={link.url} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer">
  <strong>{link.title||link.url}</strong>
  <span>{link.host}<span className="chat-sr"> (새 탭에서 열림)</span></span>
 </a>;
}

function SearchItem({visit}:{visit:SourceVisit}){
 return <li className="chat-source" data-state={visit.state}>
  <header>
   <span className="chat-source-query">“{visit.query??'검색'}”</span>
   <small>{visit.engine??'검색'} · {roleNames[visit.role]}{stateLabels[visit.state]&&' · '+stateLabels[visit.state]}</small>
  </header>
  {visit.url&&<a className="chat-source-origin" href={visit.url} title={visit.url} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer">검색 결과 페이지 열기<span className="chat-sr"> (새 탭에서 열림)</span></a>}
  {visit.links.length
   ?<ol className="chat-source-results">{visit.links.map(link=><li key={link.url}><SourceLink link={link}/></li>)}</ol>
   :<p className="chat-muted">{visit.state==='running'?'결과를 읽는 중…':'에이전트가 이 결과 페이지의 내용을 읽지 않아 결과 목록이 없습니다.'}</p>}
 </li>;
}

function PageItem({visit}:{visit:SourceVisit}){
 return <li className="chat-source" data-state={visit.state}>
  <SourceLink link={visit}/>
  <small>{visit.kind==='fetch'?'명령으로 요청':'브라우저로 방문'} · {roleNames[visit.role]}{stateLabels[visit.state]&&' · '+stateLabels[visit.state]}</small>
  {visit.links.length>0&&<details>
   <summary>페이지에 있던 외부 링크 {visit.links.length}개</summary>
   <ul className="chat-source-results">{visit.links.map(link=><li key={link.url}><SourceLink link={link}/></li>)}</ul>
  </details>}
 </li>;
}

function FileItem({file}:{file:FileSource}){
 return <li className="chat-source" data-state={file.state}>
  <span className="chat-source-file"><strong>{file.name}</strong><code title={file.path}>{file.path}</code></span>
  <small>파일 읽기{file.reads>1&&` ${file.reads}회`} · {roleNames[file.role]}{file.state==='running'?' · 읽는 중':file.state==='failed'?' · 읽지 못함':''}</small>
 </li>;
}

function CitedItem({link}:{link:CitedLink}){
 return <li className="chat-source"><SourceLink link={link}/><small>{roleNames[link.role]}의 답변</small></li>;
}

/** Sources behind a session or one message (searches, web pages, files read and cited links), in tabs. */
export function SourcesPanel({sources,scoped,onShowAll}:{sources:SessionSources;scoped:boolean;onShowAll:()=>void}){
 const searches=sources.visits.filter(visit=>visit.kind==='search'),pages=sources.visits.filter(visit=>visit.kind!=='search');
 const counts:Record<Tab,number>={search:searches.length,page:pages.length,file:sources.files.length,cited:sources.cited.length};
 const tabs:Tab[]=['search','page','file','cited'];
 // The first tab with material is picked once; new material arriving later never moves the reader to another tab.
 const [tab,setChosen]=useState<Tab>(()=>tabs.find(item=>counts[item]>0)??'search'),base=useId();
 function keys(event:KeyboardEvent<HTMLDivElement>){
  const index=tabs.indexOf(tab),at={ArrowRight:index+1,ArrowLeft:index-1,Home:0,End:tabs.length-1}[event.key];
  if(at===undefined)return;
  event.preventDefault();
  const next=tabs[(at+tabs.length)%tabs.length]!;
  setChosen(next);
  document.getElementById(base+next)?.focus();
 }
 return <div className="chat-sources">
  {scoped&&<p className="chat-sources-scope">이 메시지와 하위 세션의 출처만 표시합니다. <button type="button" className="chat-link-button" onClick={onShowAll}>세션 전체 보기</button></p>}
  <div className="chat-tabs" role="tablist" aria-label="출처 종류" onKeyDown={keys}>
   {tabs.map(item=><button key={item} id={base+item} type="button" role="tab" aria-selected={tab===item} aria-controls={base+'panel'} tabIndex={tab===item?0:-1} onClick={()=>setChosen(item)}>
    {tabLabels[item]}<span>{counts[item]}</span>
   </button>)}
  </div>
  <div id={base+'panel'} role="tabpanel" aria-labelledby={base+tab} tabIndex={0} className="chat-sources-body">
   {counts[tab]===0&&<p className="chat-muted">{emptyNotes[tab]}</p>}
   <ul className="chat-source-list">
    {tab==='search'&&searches.map(visit=><SearchItem key={visit.id} visit={visit}/>)}
    {tab==='page'&&pages.map(visit=><PageItem key={visit.id} visit={visit}/>)}
    {tab==='file'&&sources.files.map(file=><FileItem key={file.id} file={file}/>)}
    {tab==='cited'&&sources.cited.map(link=><CitedItem key={link.runId+link.url} link={link}/>)}
   </ul>
   <p className="chat-muted chat-sources-note">{tab==='file'?'경로는 에이전트가 요청한 그대로입니다. 읽지 못한 파일도 함께 표시합니다.':'제목과 링크는 웹 페이지가 스스로 밝힌 내용입니다. 열기 전에 주소를 확인하세요.'}</p>
  </div>
 </div>;
}
