import {useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent,type PointerEvent} from 'react';
import type {StudioWhiteboard} from '@agent-os/contracts/studio';
import {MacIconButton} from './mac-app/index.ts';
import {boardLayout,boardLimit,boxOf,changeItem,drawPath,freeId,moveItem,orderItem,removeItem,resizeItem,thinPoints,type Arrow,type BoardItem,type Box,type Spot} from './studio-board.ts';
import {attempt,ChoiceRow,ColorRow,NumberRow,TextRow,ToolButton,ToolGroup,type EditorProps} from './studio-edit-parts.tsx';
import {BoardDrawing,boardZooms} from './studio-render.tsx';

/*
 * The whiteboard editor (docs/artifacts.md). The drawing is the viewer's own; above it lie unseen handles that are pointed at and reached
 * with Tab. A tool is used with the pointer, or with Enter on the board, which puts the new element in the middle of what is seen.
 */
type Tool='select'|'hand'|'rect'|'rounded'|'ellipse'|'diamond'|'note'|'text'|'connect'|'draw';
const tools:readonly {tool:Tool;label:string}[]=[{tool:'select',label:'선택'},{tool:'hand',label:'화면 이동'},{tool:'rect',label:'사각형'},{tool:'rounded',label:'둥근 사각형'},{tool:'ellipse',label:'타원'},{tool:'diamond',label:'마름모'},{tool:'note',label:'메모'},{tool:'text',label:'글'},{tool:'connect',label:'연결선'},{tool:'draw',label:'자유선'}];
const shapeNames={rect:'사각형',rounded:'둥근 사각형',ellipse:'타원',diamond:'마름모'} as const;
const shapeOptions=(Object.keys(shapeNames) as (keyof typeof shapeNames)[]).map(value=>({value,label:shapeNames[value]}));
const wordsOf=(item:BoardItem)=>(item.type==='arrow'?item.label:item.type==='draw'?'':item.text)?.replace(/\s+/g,' ').slice(0,30)??'';
const itemName=(item:BoardItem)=>{const kind=item.type==='shape'?shapeNames[item.shape]:item.type==='note'?'메모':item.type==='text'?'글':item.type==='arrow'?'연결선':'자유선';return kind+(wordsOf(item)?': '+wordsOf(item):'');};
type Corner='nw'|'ne'|'sw'|'se';
const pulled=(box:Box,corner:Corner,dx:number,dy:number):Box=>{
 const left=corner.endsWith('w')?Math.min(dx,box.w-8):0,top=corner.startsWith('n')?Math.min(dy,box.h-8):0;
 return {x:box.x+left,y:box.y+top,w:Math.max(8,box.w+(corner.endsWith('w')?-left:dx)),h:Math.max(8,box.h+(corner.startsWith('n')?-top:dy))};
};
type Drag={kind:'pan';x:number;y:number;view:Spot}|{kind:'move';id:string;from:Spot;last:Spot;tag:string;moved:boolean}|{kind:'resize';id:string;corner:Corner;from:Spot;box:Box;tag:string}|{kind:'make';tool:Tool;from:Spot;to:Spot}|{kind:'connect';start:Arrow['from'];from:Spot;to:Spot}|{kind:'draw';points:number[]};

