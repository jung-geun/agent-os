import {useEffect,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent,type MouseEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {useNavigate} from 'react-router';
import type {FsCategory,FsEntryKind,FsScanResponse,FsVolume} from '@agent-os/contracts/disk-explorer';
import {MacIconButton,MacWindow} from './mac-app/index.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {squarify,treemapItems} from './treemap-layout.ts';
import {FsContextMenu,FsGlyph,FsTrashDialog,baseName,formatBytes,fsErrorText,fsGlyph,fsPlacesQuery,fsReveal,handOff,parentOf,pathCrumbs,useFsScan,useHandOff,type FsMenuState,type FsTrashTarget} from './fs-explorer-shared.tsx';

/*
 * 디스크 탐색기: the size of every folder, laid out like mole's 분석 screen — breadcrumb and a summary line on top; on the left a
 * planet (the folder's share by item), the item count, 현재 폴더 | 큰 파일 and the list; on the right a squarified treemap. Sizes
 * grow while the scan runs ("계산 중", "≥"). A click on a folder opens it, Backspace or the breadcrumb goes back up, a right click
 * (or …) offers Finder, 파일 탐색기 and the Trash (with a confirmation).
 */

type Tab='folder'|'big';
interface Item{key:string;name:string;path:string;kind:FsEntryKind;category:FsCategory;bytes:number;done:boolean;detail:string;protected?:boolean;mount?:boolean;denied?:number}
interface Cell{key:string;name:string;bytes:number;done:boolean;category:FsCategory|'rest';glyph:string;item:Item|null;count?:number}

const percent=(part:number,whole:number)=>{if(whole<=0)return '';const value=part/whole*100;return value<1?'<1%':Math.round(value)+'%';};

function itemsOf(data:FsScanResponse|undefined,tab:Tab):Item[]{
 if(!data)return [];
 const total=data.folder.bytes;
 if(tab==='big')return data.bigFiles.map(file=>({key:file.path,name:file.name,path:file.path,kind:'file',category:file.category,bytes:file.bytes,done:true,
  detail:formatBytes(file.bytes)+' · '+(parentOf(file.path)??'/')}));
 return data.items.map(item=>({key:item.path,name:item.name,path:item.path,kind:item.kind,category:item.category,bytes:item.bytes,done:item.done,
  ...item.protected?{protected:true}:{},...item.mount?{mount:true}:{},...item.denied?{denied:item.denied}:{},
  detail:item.mount?'다른 볼륨(마운트) · 들어가서 따로 계산':item.protected?'AgentOS 보호 · '+formatBytes(item.bytes):
   (item.done?formatBytes(item.bytes)+' · '+percent(item.bytes,total):'계산 중 · '+formatBytes(item.bytes))+(item.denied?' · 읽지 못한 폴더 '+item.denied+'개':'')}));
}

/** The volume a path is on: the longest mount path that holds it. */
function volumeOf(volumes:readonly FsVolume[]|undefined,path:string|null){
 if(!volumes||!path)return null;
 return [...volumes].sort((a,b)=>b.path.length-a.path.length).find(volume=>volume.path==='/'||path===volume.path||path.startsWith(volume.path+'/'))??null;
}

function Planet({cells,total}:{cells:readonly Cell[];total:number}){
 const radius=58,circumference=2*Math.PI*radius;let offset=0;
 return <svg className="dx-planet" viewBox="0 0 160 160" width="160" height="160" aria-hidden="true" focusable="false">
  <defs><radialGradient id="dx-planet-fill" cx="38%" cy="34%" r="70%"><stop offset="0%" className="dx-planet-light"/><stop offset="100%" className="dx-planet-dark"/></radialGradient></defs>
  <circle cx="80" cy="80" r={radius} className="dx-planet-track"/>
  {total>0&&cells.map(cell=>{
   const length=cell.bytes/total*circumference;if(length<0.5)return null;
   const arc=<circle key={cell.key} cx="80" cy="80" r={radius} className="dx-planet-arc" data-category={cell.category} strokeDasharray={Math.max(0,length-1.2)+' '+circumference} strokeDashoffset={-offset} transform="rotate(-90 80 80)"/>;
   offset+=length;return arc;
  })}
  <circle cx="80" cy="80" r="44" fill="url(#dx-planet-fill)" className="dx-planet-core"/>
  <path d="M42 74c22 8 54 8 76 0M40 88c24 9 56 9 80 0" className="dx-planet-band"/>
 </svg>;
}

function Treemap({cells,selected,onCell,onMenu,label}:{cells:readonly Cell[];selected:string|null;onCell:(cell:Cell)=>void;onMenu:(cell:Cell,x:number,y:number)=>void;label:string}){
 const ref=useRef<HTMLDivElement>(null),[size,setSize]=useState({width:0,height:0});
 useLayoutEffect(()=>{
  const element=ref.current;if(!element)return;
  const measure=()=>setSize(current=>{const width=Math.floor(element.clientWidth),height=Math.floor(element.clientHeight);return current.width===width&&current.height===height?current:{width,height};});
  measure();const observer=new ResizeObserver(measure);observer.observe(element);return()=>observer.disconnect();
 },[]);
 const layout=useMemo(()=>{const byKey=new Map(cells.map(cell=>[cell.key,cell]));return squarify(cells.map(cell=>({key:cell.key,value:cell.bytes})),{x:0,y:0,...size}).map(box=>({box,cell:byKey.get(box.key)!}));},[cells,size]);
 return <div ref={ref} className="dx-treemap" role="group" aria-label={label}>
  {!cells.length&&<p className="dx-treemap-empty">표시할 크기가 아직 없습니다.</p>}
  {layout.map(({box,cell})=>{
   const gap=box.width>8&&box.height>8?2:0.5,style={left:box.x+gap,top:box.y+gap,width:Math.max(0,box.width-2*gap),height:Math.max(0,box.height-2*gap)};
   const big=style.width>=76&&style.height>=46,mid=style.width>=44&&style.height>=24;
   const size=(cell.done?'':'≥ ')+formatBytes(cell.bytes),name=cell.key==='__rest'?cell.count+'개 항목':cell.count?cell.name+' '+cell.count+'개':cell.name;
   const body=<>{big&&<FsGlyph name={cell.glyph} size={style.width>140&&style.height>90?22:16}/>}{mid&&<span className="dx-cell-name">{name}</span>}{big&&<span className="dx-cell-size">{size}</span>}</>;
   if(!cell.item)return <div key={cell.key} className="dx-cell is-rest" data-category="rest" style={style} title={name+' '+size}>{body}</div>;
   return <button key={cell.key} type="button" className="dx-cell dx-cell-card" data-category={cell.category} data-running={cell.done?undefined:''} aria-current={selected===cell.key?'true':undefined} style={style}
    aria-label={cell.name+', '+(cell.done?'':'계산 중 ')+size} title={cell.item.path+'\n'+size}
    onClick={()=>onCell(cell)} onContextMenu={event=>{event.preventDefault();onMenu(cell,event.clientX,event.clientY);}}>{body}</button>;
  })}
 </div>;
}

export function DiskExplorerPage(){
 const places=useQuery(fsPlacesQuery),desktop=useWebDesktop(),navigate=useNavigate(),client=useQueryClient();
 const [path,setPath]=useState<string|null>(null),[tab,setTab]=useState<Tab>('folder'),[selected,setSelected]=useState<string|null>(null);
 const [menu,setMenu]=useState<FsMenuState|null>(null),[trash,setTrash]=useState<FsTrashTarget|null>(null),[notice,setNotice]=useState('');
 const current=path??places.data?.home??null;
 const scan=useFsScan(current);
 const data=scan.data;
 useHandOff('disk-explorer',target=>{setPath(target.path);setSelected(target.select??null);setTab('folder');});
 useEffect(()=>{setNotice('');},[current]);
 const items=useMemo(()=>itemsOf(data,tab),[data,tab]);
 const cells=useMemo(()=>{
  const list:(Cell&{value:number})[]=items.filter(item=>item.bytes>0).map(item=>({key:item.key,name:item.name,bytes:item.bytes,value:item.bytes,done:item.done,category:item.category,
   glyph:fsGlyph(item.kind,item.category,{protectedItem:item.protected,mount:item.mount}),item}));
  if(tab==='folder'&&data&&data.otherFiles.count)list.push({key:'__files',name:'그 밖의 파일',bytes:data.otherFiles.bytes,value:data.otherFiles.bytes,done:true,category:'rest',glyph:'group',item:null,count:data.otherFiles.count});
  const {shown}=treemapItems(list),hidden=list.filter(cell=>!shown.includes(cell));
  if(!hidden.length)return shown as Cell[];
  const bytes=hidden.reduce((sum,cell)=>sum+cell.bytes,0);
  return [...shown,{key:'__rest',name:'',bytes,done:hidden.every(cell=>cell.done),category:'rest',glyph:'group',item:null,count:hidden.reduce((sum,cell)=>sum+(cell.count??1),0)}] as Cell[];
 },[items,tab,data]);
 const volumes=places.data?.volumes,volume=volumeOf(volumes,current);
 const running=data?.items.filter(item=>!item.done).length??0;
 const doneShare=data&&data.items.length?data.items.filter(item=>item.done).length/data.items.length:data?.folder.done?1:0;
 const go=(target:string)=>{setPath(target);setSelected(null);setMenu(null);};
 const up=()=>{const parent=current?parentOf(current):null;if(parent)go(parent);};
 const openItem=(item:Item)=>{
  setSelected(item.key);
  if(item.kind!=='dir')return;
  if(item.protected){setNotice('AgentOS 보호 경로라 들어갈 수 없습니다: '+item.name);return;}
  go(item.path);
 };
 const openFiles=(item:{path:string;kind:FsEntryKind})=>{
  const folder=item.kind==='dir'?item.path:parentOf(item.path)??'/';
  if(desktop){handOff('file-explorer',folder,item.kind==='dir'?undefined:item.path);desktop.openApp('file-explorer');}
  else void navigate('/files?path='+encodeURIComponent(folder));
 };
 const showMenu=(item:Item,x:number,y:number)=>{
  setSelected(item.key);
  setMenu({x,y,title:item.name,items:[
   ...item.kind==='dir'&&!item.protected?[{label:'열기',onSelect:()=>openItem(item)}]:[],
   ...places.data?.platform==='darwin'?[{label:'Finder에서 보기',onSelect:()=>void fsReveal(item.path).catch(error=>setNotice(fsErrorText(error)))}]:[],
   {label:'파일 탐색기에서 열기',disabled:!!item.protected,onSelect:()=>openFiles(item)},
   {label:'휴지통으로 이동…',danger:true,disabled:!!item.protected||!!item.mount,onSelect:()=>setTrash({path:item.path,name:item.name,kind:item.kind,bytes:item.bytes})},
  ]});
 };
 const keyDown=(event:KeyboardEvent<HTMLDivElement>)=>{
  const target=event.target as HTMLElement;
  if(event.key!=='Backspace'||target.closest('input,textarea,select,[contenteditable="true"]')||trash||menu)return;
  event.preventDefault();up();
 };
 const crumbs=current?pathCrumbs(current):[];
 const rootName=volume&&volume.path!=='/'?null:'전체 디스크';
 const ge=data&&!data.folder.done?'≥ ':'';
 return <MacWindow title="디스크 탐색기" className="fsx disk-explorer" contentLabel="디스크 사용량"
  leading={<MacIconButton icon="back" label="상위 폴더" disabled={!current||current==='/'} onClick={up}/>}
  toolbar={<>
   {volumes&&volumes.length>0&&<select className="dx-volume" aria-label="볼륨" value={volume?.path??''} onChange={event=>go(event.target.value)}>
    {volume&&!volumes.some(item=>item.path===volume.path)&&<option value="">{volume.name}</option>}
    {volumes.map(item=><option key={item.path} value={item.path}>{item.name} · {formatBytes(item.used)} / {formatBytes(item.total)}</option>)}
   </select>}
   {places.data&&<button type="button" className="secondary" onClick={()=>go(places.data!.home)}>홈</button>}
   {data?.state==='running'&&<button type="button" className="secondary" onClick={()=>void scan.cancel()}>중지</button>}
   <MacIconButton icon="refresh" label="다시 계산" disabled={!current} onClick={scan.refresh}/>
  </>}>
  <div className="dx" onKeyDown={keyDown}>
   <header className="dx-head">
    <nav className="dx-crumbs" aria-label="경로">
     {crumbs.map((crumb,index)=><span key={crumb.path} className="dx-crumb">
      {index>0&&<span className="dx-crumb-sep" aria-hidden="true">›</span>}
      <button type="button" className="link" aria-current={index===crumbs.length-1?'page':undefined} onClick={()=>go(crumb.path)}>{index===0?rootName??'/':crumb.label}</button>
     </span>)}
    </nav>
    <div className="dx-summary" aria-live="polite">
     <span>{data?<>파일 합계 <b className="dx-mono">{ge}{formatBytes(data.folder.bytes)}</b>{running>0&&<> + {running}개 계산 중</>}</>:'크기 계산 준비 중…'}</span>
     {data&&<span> · 파일 {data.folder.files.toLocaleString('ko-KR')}개</span>}
     {volume&&<span> · 사용됨 <span className="dx-mono">{formatBytes(volume.used)} / {formatBytes(volume.total)}</span></span>}
     {data&&<span> · {(data.elapsedMs/1000).toFixed(1)}초</span>}
     <progress className="dx-progress" max={1} value={data?.state==='running'?doneShare:1} aria-label="계산 진행"/>
    </div>
   </header>
   {scan.error&&<p className="fsx-error" role="alert">{fsErrorText(scan.error)}</p>}
   {data&&data.state!=='running'&&data.state!=='done'&&data.reason&&<p className="dx-note" role="status">{data.state==='limited'?'일부만 계산했습니다: ':data.state==='cancelled'?'계산을 멈췄습니다: ':'계산하지 못했습니다: '}{data.reason}</p>}
   {data&&data.totals.denied>0&&<details className="dx-note"><summary>읽지 못한 폴더 {data.totals.denied.toLocaleString('ko-KR')}개 — 크기에서 빠졌습니다(전체 디스크 접근 권한이 필요할 수 있음)</summary><ul>{data.deniedPaths.map(denied=><li key={denied}>{denied}</li>)}</ul></details>}
   {notice&&<p className="dx-note" role="status">{notice}</p>}
   <div className="dx-body">
    <section className="dx-side" aria-label="항목">
     <div className="dx-planet-box">
      <Planet cells={cells} total={cells.reduce((sum,cell)=>sum+cell.bytes,0)}/>
      <p className="dx-count">{data?<>{(data.folder.items).toLocaleString('ko-KR')}개 항목 · <span className="dx-mono">{ge}{formatBytes(data.folder.bytes)}</span></>:'계산 중…'}</p>
     </div>
     <div className="dx-tabs" role="tablist" aria-label="보기">
      {([['folder','현재 폴더'],['big','큰 파일']] as const).map(([key,label])=><button key={key} type="button" role="tab" aria-selected={tab===key} className={tab===key?'is-active':undefined} onClick={()=>{setTab(key);setSelected(null);}}>{label}</button>)}
     </div>
     <ul className="dx-list" role="list" aria-label={tab==='big'?'큰 파일':'현재 폴더 항목'}>
      {items.map(item=><li key={item.key} className="dx-row" data-selected={selected===item.key?'':undefined} data-category={item.category}
       onContextMenu={(event:MouseEvent)=>{event.preventDefault();showMenu(item,event.clientX,event.clientY);}}>
       <button type="button" className="dx-row-main" onClick={()=>openItem(item)} aria-label={item.name+', '+item.detail+(item.kind==='dir'&&!item.protected?', 열기':'')}>
        <span className="dx-row-icon" data-category={item.category}><FsGlyph name={fsGlyph(item.kind,item.category,{protectedItem:item.protected,mount:item.mount})}/></span>
        <span className="dx-row-text"><span className="dx-row-name">{item.name}</span><span className="dx-row-detail dx-mono">{item.detail}</span></span>
        <span className="dx-row-share" aria-hidden="true"><span style={{width:data&&data.folder.bytes>0?Math.min(100,item.bytes/data.folder.bytes*100)+'%':'0'}}/></span>
       </button>
       <button type="button" className="dx-row-more" aria-label={item.name+' 메뉴'} onClick={event=>{const box=event.currentTarget.getBoundingClientRect();showMenu(item,box.left,box.bottom+2);}}>…</button>
       {item.kind==='dir'&&!item.protected&&<span className="dx-row-enter" aria-hidden="true">›</span>}
      </li>)}
      {tab==='folder'&&data&&data.otherFiles.count>0&&<li className="dx-row is-rest"><span className="dx-row-main"><span className="dx-row-icon"><FsGlyph name="group"/></span><span className="dx-row-text"><span className="dx-row-name">그 밖의 작은 파일 {data.otherFiles.count.toLocaleString('ko-KR')}개</span><span className="dx-row-detail dx-mono">{formatBytes(data.otherFiles.bytes)}</span></span></span></li>}
      {data&&!items.length&&<li className="dx-empty">{tab==='big'?'1MB가 넘는 파일이 아직 없습니다.':data.state==='running'?'항목을 읽는 중…':'빈 폴더입니다.'}</li>}
     </ul>
     <p className="dx-hint">우클릭(또는 …)으로 Finder·파일 탐색기·휴지통 이동</p>
    </section>
    <section className="dx-map" aria-label="트리맵">
     <Treemap cells={cells} selected={selected} label={(tab==='big'?'큰 파일':baseName(current??'/'))+' 트리맵'}
      onCell={cell=>{if(cell.item)openItem(cell.item);}} onMenu={(cell,x,y)=>{if(cell.item)showMenu(cell.item,x,y);}}/>
    </section>
   </div>
  </div>
  {menu&&<FsContextMenu menu={menu} onClose={()=>setMenu(null)}/>}
  {trash&&<FsTrashDialog target={trash} onClose={()=>setTrash(null)} onDone={done=>{setTrash(null);setSelected(null);setNotice('“'+baseName(done)+'”을(를) 휴지통으로 옮겼습니다.');scan.reload();void client.invalidateQueries({queryKey:['fs-list']});void client.invalidateQueries({queryKey:['fs-places']});}}/>}
 </MacWindow>;
}
