import type {StudioSlides} from '@agent-os/contracts/studio';
import {EditProblem} from './studio-sheet-edit.ts';

/* What the slides editor does to a deck (docs/artifacts.md): pure functions, each answers a new deck. */
export type Slide=StudioSlides['slides'][number];
export type SlideElement=Slide['elements'][number];
export type SlideChart=Extract<SlideElement,{type:'chart'}>['chart'];
export const slideLimits={slides:300,elements:200} as const;
const freshId=()=>'s'+crypto.randomUUID().slice(0,12);
const put=<T,>(items:readonly T[],at:number,item:T):T[]=>[...items.slice(0,at),item,...items.slice(at)];
const round=(value:number)=>Math.round(value*10)/10,within=(value:number,min:number,max:number)=>Math.min(max,Math.max(min,round(value)));

export const layouts:readonly {value:Slide['layout'];label:string}[]=[{value:'title',label:'제목'},{value:'title-content',label:'제목과 내용'},{value:'two-column',label:'두 단'},{value:'section',label:'구역'},{value:'blank',label:'빈 화면'}];
/** What a new slide of a layout starts with. */
export const layoutElements=(layout:Slide['layout']):SlideElement[]=>{
 const text=(x:number,y:number,w:number,h:number,value:string,align?:'center'):SlideElement=>({type:'markdown',x,y,w,h,text:value,...align?{align}:{}});
 switch(layout){
  case 'title':return [text(10,34,80,18,'# 제목','center'),text(15,56,70,12,'부제목','center')];
  case 'title-content':return [text(6,7,88,14,'# 제목'),text(6,26,88,62,'- 내용')];
  case 'two-column':return [text(6,7,88,14,'# 제목'),text(6,26,42,62,'- 왼쪽'),text(52,26,42,62,'- 오른쪽')];
  case 'section':return [text(10,40,80,20,'# 구역 제목','center')];
  case 'blank':return [];
 }
};
export function addSlide(deck:StudioSlides,at:number,layout:Slide['layout']):StudioSlides{
 if(deck.slides.length>=slideLimits.slides)throw new EditProblem('슬라이드는 '+slideLimits.slides+'장까지입니다.');
 return {...deck,slides:put(deck.slides,at,{id:freshId(),layout,elements:layoutElements(layout)})};
}
export function copySlide(deck:StudioSlides,at:number):StudioSlides{
 if(deck.slides.length>=slideLimits.slides)throw new EditProblem('슬라이드는 '+slideLimits.slides+'장까지입니다.');
 return {...deck,slides:put(deck.slides,at+1,{...deck.slides[at]!,id:freshId()})};
}
export function removeSlide(deck:StudioSlides,at:number):StudioSlides{
 if(deck.slides.length<2)throw new EditProblem('마지막 슬라이드는 지울 수 없습니다.');
 return {...deck,slides:deck.slides.filter((_,index)=>index!==at)};
}
export function moveSlide(deck:StudioSlides,from:number,to:number):StudioSlides{
 if(to<0||to>=deck.slides.length||to===from)return deck;
 return {...deck,slides:put(deck.slides.filter((_,index)=>index!==from),to,deck.slides[from]!)};
}
const clean=<T extends object>(value:object)=>Object.fromEntries(Object.entries(value).filter(([,item])=>item !== undefined)) as T;
/** `undefined` in a patch removes that field. */
export const changeSlide=(deck:StudioSlides,at:number,patch:{[K in keyof Slide]?:Slide[K]|undefined}):StudioSlides=>({...deck,slides:deck.slides.map((slide,index)=>index===at?clean<Slide>({...slide,...patch}):slide)});
const elements=(deck:StudioSlides,at:number,change:(items:readonly SlideElement[])=>SlideElement[])=>changeSlide(deck,at,{elements:change(deck.slides[at]!.elements)});
export function addElement(deck:StudioSlides,at:number,element:SlideElement):StudioSlides{
 if(deck.slides[at]!.elements.length>=slideLimits.elements)throw new EditProblem('한 슬라이드의 요소는 '+slideLimits.elements+'개까지입니다.');
 return elements(deck,at,items=>[...items,element]);
}
export const changeElement=(deck:StudioSlides,at:number,item:number,patch:Record<string,unknown>)=>elements(deck,at,items=>items.map((element,index)=>index===item?clean<SlideElement>({...element,...patch}):element));
export const removeElement=(deck:StudioSlides,at:number,item:number)=>elements(deck,at,items=>items.filter((_,index)=>index!==item));
export const orderElement=(deck:StudioSlides,at:number,item:number,by:1|-1)=>elements(deck,at,items=>{const to=item+by;return to<0||to>=items.length?[...items]:put(items.filter((_,index)=>index!==item),to,items[item]!);});
export interface Placed {x:number;y:number;w:number;h:number}
export const placeElement=(deck:StudioSlides,at:number,item:number,{x,y,w,h}:Placed)=>changeElement(deck,at,item,{x:within(x,-100,200),y:within(y,-100,200),w:within(w,0,300),h:within(h,0,300)});

