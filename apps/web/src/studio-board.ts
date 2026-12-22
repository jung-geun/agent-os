import type {StudioWhiteboard} from '@agent-os/contracts/studio';

/* Geometry of a whiteboard, for showing, editing and exporting it (docs/artifacts.md). */
export type BoardItem=StudioWhiteboard['elements'][number];
export type Arrow=Extract<BoardItem,{type:'arrow'}>;
export interface Spot {x:number;y:number}
export interface Box extends Spot {w:number;h:number}

/** The width a line of text takes, estimated: East Asian characters are square, others a little over half. */
export const textWidth=(text:string,size:number)=>[...text].reduce((sum,char)=>sum+(char.charCodeAt(0)>0x2e80?1:.58),0)*size;
const textSize=(item:Extract<BoardItem,{type:'text'}>)=>{const size=item.fontSize??18,lines=item.text.split('\n');return {w:Math.max(...lines.map(line=>textWidth(line,size))),h:lines.length*size*1.3};};
export function boxOf(item:BoardItem):Box|null{
 if(item.type==='arrow')return null;
 if(item.type==='text')return {x:item.x,y:item.y,...textSize(item)};
 if(item.type!=='draw')return {x:item.x,y:item.y,w:item.w,h:item.h};
 let [left,top,right,bottom]=[Infinity,Infinity,-Infinity,-Infinity];
 for(let at=0;at<item.points.length;at+=2){const x=item.points[at]!,y=item.points[at+1]!;left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);}
 return {x:left,y:top,w:right-left,h:bottom-top};
}
/** Where the line from the middle of `box` towards a point leaves the box. */
export function boxEdge(box:Box,to:Spot):Spot{
 const x=box.x+box.w/2,y=box.y+box.h/2,dx=to.x-x,dy=to.y-y,by=Math.min(dx?box.w/2/Math.abs(dx):Infinity,dy?box.h/2/Math.abs(dy):Infinity,1);
 return {x:x+dx*by,y:y+dy*by};
}
export interface DrawnArrow {item:Arrow;start:Spot;end:Spot}
export function boardLayout(board:StudioWhiteboard):{boxes:ReadonlyMap<string,Box>;arrows:DrawnArrow[];bounds:Box}{
 const boxes=new Map(board.elements.flatMap(item=>{const box=boxOf(item);return box?[[item.id,box] as const]:[];}));
 const arrows=board.elements.flatMap(item=>{
  if(item.type!=='arrow')return [];
  const middle=(end:Arrow['from'])=>{if(!('id' in end))return end;const box=boxes.get(end.id);return box?{x:box.x+box.w/2,y:box.y+box.h/2}:null;},from=middle(item.from),to=middle(item.to);
  if(!from||!to)return [];
  return [{item,start:'id' in item.from?boxEdge(boxes.get(item.from.id)!,to):from,end:'id' in item.to?boxEdge(boxes.get(item.to.id)!,from):to}];
 });
 let [left,top,right,bottom]=[Infinity,Infinity,-Infinity,-Infinity];
 const spot=(x:number,y:number)=>{left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);};
 for(const box of boxes.values()){spot(box.x,box.y);spot(box.x+box.w,box.y+box.h);}
 for(const {start,end} of arrows){spot(start.x,start.y);spot(end.x,end.y);}
 return {boxes,arrows,bounds:left===Infinity?{x:0,y:0,w:0,h:0}:{x:left,y:top,w:right-left,h:bottom-top}};
}
export const drawPath=(points:readonly number[])=>{let path='';for(let at=0;at<points.length;at+=2)path+=(at?'L':'M')+points[at]+' '+points[at+1];return path;};

// ---- editing -----------------------------------------------------------------------------------------------------------------------------------

const round=(value:number)=>Math.round(value*10)/10,within=(value:number)=>Math.max(-1_000_000,Math.min(1_000_000,round(value)));
export const boardLimit=5_000;
export function freeId(board:StudioWhiteboard,prefix:string):string{const used=new Set(board.elements.map(item=>item.id));for(let number=1;;number++)if(!used.has(prefix+number))return prefix+number;}
const replace=(board:StudioWhiteboard,id:string,change:(item:BoardItem)=>BoardItem):StudioWhiteboard=>({elements:board.elements.map(item=>item.id===id?change(item):item)});
/** `undefined` in the patch removes that field. */
export const changeItem=(board:StudioWhiteboard,id:string,patch:Record<string,unknown>)=>replace(board,id,item=>Object.fromEntries(Object.entries({...item,...patch}).filter(([,value])=>value !== undefined)) as BoardItem);
export const moveItem=(board:StudioWhiteboard,id:string,dx:number,dy:number)=>replace(board,id,item=>{
 if(item.type==='draw')return {...item,points:item.points.map((value,at)=>within(value+(at%2?dy:dx)))};
 if(item.type!=='arrow')return {...item,x:within(item.x+dx),y:within(item.y+dy)};
 const move=(end:Arrow['from'])=>'id' in end?end:{x:within(end.x+dx),y:within(end.y+dy)};
 return {...item,from:move(item.from),to:move(item.to)};
});
/** Fits an element into a box; a text only moves, an arrow has no box. */
export const resizeItem=(board:StudioWhiteboard,id:string,box:Box)=>replace(board,id,item=>{
 if(item.type==='arrow')return item;
 if(item.type==='text')return {...item,x:within(box.x),y:within(box.y)};
 const size=(value:number)=>Math.min(1_000_000,Math.max(8,round(value)));
 if(item.type!=='draw')return {...item,x:within(box.x),y:within(box.y),w:size(box.w),h:size(box.h)};
 const old=boxOf(item)!,by=(before:number,next:number)=>before?next/before:1;
 return {...item,points:item.points.map((value,at)=>within(at%2?box.y+(value-old.y)*by(old.h,box.h):box.x+(value-old.x)*by(old.w,box.w)))};
});
/** Arrows that ended at the element go with it. */
export const removeItem=(board:StudioWhiteboard,id:string):StudioWhiteboard=>({elements:board.elements.filter(item=>item.id!==id&&!(item.type==='arrow'&&[item.from,item.to].some(end=>'id' in end&&end.id===id)))});
export const orderItem=(board:StudioWhiteboard,id:string,front:boolean):StudioWhiteboard=>{const item=board.elements.find(one=>one.id===id);if(!item)return board;const rest=board.elements.filter(one=>one.id!==id);return {elements:front?[...rest,item]:[item,...rest]};};
/** The points of a drawn line without those that add nothing, at most as many as a version may hold. */
export function thinPoints(points:readonly number[],most=2_000):number[]{
 let keep=points.map(within),gap=1.5;
 const thin=()=>{const out=keep.slice(0,2);for(let at=2;at<keep.length;at+=2)if(at===keep.length-2||Math.hypot(keep[at]!-out.at(-2)!,keep[at+1]!-out.at(-1)!)>=gap)out.push(keep[at]!,keep[at+1]!);return out;};
 keep=thin();
 while(keep.length>most*2){gap*=1.6;keep=thin();}
 return keep;
}
