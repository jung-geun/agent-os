import {resetIn,windowName,type QuotaWindow} from './subscription-plans.ts';
import {antigravityMeter,antigravitySharedQuotaLabel,antigravitySharedWindows,antigravityWindows,type AntigravityMeter} from '@agent-os/contracts/antigravity-gemini';
import {ownWindows,quotaReading,windowView} from '@agent-os/contracts/stored-quota';
import type {ModelConnection} from './model-connections.tsx';

/*
 * Remaining quota of an account as numbers and bars (설정 › AI 프로바이더): the 5-hour and 7-day windows of Claude and ChatGPT, and the
 * same windows of Gemini from the Antigravity CLI; the CLI's Claude·GPT group is not part of any account. The bar
 * shows what is left. What was not read stays unknown, never 0.
 */
export type QuotaMeter=AntigravityMeter;

const percent=(value:number)=>Math.round(Math.min(100,Math.max(0,value))*10)/10;
export const localTime=(value:string|number)=>new Date(value).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
/** A quota line of the CLI with its ISO reset time in local time. */
export const localReset=(line:string)=>line.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g,time=>localTime(time));

export {antigravityMeter};
const meterOf=(name:string,window:QuotaWindow):QuotaMeter=>({name:windowName(window,name),left:percent(100-window.usedPercent),...window.resetsAt?{resetsAt:window.resetsAt*1000}:{}});
/** Every quota window known for a connection, and what has no bar: lines that are not a percentage with shared quotas handled separately. */
export function quotaMeters(connection:Pick<ModelConnection,'account'|'antigravityUsage'>,_now=Date.now()):{meters:QuotaMeter[];lines:string[]}{
 const meters:QuotaMeter[]=[],lines:string[]=[];
 const usage=connection.account?.usage,agy=connection.antigravityUsage;
 if(usage?.fiveHour)meters.push(meterOf('5시간',usage.fiveHour));
 if(usage?.sevenDay)meters.push(meterOf('7일',usage.sevenDay));
 if(agy?.available){
  const reading={stored:{problem:null},checkedAt:agy.checkedAt,windows:antigravityWindows(agy)};
  for(const {label,windowSeconds,usedPercent,resetsAt} of ownWindows(reading)){
   const window={usedPercent,...resetsAt?{resetsAt}:{},...windowSeconds?{windowSeconds}:{}};
   // "5h Pro" → "5시간 Pro": this screen spells the span out.
   meters.push({...meterOf(label,window),name:windowSeconds?label.replace(/^\d+[hd]/,windowName(window,label)):label});
  }
  for(const line of agy.lines)if(!antigravityMeter(line))lines.push(localReset(line));
 }
 return {meters,lines};
}
/** The same in one line, for the panel of the CLI connection. */
export function quotaLine(connection:Pick<ModelConnection,'account'|'antigravityUsage'>,now=Date.now()):string{
 const {meters,lines}=quotaMeters(connection,now);
 return [...meters.map(meter=>meter.name+' '+meter.left+'% 남음'+(meter.resetsAt?' ('+localTime(meter.resetsAt)+' 초기화)':'')),...lines].join(' · ');
}
/** The least quota left over the accounts, among windows whose reset time has not passed (after it the reading says nothing). */
export function tightestQuota(connections:readonly Pick<ModelConnection,'account'|'antigravityUsage'>[],now:number):QuotaMeter|null{
 const current=connections.flatMap(connection=>connection.antigravityUsage&&quotaReading({stored:{problem:connection.antigravityUsage.reason??null},checkedAt:connection.antigravityUsage.checkedAt},now).state!=='fresh'?[]:quotaMeters(connection,now).meters).filter(meter=>!meter.resetsAt||meter.resetsAt>now);
 return current.length?current.reduce((least,meter)=>meter.left<least.left?meter:least):null;
}

export const quotaLevel=(left:number)=>left<=10?'high':left<=30?'mid':'low';
export function QuotaFill({left}:{left:number}){return <span className="provider-quota-bar" data-level={quotaLevel(left)} aria-hidden="true"><span style={{width:left+'%'}}/></span>;}
type CompactReading={name:string;left:number|null;value:string;reset:string;detail:string};
function QuotaLineRow({name,left,value,reset,detail}:CompactReading){
 const label=name.replace(/^5시간(?= |$)/,'5h').replace(/^7일(?= |$)/,'7d');
 return <div className="provider-quota-row">
  <span className="provider-quota-name" title={name}>{label}</span>
  {left===null?<span className="provider-quota-track" aria-hidden="true"/>:<span className="provider-quota-meter" role="meter" aria-label={name+' 남은 한도'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-valuetext={left+'% 남음'}><QuotaFill left={left}/></span>}
  <strong>{value}</strong><small title={detail}>{reset}</small>
 </div>;
}
export function QuotaRow({meter,now,stale=false}:{meter:QuotaMeter;now:number;stale?:boolean}){
 const passed=meter.resetsAt!=null&&meter.resetsAt<=now,left=stale||passed?null:meter.left;
 const reset=meter.resetsAt==null?'초기화 미상':passed?'초기화 지남':resetIn(meter.resetsAt/1000,now);
 const detail=meter.resetsAt==null?'초기화 시각 알 수 없음':passed?localTime(meter.resetsAt)+' 초기화 시각 지남':localTime(meter.resetsAt)+' 초기화 ('+reset+' 후)';
 return <QuotaLineRow name={meter.name} left={left} value={(left===null?'이전 ':'')+meter.left+'%'} reset={reset} detail={detail}/>;
}
export function ProviderSharedQuota({usage,now=Date.now()}:{usage:ModelConnection['antigravityUsage'];now?:number}){
 const windows=antigravitySharedWindows(usage);
 if(!usage||!windows.length)return null;
 const reading={stored:{problem:null},checkedAt:usage.checkedAt};
 return <section className="provider-shared-quota provider-quota" aria-label={antigravitySharedQuotaLabel}>
  <strong title={quotaReading(reading,now).text}>{antigravitySharedQuotaLabel}</strong>
  {windows.map(window=>{
   const {left,value,reset}=windowView(reading,window,now);
   return <QuotaLineRow key={window.key} name={window.label} left={left} value={value} reset={window.resetsAt===null?'초기화 미상':reset.startsWith('초기화됨')?'초기화됨':reset} detail={reset}/>;
  })}
 </section>;
}
