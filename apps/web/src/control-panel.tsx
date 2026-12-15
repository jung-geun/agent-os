import {useEffect,useRef,type KeyboardEvent} from 'react';
import {Link,Outlet,useLocation} from 'react-router';
import {Shell} from './shell.tsx';
import {DesktopIcon} from './desktop-icons.tsx';
import {useWebDesktop} from './web-desktop-context.tsx';
import {controlPanelGroups,controlPanelItemForPath,controlPanelItems,type ControlPanelItem} from './control-panel-items.tsx';
import './control-panel.css';

const home='/agent-settings';
/** Owner-only window frame for both the tile grid and every tile's detail view. */
export function ControlPanelLayout(){
 const desktop=useWebDesktop(),location=useLocation(),item=controlPanelItemForPath(location.pathname);
 const detail=useRef<HTMLDivElement>(null),shown=useRef(item?.id);
 // Move focus into a detail only after in-window navigation, never when the window first opens.
 useEffect(()=>{if(item&&shown.current!==item.id)detail.current?.focus({preventScroll:true});shown.current=item?.id;},[item]);
 if(desktop?.agent)return <Shell title="제어판"><p role="status">모델·실행·계정 설정은 소유자 화면에서만 관리합니다.</p></Shell>;
 return <Shell title={item?item.title+' · 제어판':'제어판'}><div className="settings-page agent-settings-page control-panel">
  {item&&<div className="control-panel-trail">
   <Link className="control-panel-back" to={home} state={{focus:item.id}}><DesktopIcon name="back" size={16}/>모든 설정</Link>
   <nav aria-label="제어판 경로"><ol className="control-panel-breadcrumb"><li><Link to={home} state={{focus:item.id}}>제어판</Link></li><li>{item.group}</li><li aria-current="page">{item.title}</li></ol></nav>
  </div>}
  {item?<div ref={detail} tabIndex={-1} className="control-panel-detail" aria-label={item.title+' 설정'} role="region"><Outlet/></div>:<Outlet/>}
 </div></Shell>;
}

function TileStatus({read}:{read:()=>string}){return <span className="control-panel-tile-status">{read()}</span>;}
function Tile({item}:{item:ControlPanelItem}){
 return <li><Link className="control-panel-tile" to={item.path} data-control-tile={item.id}>
  <span className="control-panel-tile-icon"><DesktopIcon name={item.icon} size={26}/></span>
  <span className="control-panel-tile-title">{item.title}{!item.component&&<span className="control-panel-tile-external"> · 앱 열기</span>}</span>
  <span className="control-panel-tile-summary">{item.summary}</span>
  {item.useStatus&&<TileStatus read={item.useStatus}/>}
 </Link></li>;
}
/** Arrow keys move between tiles by visual position; Tab and Enter keep native link behaviour. */
function moveTileFocus(event:KeyboardEvent<HTMLElement>){
 const tiles=[...event.currentTarget.querySelectorAll<HTMLElement>('[data-control-tile]')],index=tiles.findIndex(tile=>tile===document.activeElement);
 if(index<0)return;
 let next:HTMLElement|undefined;
 if(event.key==='ArrowRight')next=tiles[index+1];
 else if(event.key==='ArrowLeft')next=tiles[index-1];
 else if(event.key==='Home')next=tiles[0];
 else if(event.key==='End')next=tiles.at(-1);
 else if(event.key==='ArrowDown'||event.key==='ArrowUp'){
  const down=event.key==='ArrowDown',from=tiles[index]!.getBoundingClientRect();
  next=tiles.map(tile=>({tile,rect:tile.getBoundingClientRect()})).filter(({rect})=>down?rect.top>=from.bottom-1:rect.bottom<=from.top+1)
   .sort((a,b)=>(down?a.rect.top-b.rect.top:b.rect.top-a.rect.top)||Math.abs(a.rect.left-from.left)-Math.abs(b.rect.left-from.left))[0]?.tile;
 }
 else return;
 if(!next)return;
 event.preventDefault();next.focus();
}
export function ControlPanelHome(){
 const location=useLocation(),grid=useRef<HTMLDivElement>(null),focus=(location.state as {focus?:unknown}|null)?.focus;
 useEffect(()=>{if(typeof focus==='string')grid.current?.querySelector<HTMLElement>(`[data-control-tile="${CSS.escape(focus)}"]`)?.focus({preventScroll:false});},[focus]);
 return <div ref={grid} className="control-panel-home" onKeyDown={moveTileFocus}>
  <p className="muted">AI 모델 계정, 실행 한도·환경, Obsidian vault·MCP, 계정·호스트 도구, 화면 표시 설정입니다. 에이전트 대화·Discord·업그레이드는 각 앱에서 설정합니다. 항목을 선택하면 이 창에서 열립니다. 화살표 키로 항목 사이를 이동할 수 있습니다.</p>
  {controlPanelGroups.map((group,index)=><section key={group} className="control-panel-group" aria-labelledby={'control-panel-group-'+index}>
   <h2 id={'control-panel-group-'+index}>{group}</h2>
   <ul className="control-panel-grid">{controlPanelItems.filter(item=>item.group===group).map(item=><Tile key={item.id} item={item}/>)}</ul>
  </section>)}
 </div>;
}
