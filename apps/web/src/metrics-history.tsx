import {useState,type PointerEvent} from 'react';
import {metricBytes} from './system-metrics-query.tsx';
import './metrics-history.css';

/*
 * The time chart of the long-range metric views (작업 관리자 > 기록 and 사용량 통계 > 기록, task-manager-prometheus.tsx): plain SVG with a
 * hover readout. Data comes from Prometheus; the SQLite history these charts used to read (GET /api/metrics/query) was retired in 0.1.28.
 */
export type Unit='percent'|'bytes'|'bytesPerSecond'|'count'|'perMinute'|'perHour'|'usd'|'seconds'|'watts'|'load'|'celsius';
export interface ChartDef {id:string;title:string;unit:Unit;fixedMax?:number;note?:string}
export interface Line {key:string;label:string;points:[number,number][]}

/** Series colours: CSS variables of metrics-history.css (light and dark values), in this order. */
export const palette=Array.from({length:8},(_,index)=>`var(--mh-series-${index+1})`);
const numberFormat=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1}),smallFormat=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:3});
export function formatValue(unit:Unit,value:number):string{
 switch(unit){
  case 'percent':return numberFormat.format(value)+'%';
  case 'bytes':return metricBytes(value);
  case 'bytesPerSecond':return metricBytes(value)+'/s';
  case 'usd':return '$'+(Math.abs(value)<1?smallFormat.format(value):numberFormat.format(value));
  case 'seconds':return value<1?Math.round(value*1000)+'ms':numberFormat.format(value)+'초';
  case 'watts':return numberFormat.format(value)+' W';
  case 'celsius':return numberFormat.format(value)+'°C';
  case 'perMinute':return numberFormat.format(value)+'/분';
  case 'perHour':return numberFormat.format(value)+'/시간';
  case 'load':return smallFormat.format(value);
  default:return numberFormat.format(value);
 }
}
const clock=(ms:number,rangeSeconds:number)=>{const date=new Date(ms);return rangeSeconds<=2*86400?date.toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false}):date.toLocaleDateString('ko-KR',{month:'numeric',day:'numeric'})+(rangeSeconds<=14*86400?' '+date.toLocaleTimeString('ko-KR',{hour:'2-digit',hour12:false})+'시':'');};
/** Splits a line where two points are further apart than 2.5 steps (recording gap), so the chart does not invent a connection. */
export function segments(points:[number,number][],stepMs:number):[number,number][][]{
 const out:[number,number][][]=[];let run:[number,number][]=[];
 for(const point of points){if(run.length&&point[0]-run.at(-1)![0]>stepMs*2.5){out.push(run);run=[];}run.push(point);}
 if(run.length)out.push(run);return out;
}
export function ChartPlot({def,lines,from,to,stepMs,rangeSeconds}:{def:Pick<ChartDef,'title'|'unit'|'fixedMax'>;lines:Line[];from:number;to:number;stepMs:number;rangeSeconds:number}){
 const [hover,setHover]=useState<number|null>(null);
 const width=600,height=150;
 const peak=Math.max(def.fixedMax??0,...lines.flatMap(line=>line.points.map(point=>point[1])));
 const top=def.fixedMax??(peak>0?peak*1.1:1);
 const x=(t:number)=>Math.max(0,Math.min(width,(t-from)/Math.max(1,to-from)*width));
 const y=(v:number)=>height-1-Math.max(0,Math.min(top,v))/top*(height-2);
 const nearest=(line:Line,t:number)=>line.points.reduce<[number,number]|null>((best,point)=>!best||Math.abs(point[0]-t)<Math.abs(best[0]-t)?point:best,null);
 const move=(event:PointerEvent<SVGSVGElement>)=>{const rect=event.currentTarget.getBoundingClientRect();if(rect.width>0)setHover(from+(event.clientX-rect.left)/rect.width*(to-from));};
 const readout=hover===null?null:lines.map(line=>{const point=nearest(line,hover);return point&&Math.abs(point[0]-hover)<=stepMs*2?{line,value:point[1],at:point[0]}:null;}).filter(item=>item!==null);
 const summary=def.title+': '+(lines.length?lines.map(line=>{const last=line.points.at(-1)![1];return line.label+' 최근 '+formatValue(def.unit,last);}).join(', '):'기록 없음');
 return <div className="mh-plot">
  <div className="mh-plot-body">
   <span className="mh-scale mh-scale-top" aria-hidden="true">{formatValue(def.unit,top)}</span>
   <svg viewBox={'0 0 '+width+' '+height} preserveAspectRatio="none" role="img" aria-label={summary} onPointerMove={move} onPointerLeave={()=>setHover(null)}>
    {[0.25,0.5,0.75].map(f=><line key={f} className="mh-grid" x1={0} x2={width} y1={height*f} y2={height*f}/>)}
    {lines.map((line,index)=><g key={line.key} style={{color:palette[index%palette.length]}}>{segments(line.points,stepMs).map((run,i)=>run.length===1
     ?<circle key={i} className="mh-dot" cx={x(run[0]![0])} cy={y(run[0]![1])} r={1.6}/>
     :<path key={i} className="mh-line" d={run.map((p,j)=>(j?'L':'M')+x(p[0]).toFixed(1)+' '+y(p[1]).toFixed(1)).join('')}/>)}</g>)}
    {hover!==null&&<line className="mh-cursor" x1={x(hover)} x2={x(hover)} y1={0} y2={height}/>}
   </svg>
  </div>
  <div className="mh-axis" aria-hidden="true"><span>{clock(from,rangeSeconds)}</span><span>{clock(to,rangeSeconds)}</span></div>
  <ul className="mh-legend">
   {lines.map((line,index)=>{const hit=readout?.find(item=>item.line===line);const last=line.points.at(-1)![1];
    return <li key={line.key}><i style={{background:palette[index%palette.length]}}/><span className="mh-legend-name" title={line.label}>{line.label}</span><b>{hit?formatValue(def.unit,hit.value):formatValue(def.unit,last)}</b></li>;})}
  </ul>
  {readout&&hover!==null&&<p className="mh-hover" aria-hidden="true">{new Date(hover).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}</p>}
 </div>;
}

