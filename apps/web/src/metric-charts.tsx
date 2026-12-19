import {useId} from 'react';
import {historyWindowMs,seriesPeak,seriesRuns,stackedRuns,type StackedPoint,type MetricPoint,type SeriesKey} from './metric-history.ts';
import {metricBytes,metricPercent} from './system-metrics-query.tsx';
import {acceleratorWatts} from './accelerator-state.ts';
import './metric-charts.css';

const width=240;
const windowLabel=Math.round(historyWindowMs/60_000)+'분';
type Run={at:number;value:number}[];
/** x on the server sample clock: the newest sample sits at the right edge. */
function xAt(at:number,latest:number){return Math.max(0,Math.min(width,width-(latest-at)/historyWindowMs*width));}
function linePath(run:Run,latest:number,y:(value:number)=>number){return run.map((p,i)=>(i?'L':'M')+xAt(p.at,latest).toFixed(1)+' '+y(p.value).toFixed(1)).join('');}
function areaPath(run:Run,latest:number,y:(value:number)=>number,base:number){
 if(run.length===1){const x=xAt(run[0]!.at,latest);return 'M'+(x-1).toFixed(1)+' '+base+'L'+(x-1).toFixed(1)+' '+y(run[0]!.value).toFixed(1)+'L'+(x+1).toFixed(1)+' '+y(run[0]!.value).toFixed(1)+'L'+(x+1).toFixed(1)+' '+base+'Z';}
 return linePath(run,latest,y)+'L'+xAt(run.at(-1)!.at,latest).toFixed(1)+' '+base+'L'+xAt(run[0]!.at,latest).toFixed(1)+' '+base+'Z';
}
function latestAt(history:readonly MetricPoint[]){return history.at(-1)?.at??0;}

/** 0–100% history, fixed scale so graphs are comparable. */
export function PercentGraph({history,series,label,height=34,gapMs}:{history:readonly MetricPoint[];series:SeriesKey;label:string;height?:number;gapMs?:number}){
 const runs=seriesRuns(history,series,gapMs),latest=latestAt(history),peak=seriesPeak(history,series);
 const y=(value:number)=>height-1-value/100*(height-2);
 const summary=runs.length?label+' 최근 '+windowLabel+' 기록, 최고 '+metricPercent(peak??0):label+' 기록 없음';
 return <svg className="metric-graph" data-series={series} viewBox={'0 0 '+width+' '+height} preserveAspectRatio="none" role="img" aria-label={summary} style={{height}}>
  <line className="metric-graph-grid" x1={0} x2={width} y1={y(50)} y2={y(50)}/>
  {runs.map((run,i)=><g key={i}><path className="metric-graph-area" d={areaPath(run,latest,y,height)}/><path className="metric-graph-line" d={linePath(run,latest,y)}/></g>)}
 </svg>;
}

/** Accelerator power history on an auto scale (window peak, at least `floor` W) with the scale shown in the corner. */
export function WattsGraph({history,series='npuWatts',label,height=34,floor=1,gapMs}:{history:readonly MetricPoint[];series?:SeriesKey;label:string;height?:number;floor?:number;gapMs?:number}){
 const runs=seriesRuns(history,series,gapMs),latest=latestAt(history),peak=seriesPeak(history,series),scale=Math.max(peak??0,floor);
 const y=(value:number)=>height-1-value/scale*(height-2);
 const summary=runs.length?label+' 최근 '+windowLabel+' 기록, 최고 '+acceleratorWatts(peak??0):label+' 기록 없음';
 return <div className="metric-network-graph">
  <svg className="metric-graph" data-series={series} viewBox={'0 0 '+width+' '+height} preserveAspectRatio="none" role="img" aria-label={summary} style={{height}}>
   <line className="metric-graph-grid" x1={0} x2={width} y1={y(scale/2)} y2={y(scale/2)}/>
   {runs.map((run,i)=><g key={i}><path className="metric-graph-area" d={areaPath(run,latest,y,height)}/><path className="metric-graph-line" d={linePath(run,latest,y)}/></g>)}
  </svg>
  <span className="metric-graph-scale" aria-hidden="true">{acceleratorWatts(scale)}</span>
 </div>;
}

