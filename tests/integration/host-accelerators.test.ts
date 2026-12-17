import {describe,expect,it,vi} from 'vitest';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {acceleratorRates,linuxAccelerators,parseHostSensors,type LinuxSensorReader,type RawAccelerators} from '../../apps/control/src/host-sensors.ts';
import {SystemMetricsService} from '../../apps/control/src/system-metrics.ts';
import {collectFamilies,renderPrometheus,type MetricsSources} from '../../apps/control/src/metrics-export.ts';
import {acceleratorMissing,acceleratorReadout,acceleratorWatts} from '../../apps/web/src/accelerator-state.ts';
import {metricPoint,parseHistory} from '../../apps/web/src/metric-history.ts';
import {menubarSummaries,type MetricsView} from '../../apps/web/src/menubar-state.ts';
import {MenubarPanel} from '../../apps/web/src/menubar-panels.tsx';

/*
 * Neural accelerators (Apple Neural Engine, Intel / AMD NPU): the sensor reports cumulative counters, Control turns two
 * samples into watts or busy %, and every surface says "none" / "not measurable" instead of drawing 0.
 */
const ane=(seconds:number,millijoules:number|null,powered:boolean|null=true):RawAccelerators[number]=>({kind:'ane',name:'Apple Neural Engine',model:'h13g',driver:null,cores:16,powered,
 sampledAtNanoseconds:millijoules===null?null:String(seconds*1e9),energyNanojoules:millijoules===null?null:String(millijoules*1e6),energySource:millijoules===null?null:'pmp',busyMicroseconds:null});
const intel=(seconds:number,busyMicroseconds:number):RawAccelerators[number]=>({kind:'intel-npu',name:'Intel NPU',model:null,driver:'intel_vpu',cores:null,powered:null,
 sampledAtNanoseconds:String(seconds*1e9),energyNanojoules:null,energySource:null,busyMicroseconds:String(busyMicroseconds)});

describe('sensor helper accelerator output',()=>{
 it('keeps "not reported" (null), "none present" ([]) and malformed (null) apart',()=>{
  expect(parseHostSensors({gpu:null})!.accelerators).toBeNull();
  expect(parseHostSensors({accelerators:[]})!.accelerators).toEqual([]);
  const helper={kind:'ane',name:'Apple Neural Engine',cores:16,model:'h13g',powered:false,sampledAtNanoseconds:'248504119240000',energyNanojoules:'159750000000',energySource:'pmp'};
  expect(parseHostSensors({accelerators:[helper]})!.accelerators).toEqual([{...helper,driver:null,busyMicroseconds:null}]);
  for(const bad of [[{...helper,kind:'tpu'}],[{...helper,energyNanojoules:'-1'}],[{...helper,cores:0}],[{...helper,extra:1}],'ane'])
   expect(parseHostSensors({gpu:{usagePercent:1},accelerators:bad})).toMatchObject({gpu:{usagePercent:1},accelerators:null});
 });
});