export function BoardEditor({value:board,change,notify}:EditorProps<StudioWhiteboard>){
 const [tool,setTool]=useState<Tool>('select'),[chosen,setChosen]=useState<string|null>(null),[size,setSize]=useState({w:800,h:500}),[view,setView]=useState<{x:number;y:number;zoom:number}|null>(null),[drag,setDragState]=useState<Drag|null>(null),dragging=useRef<Drag|null>(null);
 const svg=useRef<SVGSVGElement>(null),words=useRef<HTMLTextAreaElement>(null),marker='e'+useId().replaceAll(/[^\w]/g,'');
 const layout=useMemo(()=>boardLayout(board),[board]),item=board.elements.find(one=>one.id===chosen)??null;
 const setDrag=(next:Drag|null)=>{dragging.current=next;setDragState(next);};
 const fitted=()=>{const {bounds}=layout,zoom=board.elements.length?Math.min(1.5,Math.max(.1,Math.min(size.w/(bounds.w+80),size.h/(bounds.h+80)))):1;return {zoom,x:bounds.x+bounds.w/2-size.w/zoom/2,y:bounds.y+bounds.h/2-size.h/zoom/2};};
 const seen=view??fitted(),wide=size.w/seen.zoom,high=size.h/seen.zoom,latest=useRef(seen);latest.current=seen;
 // Once something is touched, what is seen stays where it is while the drawing grows.
 const hold=()=>{if(!view)setView(latest.current);};
 useLayoutEffect(()=>{const element=svg.current!;const set=()=>setSize({w:Math.max(50,element.clientWidth),h:Math.max(50,element.clientHeight)});set();const observer=new ResizeObserver(set);observer.observe(element);return()=>observer.disconnect();},[]);
 const zoomTo=(zoom:number,around?:Spot)=>{const now=latest.current,next=Math.min(4,Math.max(.1,zoom)),center=around??{x:now.x+size.w/now.zoom/2,y:now.y+size.h/now.zoom/2};setView({zoom:next,x:center.x-(center.x-now.x)*now.zoom/next,y:center.y-(center.y-now.y)*now.zoom/next});};
 const spot=(event:{clientX:number;clientY:number}):Spot=>{const box=svg.current!.getBoundingClientRect(),now=latest.current;return {x:now.x+(event.clientX-box.left)/now.zoom,y:now.y+(event.clientY-box.top)/now.zoom};};
 // The browser must not scroll or zoom the page meanwhile, so the listener is not a passive one.
 const wheel=useRef<(event:WheelEvent)=>void>(()=>undefined);
 wheel.current=event=>{event.preventDefault();if(event.ctrlKey||event.metaKey)zoomTo(latest.current.zoom*Math.exp(-event.deltaY*.0025),spot(event));else{const now=latest.current;setView({...now,x:now.x+event.deltaX/now.zoom,y:now.y+event.deltaY/now.zoom});}};
 useEffect(()=>{const element=svg.current!,listen=(event:WheelEvent)=>wheel.current(event);element.addEventListener('wheel',listen,{passive:false});return()=>element.removeEventListener('wheel',listen);},[]);

 const act=(work:(now:StudioWhiteboard)=>StudioWhiteboard,tag?:string)=>attempt(notify,()=>change(work,tag));
 const add=(make:(id:string)=>BoardItem,prefix:string,write=false)=>{
  if(board.elements.length>=boardLimit){notify('요소는 '+boardLimit.toLocaleString('ko-KR')+'개까지입니다.');return;}
  hold();const id=freeId(board,prefix);act(now=>({elements:[...now.elements,make(id)]}));setChosen(id);
  if(write)requestAnimationFrame(()=>{words.current?.focus();words.current?.select();});
 };
 const make=(kind:Tool,box:Box)=>{
  const x=Math.round(box.x),y=Math.round(box.y),w=Math.round(box.w),h=Math.round(box.h);
  if(kind==='note')add(id=>({type:'note',id,x,y,w,h,text:''}),'note',true);
  else if(kind==='text')add(id=>({type:'text',id,x,y,text:'글'}),'text',true);
  else if(kind==='rect'||kind==='rounded'||kind==='ellipse'||kind==='diamond')add(id=>({type:'shape',id,x,y,w,h,shape:kind}),'shape',true);
  setTool('select');
 };
 const usual=(at:Spot):Box=>({x:at.x-80,y:at.y-40,w:160,h:80});
 const connect=(from:Arrow['from'],to:Arrow['to'])=>{
  if('id' in from&&'id' in to&&from.id===to.id)return;
  if(!('id' in from)&&!('id' in to)&&Math.hypot(from.x-to.x,from.y-to.y)<8)return;
  add(id=>({type:'arrow',id,from,to}),'arrow');setTool('select');
 };
 const under=(event:{clientX:number;clientY:number}):string|null=>document.elementsFromPoint(event.clientX,event.clientY).find(element=>element.hasAttribute('data-box')&&svg.current?.contains(element))?.getAttribute('data-item')??null;
 const rounded=({x,y}:Spot)=>({x:Math.round(x),y:Math.round(y)});

 const down=(event:PointerEvent<SVGSVGElement>)=>{
  if(event.button>1)return;
  const at=spot(event),target=event.target as Element,corner=target.getAttribute('data-corner') as Corner|null,id=target.getAttribute('data-item');
  event.currentTarget.setPointerCapture(event.pointerId);
  if(tool==='hand'||event.button===1){event.preventDefault();setDrag({kind:'pan',x:event.clientX,y:event.clientY,view:latest.current});return;}
  if(tool==='draw'){setDrag({kind:'draw',points:[at.x,at.y]});return;}
  if(tool==='connect'){const from=under(event);setDrag({kind:'connect',start:from?{id:from}:rounded(at),from:at,to:at});return;}
  if(tool!=='select'){setDrag({kind:'make',tool,from:at,to:at});return;}
  if(corner&&item){const box=boxOf(item);if(box){hold();setDrag({kind:'resize',id:item.id,corner,from:at,box,tag:'resize-'+event.timeStamp});}return;}
  if(id){hold();setChosen(id);setDrag({kind:'move',id,from:at,last:at,tag:'move-'+event.timeStamp,moved:false});return;}
  setChosen(null);setDrag({kind:'pan',x:event.clientX,y:event.clientY,view:latest.current});
 };
 const move=(event:PointerEvent)=>{
  const now=dragging.current;if(!now)return;
  const at=spot(event);
  if(now.kind==='pan'){const {zoom}=latest.current;if(view||Math.hypot(event.clientX-now.x,event.clientY-now.y)>3)setView({zoom,x:now.view.x-(event.clientX-now.x)/zoom,y:now.view.y-(event.clientY-now.y)/zoom});}
  else if(now.kind==='move'){
   if(!now.moved&&Math.hypot(at.x-now.from.x,at.y-now.from.y)*latest.current.zoom<3)return;
   change(board=>moveItem(board,now.id,at.x-now.last.x,at.y-now.last.y),now.tag);setDrag({...now,last:at,moved:true});
  }
  else if(now.kind==='resize')change(board=>resizeItem(board,now.id,pulled(now.box,now.corner,at.x-now.from.x,at.y-now.from.y)),now.tag);
  else if(now.kind==='draw')setDrag({...now,points:[...now.points,at.x,at.y]});
  else setDrag({...now,to:at});
 };
 const up=(event:PointerEvent)=>{
  const now=dragging.current;setDrag(null);if(!now)return;
  if(now.kind==='make'){const box={x:Math.min(now.from.x,now.to.x),y:Math.min(now.from.y,now.to.y),w:Math.abs(now.to.x-now.from.x),h:Math.abs(now.to.y-now.from.y)};make(now.tool,now.tool==='text'?{...now.from,w:0,h:0}:box.w>12&&box.h>12?box:usual(now.from));}
  else if(now.kind==='connect'){const to=under(event);connect(now.start,to?{id:to}:rounded(spot(event)));}
  else if(now.kind==='draw'){const points=thinPoints(now.points);if(points.length>=4)add(id=>({type:'draw',id,points}),'draw');}
 };
 const remove=(id:string)=>{hold();act(now=>removeItem(now,id));setChosen(null);svg.current?.focus();};
 const keys=(event:KeyboardEvent<SVGSVGElement>)=>{
  const by={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key],own=(event.target as Element).getAttribute('data-item')??chosen;
  if(event.ctrlKey||event.metaKey||event.altKey)return;
  if(by){
   event.preventDefault();const step=event.shiftKey?1:10;
   if(own){hold();setChosen(own);change(now=>moveItem(now,own,by[0]!*step,by[1]!*step),'nudge-'+own);}
   else setView({...seen,x:seen.x+by[0]!*60/seen.zoom,y:seen.y+by[1]!*60/seen.zoom});
  }
  else if((event.key==='Delete'||event.key==='Backspace')&&own){event.preventDefault();remove(own);}
  else if(event.key==='Escape'){event.preventDefault();setDrag(null);setTool('select');setChosen(null);}
  else if(event.key==='+'||event.key==='='){event.preventDefault();zoomTo(seen.zoom*1.25);}
  else if(event.key==='-'){event.preventDefault();zoomTo(seen.zoom/1.25);}
  else if(event.key==='Enter'){
   event.preventDefault();
   if(['rect','rounded','ellipse','diamond','note','text'].includes(tool))make(tool,usual({x:seen.x+wide/2,y:seen.y+high/2}));
   else if(own){setChosen(own);requestAnimationFrame(()=>words.current?.focus());}
  }
 };
 const set=(patch:Record<string,unknown>,tag?:string)=>act(now=>changeItem(now,item!.id,patch),tag&&tag+'-'+item!.id),others=board.elements.filter(one=>one.type!=='arrow'&&one.id!==chosen).slice(0,500),box=item&&boxOf(item);
 const place=(patch:Partial<Box>,tag:string)=>{hold();act(now=>resizeItem(now,item!.id,{...box!,...patch}),tag+'-'+item!.id);};
 const ends=(end:'from'|'to')=>{
  const now=(item as Arrow)[end],other=(item as Arrow)[end==='from'?'to':'from'];
  return <ChoiceRow label={end==='from'?'시작':'끝'} value={'id' in now?now.id:''} options={[...'id' in now?[]:[{value:'',label:'빈 곳 ('+Math.round(now.x)+', '+Math.round(now.y)+')'}],...others.filter(one=>!('id' in other&&other.id===one.id)).map(one=>({value:one.id,label:itemName(one)}))]} onChange={id=>{if(id)set({[end]:{id}});}}/>;
 };
 const nearest=(by:1|-1)=>by>0?boardZooms.find(step=>step>seen.zoom+.01)??3:boardZooms.findLast(step=>step<seen.zoom-.01)??.25;
 return <div className="studio-edit-board">
  <div className="studio-edit-tools">
   <ToolGroup label="도구">{tools.map(({tool:one,label})=><ToolButton key={one} pressed={tool===one} onClick={()=>setTool(one)}>{label}</ToolButton>)}</ToolGroup>
   <ToolGroup label="확대·축소"><MacIconButton icon="minimize" label="축소" onClick={()=>zoomTo(nearest(-1))}/><span role="status">{Math.round(seen.zoom*100)}%</span><MacIconButton icon="plus" label="확대" onClick={()=>zoomTo(nearest(1))}/><ToolButton onClick={()=>setView(null)}>화면에 맞춤</ToolButton></ToolGroup>
  </div>
  <div className="studio-board-body">
   <svg ref={svg} className="studio-board-canvas" data-tool={tool} viewBox={`${seen.x} ${seen.y} ${wide} ${high}`} tabIndex={0} role="group" aria-label="화이트보드 그리기 영역" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={()=>setDrag(null)} onKeyDown={keys} onDoubleClick={()=>words.current?.focus()}>
    <g aria-hidden="true" pointerEvents="none"><BoardDrawing board={board} layout={layout} marker={marker}/></g>
    {board.elements.map(one=>{
     const mark={'data-item':one.id,className:'studio-board-mark','data-chosen':one.id===chosen||undefined,tabIndex:0,role:'button','aria-label':itemName(one),'aria-pressed':one.id===chosen,onFocus:()=>{if(!dragging.current&&tool==='select')setChosen(one.id);}} as const;
     if(one.type==='arrow'){const line=layout.arrows.find(arrow=>arrow.item===one);return line?<line key={one.id} {...mark} x1={line.start.x} y1={line.start.y} x2={line.end.x} y2={line.end.y} strokeWidth={14/seen.zoom}/>:null;}
     if(one.type==='draw')return <path key={one.id} {...mark} data-box="" d={drawPath(one.points)} fill="none" strokeWidth={Math.max(one.width??2.5,14/seen.zoom)}/>;
     const area=layout.boxes.get(one.id)!;
     return <rect key={one.id} {...mark} data-box="" x={area.x} y={area.y} width={Math.max(1,area.w)} height={Math.max(1,area.h)}/>;
    })}
    {box&&<g aria-hidden="true"><rect x={box.x-3/seen.zoom} y={box.y-3/seen.zoom} width={box.w+6/seen.zoom} height={box.h+6/seen.zoom} fill="none" stroke="var(--accent-text)" strokeWidth={1.5/seen.zoom} pointerEvents="none"/>
     {item.type!=='text'&&tool==='select'&&(['nw','ne','sw','se'] as const).map(corner=><rect key={corner} className="studio-board-corner" data-corner={corner} x={(corner.endsWith('w')?box.x:box.x+box.w)-6/seen.zoom} y={(corner.startsWith('n')?box.y:box.y+box.h)-6/seen.zoom} width={12/seen.zoom} height={12/seen.zoom} strokeWidth={1.5/seen.zoom}/>)}</g>}
    {drag?.kind==='make'&&<rect x={Math.min(drag.from.x,drag.to.x)} y={Math.min(drag.from.y,drag.to.y)} width={Math.abs(drag.to.x-drag.from.x)} height={Math.abs(drag.to.y-drag.from.y)} fill="none" stroke="var(--accent-text)" strokeDasharray={6/seen.zoom} strokeWidth={1.5/seen.zoom}/>}
    {drag?.kind==='connect'&&<line x1={drag.from.x} y1={drag.from.y} x2={drag.to.x} y2={drag.to.y} stroke="var(--accent-text)" strokeDasharray={6/seen.zoom} strokeWidth={2/seen.zoom} pointerEvents="none"/>}
    {drag?.kind==='draw'&&<path d={drawPath(drag.points)} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" pointerEvents="none"/>}
   </svg>
   <section className="studio-props" aria-label={item?'선택한 요소':'화이트보드 안내'}>
    {!item?<><h2>화이트보드</h2><p className="muted studio-note">{board.elements.length?'요소를 누르거나 Tab으로 고르세요. ':'도구를 고르고 화면을 끌어 그리세요. '}키보드에서는 도구를 고른 뒤 그리기 영역에서 Enter를 누르면 가운데에 놓입니다. 방향키로 옮기고 Delete로 지웁니다. Ctrl+휠이나 +/- 키로 확대합니다.</p></>
    :<><h2>{itemName(item)}</h2>
     {item.type==='shape'&&<ChoiceRow label="도형" value={item.shape} options={shapeOptions} onChange={shape=>set({shape})}/>}
     {item.type!=='draw'&&<TextRow inputRef={words} label={item.type==='arrow'?'이름표':'글'} lines={item.type==='arrow'?2:4} value={(item.type==='arrow'?item.label:item.text)??''} onChange={text=>set(item.type==='arrow'?{label:text||undefined}:{text:item.type==='shape'?text||undefined:text},'text')}/>}
     {item.type==='shape'&&<><ColorRow label="채우기" value={item.fill} usual="#e6eef8" onChange={fill=>set({fill},'fill')}/><ColorRow label="선 색" value={item.stroke} usual="#5b7ea6" onChange={stroke=>set({stroke},'stroke')}/></>}
     {item.type!=='shape'&&<ColorRow label={item.type==='note'?'메모 색':item.type==='text'?'글자색':'선 색'} value={item.color} usual={item.type==='note'?'#ffe58a':'#1d2733'} onChange={color=>set({color},'color')}/>}
     {item.type==='text'&&<NumberRow label="글자 크기" min={4} max={400} value={item.fontSize??18} onChange={fontSize=>set({fontSize},'size')}/>}
     {item.type==='draw'&&<NumberRow label="선 굵기" min={.5} max={40} step={.5} value={item.width??2.5} onChange={width=>set({width},'width')}/>}
     {item.type==='arrow'&&<>{ends('from')}{ends('to')}</>}
     {box&&<div className="studio-edit-fields" role="group" aria-label="위치와 크기"><NumberRow label="가로 위치" min={-1_000_000} max={1_000_000} value={box.x} onChange={x=>place({x},'x')}/><NumberRow label="세로 위치" min={-1_000_000} max={1_000_000} value={box.y} onChange={y=>place({y},'y')}/>
      {item.type!=='text'&&<><NumberRow label="너비" min={8} max={1_000_000} value={box.w} onChange={w=>place({w},'w')}/><NumberRow label="높이" min={8} max={1_000_000} value={box.h} onChange={h=>place({h},'h')}/></>}</div>}
     {item.type!=='arrow'&&others.length>0&&<ChoiceRow label="다른 요소로 연결" value="" options={[{value:'',label:'고르세요'},...others.map(one=>({value:one.id,label:itemName(one)}))]} onChange={to=>{if(to)connect({id:item.id},{id:to});}}/>}
     <ToolGroup label="요소 순서와 삭제"><ToolButton onClick={()=>act(now=>orderItem(now,item.id,true))}>맨 앞으로</ToolButton><ToolButton onClick={()=>act(now=>orderItem(now,item.id,false))}>맨 뒤로</ToolButton><ToolButton danger label="요소 삭제" onClick={()=>remove(item.id)}>삭제</ToolButton></ToolGroup></>}
   </section>
  </div>
 </div>;
}
