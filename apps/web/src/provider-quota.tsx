import {resetIn,windowName,type QuotaWindow} from './subscription-plans.ts';
import type {ModelConnection} from './model-connections.tsx';

/*
 * Remaining quota of an account as numbers and bars (설정 › AI 프로바이더): the 5-hour and 7-day windows of Claude and ChatGPT, and the
 * windows the Antigravity CLI reports per model group. The bar shows what is left. What was not read stays unknown, never 0.
 */
export interface QuotaMeter {name:string;/** Percent left, 0–100. */left:number;resetsAt?:number/* epoch ms */}

const percent=(value:number)=>Math.round(Math.min(100,Math.max(0,value))*10)/10;
export const localTime=(value:string|number)=>new Date(value).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
/** A quota line of the CLI with its ISO reset time in local time. */
export const localReset=(line:string)=>line.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g,time=>localTime(time));

/** "Gemini › Pro (5h): 71% 남음 · 초기화 2026-…Z" (readAgyUsage in apps/control/src/antigravity-gemini.ts) as a meter; null for any other line. */
export function antigravityMeter(line:string):QuotaMeter|null{
 const match=/^(.{1,120}): (\d{1,3}(?:\.\d+)?)% 남음(?: · 초기화 (\d{4}-\d{2}-\d{2}T[\d:.]+Z))?$/.exec(line);
 if(!match||Number(match[2])>100)return null;
 const resetsAt=match[3]?Date.parse(match[3]):NaN;
 return {name:match[1]!,left:Number(match[2]),...Number.isFinite(resetsAt)?{resetsAt}:{}};
}
const meterOf=(name:string,window:QuotaWindow):QuotaMeter=>({name:windowName(window,name),left:percent(100-window.usedPercent),...window.resetsAt?{resetsAt:window.resetsAt*1000}:{}});
/** Every quota window known for a connection, and the lines that are not a percentage. */
export function quotaMeters(connection:Pick<ModelConnection,'account'|'antigravityUsage'>):{meters:QuotaMeter[];lines:string[]}{
 const meters:QuotaMeter[]=[],lines:string[]=[];
 const usage=connection.account?.usage;
 if(usage?.fiveHour)meters.push(meterOf('5시간',usage.fiveHour));
 if(usage?.sevenDay)meters.push(meterOf('7일',usage.sevenDay));
 if(connection.antigravityUsage?.available)for(const line of connection.antigravityUsage.lines){const meter=antigravityMeter(line);if(meter)meters.push(meter);else lines.push(localReset(line));}
 return {meters,lines};
}
/** The least quota left over the accounts, among windows whose reset time has not passed (after it the reading says nothing). */
export function tightestQuota(connections:readonly Pick<ModelConnection,'account'|'antigravityUsage'>[],now:number):QuotaMeter|null{
 const current=connections.flatMap(connection=>quotaMeters(connection).meters).filter(meter=>!meter.resetsAt||meter.resetsAt>now);
 return current.length?current.reduce((least,meter)=>meter.left<least.left?meter:least):null;
}

export const quotaLevel=(left:number)=>left<=10?'high':left<=30?'mid':'low';
export function QuotaFill({left}:{left:number}){return <span className="provider-quota-bar" data-level={quotaLevel(left)} aria-hidden="true"><span style={{width:left+'%'}}/></span>;}
export function QuotaRow({meter,now}:{meter:QuotaMeter;now:number}){
 const passed=meter.resetsAt!=null&&meter.resetsAt<=now;
 return <div className="provider-quota-row">
  <span className="provider-quota-name">{meter.name}</span><strong>{meter.left}% 남음</strong>
  <span className="provider-quota-meter" role="meter" aria-label={meter.name+' 남은 한도'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={meter.left} aria-valuetext={meter.left+'% 남음'}><QuotaFill left={meter.left}/></span>
  <small>{meter.resetsAt==null?'초기화 시각 알 수 없음':passed?'초기화 시각 지남 · 새로고침 필요':localTime(meter.resetsAt)+' 초기화 ('+resetIn(meter.resetsAt/1000,now)+' 후)'}</small>
 </div>;
}