describe('accelerator rates',()=>{
 it('turns two energy counters into watts and waits for the second sample',()=>{
  const first=acceleratorRates(undefined,[ane(10,154_185)])!;
  expect(first[0]).toMatchObject({powerWatts:null,usagePercent:null,state:'idle',unavailable:'warming_up',source:'ioreport-pmp',cores:16,model:'h13g'});
  // 5 J over 5 s = 1 W; Apple publishes no ANE utilisation, so usage stays null.
  expect(acceleratorRates([ane(10,154_185)],[ane(15,159_185)])![0]).toMatchObject({powerWatts:1,usagePercent:null,state:'active',unavailable:null});
  expect(acceleratorRates([ane(10,159_185)],[ane(15,159_185)])![0]).toMatchObject({powerWatts:0,state:'idle'});
 });
 it('never guesses across a reset, a source change or a different device',()=>{
  expect(acceleratorRates([ane(10,200)],[ane(15,100)])![0]).toMatchObject({powerWatts:null,unavailable:'counter_reset'});
  expect(acceleratorRates([{...ane(10,100),energySource:'energy-model'}],[ane(15,200)])![0]).toMatchObject({powerWatts:null,unavailable:'warming_up'});
  expect(acceleratorRates([intel(10,0)],[ane(15,200)])![0]).toMatchObject({powerWatts:null});
  expect(acceleratorRates([ane(15,100)],[ane(15,200)])![0]).toMatchObject({powerWatts:null});
 });
 it('reads a power-gated block as 0 W off, even without an energy counter',()=>{
  expect(acceleratorRates(null,[ane(0,null,false)])![0]).toMatchObject({powerWatts:0,state:'off',source:'power-state',unavailable:null});
  expect(acceleratorRates(null,[ane(0,null,null)])![0]).toMatchObject({powerWatts:null,state:null,source:'presence',unavailable:'no_counter'});
 });
 it('turns Intel NPU busy time into a capped usage share',()=>{
  expect(acceleratorRates([intel(10,1_000_000)],[intel(15,3_500_000)])![0]).toMatchObject({usagePercent:50,powerWatts:null,state:'active',source:'sysfs-busy-time'});
  expect(acceleratorRates([intel(10,0)],[intel(15,9_000_000)])![0]!.usagePercent).toBe(100);
  expect(acceleratorRates([intel(10,0)],[intel(15,1_000)])![0]).toMatchObject({usagePercent:0.02,state:'idle'});
  expect(acceleratorRates(undefined,null)).toBeNull();expect(acceleratorRates(undefined,[])).toEqual([]);
 });
});

/** A fake /sys: Intel NPU (busy-time counter), AMD XDNA and an unknown accel driver. */
function sysfs(files:Record<string,string>,dirs:Record<string,string[]>):LinuxSensorReader{
 return {
  read:async path=>{const value=files[path];if(value===undefined)throw Object.assign(new Error('ENOENT'),{code:'ENOENT'});return value;},
  list:async path=>{const value=dirs[path];if(!value)throw Object.assign(new Error('ENOENT'),{code:'ENOENT'});return value;},
  now:()=>5_000_000_000n,
 };
}
describe('Linux accelerators from /sys/class/accel',()=>{
 it('names devices by their driver and reads Intel NPU busy time',async()=>{
  const reader=sysfs({
   '/sys/class/accel/accel0/device/uevent':'DRIVER=intel_vpu\nPCI_CLASS=120000\nPCI_ID=8086:7D1D\n',
   '/sys/class/accel/accel0/device/npu_busy_time_us':'123456\n',
   '/sys/class/accel/accel1/device/uevent':'DRIVER=amdxdna\n',
   '/sys/class/accel/accel10/device/uevent':'DRIVER=some_vendor_npu\n',
  },{'/sys/class/accel':['accel10','accel1','accel0','card0']});
  expect(await linuxAccelerators(reader)).toEqual([
   {kind:'intel-npu',name:'Intel NPU',model:null,driver:'intel_vpu',cores:null,powered:null,sampledAtNanoseconds:'5000000000',energyNanojoules:null,energySource:null,busyMicroseconds:'123456'},
   {kind:'amd-xdna',name:'AMD XDNA NPU',model:null,driver:'amdxdna',cores:null,powered:null,sampledAtNanoseconds:null,energyNanojoules:null,energySource:null,busyMicroseconds:null},
   {kind:'npu',name:'NPU',model:null,driver:'some_vendor_npu',cores:null,powered:null,sampledAtNanoseconds:null,energyNanojoules:null,energySource:null,busyMicroseconds:null},
  ]);
 });
 it('keeps an Intel NPU without the busy counter (older kernel) and reports none when there is no accel class',async()=>{
  const old=await linuxAccelerators(sysfs({'/sys/class/accel/accel0/device/uevent':'DRIVER=intel_vpu\n'},{'/sys/class/accel':['accel0']}));
  expect(old).toMatchObject([{kind:'intel-npu',busyMicroseconds:null}]);
  expect(acceleratorRates(null,old)![0]).toMatchObject({unavailable:'no_counter',usagePercent:null,powerWatts:null});
  expect(await linuxAccelerators(sysfs({},{}))).toEqual([]);
  // Unreadable uevent or a hostile driver name: present, unnamed.
  expect(await linuxAccelerators(sysfs({'/sys/class/accel/accel0/device/uevent':'DRIVER=a b$(x)\n'},{'/sys/class/accel':['accel0']}))).toMatchObject([{kind:'npu',driver:null}]);
 });
 it('falls back to an NPU devfreq node (vendor Rockchip kernels) as presence only',async()=>{
  expect(await linuxAccelerators(sysfs({},{'/sys/class/devfreq':['dmc','fdab0000.npu']}))).toMatchObject([{kind:'npu',name:'NPU',model:'fdab0000.npu',busyMicroseconds:null}]);
 });
});

