import {useEffect,useId,useState,type FormEvent} from 'react';
import {useSearchParams} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ActivityStatus,ActivitySummary,activityLimits} from '@agent-os/contracts/personal-activity';
import {api} from './api.ts';
import {MacSourceList,MacWindow} from './mac-app/index.ts';
import {ActivitySettingsPanel} from './activity-settings.tsx';
import {clock,countdown,dateLabel,duration,localDate,percent,shiftDate} from './activity-model.ts';
import {ActivitySummaryView} from './activity-summary-view.tsx';
import './activity.css';
import {errorText} from './format.ts';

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

export function ActivityPage(){
 const [params,setParams]=useSearchParams(),base=useId(),tab=tabOf(params.get('tab'));
 const status=useQuery({queryKey:activityStatusKey,queryFn:async()=>ActivityStatus.parse(await api('/api/activity/status')),refetchInterval:15_000});
 const change=(next:Tab)=>setParams(current=>{const query=new URLSearchParams(current);if(next==='day')query.delete('tab');else query.set('tab',next);query.delete('date');return query;},{replace:true});
 const data=status.data,on=data?.settings.enabled&&(data.settings.collect.apps||data.settings.collect.idle);
 const sidebar=<MacSourceList label="활동 보기" selected={tab} onSelect={value=>change(value as Tab)} tabs={{id:key=>base+key,panel:()=>base+'panel'}}
  groups={[{id:'tabs',items:tabs.map(item=>({id:item.key,label:item.label}))}]}/>;
 return <MacWindow title="활동" subtitle={tabs.find(item=>item.key===tab)?.label} sidebar={sidebar} sidebarLabel="활동 사이드바"><div className="activity">
  <p className="activity-intro">이 Mac에서 내가 어떤 앱에 시간을 썼는지, 얼마나 집중했는지 봅니다. 기록은 이 Mac에만 저장되고, 켠 항목만 수집합니다. 키 입력·화면 내용·클립보드는 수집하지 않습니다.</p>
  {status.error?<p role="alert" className="error">{status.error.message}</p>:data&&!data.collector.supported?<p className="activity-banner" role="status">이 컴퓨터({data.collector.platform})에는 아직 활동 수집기가 없습니다. 지금은 macOS만 지원합니다.</p>
   :data&&!on&&tab!=='settings'?<p className="activity-banner" role="status">활동 기록이 꺼져 있습니다. <button type="button" className="secondary" onClick={()=>change('settings')}>설정에서 켜기</button></p>:null}
  <div role="tabpanel" id={base+'panel'} aria-labelledby={base+tab} className="activity-panel">
   {tab==='settings'?data?<ActivitySettingsPanel status={data}/>:<p role="status">불러오는 중…</p>
    :tab==='focus'?<FocusPanel status={data}/>
    :<SummaryPanel range={tab==='week'?'week':'day'}/>}
  </div>
 </div></MacWindow>;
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
  {summary.isPending?<p role="status">불러오는 중…</p>:summary.error?<p role="alert" className="error">{summary.error.message}</p>:data&&<ActivitySummaryView data={data} range={range}/>}
 </div>;
}

const presets=[25,50,90];
function FocusPanel({status}:{status:ActivityStatus|undefined}){
 const cache=useQueryClient(),id=useId();
 const [minutes,setMinutes]=useState(25),[label,setLabel]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [now,setNow]=useState(Date.now());
 const current=status?.focus.current??null;
 useEffect(()=>{if(!current)return;const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[current]);
 const left=current?current.endsAt-now:0;
 useEffect(()=>{if(current&&left<=0){setNotice('집중 시간이 끝났습니다: '+(current.label||current.plannedMinutes+'분'));void cache.invalidateQueries({queryKey:activityStatusKey});}},[current,left,cache]);
 const act=async(work:()=>Promise<unknown>,done:string)=>{setBusy(true);setError('');setNotice('');try{await work();setNotice(done);await cache.invalidateQueries({queryKey:['activity']});}catch(reason){setError(errorText(reason));}finally{setBusy(false);}};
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
