import {useEffect,useId,useState,type FormEvent,type KeyboardEvent} from 'react';
import {useSearchParams} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ActivityStatus,ActivitySummary,activityLimits,type ActivityAmount} from '@agent-os/contracts/personal-activity';
import {api} from './api.ts';
import {Shell} from './shell.tsx';
import {ActivitySettingsPanel} from './activity-settings.tsx';
import {appColor,clock,countdown,dateLabel,duration,localDate,percent,shiftDate} from './activity-model.ts';
import './activity.css';

/*
 * 활동: the owner's own activity on this Mac, recorded locally only after the owner switched it on item by item (설정 tab).
 *  - 오늘: a day's timeline (apps, idle), time per app, per hour, top domains, window titles, focus blocks.
 *  - 이번 주: per-day bars and the week's totals.
 *  - 집중: a focus timer and the recent sessions.
 *  - 설정: what is collected, exclusions, retention, agent access, export and delete (activity-settings.tsx).
 * Server: apps/control/src/activity-routes.ts (owner only).
 */
type Tab='day'|'week'|'focus'|'settings';
const tabs:{key:Tab;label:string}[]=[{key:'day',label:'오늘'},{key:'week',label:'이번 주'},{key:'focus',label:'집중'},{key:'settings',label:'설정'}];
const tabOf=(value:string|null):Tab=>value==='week'||value==='focus'||value==='settings'?value:'day';
export const activityStatusKey=['activity','status'] as const;
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

export function ActivityPage(){
 const [params,setParams]=useSearchParams(),base=useId(),tab=tabOf(params.get('tab'));
 const status=useQuery({queryKey:activityStatusKey,queryFn:async()=>ActivityStatus.parse(await api('/api/activity/status')),refetchInterval:15_000});
 const change=(next:Tab)=>setParams(current=>{const query=new URLSearchParams(current);if(next==='day')query.delete('tab');else query.set('tab',next);query.delete('date');return query;},{replace:true});
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  const index=tabs.findIndex(item=>item.key===tab),step=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;
  if(!step)return;
  event.preventDefault();const next=tabs[(index+step+tabs.length)%tabs.length]!;change(next.key);document.getElementById(base+next.key)?.focus();
 };
 const data=status.data,on=data?.settings.enabled&&(data.settings.collect.apps||data.settings.collect.idle);
 return <Shell title="활동"><div className="activity">
  <p className="activity-intro">이 Mac에서 내가 어떤 앱에 시간을 썼는지, 얼마나 집중했는지 봅니다. 기록은 이 Mac에만 저장되고, 켠 항목만 수집합니다. 키 입력·화면 내용·클립보드는 수집하지 않습니다.</p>
  {status.error?<p role="alert" className="error">{status.error.message}</p>:data&&!data.collector.supported?<p className="activity-banner" role="status">이 컴퓨터({data.collector.platform})에는 아직 활동 수집기가 없습니다. 지금은 macOS만 지원합니다.</p>
   :data&&!on&&tab!=='settings'?<p className="activity-banner" role="status">활동 기록이 꺼져 있습니다. <button type="button" className="secondary" onClick={()=>change('settings')}>설정에서 켜기</button></p>:null}
  <div className="tabs activity-tabs" role="tablist" aria-label="활동 보기" onKeyDown={keys}>
   {tabs.map(item=><button key={item.key} id={base+item.key} type="button" role="tab" aria-selected={tab===item.key} aria-controls={base+'panel'} tabIndex={tab===item.key?0:-1} onClick={()=>change(item.key)}>{item.label}</button>)}
  </div>
  <div role="tabpanel" id={base+'panel'} aria-labelledby={base+tab} className="activity-panel">
   {tab==='settings'?data?<ActivitySettingsPanel status={data}/>:<p role="status">불러오는 중…</p>
    :tab==='focus'?<FocusPanel status={data}/>
    :<SummaryPanel range={tab==='week'?'week':'day'}/>}
  </div>
 </div></Shell>;
}

function useDate():[string,(next:string|null)=>void]{
 const [params,setParams]=useSearchParams();
 const date=/^\d{4}-\d{2}-\d{2}$/.test(params.get('date')??'')?params.get('date')!:localDate(Date.now());
 return [date,next=>setParams(current=>{const query=new URLSearchParams(current);if(next)query.set('date',next);else query.delete('date');return query;},{replace:true})];
}