const disk={bsize:4096n,blocks:1000n,bavail:400n};
describe('system metrics with accelerators',()=>{
 it('derives ANE watts between two helper runs and exports them',async()=>{
  let at=0,energy=154_185;
  const hostSensors=vi.fn(async()=>({gpu:{usagePercent:0},accelerators:[{kind:'ane',name:'Apple Neural Engine',cores:16,model:'h13g',powered:true,sampledAtNanoseconds:String(at*1e6),energyNanojoules:String(energy*1e6),energySource:'pmp'}]}));
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>({metric:null,fresh:false,reservedBytes:0})},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors});
  expect((await metrics.status()).host.accelerators).toMatchObject([{kind:'ane',powerWatts:null,unavailable:'warming_up'}]);
  at=5000;energy+=4_800;
  const second=await metrics.status();
  expect(second.host.accelerators).toMatchObject([{kind:'ane',cores:16,powerWatts:0.96,state:'active',source:'ioreport-pmp'}]);
  const sources:MetricsSources={runs:async()=>[],tools:async()=>[],usage:async()=>[],quota:async()=>null,system:async()=>second};
  const body=renderPrometheus(await collectFamilies(sources,'1.0.0',0));
  expect(body).toContain('agentos_npu_power_watts{kind="ane",device="0"} 0.96');
  expect(body).toContain('agentos_npu_active{kind="ane",device="0"} 1');
  expect(body).not.toContain('agentos_npu_usage_ratio{');
 });
 it('exports nothing for a host without accelerators',async()=>{
  const none=SystemMetrics.parse({sampledAt:1,reportedAt:1,host:{platform:'linux',architecture:'x64',uptimeSeconds:1,cpu:{logicalCores:1,usagePercent:null,userPercent:null,systemPercent:null,loadAverage:[0,0,0]},memory:{totalBytes:1,freeBytes:1,breakdown:null},memoryPressure:null,disk:null,gpu:null,accelerators:[],network:null,power:null},control:{rssBytes:1,uptimeSeconds:1},compute:null,issues:[]});
  const body=renderPrometheus(await collectFamilies({runs:async()=>[],tools:async()=>[],usage:async()=>[],quota:async()=>null,system:async()=>none},'1.0.0',0));
  expect(body).not.toContain('agentos_npu_');
 });
});

const GiB=1024**3;
const sample=(accelerators:unknown)=>SystemMetrics.parse({sampledAt:Date.now(),reportedAt:Date.now(),host:{platform:'darwin',architecture:'arm64',uptimeSeconds:1,
 cpu:{logicalCores:8,usagePercent:5,userPercent:3,systemPercent:2,loadAverage:[1,1,1]},memory:{totalBytes:8*GiB,freeBytes:GiB,breakdown:null},memoryPressure:null,
 disk:null,gpu:{usagePercent:3},accelerators,network:null,power:{totalWatts:3.5,scope:'system'}},control:{rssBytes:1,uptimeSeconds:1},compute:null,issues:[]});
