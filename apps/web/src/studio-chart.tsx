import type {ReactNode} from 'react';
import type {z} from 'zod';
import type {StudioChartType} from '@agent-os/contracts/studio';
import {part} from './studio-pick.tsx';

/* Simple charts of slides and data artifacts, drawn as SVG from checked numbers (docs/artifacts.md). Axes and text use currentColor. */
export interface ChartData {type:z.infer<typeof StudioChartType>;title?:string|undefined;categories:readonly string[];series:readonly {name:string;values:readonly (number|null)[]}[]}
/** Middle tones: at least 3:1 on both the light and the dark surface. */
export const chartColors=['#3b7dd8','#cf6a17','#2f9461','#a45bd0','#d04a5e','#7d8a22','#1c93a8','#b0588f','#8a7355','#6b7f99'];
export const colorOf=(index:number)=>chartColors[index%chartColors.length]!;
export const chartWidth=640,chartHeight=360;
const width=chartWidth,height=chartHeight,left=58,right=16,top=16,bottom=44;

/** Round tick values that cover the range (always with 0 for bars and areas). */
export function chartTicks(min:number,max:number,count=5):number[]{
 if(!(max>min)){const by=Math.abs(max)||1;min=Math.min(min,min-by*.5);max=max+by*.5;}
 const rough=(max-min)/count,scale=10**Math.floor(Math.log10(rough)),step=[1,2,2.5,5,10].map(value=>value*scale).find(value=>value>=rough)??10*scale;
 const first=Math.floor(min/step),last=Math.ceil(max/step);
 return Array.from({length:Math.min(50,last-first+1)},(_,index)=>Number(((first+index)*step).toPrecision(12)));
}
const label=(value:number)=>Math.abs(value)>=10_000?value.toLocaleString('ko-KR',{notation:'compact',maximumFractionDigits:1}):value.toLocaleString('ko-KR',{maximumFractionDigits:4});
export const short=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;

/** Everything inside the chart's own SVG; also exported as a file (studio-export-svg.ts). */
export const ChartDrawing=({chart,path,values}:{chart:ChartData;path:string;values:readonly number[]})=>chart.type==='pie'?<Pie chart={chart} path={path}/>:<Plot chart={chart} values={values} path={path}/>;
export const chartValues=(chart:ChartData)=>chart.series.flatMap(series=>series.values.filter((value):value is number=>value !== null&&Number.isFinite(value)));
export function Chart({chart,path}:{chart:ChartData;path:string}){
 const values=chartValues(chart);
 const name=(chart.title||'차트')+': '+chart.series.map(series=>series.name).join(', ');
 return <figure className="studio-chart" {...part('chart',path,name)}>
  {chart.title&&<figcaption>{chart.title}</figcaption>}
  {!values.length||!chart.categories.length?<p className="muted studio-note">그릴 값이 없습니다.</p>
   :<svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={name}><ChartDrawing chart={chart} path={path} values={values}/></svg>}
  {chart.type!=='pie'&&<ul className="studio-legend">{chart.series.map((series,index)=><li key={index}><i style={{background:colorOf(index)}} aria-hidden="true"/>{series.name}</li>)}</ul>}
 </figure>;
}

