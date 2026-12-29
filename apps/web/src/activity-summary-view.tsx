import {activityLimits,type ActivitySummary,type ActivityAmount} from '@agent-os/contracts/personal-activity';
import {appColor,clock,dateLabel,duration,localDate,percent} from './activity-model.ts';

export function ActivitySummaryView({data,range,timeLabel=clock}:{data:ActivitySummary;range:'day'|'week';timeLabel?:(at:number)=>string}){
 return <>
   <dl className="activity-stats">
    <div><dt>사용 시간</dt><dd>{duration(data.activeMs)}</dd></div>
    <div><dt>집중 시간</dt><dd>{duration(data.focus.totalMs)}</dd><small>{data.focus.blocks.length?data.focus.blocks.length+'회 · 최장 '+duration(data.focus.longestMs):'유휴 없이 이어진 긴 사용 없음'}</small></div>
    <div><dt>유휴</dt><dd>{duration(data.idleMs)}</dd></div>
    <div><dt>앱 수</dt><dd>{data.apps.length}개</dd></div>
   </dl>
   {data.activeMs===0&&data.idleMs===0?<p className="muted">이 기간에 기록된 활동이 없습니다.</p>:<>
    {range==='day'?<DayTimeline summary={data} timeLabel={timeLabel}/>:<WeekBars summary={data}/>}
    <div className="activity-columns">
     <section aria-labelledby="activity-apps"><h2 id="activity-apps">앱별 사용 시간</h2><AmountBars items={data.apps} total={data.activeMs} empty="앱 사용 시간을 수집하지 않았습니다." color/></section>
     <section aria-labelledby="activity-domains"><h2 id="activity-domains">상위 도메인</h2><AmountBars items={data.domains} total={data.activeMs} empty="브라우저 탭 도메인을 수집하지 않았거나 기록이 없습니다."/></section>
    </div>
    {range==='day'&&data.titles.length>0&&<details className="activity-titles"><summary>창 제목별 시간 ({data.titles.length})</summary><ul>{data.titles.map(item=><li key={item.key}><span className="activity-title-app">{item.app}</span> <span className="activity-title-text">{item.label}</span> <span className="activity-amount">{duration(item.ms)}</span></li>)}</ul></details>}
    {data.focus.blocks.length>0&&<section aria-labelledby="activity-focus-blocks"><h2 id="activity-focus-blocks">집중 구간</h2><ul className="activity-blocks">{data.focus.blocks.map(block=><li key={block.start}>{range==='week'&&<span className="muted">{dateLabel(localDate(block.start))} </span>}{timeLabel(block.start)} ~ {timeLabel(block.end)} <span className="activity-amount">{duration(block.end-block.start)}</span></li>)}</ul></section>}
   </>}
  </>;
}

function DayTimeline({summary,timeLabel}:{summary:ActivitySummary;timeLabel:(at:number)=>string}){
 const span=summary.to-summary.from,maxHour=Math.max(...summary.hours,1);
 const left=(at:number)=>((at-summary.from)/span*100);
 return <section aria-labelledby="activity-timeline"><h2 id="activity-timeline">타임라인</h2>
  <div className="activity-timeline" role="img" aria-label={'하루 타임라인: 사용 '+duration(summary.activeMs)+', 유휴 '+duration(summary.idleMs)}>
   {summary.timeline.map((item,index)=><span key={index} className={'activity-seg'+(item.idle?' is-idle':'')} style={{left:left(item.start)+'%',width:Math.max(left(item.end)-left(item.start),.08)+'%',...item.idle?{}:{background:appColor(item.bundleId??item.app??'')}}} title={timeLabel(item.start)+'–'+timeLabel(item.end)+' '+(item.idle?'유휴':(item.app??'사용')+(item.domain?' · '+item.domain:'')+(item.title?' · '+item.title:''))}/>)}
  </div>
  <div className="activity-ruler" aria-hidden="true">{[0,6,12,18,24].map(hour=><span key={hour} style={{left:hour/24*100+'%'}}>{hour}시</span>)}</div>
  {summary.timelineTruncated&&<p className="muted">구간이 많아 앞쪽 {activityLimits.maxTimeline.toLocaleString('ko-KR')}개만 표시합니다.</p>}
  <h3 className="activity-subhead">시간대별 사용</h3>
  <div className="activity-hours" role="list" aria-label="시간대별 사용 시간">
   {summary.hours.map((ms,hour)=><div key={hour} role="listitem" className="activity-hour" aria-label={hour+'시 '+duration(ms)} title={hour+'시 '+duration(ms)}><span style={{height:ms/maxHour*100+'%'}}/></div>)}
  </div>
  <div className="activity-hour-labels" aria-hidden="true"><span>0</span><span>6</span><span>12</span><span>18</span><span>23</span></div>
 </section>;
}

function WeekBars({summary}:{summary:ActivitySummary}){
 const max=Math.max(...summary.days.map(day=>day.activeMs),1);
 return <section aria-labelledby="activity-week"><h2 id="activity-week">일별 사용</h2>
  <ul className="activity-week">{summary.days.map(day=>{
   const other=day.activeMs-day.apps.reduce((total,item)=>total+item.ms,0);
   return <li key={day.date}>
    <span className="activity-week-day">{dateLabel(day.date)}</span>
    <span className="activity-week-bar" style={{width:day.activeMs/max*100+'%'}} role="img" aria-label={dateLabel(day.date)+' 사용 '+duration(day.activeMs)}>
     {day.apps.map(item=><span key={item.key} style={{flexGrow:item.ms,background:appColor(item.key)}} title={item.label+' '+duration(item.ms)}/>)}
     {other>0&&<span style={{flexGrow:other}} className="is-other" title={'기타 '+duration(other)}/>}
    </span>
    <span className="activity-amount">{duration(day.activeMs)}{day.focusMs>0&&<small> · 집중 {duration(day.focusMs)}</small>}</span>
   </li>;
  })}</ul>
 </section>;
}

function AmountBars({items,total,empty,color}:{items:ActivityAmount[];total:number;empty:string;color?:boolean}){
 if(!items.length)return <p className="muted">{empty}</p>;
 const max=items[0]!.ms;
 return <ul className="activity-bars">{items.slice(0,15).map(item=><li key={item.key}>
  <span className="activity-bar-label">{color&&<i style={{background:appColor(item.key)}} aria-hidden="true"/>}{item.label}</span>
  <span className="activity-bar-track" aria-hidden="true"><span style={{width:item.ms/max*100+'%',...color?{background:appColor(item.key)}:{}}}/></span>
  <span className="activity-amount">{duration(item.ms)} <small>{percent(item.ms,total)}%</small></span>
 </li>)}</ul>;
}

// ---- 집중 ---------------------------------------------------------------------------------------------------------------------
