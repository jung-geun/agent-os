/*
 * Squarified treemap (Bruls, Huizing & van Wijk 2000) for the 디스크 탐색기: items, largest first, are laid out in rows along the
 * shorter side of what is left; a row grows while that keeps its cells closer to squares. Each cell's area is proportional to its
 * value, the cells cover the rectangle exactly and never overlap.
 */
export interface TreemapRect{x:number;y:number;width:number;height:number}
export interface TreemapCell<K extends string=string> extends TreemapRect{key:K;value:number}

/** The worst aspect ratio of a row of areas laid along a side of length `side`. */
function worst(row:readonly number[],side:number){
 let sum=0,max=0,min=Infinity;
 for(const area of row){sum+=area;if(area>max)max=area;if(area<min)min=area;}
 const s2=side*side,sum2=sum*sum;
 return Math.max(s2*max/sum2,sum2/(s2*min));
}

export function squarify<K extends string>(items:readonly {key:K;value:number}[],rect:TreemapRect):TreemapCell<K>[]{
 const list=items.filter(item=>Number.isFinite(item.value)&&item.value>0).sort((a,b)=>b.value-a.value);
 const total=list.reduce((sum,item)=>sum+item.value,0);
 if(!list.length||rect.width<=0||rect.height<=0||total<=0)return [];
 const scale=rect.width*rect.height/total,areas=list.map(item=>item.value*scale);
 const cells:TreemapCell<K>[]=[];
 let {x,y,width,height}=rect,start=0;
 const place=(from:number,to:number,last:boolean)=>{
  let sum=0;for(let index=from;index<to;index++)sum+=areas[index]!;
  if(width>=height){
   // A column on the left, as wide as the row's area over the height.
   const columnWidth=last?width:Math.min(width,sum/height);let at=y;
   for(let index=from;index<to;index++){
    const cellHeight=index===to-1?y+height-at:areas[index]!/columnWidth;
    cells.push({key:list[index]!.key,value:list[index]!.value,x,y:at,width:columnWidth,height:cellHeight});at+=cellHeight;
   }
   x+=columnWidth;width-=columnWidth;
  }else{
   const rowHeight=last?height:Math.min(height,sum/width);let at=x;
   for(let index=from;index<to;index++){
    const cellWidth=index===to-1?x+width-at:areas[index]!/rowHeight;
    cells.push({key:list[index]!.key,value:list[index]!.value,x:at,y,width:cellWidth,height:rowHeight});at+=cellWidth;
   }
   y+=rowHeight;height-=rowHeight;
  }
 };
 for(let index=0;index<areas.length;){
  const side=Math.min(width,height),row=areas.slice(start,index);
  if(!row.length||worst([...row,areas[index]!],side)<=worst(row,side)){index++;continue;}
  place(start,index,false);start=index;
 }
 place(start,areas.length,true);
 return cells;
}

export interface TreemapGroup{count:number;value:number}
/**
 * The cells worth drawing: the largest items up to `maxCells`, each at least `minShare` of the total; the rest become one group
 * ("123개 항목 ≥ 252.72GB").
 */
export function treemapItems<T extends {value:number}>(items:readonly T[],{maxCells=36,minShare=0.006}:{maxCells?:number;minShare?:number}={}):{shown:T[];rest:TreemapGroup|null}{
 const sorted=items.filter(item=>item.value>0).sort((a,b)=>b.value-a.value),total=sorted.reduce((sum,item)=>sum+item.value,0);
 const shown:T[]=[];let rest:TreemapGroup|null=null;
 for(const item of sorted){
  if(shown.length<maxCells&&item.value>=total*minShare)shown.push(item);
  else{rest??={count:0,value:0};rest.count++;rest.value+=item.value;}
 }
 // One small item alone is clearer as itself than as a group of one.
 if(rest&&rest.count===1){shown.push(sorted.find(item=>!shown.includes(item))!);rest=null;}
 return {shown,rest};
}