export const newElement=(kind:'text'|'rect'|'rounded'|'ellipse'|'line'|'arrow'|'chart'):SlideElement=>kind==='text'?{type:'markdown',x:30,y:40,w:40,h:20,text:'새 글'}
 :kind==='chart'?{type:'chart',x:20,y:25,w:60,h:55,chart:{type:'bar',title:'차트',categories:['1월','2월','3월'],series:[{name:'값',values:[3,5,4]}]}}
 :kind==='line'||kind==='arrow'?{type:'shape',shape:kind,x:30,y:50,w:40,h:0,stroke:'#1f5fa8'}:{type:'shape',shape:kind,x:35,y:35,w:30,h:25,fill:'#dfe7f0',text:''};

/** A chart's numbers as a table: names of the series in the first row, categories in the first column. */
export const chartCell=(chart:SlideChart,row:number,column:number):string=>row===0?column===0?'':chart.series[column-1]?.name??'':column===0?chart.categories[row-1]??'':String(chart.series[column-1]?.values[row-1]??'');
/** Puts texts into that table; it grows by what is written beside or under it. A text that is no number leaves a gap. */
export function putChart(chart:SlideChart,row:number,column:number,texts:readonly (readonly string[])[]):SlideChart{
 const rows=Math.max(chart.categories.length,row+texts.length-1),columns=Math.max(chart.series.length,column+Math.max(...texts.map(line=>line.length))-1);
 if(rows>1_000||columns>20)throw new EditProblem('차트는 항목 1,000개, 계열 20개까지입니다.');
 const categories=Array.from({length:rows},(_,index)=>chart.categories[index]??''),series=Array.from({length:columns},(_,index)=>({name:chart.series[index]?.name??'계열 '+(index+1),values:Array.from({length:rows},(_,at)=>chart.series[index]?.values[at]??null)}));
 texts.forEach((line,r)=>line.forEach((text,c)=>{
  const at=row+r,to=column+c;
  if(at===0&&to===0)return;
  if(at===0)series[to-1]!.name=text.slice(0,500);
  else if(to===0)categories[at-1]=text.slice(0,500);
  else{const number=Number(text.trim().replaceAll(',',''));series[to-1]!.values[at-1]=text.trim()&&Number.isFinite(number)?number:null;}
 }));
 return {...chart,categories,series};
}
export const dropCategory=(chart:SlideChart,at:number):SlideChart=>({...chart,categories:chart.categories.filter((_,index)=>index!==at),series:chart.series.map(series=>({...series,values:series.values.filter((_,index)=>index!==at)}))});
export const dropSeries=(chart:SlideChart,at:number):SlideChart=>chart.series.length<2?chart:{...chart,series:chart.series.filter((_,index)=>index!==at)};
