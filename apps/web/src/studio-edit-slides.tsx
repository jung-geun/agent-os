import {memo,useCallback,useRef,useState,type KeyboardEvent,type PointerEvent} from 'react';
import type {StudioSlides} from '@agent-os/contracts/studio';
import {MacPopup} from './mac-app/index.ts';
import {delimitedText,plainText,readDelimited} from './studio-csv.ts';
import {chartTypes} from './studio-data-edit.ts';
import {attempt,ChoiceRow,ColorRow,FileButton,NumberRow,TextRow,ToolButton,ToolGroup,type EditorProps} from './studio-edit-parts.tsx';
import {EditGrid,firstCell,selectedArea,type GridSelection} from './studio-grid.tsx';
import {pictureData} from './studio-picture.ts';
import {inkOn,SlideCanvas,SlideShow} from './studio-render.tsx';
import {addElement,addSlide,changeElement,changeSlide,chartCell,copySlide,dropCategory,dropSeries,layouts,moveSlide,newElement,orderElement,placeElement,putChart,removeElement,removeSlide,type Placed,type Slide,type SlideChart,type SlideElement} from './studio-slides-edit.ts';

/*
 * The slides editor (docs/artifacts.md): the slides on the left, the chosen one with its elements to move and resize, the chosen element's
 * fields beside it, the speaker notes under it. Everything a pointer does can be done with the keyboard or in the fields.
 */
const kindLabel=(element:SlideElement)=>element.type==='markdown'?'글':element.type==='image'?'그림':element.type==='chart'?'차트':({rect:'사각형',rounded:'둥근 사각형',ellipse:'타원',line:'선',arrow:'화살표'})[element.shape];
const elementText=(element:SlideElement)=>(element.type==='markdown'||element.type==='shape'?element.text:element.type==='image'?element.alt:element.chart.title)?.replace(/\s+/g,' ').slice(0,40)??'';
const shapes=[{value:'rect',label:'사각형'},{value:'rounded',label:'둥근 사각형'},{value:'ellipse',label:'타원'},{value:'line',label:'선'},{value:'arrow',label:'화살표'}] as const;

const Thumb=memo(function Thumb({slide,aspect}:{slide:Slide;aspect:StudioSlides['aspect']}){return <div className="studio-thumb" aria-hidden="true" inert><SlideCanvas slide={slide} aspect={aspect} path=""/></div>;});

type Corner='nw'|'ne'|'sw'|'se';
/** Where a drag by (dx,dy) percent puts a box: moved, or pulled at one corner. */
export function dragged(box:Placed,corner:Corner|null,dx:number,dy:number):Placed{
 if(!corner)return {...box,x:box.x+dx,y:box.y+dy};
 const left=corner.endsWith('w')?Math.min(dx,box.w):0,top=corner.startsWith('n')?Math.min(dy,box.h):0;
 return {x:box.x+left,y:box.y+top,w:Math.max(0,box.w+(corner.endsWith('w')?-left:dx)),h:Math.max(0,box.h+(corner.startsWith('n')?-top:dy))};
}