function Plot({chart,values,path}:{chart:ChartData;values:readonly number[];path:string}){
 const {type,categories,series}=chart,numeric=type==='scatter'&&categories.every(value=>value.trim()!==''&&Number.isFinite(Number(value)));
 const zero=type==='bar'||type==='area',low=values.reduce((a,b)=>Math.min(a,b),Infinity),high=values.reduce((a,b)=>Math.max(a,b),-Infinity);
 const ticks=chartTicks(zero?Math.min(0,low):low,zero?Math.max(0,high):high),min=ticks[0]!,max=ticks.at(-1)!;
 const plotWidth=width-left-right,plotHeight=height-top-bottom,y=(value:number)=>top+(max-value)/(max-min)*plotHeight,band=plotWidth/categories.length;
 const xs=numeric?categories.map(Number):[],xTicks=numeric?chartTicks(Math.min(...xs),Math.max(...xs)):[];
 const x=(index:number)=>numeric?left+(xs[index]!-xTicks[0]!)/(xTicks.at(-1)!-xTicks[0]!)*plotWidth:left+band*(index+.5);
 const every=Math.ceil(categories.length/Math.max(1,Math.floor(plotWidth/64))),out:ReactNode[]=[];
 for(const [index,item] of series.entries()){
  const color=colorOf(index),point=(value:number|null,at:number)=>value === null?null:x(at).toFixed(1)+','+y(value).toFixed(1);
  if(type==='bar'){
   const barWidth=Math.max(.5,band*.76/series.length);
   out.push(<g key={index} fill={color}>{item.values.map((value,at)=>value === null?null:<rect key={at} x={left+band*at+band*.12+barWidth*index} y={Math.min(y(value),y(0))} width={barWidth} height={Math.max(.5,Math.abs(y(value)-y(0)))} {...part('bar',path+'/'+item.name+'/'+categories[at],item.name+' · '+categories[at]+': '+value)}/>)}</g>);
   continue;
  }
  if(type!=='scatter'){
   // A missing value interrupts the line instead of being drawn as 0.
   const runs:string[][]=[[]];for(const [at,value] of item.values.entries()){const spot=point(value,at);if(spot)runs.at(-1)!.push(spot);else if(runs.at(-1)!.length)runs.push([]);}
   for(const [run,points] of runs.entries())if(points.length){
    if(type==='area')out.push(<polygon key={index+'a'+run} points={[points[0]!.split(',')[0]+','+y(0),...points,points.at(-1)!.split(',')[0]+','+y(0)].join(' ')} fill={color} fillOpacity=".22"/>);
    out.push(<polyline key={index+'l'+run} points={points.join(' ')} fill="none" stroke={color} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round"/>);
   }
  }
  if(type==='scatter'||categories.length<=60)out.push(<g key={index+'p'} fill={color}>{item.values.map((value,at)=>value === null?null:<circle key={at} cx={x(at)} cy={y(value)} r={type==='scatter'?4.5:3.5} {...part('point',path+'/'+item.name+'/'+categories[at],item.name+' · '+categories[at]+': '+value)}/>)}</g>);
 }
 return <>
  <g stroke="currentColor" strokeOpacity=".18">{ticks.map(tick=><line key={tick} x1={left} x2={width-right} y1={y(tick)} y2={y(tick)}/>)}</g>
  <g fill="currentColor" fontSize="12" textAnchor="end">{ticks.map(tick=><text key={tick} x={left-8} y={y(tick)+4}>{label(tick)}</text>)}</g>
  <g fill="currentColor" fontSize="12" textAnchor="middle">{numeric?xTicks.map(tick=><text key={tick} x={left+(tick-xTicks[0]!)/(xTicks.at(-1)!-xTicks[0]!)*plotWidth} y={height-bottom+20}>{label(tick)}</text>):categories.map((category,index)=>index%every?null:<text key={index} x={x(index)} y={height-bottom+20}>{short(category,Math.max(4,Math.floor(band*every/9)))}</text>)}</g>
  {out}
  <line x1={left} x2={width-right} y1={y(Math.max(min,Math.min(max,0)))} y2={y(Math.max(min,Math.min(max,0)))} stroke="currentColor" strokeOpacity=".6"/>
 </>;
}

/** The first series as shares; negative and missing values have no share. */
function Pie({chart,path}:{chart:ChartData;path:string}){
 const values=chart.categories.map((category,index)=>({category,value:Math.max(0,chart.series[0]?.values[index]??0)})).filter(item=>item.value>0),total=values.reduce((sum,item)=>sum+item.value,0);
 const radius=140,cx=170,cy=height/2,at=(share:number)=>{const angle=share*2*Math.PI-Math.PI/2;return (cx+radius*Math.cos(angle)).toFixed(2)+' '+(cy+radius*Math.sin(angle)).toFixed(2);};
 let from=0;
 const slices=values.map((item,index)=>{const start=from,share=item.value/total;from+=share;return {...item,index,share,d:share>.9999?null:`M${cx} ${cy}L${at(start)}A${radius} ${radius} 0 ${share>.5?1:0} 1 ${at(from)}Z`};});
 return <>
  {slices.map(slice=>{const shared={fill:colorOf(slice.index),...part('slice',path+'/'+slice.category,slice.category+': '+slice.value)};return slice.d?<path key={slice.index} d={slice.d} stroke="currentColor" strokeOpacity=".25" {...shared}/>:<circle key={slice.index} cx={cx} cy={cy} r={radius} {...shared}/>;})}
  <g fill="currentColor" fontSize="13">{slices.slice(0,14).map((slice,row)=><g key={slice.index}><rect x={350} y={cy-Math.min(14,slices.length)*11+row*22} width="11" height="11" rx="2" fill={colorOf(slice.index)}/><text x={368} y={cy-Math.min(14,slices.length)*11+row*22+10}>{short(slice.category,20)} · {(slice.share*100).toFixed(1)}%</text></g>)}</g>
 </>;
}