const anePublic={kind:'ane',name:'Apple Neural Engine',model:'h13g',driver:null,cores:16,powerWatts:0.96,usagePercent:null,state:'active',source:'ioreport-pmp',unavailable:null};
const view=(snapshot:SystemMetrics|undefined):MetricsView=>({snapshot,stale:false,authorized:true,error:null,history:snapshot?[metricPoint(snapshot)]:[]});
function popover(snapshot:SystemMetrics|undefined){
 const cache=new QueryClient();
 try{return renderToStaticMarkup(createElement(QueryClientProvider,{client:cache},createElement(MenubarPanel,{item:'sensors',titleId:'t',view:view(snapshot),connection:{items:[],error:null,active:0,uncertain:0,earlierUncertain:false},health:{ready:true},healthError:false,actions:{monitor:()=>{},app:()=>{}}}))).replace(/<[^>]+>/g,' ');}
 finally{cache.clear();}
}
describe('Neural Engine on the menu bar',()=>{
 it('shows ANE power, state and cores under GPU, keeps the system power row and names it in the chip',()=>{
  const text=popover(sample([anePublic]));
  expect(text).toContain('GPU · Neural Engine');expect(text).toContain('0.96 W');expect(text).toContain('작동 중');expect(text).toContain('16코어');expect(text).toContain('시스템 전력');
  const chip=menubarSummaries(view(sample([anePublic])),{items:[],error:null,active:0,uncertain:0,earlierUncertain:false},{ready:true}).find(item=>item.id==='sensors')!;
  expect(chip.value).toBe('3%');expect(chip.accessibleName).toContain('Neural Engine 0.96 W 작동 중');
 });
 it('says "none" or "not measurable" in one line instead of hiding or drawing 0',()=>{
  expect(popover(sample([]))).toContain('이 장치에는 NPU 없음');
  expect(popover(sample(null))).toContain('측정할 수 없음');
  const warming=popover(sample([{...anePublic,powerWatts:null,state:'idle',unavailable:'warming_up'}]));
  expect(warming).toContain('측정 중');expect(warming).not.toMatch(/Neural Engine\s+0 W/);
  expect(popover(undefined)).toContain('측정 대기');
 });
 it('formats small draws in mW and keeps a real 0 W',()=>{
  expect(acceleratorWatts(0)).toBe('0 W');expect(acceleratorWatts(0.0004)).toBe('1 mW');expect(acceleratorWatts(0.045)).toBe('45 mW');expect(acceleratorWatts(1.234)).toBe('1.23 W');
  expect(acceleratorReadout({...anePublic,powerWatts:null,usagePercent:42,kind:'intel-npu',source:'sysfs-busy-time'} as never)).toBe('42%');
  expect(acceleratorMissing(undefined,false)).toBe('측정 대기');expect(acceleratorMissing([],true)).toBe('이 장치에는 NPU 없음');
 });
 it('records the series and restores histories saved before it existed',()=>{
  expect(metricPoint(sample([anePublic]))).toMatchObject({npuWatts:0.96,npuUsage:null});
  expect(metricPoint(sample(null))).toMatchObject({npuWatts:null,npuUsage:null});
  const old=JSON.stringify([{at:1,cpu:1,cpuUser:null,cpuSystem:null,gpu:null,memory:null,memoryParts:null,rx:null,tx:null}]);
  expect(parseHistory(old)).toMatchObject([{at:1,npuWatts:null,npuUsage:null}]);
  expect(parseHistory(JSON.stringify([{at:1,cpu:1,cpuUser:null,cpuSystem:null,gpu:null,memory:null,memoryParts:null,rx:null,tx:null,npuWatts:-1}]))).toEqual([]);
 });
});