const stackParts={cpu:[{id:'user',label:'유저'},{id:'system',label:'시스템'}],memory:[{id:'anonymous',label:'앱·익명'},{id:'wired',label:'Wired'},{id:'compressed',label:'압축'},{id:'cached',label:'캐시'},{id:'free',label:'여유'},{id:'other',label:'기타'}]} as const;
function bandPath(run:readonly StackedPoint[],index:number,latest:number,height:number){
 const top:{x:number;y:number}[]=[],bottom:{x:number;y:number}[]=[];
 for(const point of run){let base=0;for(let i=0;i<index;i++)base+=point.values[i]!;const x=xAt(point.at,latest);top.push({x,y:height-(base+point.values[index]!)/100*height});bottom.push({x,y:height-base/100*height});}
 if(run.length===1){top.unshift({...top[0]!,x:Math.max(0,top[0]!.x-1)});bottom.unshift({...bottom[0]!,x:Math.max(0,bottom[0]!.x-1)});}
 return top.map((p,i)=>(i?'L':'M')+p.x.toFixed(2)+' '+p.y.toFixed(2)).join('')+bottom.reverse().map(p=>'L'+p.x.toFixed(2)+' '+p.y.toFixed(2)).join('')+'Z';
}
/** Disjoint areas share a 0–100% axis; never stack the aggregate over its components. */
export function StackedPercentGraph({history,kind,height=34,gapMs}:{history:readonly MetricPoint[];kind:'cpu'|'memory';height?:number;gapMs?:number}){
 const runs=stackedRuns(history,kind,gapMs),parts=stackParts[kind],latest=latestAt(history),last=runs.at(-1)?.at(-1);
 const label=(kind==='cpu'?'CPU':'메모리')+' 최근 '+windowLabel+' 구성 기록 · '+(last?parts.map((part,i)=>part.label+' '+metricPercent(last.values[i]!)).join(', '):'측정 대기');
 return <svg className="metric-graph metric-stacked-graph" data-stack={kind} viewBox={'0 0 '+width+' '+height} preserveAspectRatio="none" role="img" aria-label={label} style={{height}}>
  {runs.map((run,i)=><g key={i}>{parts.map((part,index)=><path key={part.id} className={'metric-stack-band metric-stack-'+part.id} data-stack-part={part.id} d={bandPath(run,index,latest,height)}><title>{part.label}</title></path>)}</g>)}
 </svg>;
}
export function CpuReadout({user,system}:{user:number|null|undefined;system:number|null|undefined}){
 return <span className="metric-readout metric-cpu-readout"><span data-cpu-part="user">유저 {user==null?'—':metricPercent(user)}</span><span data-cpu-part="system">시스템 {system==null?'—':metricPercent(system)}</span></span>;
}

/** Download above the centre line, upload mirrored below, like btop; shared auto scale from the window peak. */
export function NetworkGraph({history,height=52,gapMs}:{history:readonly MetricPoint[];height?:number;gapMs?:number}){
 const clip=useId();
 const rx=seriesRuns(history,'rx',gapMs),tx=seriesRuns(history,'tx',gapMs),latest=latestAt(history);
 const rxPeak=seriesPeak(history,'rx'),txPeak=seriesPeak(history,'tx'),scale=Math.max(rxPeak??0,txPeak??0,1024);
 const mid=height/2,half=mid-1;
 const up=(value:number)=>mid-value/scale*half,down=(value:number)=>mid+value/scale*half;
 const summary=rx.length||tx.length?'네트워크 최근 '+windowLabel+' 기록, 수신 최고 '+metricBytes(rxPeak??0)+'/s, 송신 최고 '+metricBytes(txPeak??0)+'/s':'네트워크 기록 없음';
 return <div className="metric-network-graph">
  <svg className="metric-graph" viewBox={'0 0 '+width+' '+height} preserveAspectRatio="none" role="img" aria-label={summary} style={{height}}>
   <clipPath id={clip}><rect width={width} height={height}/></clipPath>
   <g clipPath={'url(#'+clip+')'}>
    {rx.map((run,i)=><g key={'rx'+i} data-series="rx"><path className="metric-graph-area" d={areaPath(run,latest,up,mid)}/><path className="metric-graph-line" d={linePath(run,latest,up)}/></g>)}
    {tx.map((run,i)=><g key={'tx'+i} data-series="tx"><path className="metric-graph-area" d={areaPath(run,latest,down,mid)}/><path className="metric-graph-line" d={linePath(run,latest,down)}/></g>)}
    <line className="metric-graph-axis" x1={0} x2={width} y1={mid} y2={mid}/>
   </g>
  </svg>
  <span className="metric-graph-scale" aria-hidden="true">{metricBytes(scale)}/s</span>
 </div>;
}

/** Circular usage ring; `percent` undefined renders an empty track (no fake value). */
export function UsageRing({percent,label,size=52}:{percent:number|undefined;label:string;size?:number}){
 const stroke=6,radius=(size-stroke)/2,circumference=2*Math.PI*radius,clamped=percent===undefined?0:Math.max(0,Math.min(100,percent));
 return <svg className="metric-ring" data-level={percent===undefined?'unknown':clamped>=90?'critical':clamped>=75?'high':'normal'} width={size} height={size} viewBox={'0 0 '+size+' '+size} role="img" aria-label={percent===undefined?label+' 측정 불가':label+' '+metricPercent(clamped)}>
  <circle className="metric-ring-track" cx={size/2} cy={size/2} r={radius} strokeWidth={stroke}/>
  {percent!==undefined&&<circle className="metric-ring-value" cx={size/2} cy={size/2} r={radius} strokeWidth={stroke} strokeDasharray={circumference} strokeDashoffset={circumference*(1-clamped/100)} transform={'rotate(-90 '+size/2+' '+size/2+')'}/>}
  <text x="50%" y="50%" dominantBaseline="central" textAnchor="middle">{percent===undefined?'—':Math.round(clamped)+'%'}</text>
 </svg>;
}