function SummaryPanel({range}:{range:'day'|'week'}){
 const [date,setDate]=useDate(),today=localDate(Date.now());
 const summary=useQuery({queryKey:['activity','summary',range,date],queryFn:async()=>ActivitySummary.parse(await api('/api/activity/summary?range='+range+'&date='+date)),refetchInterval:30_000});
 const step=range==='week'?7:1;
 const data=summary.data;
 const title=range==='week'&&data?dateLabel(localDate(data.from))+' ~ '+dateLabel(localDate(data.to-1)):dateLabel(date);
 return <div className="activity-summary">
  <div className="activity-nav" role="group" aria-label={range==='week'?'주 이동':'날짜 이동'}>
   <button type="button" className="secondary" onClick={()=>setDate(shiftDate(date,-step))} aria-label={range==='week'?'이전 주':'이전 날'}>◀</button>
   <strong className="activity-nav-title" aria-live="polite">{title}</strong>
   <button type="button" className="secondary" onClick={()=>setDate(shiftDate(date,step))} disabled={range==='day'?shiftDate(date,1)>today:data?data.to>Date.now():true} aria-label={range==='week'?'다음 주':'다음 날'}>▶</button>
   {date!==today&&<button type="button" className="secondary" onClick={()=>setDate(null)}>{range==='week'?'이번 주':'오늘'}</button>}
  </div>
  {summary.isPending?<p role="status">불러오는 중…</p>:summary.error?<p role="alert" className="error">{summary.error.message}</p>:data&&<>
   <dl className="activity-stats">
    <div><dt>사용 시간</dt><dd>{duration(data.activeMs)}</dd></div>
    <div><dt>집중 시간</dt><dd>{duration(data.focus.totalMs)}</dd><small>{data.focus.blocks.length?data.focus.blocks.length+'회 · 최장 '+duration(data.focus.longestMs):'유휴 없이 이어진 긴 사용 없음'}</small></div>
    <div><dt>유휴</dt><dd>{duration(data.idleMs)}</dd></div>
    <div><dt>앱 수</dt><dd>{data.apps.length}개</dd></div>
   </dl>
   {data.activeMs===0&&data.idleMs===0?<p className="muted">이 기간에 기록된 활동이 없습니다.</p>:<>
    {range==='day'?<DayTimeline summary={data}/>:<WeekBars summary={data}/>}
    <div className="activity-columns">
     <section aria-labelledby="activity-apps"><h2 id="activity-apps">앱별 사용 시간</h2><AmountBars items={data.apps} total={data.activeMs} empty="앱 사용 시간을 수집하지 않았습니다." color/></section>
     <section aria-labelledby="activity-domains"><h2 id="activity-domains">상위 도메인</h2><AmountBars items={data.domains} total={data.activeMs} empty="브라우저 탭 도메인을 수집하지 않았거나 기록이 없습니다."/></section>
    </div>
    {range==='day'&&data.titles.length>0&&<details className="activity-titles"><summary>창 제목별 시간 ({data.titles.length})</summary><ul>{data.titles.map(item=><li key={item.key}><span className="activity-title-app">{item.app}</span> <span className="activity-title-text">{item.label}</span> <span className="activity-amount">{duration(item.ms)}</span></li>)}</ul></details>}
    {data.focus.blocks.length>0&&<section aria-labelledby="activity-focus-blocks"><h2 id="activity-focus-blocks">집중 구간</h2><ul className="activity-blocks">{data.focus.blocks.map(block=><li key={block.start}>{range==='week'&&<span className="muted">{dateLabel(localDate(block.start))} </span>}{clock(block.start)} ~ {clock(block.end)} <span className="activity-amount">{duration(block.end-block.start)}</span></li>)}</ul></section>}
   </>}
  </>}
 </div>;
}

