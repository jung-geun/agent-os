import {useRef,useState,type CSSProperties} from 'react';
import {memoryComposition,type HostMemory} from './memory-usage-state.ts';
import {metricBytes} from './system-metrics-query.tsx';
import './memory-usage-bar.css';

const percent=(bytes:number,total:number)=>{const value=bytes/total*100;return (value>0&&value<0.1?'<0.1':value.toFixed(1))+'%';};

export function MemoryUsageBar({memory,compact=false}:{memory:HostMemory|undefined;compact?:boolean}){
 const segments=memoryComposition(memory),b=memory?.breakdown;
 const [hovered,setHovered]=useState<string|null>(null),[bubble,setBubble]=useState({x:0,arrow:0});
 const track=useRef<HTMLDivElement>(null);
 if(!memory||!segments||!b)return <span className="memory-usage-unavailable">{memory?'메모리 분해 측정 불가':'측정 대기'}</span>;
 const total=memory.totalBytes;
 const description=segments.map(part=>part.label+' '+metricBytes(part.bytes)).join(', ');
 // Like macOS Storage: hovering a segment (or its legend row) shows a bubble above its centre.
 const show=(id:string)=>{
  const width=track.current?.clientWidth??0;let start=0;
  for(const part of segments){const size=part.bytes/total*width;if(part.id===id){const centre=start+size/2,x=Math.min(Math.max(centre,56),Math.max(56,width-56));setBubble({x,arrow:Math.max(-40,Math.min(40,centre-x))});break;}start+=size;}
  setHovered(id);
 };
 const active=segments.find(part=>part.id===hovered);
 return <div className={'memory-usage'+(compact?' memory-usage--compact':'')}>
  <div className="memory-usage-summary"><strong>{metricBytes(b.usedBytes)} / {metricBytes(memory.totalBytes)}</strong><span>가용 추정 {metricBytes(b.availableBytes)}</span></div>
  <div className="memory-usage-bar" onPointerLeave={()=>setHovered(null)}>
   <div ref={track} className="memory-usage-track" data-hovering={active?'':undefined} role="img" aria-label={'전체 '+metricBytes(total)+'. '+description+'. 사용 중은 앱·익명, Wired, 압축의 합이며 가용 추정은 캐시와 여유의 합입니다.'}>
    {segments.map(part=><span key={part.id} className={'memory-usage-segment memory-part-'+part.id} data-memory-part={part.id} data-memory-group={part.group} data-bytes={part.bytes} data-active={part.id===hovered||undefined} onPointerEnter={()=>show(part.id)} style={{width:part.bytes/total*100+'%'}}/>)}
   </div>
   {active&&<div className="memory-usage-bubble" data-memory-bubble={active.id} aria-hidden="true" style={{'--bubble-x':bubble.x+'px','--bubble-arrow':bubble.arrow+'px'} as CSSProperties}><span>{active.label}</span><strong>{metricBytes(active.bytes)}</strong><small>{percent(active.bytes,total)}</small></div>}
  </div>
  <ul className="memory-usage-legend" aria-label="메모리 색상 구분">
   {segments.map(part=><li key={part.id} data-active={part.id===hovered||undefined} onPointerEnter={()=>show(part.id)} onPointerLeave={()=>setHovered(null)}><i aria-hidden="true" className={'memory-usage-swatch memory-part-'+part.id}/><span>{part.label}</span><span className="memory-usage-legend-value">{metricBytes(part.bytes)}</span></li>)}
  </ul>
  {!compact&&<p className="memory-usage-note">사용 중 = 앱·익명 + Wired + 압축 · 가용 추정 = 캐시 + 여유. 기타는 전체 물리 메모리에서 이 분류를 뺀 영역입니다. 가용 추정을 별도 구간으로 더하지 않으며 즉시 확보를 보장하지 않습니다.</p>}
 </div>;
}
