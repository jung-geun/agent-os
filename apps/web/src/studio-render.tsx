import {createContext,createElement,memo,useContext,useEffect,useId,useMemo,useRef,useState,type CSSProperties,type HTMLAttributes,type KeyboardEvent,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {studioContentSchemas,type StudioData,type StudioDocument,type StudioSlides,type StudioSpreadsheet,type StudioStructuredKind,type StudioWhiteboard} from '@agent-os/contracts/studio';
import {parseMarkdown,type Block} from './agent-chat-model.ts';
import {Inlines} from './agent-chat-message.tsx';
import {useColorScheme} from './color-scheme.ts';
import {MacButton,MacIconButton,MacPopup,MacTabs,macTabId,macTabPanelId} from './mac-app/index.ts';
import {boardLayout,drawPath,type BoardItem} from './studio-board.ts';
import {Chart} from './studio-chart.tsx';
export {boxEdge} from './studio-board.ts';
import {chartRows,chartsOf} from './studio-data-edit.ts';
import {drawMermaid,readDiagram,type DiagramNode} from './studio-diagram.ts';
import {highlightLines,plainLines,type CodeLine} from './studio-highlight.ts';
import {studioLanguage} from './studio-model.ts';
import {part} from './studio-pick.tsx';
import {plantUmlToMermaid} from './studio-plantuml.ts';
import {columnName,evaluateBook,formatCell,usedRange} from './studio-sheet.ts';

/*
 * What the console draws of an artifact itself (docs/artifacts.md): source, Markdown, diagrams and the five structured kinds, read-only.
 * Everything becomes React elements made here; content is never HTML, a style sheet or an address that is loaded.
 */

// ---- source -------------------------------------------------------------------------------------------------------------------------------

const shownLines=10_000;
function useHighlighted(source:string,language:string|null):CodeLine[]{
 const plain=useMemo(()=>plainLines(source),[source]),[colored,setColored]=useState<{source:string;lines:CodeLine[]}|null>(null);
 useEffect(()=>{let live=true;void highlightLines(source,language).then(lines=>{if(live&&lines)setColored({source,lines});});return()=>{live=false;};},[source,language]);
 return colored?.source===source?colored.lines:plain;
}
const pieces=(line:CodeLine)=>line.map((piece,index)=>piece.kind?<span key={index} className={piece.kind}>{piece.text}</span>:piece.text);
/** A whole file with line numbers; a line can be picked. */
export const CodeView=memo(function CodeView({source,path}:{source:string;path:string}){
 const lines=useHighlighted(source,studioLanguage(path)),shown=lines.slice(0,shownLines);
 return <div className="studio-code"><pre tabIndex={0} aria-label={path+' 소스'} style={{'--studio-gutter':String(shown.length).length+'ch'} as CSSProperties}><code>{shown.map((line,index)=><span key={index} className="studio-line" data-line={index+1} {...part('line',path+':'+(index+1))}>{pieces(line)}{'\n'}</span>)}</code></pre>
  {lines.length>shown.length&&<p className="muted studio-note">앞 {shown.length.toLocaleString('ko-KR')}줄만 표시합니다 (전체 {lines.length.toLocaleString('ko-KR')}줄). 전체는 다운로드해서 보세요.</p>}</div>;
});
function CodeBlock({source,language,path}:{source:string;language:string;path:string}){
 const lines=useHighlighted(source,studioLanguage(language));
 return <pre className="studio-fence" tabIndex={0} aria-label={(language||'코드')+' 블록'} {...part('code',path)}><code>{lines.map((line,index)=><span key={index}>{pieces(line)}{index<lines.length-1?'\n':''}</span>)}</code></pre>;
}

// ---- diagrams -------------------------------------------------------------------------------------------------------------------------------

function drawNode(node:DiagramNode,key:number,path:string):ReactNode{
 if(typeof node==='string')return node;
 return createElement(node.tag,{key,...node.attributes,...node.part?part('diagram-part',path+'/'+key):{}},...node.children.map((child,index)=>drawNode(child,index,path+'/'+key)));
}
/** A Mermaid source as a drawing (studio-diagram.ts), or why there is none, with the source. */
/** Drawn for paper (studio-print.tsx): light, whatever the console's theme. */
export const StudioPaper=createContext(false);
export function Diagram({source,path}:{source:string;path:string}){
 const {scheme}=useColorScheme(),paper=useContext(StudioPaper),dark=!paper&&scheme==='dark',prefix='d'+useId().replace(/[^\w]/g,'')+'-',[state,setState]=useState<{source:string;dark:boolean;tree?:unknown;error?:string}|null>(null);
 useEffect(()=>{
  let live=true;
  drawMermaid(source,dark).then(tree=>{if(live)setState({source,dark,tree});},(reason:unknown)=>{if(live)setState({source,dark,error:reason instanceof Error?reason.message:'알 수 없는 오류'});});
  return()=>{live=false;};
 },[source,dark]);
 const current=state?.source===source?state:null,root=useMemo(()=>current?.tree === undefined?null:readDiagram(current.tree,prefix),[current,prefix]);
 if(!current)return <p className="muted studio-note" role="status">다이어그램을 그리는 중…</p>;
 if(!root)return <DiagramProblem source={source} path={path}>다이어그램을 그리지 못했습니다{current.error?': '+current.error:'.'}</DiagramProblem>;
 const {width,height,...attributes}=root.attributes;
 return <div className="studio-diagram" {...part('diagram',path,source)}>{createElement('svg',{...attributes,role:'img','aria-label':'다이어그램',style:{width:(Number(width)||600)+'px',aspectRatio:(Number(width)||600)+'/'+(Number(height)||400)}},...root.children.map((child,index)=>drawNode(child,index,path)))}</div>;
}
function DiagramProblem({source,path,children}:{source:string;path:string;children:ReactNode}){
 return <div className="studio-diagram-problem"><p role="status">{children}</p><CodeBlock source={source} language="" path={path}/></div>;
}
export function PlantUml({source,path}:{source:string;path:string}){
 const result=useMemo(()=>plantUmlToMermaid(source),[source]);
 return 'mermaid' in result?<Diagram source={result.mermaid} path={path}/>
  :<DiagramProblem source={source} path={path}>이 PlantUML은 여기서 그릴 수 없습니다 ({result.line}번째 줄: {result.problem}) 시퀀스·클래스·상태 다이어그램의 기본 문법만 그립니다. 소스는 아래에 있습니다.</DiagramProblem>;
}

// ---- Markdown -------------------------------------------------------------------------------------------------------------------------------

function MarkdownBlock({block,path}:{block:Block;path:string}){
 switch(block.type){
  case 'paragraph':return <p {...part('p',path)}><Inlines items={block.inline}/></p>;
  case 'heading':{const Tag=(['h3','h4','h5','h6'] as const)[block.level-1]!;return <Tag data-level={block.level} {...part('h'+block.level,path)}><Inlines items={block.inline}/></Tag>;}
  case 'list':{const Tag=block.ordered?'ol':'ul';return <Tag>{block.items.map((item,index)=><li key={index} {...part('li',path+'/'+(index+1))}><Inlines items={item}/></li>)}</Tag>;}
  case 'quote':return <blockquote {...part('blockquote',path)}><Inlines items={block.inline}/></blockquote>;
  case 'code':{
   const language=block.language.toLowerCase();
   if(language==='mermaid'||language==='mmd')return <Diagram source={block.text} path={path}/>;
   if(['plantuml','puml','uml'].includes(language))return <PlantUml source={block.text} path={path}/>;
   return <CodeBlock source={block.text} language={block.language} path={path}/>;
  }
  case 'rule':return <hr/>;
  case 'table':return <div className="studio-table-scroll" tabIndex={0} role="region" aria-label="표"><table {...part('table',path)}>
   <thead><tr>{block.header.map((cell,index)=><th key={index} scope="col" style={{textAlign:block.align[index]??undefined}}><Inlines items={cell}/></th>)}</tr></thead>
   <tbody>{block.rows.map((row,r)=><tr key={r} {...part('tr',path+'/'+(r+1))}>{row.map((cell,index)=><td key={index} style={{textAlign:block.align[index]??undefined}}><Inlines items={cell}/></td>)}</tr>)}</tbody>
  </table></div>;
 }
}
/** Markdown through the chat's own parser: elements only, raw HTML in it stays text. */
export const StudioMarkdown=memo(function StudioMarkdown({text,path}:{text:string;path:string}){
 return <div className="studio-markdown">{parseMarkdown(text,{emphasis:true}).map((block,index)=><MarkdownBlock key={index} block={block} path={path+'/'+(index+1)}/>)}</div>;
});

// ---- structured kinds -------------------------------------------------------------------------------------------------------------------------

/** One JSON file of a structured kind. It was checked when saved; checked again here, because nothing else guards the renderers. */
export const StructuredView=memo(function StructuredView({kind,source}:{kind:StudioStructuredKind;source:string}){
 const parsed=useMemo(()=>{try{return studioContentSchemas[kind].safeParse(JSON.parse(source));}catch{return null;}},[kind,source]);
 if(!parsed?.success)return <p role="alert" className="error">내용이 형식에 맞지 않아 표시할 수 없습니다. 코드 보기에서 원본을 확인하세요.</p>;
 switch(kind){
  case 'document':return <DocumentView document={parsed.data as StudioDocument}/>;
  case 'slides':return <SlidesView deck={parsed.data as StudioSlides}/>;
  case 'spreadsheet':return <SheetView book={parsed.data as StudioSpreadsheet}/>;
  case 'data':return <DataView data={parsed.data as StudioData}/>;
  case 'whiteboard':return <BoardView board={parsed.data as StudioWhiteboard}/>;
 }
});

function DocumentView({document}:{document:StudioDocument}){
 return document.blocks.length?<div className="studio-page"><div className="studio-paper">{document.blocks.map((block,index)=><StudioMarkdown key={block.id??index} text={block.text} path={'blocks/'+(index+1)}/>)}</div></div>:<p className="muted studio-note">빈 문서입니다.</p>;
}

/** Dark or white text, whichever reads better on a hex colour (#rgb, #rrggbb; an alpha channel is ignored). */
export function inkOn(color:string|undefined):string{
 const hex=(color??'#ffffff').slice(1),full=hex.length===3?[...hex].map(char=>char+char).join(''):hex;
 const [red,green,blue]=[0,2,4].map(at=>{const value=parseInt(full.slice(at,at+2),16)/255;return value<=.03928?value/12.92:((value+.055)/1.055)**2.4;}) as [number,number,number];
 return .2126*red+.7152*green+.0722*blue>.2?'#1d2733':'#ffffff';
}

export type Slide=StudioSlides['slides'][number];
/** Sizes in a slide are pixels of a 720-high slide; the shown slide scales them with its own width. */
function SlideElement({element,path,slideWidth,ink}:{element:Slide['elements'][number];path:string;slideWidth:number;ink:string}){
 const box:CSSProperties={left:element.x+'%',top:element.y+'%',width:element.w+'%',height:element.h+'%'},size=(pixels:number)=>(pixels/slideWidth*100).toFixed(3)+'cqw';
 switch(element.type){
  case 'markdown':return <div className="studio-slide-text" style={{...box,color:element.color??ink,textAlign:element.align,fontSize:size(element.fontSize??26)}}><StudioMarkdown text={element.text} path={path}/></div>;
  case 'image':return <img className="studio-slide-image" style={box} src={element.src} alt={element.alt??''} {...part('image',path,element.alt??'이미지')}/>;
  case 'chart':return <div className="studio-slide-chart" style={box}><Chart chart={element.chart} path={path}/></div>;
  case 'shape':{
   const line=element.shape==='line'||element.shape==='arrow',stroke=element.stroke??(line?element.fill??ink:undefined);
   if(line)return <SlideLine box={box} arrow={element.shape==='arrow'} color={stroke!} path={path} text={element.text}/>;
   return <div className="studio-slide-shape" data-shape={element.shape} style={{...box,background:element.fill??(element.stroke?undefined:'#dfe7f0'),border:stroke?size(3)+' solid '+stroke:undefined,color:element.fill?inkOn(element.fill):element.stroke?ink:inkOn('#dfe7f0'),fontSize:size(22)}} {...part('shape',path,element.text||element.shape)}>{element.text&&<span>{element.text}</span>}</div>;
  }
 }
}
function SlideLine({box,arrow,color,path,text}:{box:CSSProperties;arrow:boolean;color:string;path:string;text?:string|undefined}){
 const id='a'+useId().replace(/[^\w]/g,'');
 return <svg className="studio-slide-line" style={box} aria-label={text||(arrow?'화살표':'선')} role="img" {...part(arrow?'arrow':'line',path,text||'')}>
  {arrow&&<defs><marker id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 10 5 0 10z" fill={color}/></marker></defs>}
  <line x1="0" y1="0" x2="100%" y2="100%" stroke={color} strokeWidth="3" markerEnd={arrow?'url(#'+id+')':undefined}/>
 </svg>;
}
const slideKey=(event:KeyboardEvent)=>event.key==='ArrowRight'||event.key==='PageDown'?1:event.key==='ArrowLeft'||event.key==='PageUp'?-1:event.key==='Home'?-Infinity:event.key==='End'?Infinity:0;
/** A slide as it is drawn everywhere: in the viewer, the editor, a presentation and on paper. */
export const SlideCanvas=memo(function SlideCanvas({slide,aspect,path,children,...rest}:{slide:Slide;aspect:StudioSlides['aspect'];path:string;children?:ReactNode}&Omit<HTMLAttributes<HTMLDivElement>,'children'|'className'|'style'>){
 const ink=inkOn(slide.background);
 return <div className="studio-slide" {...rest} data-layout={slide.layout} style={{aspectRatio:aspect==='4:3'?'4/3':'16/9',background:slide.background??'#ffffff',color:ink}}>
  {slide.elements.map((element,item)=><SlideElement key={element.id??item} element={element} path={path+'/'+(item+1)} slideWidth={aspect==='4:3'?960:1280} ink={ink}/>)}
  {children}
 </div>;
});
/** The whole screen for one slide after another. Esc ends it; the focus goes back to what opened it. */
export function SlideShow({deck,start,onClose}:{deck:StudioSlides;start:number;onClose:(at:number)=>void}){
 const [at,setAt]=useState(start),root=useRef<HTMLDivElement>(null),count=deck.slides.length,index=Math.min(at,count-1),last=useRef(index),close=useRef(onClose);
 last.current=index;close.current=onClose;
 const go=(by:number)=>setAt(Math.min(count-1,Math.max(0,index+by)));
 useEffect(()=>{
  const opener=document.activeElement instanceof HTMLElement?document.activeElement:null,element=root.current!;
  element.focus();
  // Without the full screen (not allowed, not supported) the show covers the page instead.
  let full=false;
  void element.requestFullscreen?.().then(()=>{full=true;},()=>undefined);
  const left=()=>{if(full&&!document.fullscreenElement)close.current(last.current);};
  document.addEventListener('fullscreenchange',left);
  return()=>{document.removeEventListener('fullscreenchange',left);if(document.fullscreenElement===element)void document.exitFullscreen().catch(()=>undefined);opener?.focus({preventScroll:true});};
 },[]);
 const slide=deck.slides[index]!;
 return createPortal(<div ref={root} className="window-page studio-show" role="dialog" aria-modal="true" aria-label={'발표: 슬라이드 '+(index+1)+' / '+count} tabIndex={-1} data-aspect={deck.aspect??'16:9'} onClick={event=>{if(!(event.target as Element).closest('a,button'))go(1);}}
  onKeyDown={event=>{
   event.stopPropagation();
   if(event.key==='Escape'){event.preventDefault();onClose(index);return;}
   if(event.key==='Tab'){const inside=[...root.current!.querySelectorAll<HTMLElement>('a[href],button:enabled')],edge=event.shiftKey?inside[0]:inside.at(-1);if(document.activeElement===edge||event.shiftKey&&document.activeElement===root.current){event.preventDefault();(event.shiftKey?inside.at(-1):inside[0])?.focus();}return;}
   if((event.key===' '||event.key==='Enter')&&event.target!==root.current)return;
   const by=event.key===' '||event.key==='Enter'?1:slideKey(event);
   if(by){event.preventDefault();go(by);}
  }}>
  <SlideCanvas slide={slide} aspect={deck.aspect} path={'slides/'+(index+1)}/>
  <div className="studio-show-bar"><button type="button" onClick={()=>go(-1)} disabled={index===0}>이전</button><span role="status">{index+1} / {count}</span><button type="button" onClick={()=>go(1)} disabled={index===count-1}>다음</button><button type="button" onClick={()=>onClose(index)}>발표 끝내기</button></div>
 </div>,document.body);
}
function SlidesView({deck}:{deck:StudioSlides}){
 const [at,setAt]=useState(0),[showing,setShowing]=useState(false),count=deck.slides.length,index=Math.min(at,count-1),slide=deck.slides[index]!,go=(to:number)=>setAt(Math.min(count-1,Math.max(0,to)));
 return <section className="studio-slides" aria-label="슬라이드" onKeyDown={event=>{
  if(event.defaultPrevented||showing||event.target instanceof HTMLSelectElement)return;
  const by=slideKey(event);
  if(by){event.preventDefault();go(index+by);}
 }}>
  <SlideCanvas slide={slide} aspect={deck.aspect} path={'slides/'+(index+1)} tabIndex={0} role="group" aria-roledescription="슬라이드" aria-label={(index+1)+' / '+count}>
   {!slide.elements.length&&<p className="studio-slide-empty">빈 슬라이드</p>}
  </SlideCanvas>
  <div className="studio-slides-bar">
   <MacButton role="secondary" small disabled={index===0} onClick={()=>go(index-1)}>이전</MacButton>
   <MacPopup label="슬라이드 이동" value={String(index)} onChange={value=>go(Number(value))} options={deck.slides.map((_,item)=>({value:String(item),label:(item+1)+' / '+count}))}/>
   <MacButton role="secondary" small disabled={index===count-1} onClick={()=>go(index+1)}>다음</MacButton>
   <MacButton role="secondary" small onClick={()=>setShowing(true)}>발표</MacButton>
  </div>
  {slide.notes?.trim()&&<section className="studio-notes" aria-label="발표 메모"><h2>발표 메모</h2><StudioMarkdown text={slide.notes} path={'slides/'+(index+1)+'/notes'}/></section>}
  {showing&&<SlideShow deck={deck} start={index} onClose={end=>{setShowing(false);setAt(end);}}/>}
 </section>;
}

export function Pager({page,pages,onPage,label}:{page:number;pages:number;onPage:(page:number)=>void;label:string}){
 if(pages<2)return null;
 return <div className="studio-pager" role="group" aria-label={label}>
  <MacIconButton icon="back" label="이전 쪽" disabled={page===0} onClick={()=>onPage(page-1)}/><span>{page+1} / {pages}</span><MacIconButton icon="chevron" label="다음 쪽" disabled={page===pages-1} onClick={()=>onPage(page+1)}/>
 </div>;
}
const pageRows=200,shownColumns=60;
export const cellStyle=(format:NonNullable<StudioSpreadsheet['sheets'][number]['cells'][string]['format']>|undefined,value:unknown):CSSProperties=>({textAlign:format?.align??(typeof value==='number'?'right':undefined),fontWeight:format?.bold?700:undefined,fontStyle:format?.italic?'italic':undefined,color:format?.color??(format?.fill?inkOn(format.fill):undefined),background:format?.fill});
function SheetView({book}:{book:StudioSpreadsheet}){
 const [at,setAt]=useState(0),[page,setPage]=useState(0),base=useId(),index=Math.min(at,book.sheets.length-1),sheet=book.sheets[index]!,value=useMemo(()=>evaluateBook(book),[book]),used=useMemo(()=>usedRange(sheet),[sheet]);
 const rows=Math.max(used.rows,1),pages=Math.ceil(rows/pageRows),columns=Math.min(Math.max(used.columns,1),shownColumns),first=Math.min(page,pages-1)*pageRows,last=Math.min(rows,first+pageRows);
 return <div className="studio-sheet">
  <div className="studio-sheet-bar"><MacTabs idBase={base} label="시트" tabs={book.sheets.map((item,tab)=>({id:String(tab),label:item.name}))} value={String(index)} onChange={tab=>{setAt(Number(tab));setPage(0);}}/><Pager page={Math.min(page,pages-1)} pages={pages} onPage={setPage} label="행 쪽 이동"/></div>
  <div className="studio-grid-scroll" role="tabpanel" id={macTabPanelId(base,String(index))} aria-labelledby={macTabId(base,String(index))} tabIndex={0}>
   {!used.rows?<p className="muted studio-note">빈 시트입니다.</p>:<table className="studio-grid">
    <thead><tr><th aria-label="행"/>{Array.from({length:columns},(_,column)=><th key={column} scope="col" style={{minWidth:sheet.columnWidths?.[columnName(column)]}}>{columnName(column)}</th>)}</tr></thead>
    <tbody>{Array.from({length:last-first},(_,offset)=>{const row=first+offset;return <tr key={row}><th scope="row">{row+1}</th>{Array.from({length:columns},(_,column)=>{
     const address=columnName(column)+(row+1),cell=sheet.cells[address];
     if(!cell)return <td key={column}/>;
     const result=value(sheet.name,address),text=result.error??formatCell(result.value,cell.format?.number),format=cell.format;
     return <td key={column} data-error={result.error?'':undefined} title={cell.formula?cell.formula+(result.from==='stored'?' (저장된 값)':result.from==='text'?' (계산하지 않는 수식)':''):undefined}
      style={cellStyle(format,result.value)}
      {...part('cell',sheet.name+'!'+address,address+(cell.formula?' ('+cell.formula+')':'')+': '+text)}>{text}</td>;
    })}</tr>;})}</tbody>
   </table>}
  </div>
  {used.columns>columns&&<p className="muted studio-note">앞 {columns}열만 표시합니다 (전체 {used.columns.toLocaleString('ko-KR')}열).</p>}
 </div>;
}

function DataView({data}:{data:StudioData}){
 const [page,setPage]=useState(0),pages=Math.max(1,Math.ceil(data.rows.length/pageRows)),first=Math.min(page,pages-1)*pageRows,charts=useMemo(()=>chartsOf(data),[data]);
 return <div className="studio-data">
  {charts.length>0&&<div className="studio-charts">{charts.map((chart,index)=><Chart key={index} chart={chart} path={'charts/'+(index+1)}/>)}</div>}
  {data.rows.length>chartRows&&charts.length>0&&<p className="muted studio-note">차트는 앞 {chartRows.toLocaleString('ko-KR')}행으로 그렸습니다.</p>}
  <div className="studio-sheet-bar"><span>{data.rows.length.toLocaleString('ko-KR')}행 · {data.columns.length}열</span><Pager page={Math.min(page,pages-1)} pages={pages} onPage={setPage} label="행 쪽 이동"/></div>
  <div className="studio-grid-scroll" tabIndex={0} role="region" aria-label="데이터 표"><table className="studio-grid" data-plain="">
   <thead><tr>{data.columns.map(column=><th key={column.key} scope="col">{column.label||column.key}</th>)}</tr></thead>
   <tbody>{data.rows.slice(first,first+pageRows).map((row,index)=><tr key={index} {...part('row','rows/'+(first+index+1),data.columns.map((column,cell)=>(column.label||column.key)+': '+formatCell(row[cell]??null)).join(', '))}>{row.map((value,cell)=><td key={cell} style={{textAlign:typeof value==='number'?'right':undefined}}>{typeof value==='number'?value.toLocaleString('ko-KR',{maximumFractionDigits:10}):formatCell(value)}</td>)}</tr>)}</tbody>
  </table>{!data.rows.length&&<p className="muted studio-note">행이 없습니다.</p>}</div>
 </div>;
}

/** One element of a whiteboard without its place in the order of keys: shapes, notes, texts and freehand lines. */
export function BoardShape({item}:{item:Exclude<BoardItem,{type:'arrow'}>}){
 if(item.type==='draw')return <path d={drawPath(item.points)} fill="none" stroke={item.color??'currentColor'} strokeWidth={item.width??2.5} strokeLinecap="round" strokeLinejoin="round" {...part('draw','elements/'+item.id,'자유선')}/>;
 if(item.type==='text')return <text x={item.x} y={item.y} fontSize={item.fontSize??18} fill={item.color??'currentColor'} {...part('text','elements/'+item.id)}>{item.text.split('\n').map((line,index)=><tspan key={index} x={item.x} dy={index?'1.3em':'1em'}>{line||' '}</tspan>)}</text>;
 const fill=item.type==='note'?item.color??'#ffe58a':item.fill??'#e6eef8',stroke=item.type==='note'?'#00000026':item.stroke??'#5b7ea6',{x,y,w,h}=item;
 return <g {...part(item.type==='note'?'note':item.shape,'elements/'+item.id,item.text??'')}>
  {item.type==='shape'&&item.shape==='ellipse'?<ellipse cx={x+w/2} cy={y+h/2} rx={w/2} ry={h/2} fill={fill} stroke={stroke} strokeWidth="1.5"/>
   :item.type==='shape'&&item.shape==='diamond'?<polygon points={`${x+w/2},${y} ${x+w},${y+h/2} ${x+w/2},${y+h} ${x},${y+h/2}`} fill={fill} stroke={stroke} strokeWidth="1.5"/>
   :<rect x={x} y={y} width={w} height={h} rx={item.type==='shape'&&item.shape==='rounded'?Math.min(14,h/3):item.type==='note'?3:0} fill={fill} stroke={stroke} strokeWidth="1.5"/>}
  {item.text&&<foreignObject x={x} y={y} width={w} height={h}><div className="studio-board-text" data-note={item.type==='note'||undefined} style={{color:inkOn(fill)}}><span>{item.text}</span></div></foreignObject>}
 </g>;
}
export function BoardDrawing({board,layout,marker}:{board:StudioWhiteboard;layout:ReturnType<typeof boardLayout>;marker:string}){
 return <>
  <defs><marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="context-stroke"/></marker></defs>
  {board.elements.map(item=>item.type==='arrow'?null:<BoardShape key={item.id} item={item}/>)}
  {layout.arrows.map(({item,start,end})=><g key={item.id} stroke={item.color??'currentColor'} {...part('arrow','elements/'+item.id,item.label??'')}>
   <line x1={start.x} y1={start.y} x2={end.x} y2={end.y} strokeWidth="2" markerEnd={'url(#'+marker+')'}/>
   {item.label&&<text x={(start.x+end.x)/2} y={(start.y+end.y)/2-6} textAnchor="middle" fontSize="14" fill={item.color??'currentColor'} stroke="none">{item.label}</text>}
  </g>)}
 </>;
}
export const boardZooms=[.25,.5,.75,1,1.5,2,3] as const;
function BoardView({board}:{board:StudioWhiteboard}){
 const marker='b'+useId().replace(/[^\w]/g,''),[zoom,setZoom]=useState(0),scroller=useRef<HTMLDivElement>(null);
 const layout=useMemo(()=>boardLayout(board),[board]);
 if(!board.elements.length)return <p className="muted studio-note">빈 화이트보드입니다.</p>;
 const {bounds}=layout,view={x:bounds.x-24,y:bounds.y-24,w:Math.max(1,bounds.w)+48,h:Math.max(1,bounds.h)+48};
 const change=(by:number)=>{const now=zoom||Math.min(1,(scroller.current?.clientWidth??view.w)/view.w,(scroller.current?.clientHeight??view.h)/view.h),next=by>0?boardZooms.find(step=>step>now+.01):boardZooms.findLast(step=>step<now-.01);setZoom(next??zoom);};
 return <div className="studio-board">
  <div className="studio-board-bar" role="group" aria-label="확대·축소"><MacIconButton icon="minimize" label="축소" onClick={()=>change(-1)}/><span>{zoom?Math.round(zoom*100)+'%':'맞춤'}</span><MacIconButton icon="plus" label="확대" onClick={()=>change(1)}/><MacButton role="secondary" small onClick={()=>setZoom(0)}>화면에 맞춤</MacButton></div>
  <div ref={scroller} className="studio-board-scroll" tabIndex={0} role="region" aria-label="화이트보드"><svg viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`} style={zoom?{width:view.w*zoom,height:view.h*zoom}:{width:'100%',height:'100%'}}>
   <BoardDrawing board={board} layout={layout} marker={marker}/>
  </svg></div>
 </div>;
}
