import {useEffect,useMemo,useState,type KeyboardEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {useLocation,useNavigate} from 'react-router';
import {fsCategoryOf,type FsEntry,type FsPlace,type FsScanItem} from '@agent-os/contracts/disk-explorer';
import {MacSearchField,MacSourceList,MacTable,MacWindow,useMacHistory,type MacColumn} from './mac-app/index.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {FsContextMenu,FsGlyph,FsTrashDialog,baseName,formatBytes,formatDate,fsErrorText,fsGlyph,fsListQuery,fsPlacesQuery,fsPreviewQuery,fsReveal,handOff,parentOf,pathCrumbs,useFsScan,useHandOff,type FsMenuState,type FsTrashTarget} from './fs-explorer-shared.tsx';

/*
 * 파일 탐색기: a Finder-like list view. Sidebar (home, standard folders, applications, the AgentOS workspace, volumes), a path bar,
 * the list (이름 · 수정일 · 크기 · 종류, sortable, hidden files on request) and a preview pane (text, image, document text via the
 * read_document reader). Folder sizes come from the 디스크 탐색기 scan when asked (폴더 크기 계산). The folder is the window
 * route's ?path=, so ‹ › walk back and forth like Finder.
 */

const placeGlyph:Record<FsPlace['icon'],string>={home:'folder',desktop:'folder',documents:'document',downloads:'folder',workspace:'code',disk:'disk',applications:'app'};

function kindLabel(entry:FsEntry){
 if(entry.kind==='symlink')return '심볼릭 링크';
 if(entry.kind==='other')return '특수 파일';
 const dot=entry.name.lastIndexOf('.'),ext=dot>0?entry.name.slice(dot+1):'';
 if(entry.kind==='dir')return /^(app)$/i.test(ext)?'응용 프로그램':ext&&/^(bundle|framework|photoslibrary|sparsebundle)$/i.test(ext)?ext.toUpperCase()+' 묶음':'폴더';
 return ext?ext.toUpperCase()+' 파일':'파일';
}

function Preview({entry,scanItem}:{entry:FsEntry|null;scanItem:FsScanItem|undefined}){
 const preview=useQuery({...fsPreviewQuery(entry?.path??''),enabled:!!entry&&!entry.protected&&!entry.mount});
 if(!entry)return <div className="fx-preview is-empty"><p>항목을 고르면 여기에서 미리 봅니다.</p></div>;
 const size=entry.kind==='dir'?scanItem?(scanItem.done?'':'≥ ')+formatBytes(scanItem.bytes):'폴더 크기 계산으로 확인':formatBytes(entry.size);
 const data=preview.data;
 return <div className="fx-preview">
  <div className="fx-preview-head"><FsGlyph name={fsGlyph(entry.kind,fsCategoryOf(entry.name,entry.kind),{protectedItem:entry.protected,mount:entry.mount})} size={28}/><h2>{entry.name}</h2></div>
  <dl className="fsx-facts">
   <div><dt>종류</dt><dd>{kindLabel(entry)}</dd></div>
   <div><dt>크기</dt><dd>{size}</dd></div>
   <div><dt>수정일</dt><dd>{formatDate(entry.modified)}</dd></div>
   {entry.target!==undefined&&<div><dt>원본</dt><dd>{entry.target||'—'}</dd></div>}
   <div><dt>위치</dt><dd>{entry.path}</dd></div>
  </dl>
  {entry.protected?<p className="fx-preview-note">AgentOS 보호 경로라 열거나 미리 볼 수 없습니다.</p>
   :entry.mount?<p className="fx-preview-note">다른 볼륨이 연결된 자리입니다.</p>
   :preview.isPending?<p className="fx-preview-note">미리보기를 불러오는 중…</p>
   :preview.error?<p className="fsx-error" role="alert">{fsErrorText(preview.error)}</p>
   :data?.kind==='image'?<img className="fx-preview-image" src={data.url} alt={entry.name+' 미리보기'}/>
   :data?.kind==='text'?<pre className="fx-preview-text" tabIndex={0} aria-label="텍스트 미리보기">{data.text}{data.more?'\n…':''}</pre>
   :data?.kind==='document'?<><p className="fx-preview-note">{data.label} 본문</p><pre className="fx-preview-text" tabIndex={0} aria-label="문서 미리보기">{data.text}{data.more?'\n…':''}</pre></>
   :data?.kind==='folder'?<p className="fx-preview-note">{data.entries>=0?data.entries.toLocaleString('ko-KR')+'개 항목':'읽을 수 없는 폴더'}</p>
   :data?.kind==='none'?<p className="fx-preview-note">{data.reason}</p>:null}
 </div>;
}

export function FileExplorerPage(){
 const places=useQuery(fsPlacesQuery),location=useLocation(),navigate=useNavigate(),history=useMacHistory(),desktop=useWebDesktop(),client=useQueryClient();
 const current=new URLSearchParams(location.search).get('path')??places.data?.home??null;
 const [hidden,setHidden]=useState(false),[filter,setFilter]=useState(''),[selected,setSelected]=useState<string|null>(null),[sizesFor,setSizesFor]=useState<string|null>(null);
 const [menu,setMenu]=useState<FsMenuState|null>(null),[trash,setTrash]=useState<FsTrashTarget|null>(null),[notice,setNotice]=useState('');
 const list=useQuery({...fsListQuery(current??'',hidden),enabled:!!current});
 const scan=useFsScan(sizesFor===current?current:null,{big:0});
 const sizes=useMemo(()=>new Map((scan.data?.path===current?scan.data.items:[]).map(item=>[item.path,item])),[scan.data,current]);
 const go=(path:string,select?:string)=>{setSelected(select??null);setFilter('');setNotice('');void navigate('/files?path='+encodeURIComponent(path));};
 useHandOff('file-explorer',target=>go(target.path,target.select));
 useEffect(()=>{setMenu(null);},[current]);
 const entries=useMemo(()=>{const query=filter.trim().toLocaleLowerCase('ko');return (list.data?.entries??[]).filter(entry=>!query||entry.name.toLocaleLowerCase('ko').includes(query));},[list.data,filter]);
 const chosen=entries.find(entry=>entry.path===selected)??list.data?.entries.find(entry=>entry.path===selected)??null;
 const open=(entry:FsEntry)=>{
  if(entry.kind!=='dir'){setSelected(entry.path);return;}
  if(entry.protected){setNotice('AgentOS 보호 경로라 들어갈 수 없습니다: '+entry.name);return;}
  go(entry.path);
 };
 const openDisk=(entry:FsEntry|{path:string;kind:'dir'})=>{
  const folder=entry.kind==='dir'?entry.path:parentOf(entry.path)??'/';
  if(desktop){handOff('disk-explorer',folder,entry.kind==='dir'?undefined:entry.path);desktop.openApp('disk-explorer');}else void navigate('/disk');
 };
 const showMenu=(entry:FsEntry,x:number,y:number)=>{
  setSelected(entry.path);
  setMenu({x,y,title:entry.name,items:[
   ...entry.kind==='dir'&&!entry.protected?[{label:'열기',onSelect:()=>open(entry)}]:[],
   ...places.data?.platform==='darwin'?[{label:'Finder에서 보기',onSelect:()=>void fsReveal(entry.path).catch(error=>setNotice(fsErrorText(error)))}]:[],
   {label:'디스크 탐색기에서 보기',disabled:!!entry.protected,onSelect:()=>openDisk(entry)},
   {label:'휴지통으로 이동…',danger:true,disabled:!!entry.protected||!!entry.mount,onSelect:()=>setTrash({path:entry.path,name:entry.name,kind:entry.kind,bytes:entry.kind==='dir'?sizes.get(entry.path)?.bytes??null:entry.size})},
  ]});
 };
 const sizeValue=(entry:FsEntry)=>entry.kind==='dir'?sizes.get(entry.path)?.bytes??-1:entry.size??-1;
 const columns:MacColumn<FsEntry>[]=[
  {key:'name',label:'이름',sortValue:entry=>entry.name.toLocaleLowerCase('ko'),render:entry=><span className="fx-name" data-hidden={entry.hidden?'':undefined}>
   <span className="fx-name-icon" data-category={fsCategoryOf(entry.name,entry.kind)}><FsGlyph name={fsGlyph(entry.kind,fsCategoryOf(entry.name,entry.kind),{protectedItem:entry.protected,mount:entry.mount})}/></span>
   <span className="fx-name-text">{entry.name}</span>{entry.protected&&<span className="fx-badge">보호</span>}</span>},
  {key:'modified',label:'수정일',nowrap:true,sortValue:entry=>entry.modified??0,render:entry=>formatDate(entry.modified)},
  {key:'size',label:'크기',align:'end',nowrap:true,sortValue:sizeValue,render:entry=>{
   if(entry.kind!=='dir')return <span className="fsx-mono">{formatBytes(entry.size)}</span>;
   const item=sizes.get(entry.path);
   return item?<span className="fsx-mono">{item.done?'':'≥ '}{formatBytes(item.bytes)}</span>:<span className="fx-muted">{sizesFor===current&&scan.data?.state==='running'?'계산 중':'—'}</span>;
  }},
  {key:'kind',label:'종류',nowrap:true,sortValue:entry=>(entry.kind==='dir'?'0':'1')+kindLabel(entry),render:kindLabel},
 ];
 const keyDown=(event:KeyboardEvent<HTMLDivElement>)=>{
  const target=event.target as HTMLElement;
  if(target.closest('input,textarea,select')||trash||menu)return;
  if(event.key==='Backspace'||(event.metaKey&&event.key==='ArrowUp')){const parent=current?parentOf(current):null;if(parent){event.preventDefault();go(parent);}}
 };
 const groups=[
  {id:'places',title:'즐겨찾기',items:(places.data?.places??[]).map(place=>({id:place.id,label:place.label,text:place.label,icon:<FsGlyph name={placeGlyph[place.icon]}/>}))},
  {id:'volumes',title:'위치',items:(places.data?.volumes??[]).map(volume=>({id:'volume:'+volume.path,label:volume.name,text:volume.name,icon:<FsGlyph name="disk"/>,badge:formatBytes(volume.free)+' 남음'}))},
 ];
 const placeId=places.data?.places.find(place=>place.path===current)?.id??(places.data?.volumes.some(volume=>volume.path===current)?'volume:'+current:null);
 const crumbs=current?pathCrumbs(current):[];
 return <MacWindow title={current?baseName(current)||'/':'파일 탐색기'} windowTitle="파일 탐색기" className="fsx file-explorer" navigation={history} foldInspector inspectorLabel="미리보기"
  sidebarLabel="파일 탐색기 사이드바" contentLabel="폴더 내용"
  sidebar={<MacSourceList label="위치" groups={groups} selected={placeId} onSelect={id=>{const place=places.data?.places.find(item=>item.id===id);const path=place?.path??(id.startsWith('volume:')?id.slice(7):null);if(path)go(path);}}/>}
  toolbar={<>
   <MacSearchField label="이 폴더에서 이름 찾기" value={filter} onChange={setFilter} placeholder="이름 찾기"/>
   <button type="button" className="secondary" aria-pressed={hidden} onClick={()=>setHidden(value=>!value)}>{hidden?'숨김 파일 가리기':'숨김 파일 보기'}</button>
   <button type="button" className="secondary" disabled={!current||sizesFor===current&&scan.data?.state==='running'} onClick={()=>{if(sizesFor===current)scan.refresh();else setSizesFor(current);}}>{sizesFor===current?'크기 다시 계산':'폴더 크기 계산'}</button>
   <button type="button" className="secondary" disabled={!current} onClick={()=>current&&openDisk({path:current,kind:'dir'})}>디스크 탐색기</button>
  </>}
  inspector={<Preview entry={chosen} scanItem={chosen?sizes.get(chosen.path):undefined}/>}>
  <div className="fx" onKeyDown={keyDown}>
   <nav className="fx-pathbar" aria-label="경로 막대">
    {crumbs.map((crumb,index)=><span key={crumb.path} className="fx-crumb">{index>0&&<span aria-hidden="true" className="fx-crumb-sep">›</span>}
     <button type="button" className="link" aria-current={index===crumbs.length-1?'page':undefined} onClick={()=>go(crumb.path)}>{index===0?(places.data?.volumes.find(volume=>volume.root)?.name??'/'):crumb.label}</button></span>)}
   </nav>
   {list.error&&<p className="fsx-error" role="alert">{fsErrorText(list.error)}</p>}
   {notice&&<p className="dx-note" role="status">{notice}</p>}
   {scan.error&&<p className="fsx-error" role="alert">{fsErrorText(scan.error)}</p>}
   {list.isPending&&!!current?<p className="fx-muted">폴더를 읽는 중…</p>:list.data&&<MacTable caption={'폴더 '+(current??'')+'의 항목'} className="fx-table" columns={columns} rows={entries} rowKey={entry=>entry.path}
    initialSort={{key:'name',direction:'ascending'}} selected={selected} onSelect={key=>setSelected(key)} onOpen={open}
    onContextMenu={(entry,event)=>{event.preventDefault();showMenu(entry,event.clientX,event.clientY);}}
    onMenuKey={(entry,element)=>{const box=element.getBoundingClientRect();showMenu(entry,box.left+24,box.bottom);}}
    empty={<p className="fx-muted">{filter?'이름이 맞는 항목이 없습니다.':'빈 폴더입니다.'}</p>}/>}
   {list.data&&<p className="fx-status">{list.data.total.toLocaleString('ko-KR')}개 항목{list.data.hiddenCount?' · 숨긴 항목 '+list.data.hiddenCount.toLocaleString('ko-KR')+'개':''}{list.data.truncated?' · 처음 '+list.data.entries.length.toLocaleString('ko-KR')+'개만 표시':''}
    {sizesFor===current&&scan.data&&<> · 폴더 크기 {scan.data.state==='running'?'계산 중 ≥ ':''}<span className="fsx-mono">{formatBytes(scan.data.folder.bytes)}</span></>}</p>}
  </div>
  {menu&&<FsContextMenu menu={menu} onClose={()=>setMenu(null)}/>}
  {trash&&<FsTrashDialog target={trash} onClose={()=>setTrash(null)} onDone={done=>{setTrash(null);setSelected(null);setNotice('“'+baseName(done)+'”을(를) 휴지통으로 옮겼습니다.');void client.invalidateQueries({queryKey:['fs-list']});scan.reload();}}/>}
 </MacWindow>;
}