export function SlidesEditor({value:deck,change,notify}:EditorProps<StudioSlides>){
 const [at,setAt]=useState(0),[chosen,setChosen]=useState<number|null>(null),[showing,setShowing]=useState(false),[layout,setLayout]=useState<Slide['layout']>('title-content');
 const stage=useRef<HTMLDivElement>(null),strip=useRef<HTMLOListElement>(null),words=useRef<HTMLTextAreaElement>(null),drag=useRef<{tag:string;item:number;corner:Corner|null;x:number;y:number;box:Placed}|null>(null);
 const index=Math.min(at,deck.slides.length-1),slide=deck.slides[index]!,item=chosen !== null&&chosen<slide.elements.length?chosen:null,element=item === null?null:slide.elements[item]!;
 const act=(work:(now:StudioSlides)=>StudioSlides,tag?:string)=>attempt(notify,()=>change(work,tag));
 const show=(next:number,focus=false)=>{setAt(next);setChosen(null);if(focus)requestAnimationFrame(()=>strip.current?.querySelector<HTMLElement>('[aria-current] button')?.focus());};
 const add=(next:SlideElement)=>{act(now=>addElement(now,index,next));setChosen(slide.elements.length);};
 const set=(patch:Record<string,unknown>,tag?:string)=>act(now=>changeElement(now,index,item!,patch),tag&&tag+'-'+index+'-'+item);
 const place=(patch:Partial<Placed>,tag:string)=>act(now=>{const old=now.slides[index]!.elements[item!]!;return placeElement(now,index,item!,{x:old.x,y:old.y,w:old.w,h:old.h,...patch});},tag+'-'+index+'-'+item);
 const remove=(which:number)=>{act(now=>removeElement(now,index,which));setChosen(null);stage.current?.focus();};
 const down=(event:PointerEvent,which:number,corner:Corner|null)=>{
  if(event.button!==0)return;
  event.stopPropagation();setChosen(which);
  const {x,y,w,h}=slide.elements[which]!;
  drag.current={tag:'drag-'+event.timeStamp,item:which,corner,x:event.clientX,y:event.clientY,box:{x,y,w,h}};
  event.currentTarget.setPointerCapture(event.pointerId);
 };
 const move=(event:PointerEvent)=>{
  const from=drag.current,size=stage.current?.getBoundingClientRect();if(!from||!size?.width)return;
  const dx=(event.clientX-from.x)/size.width*100,dy=(event.clientY-from.y)/size.height*100;
  if(Math.abs(dx)+Math.abs(dy)<.3&&from.box.x===slide.elements[from.item]?.x)return;
  change(now=>placeElement(now,index,from.item,dragged(from.box,from.corner,dx,dy)),from.tag);
 };
 const keys=(event:KeyboardEvent,which:number)=>{
  const by={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
  if(by&&!event.altKey&&!event.ctrlKey&&!event.metaKey){event.preventDefault();setChosen(which);const {x,y,w,h}=slide.elements[which]!;act(now=>placeElement(now,index,which,event.shiftKey?{x,y,w:w+by[0]!,h:h+by[1]!}:{x:x+by[0]!,y:y+by[1]!,w,h}),'nudge-'+index+'-'+which);}
  else if(event.key==='Delete'||event.key==='Backspace'){event.preventDefault();remove(which);}
  else if(event.key==='Enter'||event.key==='F2'){event.preventDefault();setChosen(which);requestAnimationFrame(()=>words.current?.focus());}
  else if(event.key==='Escape'){event.preventDefault();setChosen(null);}
 };
 const pickImage=async(file:File)=>{try{const {source,note}=await pictureData(file);add({type:'image',x:25,y:25,w:50,h:50,src:source,alt:file.name.replace(/\.[^.]*$/,'').slice(0,200)});if(note)notify(note);}catch(reason){notify(reason instanceof Error?reason.message:'그림을 읽지 못했습니다.');}};
 return <div className="studio-edit-slides">
  <div className="studio-edit-tools">
   <ToolGroup label="슬라이드"><MacPopup label="새 슬라이드 모양" value={layout} options={layouts} onChange={setLayout}/><ToolButton onClick={()=>{act(now=>addSlide(now,index+1,layout));show(index+1);}}>슬라이드 추가</ToolButton><ToolButton onClick={()=>{act(now=>copySlide(now,index));show(index+1);}}>복제</ToolButton><ToolButton label="슬라이드 앞으로 (Alt+↑)" disabled={index===0} onClick={()=>{act(now=>moveSlide(now,index,index-1));show(index-1);}}>↑</ToolButton><ToolButton label="슬라이드 뒤로 (Alt+↓)" disabled={index===deck.slides.length-1} onClick={()=>{act(now=>moveSlide(now,index,index+1));show(index+1);}}>↓</ToolButton><ToolButton danger label="슬라이드 삭제" disabled={deck.slides.length<2} onClick={()=>{act(now=>removeSlide(now,index));show(Math.max(0,index-1));}}>삭제</ToolButton></ToolGroup>
   <ToolGroup label="요소 추가"><span>요소</span><ToolButton label="글 추가" onClick={()=>add(newElement('text'))}>글</ToolButton><ToolButton label="사각형 추가" onClick={()=>add(newElement('rect'))}>사각형</ToolButton><ToolButton label="타원 추가" onClick={()=>add(newElement('ellipse'))}>타원</ToolButton><ToolButton label="화살표 추가" onClick={()=>add(newElement('arrow'))}>화살표</ToolButton><ToolButton label="차트 추가" onClick={()=>add(newElement('chart'))}>차트</ToolButton><FileButton accept="image/png,image/jpeg,image/gif,image/webp" label="그림 추가" onFile={file=>void pickImage(file)}>그림</FileButton></ToolGroup>
   <ToolGroup label="발표"><ToolButton onClick={()=>setShowing(true)}>발표</ToolButton></ToolGroup>
  </div>
  <div className="studio-slides-body">
   <ol ref={strip} className="studio-strip" aria-label="슬라이드 목록">{deck.slides.map((one,number)=><li key={one.id??number} aria-current={number===index?'true':undefined}><button type="button" className="studio-strip-item" aria-label={'슬라이드 '+(number+1)} onClick={()=>show(number)} onKeyDown={event=>{
    const by=event.key==='ArrowDown'||event.key==='ArrowRight'?1:event.key==='ArrowUp'||event.key==='ArrowLeft'?-1:0,to=number+by;
    if(!by||to<0||to>=deck.slides.length)return;
    event.preventDefault();if(event.altKey)act(now=>moveSlide(now,number,to));show(to,true);
   }}><span>{number+1}</span><Thumb slide={one} aspect={deck.aspect}/></button></li>)}</ol>
   <div className="studio-slide-desk">
    <div ref={stage} className="studio-slide-work" tabIndex={-1} data-aspect={deck.aspect??'16:9'} onPointerDown={()=>setChosen(null)} onPointerMove={move} onPointerUp={()=>{drag.current=null;}} onPointerCancel={()=>{drag.current=null;}}>
     <div inert aria-hidden="true"><SlideCanvas slide={slide} aspect={deck.aspect} path=""/></div>
     <div className="studio-slide-marks" role="group" aria-label={'슬라이드 '+(index+1)+'의 요소'}>{slide.elements.map((one,which)=><div key={one.id??which} className="studio-slide-mark" data-chosen={which===item||undefined} style={{left:one.x+'%',top:one.y+'%',width:one.w+'%',height:one.h+'%'}}>
      <button type="button" aria-pressed={which===item} aria-label={kindLabel(one)+(elementText(one)?': '+elementText(one):'')} onPointerDown={event=>down(event,which,null)} onClick={()=>setChosen(which)} onDoubleClick={()=>words.current?.focus()} onKeyDown={event=>keys(event,which)}/>
      {which===item&&(['nw','ne','sw','se'] as const).map(corner=><i key={corner} data-corner={corner} aria-hidden="true" onPointerDown={event=>down(event,which,corner)}/>)}
     </div>)}</div>
    </div>
    <p className="muted studio-note">요소를 끌어 옮기고 모서리로 크기를 바꿉니다. 키보드: Tab으로 고르고 방향키 이동, Shift+방향키 크기, Enter 내용, Delete 삭제.</p>
    <TextRow label="발표 메모" lines={3} max={200_000} value={slide.notes??''} onChange={notes=>act(now=>changeSlide(now,index,{notes:notes||undefined}),'notes-'+index)}/>
   </div>
   <section className="studio-props" aria-label={element?'선택한 요소':'슬라이드 설정'}>
    {!element||item === null?<><h2>슬라이드 {index+1}</h2>
     <ChoiceRow label="모양" value={slide.layout} options={layouts} onChange={next=>act(now=>changeSlide(now,index,{layout:next}))}/>
     <ColorRow label="배경색" value={slide.background} usual="#ffffff" onChange={background=>act(now=>changeSlide(now,index,{background}),'background-'+index)}/>
     <ChoiceRow label="화면 비율 (모든 슬라이드)" value={deck.aspect??'16:9'} options={[{value:'16:9',label:'16:9'},{value:'4:3',label:'4:3'}]} onChange={aspect=>change(now=>({...now,aspect}))}/></>
    :<><h2>{kindLabel(element)}</h2>
     {element.type==='markdown'&&<><TextRow inputRef={words} label="내용 (Markdown)" lines={6} max={200_000} value={element.text} onChange={text=>set({text},'text')}/>
      <NumberRow label="글자 크기" min={4} max={400} value={element.fontSize??26} onChange={fontSize=>set({fontSize},'size')}/>
      <ChoiceRow label="맞춤" value={element.align??'left'} options={[{value:'left',label:'왼쪽'},{value:'center',label:'가운데'},{value:'right',label:'오른쪽'}]} onChange={align=>set({align})}/>
      <ColorRow label="글자색" value={element.color} usual={inkOn(slide.background)} onChange={color=>set({color},'color')}/></>}
     {element.type==='shape'&&<><ChoiceRow label="도형" value={element.shape} options={shapes} onChange={shape=>set({shape})}/>
      {element.shape!=='line'&&element.shape!=='arrow'&&<><TextRow inputRef={words} label="글" lines={3} value={element.text??''} onChange={text=>set({text:text||undefined},'text')}/><ColorRow label="채우기" value={element.fill} usual="#dfe7f0" onChange={fill=>set({fill},'fill')}/></>}
      <ColorRow label="선 색" value={element.stroke} usual="#1f5fa8" onChange={stroke=>set({stroke},'stroke')}/></>}
     {element.type==='image'&&<TextRow inputRef={words} label="대체 글" lines={2} value={element.alt??''} onChange={alt=>set({alt:alt||undefined},'alt')}/>}
     {element.type==='chart'&&<ChartFields key={index+'-'+item} chart={element.chart} notify={notify} onChange={(chart,tag)=>set({chart},tag)}/>}
     <div className="studio-edit-fields" role="group" aria-label="위치와 크기 (%)">{([['가로 위치','x',-100,200],['세로 위치','y',-100,200],['너비','w',0,300],['높이','h',0,300]] as const).map(([label,key,min,max])=><NumberRow key={key} label={label} min={min} max={max} step={.5} value={element[key]} onChange={value=>place({[key]:value},key)}/>)}</div>
     <ToolGroup label="요소 순서와 삭제"><ToolButton disabled={item===slide.elements.length-1} onClick={()=>{act(now=>orderElement(now,index,item,1));setChosen(item+1);}}>앞으로</ToolButton><ToolButton disabled={item===0} onClick={()=>{act(now=>orderElement(now,index,item,-1));setChosen(item-1);}}>뒤로</ToolButton><ToolButton danger label="요소 삭제" onClick={()=>remove(item)}>삭제</ToolButton></ToolGroup></>}
   </section>
  </div>
  {showing&&<SlideShow deck={deck} start={index} onClose={end=>{setShowing(false);show(end);}}/>}
 </div>;
}

function ChartFields({chart,onChange,notify}:{chart:SlideChart;onChange:(chart:SlideChart,tag?:string)=>void;notify:(text:string)=>void}){
 const [selection,setSelection]=useState<GridSelection>(firstCell),{active}=selection,area=selectedArea(selection),cell=useCallback((row:number,column:number)=>({text:chartCell(chart,row,column),...row&&column?{style:{textAlign:'right' as const}}:{}}),[chart]);
 const put=(row:number,column:number,texts:readonly (readonly string[])[])=>attempt(notify,()=>onChange(putChart(chart,row,column,texts)));
 const rows=chart.categories.length+2,columns=chart.series.length+2;
 return <><ChoiceRow label="차트 종류" value={chart.type} options={chartTypes} onChange={type=>onChange({...chart,type})}/>
  <TextRow label="차트 제목" value={chart.title??''} onChange={title=>onChange({...chart,title},'chart-title')}/>
  <EditGrid compact label="차트 값" rows={rows} columns={columns} maxRows={rows} maxColumns={columns} head={column=>column?column<=chart.series.length?'계열 '+column:'+':'항목'} rowHead={row=>row?row<=chart.categories.length?String(row):'+':''}
   name={({row,column})=>row?column?(chart.categories[row-1]||'새 항목')+' '+(chart.series[column-1]?.name??'새 계열'):'항목 '+row+' 이름':column?'계열 '+column+' 이름':'왼쪽 위 칸'} cell={cell} raw={({row,column})=>chartCell(chart,row,column)} selection={selection} onSelect={setSelection}
   onCommit={({row,column},text)=>{if((row||column)&&text!==chartCell(chart,row,column))put(row,column,[[text]]);}} onClear={({top,bottom,left,right})=>{const last=Math.min(bottom,chart.categories.length),end=Math.min(right,chart.series.length);if(last>=top&&end>=left)put(top,left,Array.from({length:last-top+1},()=>Array.from({length:end-left+1},()=>'')));}}
   onCopy={({top,bottom,left,right})=>delimitedText(Array.from({length:bottom-top+1},(_,r)=>Array.from({length:right-left+1},(_,c)=>chartCell(chart,top+r,left+c))),'\t','\n')} onPaste={(text,{row,column})=>attempt(notify,()=>put(row,column,readDelimited(text,{separator:'\t'}).map(line=>line.map(plainText))))}/>
  <ToolGroup label="차트 항목"><ToolButton disabled={!area.top||area.top>chart.categories.length} onClick={()=>onChange(dropCategory(chart,active.row-1))}>항목 삭제</ToolButton><ToolButton disabled={!active.column||active.column>chart.series.length||chart.series.length<2} onClick={()=>onChange(dropSeries(chart,active.column-1))}>계열 삭제</ToolButton></ToolGroup></>;
}
