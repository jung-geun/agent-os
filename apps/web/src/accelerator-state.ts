import type {HostAccelerator,SystemMetrics} from '@agent-os/contracts/system-metrics';

/*
 * Neural accelerator (Apple Neural Engine, Intel/AMD NPU) wording shared by the menu bar popover, the task manager and the
 * monitor. Values are the server's interval rates; a missing reading always says why instead of showing 0.
 */
const numbers=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:2});
type Accelerators=SystemMetrics['host']['accelerators'];

/** "Neural Engine" when an Apple Neural Engine is present, else "NPU". */
export function acceleratorHeading(accelerators:Accelerators|undefined):string{
 return accelerators?.some(item=>item.kind==='ane')?'Neural Engine':'NPU';
}
export function acceleratorLabel(item:HostAccelerator):string{return item.kind==='ane'?'Neural Engine':item.name;}
/** Small draws in mW so an active-but-light ANE does not read as "0 W". */
export function acceleratorWatts(watts:number):string{
 if(watts===0)return '0 W';
 return watts<0.1?numbers.format(Math.max(1,Math.round(watts*1000)))+' mW':numbers.format(watts)+' W';
}
export const acceleratorStateLabel:Record<NonNullable<HostAccelerator['state']>,string>={active:'작동 중',idle:'유휴',off:'전원 꺼짐'};
/** The main readout: power and/or usage, or the reason neither is known. */
export function acceleratorReadout(item:HostAccelerator):string{
 const parts=[...item.powerWatts!==null?[acceleratorWatts(item.powerWatts)]:[],...item.usagePercent!==null?[numbers.format(item.usagePercent)+'%']:[]];
 if(parts.length)return parts.join(' · ');
 return item.unavailable==='warming_up'?'측정 중':item.unavailable==='counter_reset'?'카운터 초기화':'측정할 수 없음';
}
/** Why a reading is missing, or what it is based on. */
export function acceleratorDetail(item:HostAccelerator):string{
 const facts=[...item.cores?[item.cores+'코어']:[],...item.model?[item.model]:[]];
 const source={'ioreport-pmp':'IOReport 에너지 카운터','ioreport-energy-model':'IOReport 에너지 모델','sysfs-busy-time':'드라이버 사용 시간 카운터','power-state':'드라이버 전원 상태','presence':'장치 존재만 확인'}[item.source];
 const reason=item.unavailable==='warming_up'?'다음 표본(5초)부터 표시':item.unavailable==='counter_reset'?'카운터가 초기화되어 다음 표본부터 표시':
  item.unavailable==='no_counter'?(item.kind==='ane'?'에너지 카운터를 읽지 못함':item.kind==='intel-npu'?'npu_busy_time_us 없음 · Linux 6.11 이상 필요':'드라이버가 사용률·전력을 공개하지 않음'):null;
 return [...facts,reason??source].join(' · ');
}
/** One line for "no accelerator" / "not measured"; null when there is at least one accelerator. */
export function acceleratorMissing(accelerators:Accelerators|undefined,sampled:boolean):string|null{
 if(!sampled)return '측정 대기';
 if(accelerators===null||accelerators===undefined)return '측정할 수 없음 · 이 센서가 NPU 정보를 제공하지 않음';
 return accelerators.length?null:'이 장치에는 NPU 없음';
}
/** Total power of the measured accelerators (null when none is measured). */
export function acceleratorTotalWatts(accelerators:Accelerators|undefined):number|null{
 const measured=(accelerators??[]).filter(item=>item.powerWatts!==null);
 return measured.length?measured.reduce((sum,item)=>sum+item.powerWatts!,0):null;
}
/** Highest busy share of the accelerators that report one (null when none does). */
export function acceleratorPeakUsage(accelerators:Accelerators|undefined):number|null{
 const measured=(accelerators??[]).filter(item=>item.usagePercent!==null);
 return measured.length?Math.max(...measured.map(item=>item.usagePercent!)):null;
}