function DayTimeline({summary}:{summary:ActivitySummary}){
 const span=summary.to-summary.from,maxHour=Math.max(...summary.hours,1);
 const left=(at:number)=>((at-summary.from)/span*100);
 return <section aria-labelledby="activity-timeline"><h2 id="activity-timeline">타임라인</h2>
  <div className="activity-timeline" role="img" aria-label={'하루 타임라인: 사용 '+duration(summary.activeMs)+', 유휴 '+duration(summary.idleMs)}>
   {summary.timeline.map((item,index)=><span key={index} className={'activity-seg'+(item.idle?' is-idle':'')} style={{left:left(item.start)+'%',width:Math.max(left(item.end)-left(item.start),.08)+'%',...item.idle?{}:{background:appColor(item.bundleId??item.app??'')}}} title={clock(item.start)+'–'+clock(item.end)+' '+(item.idle?'유휴':(item.app??'사용')+(item.domain?' · '+item.domain:'')+(item.title?' · '+item.title:''))}/>)}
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
const presets=[25,50,90];
function FocusPanel({status}:{status:ActivityStatus|undefined}){
 const cache=useQueryClient(),id=useId();
 const [minutes,setMinutes]=useState(25),[label,setLabel]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [now,setNow]=useState(Date.now());
 const current=status?.focus.current??null;
 useEffect(()=>{if(!current)return;const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[current]);
 const left=current?current.endsAt-now:0;
 useEffect(()=>{if(current&&left<=0){setNotice('집중 시간이 끝났습니다: '+(current.label||current.plannedMinutes+'분'));void cache.invalidateQueries({queryKey:activityStatusKey});}},[current,left,cache]);
 const act=async(work:()=>Promise<unknown>,done:string)=>{setBusy(true);setError('');setNotice('');try{await work();setNotice(done);await cache.invalidateQueries({queryKey:['activity']});}catch(reason){setError(message(reason));}finally{setBusy(false);}};
 const start=(event:FormEvent)=>{event.preventDefault();void act(()=>api('/api/activity/focus',{minutes,...label.trim()?{label:label.trim()}:{}}),minutes+'분 집중을 시작했습니다.');};
 return <div className="activity-focus">
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status" className="activity-notice">{notice}</p>}
  {current&&left>0?<section className="activity-timer" aria-labelledby={id+'-running'}>
   <h2 id={id+'-running'}>집중 중{current.label?': '+current.label:''}</h2>
   <p className="activity-countdown" role="timer" aria-live="off">{countdown(left)}</p>
   <div className="activity-timer-progress" aria-hidden="true"><span style={{width:percent(now-current.startedAt,current.endsAt-current.startedAt)+'%'}}/></div>
   <p className="muted">{clock(current.startedAt)}에 시작 · {clock(current.endsAt)}에 끝남 ({current.plannedMinutes}분)</p>
   <div className="cell-actions"><button type="button" className="danger" disabled={busy} onClick={()=>void act(()=>api('/api/activity/focus',undefined,'DELETE'),'집중을 멈췄습니다.')}>멈추기</button></div>
  </section>:<form className="activity-timer-form" onSubmit={start} aria-labelledby={id+'-start'}>
   <h2 id={id+'-start'}>집중 모드</h2>
   <p className="muted">정한 시간 동안 한 가지 일에 집중합니다. 끝나면 이 창에 알려 주고 기록에 남깁니다. 활동 기록이 켜져 있으면 집중한 동안의 앱 사용도 오늘 보기에서 볼 수 있습니다.</p>
   <div className="activity-presets" role="group" aria-label="집중 시간">{presets.map(value=><button key={value} type="button" className={minutes===value?'':'secondary'} aria-pressed={minutes===value} onClick={()=>setMinutes(value)}>{value}분</button>)}</div>
   <label>직접 입력 (분)<input type="number" min={activityLimits.minTimerMinutes} max={activityLimits.maxTimerMinutes} value={minutes} onChange={event=>setMinutes(Number(event.target.value))}/></label>
   <label>무엇에 집중하나요? <small>(선택)</small><input value={label} maxLength={80} onChange={event=>setLabel(event.target.value)} placeholder="예: 보고서 초안"/></label>
   <div className="cell-actions"><button type="submit" disabled={busy||!(minutes>=activityLimits.minTimerMinutes&&minutes<=activityLimits.maxTimerMinutes)}>{busy?'시작 중…':'집중 시작'}</button></div>
  </form>}
  <section aria-labelledby={id+'-recent'}><h2 id={id+'-recent'}>최근 집중</h2>
   {status?.focus.recent.length?<ul className="activity-blocks">{status.focus.recent.map(item=><li key={item.startedAt}>
    <span>{dateLabel(localDate(item.startedAt))} {clock(item.startedAt)}</span> {item.label&&<strong>{item.label}</strong>} <span className="activity-amount">{duration((item.endedAt??item.endsAt)-item.startedAt)} / {item.plannedMinutes}분</span> <span className={'badge '+(item.completed?'activity-done':'activity-stopped')}>{item.completed?'완료':'중단'}</span>
   </li>)}</ul>:<p className="muted">아직 집중 기록이 없습니다.</p>}
  </section>
 </div>;
}
