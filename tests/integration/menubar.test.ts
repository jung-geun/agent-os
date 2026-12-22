import {afterEach,describe,expect,it} from 'vitest';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {compactDesktopQuery,hostConnectionSummary,isCompactDesktop,menubarItemIds,menubarLayout,menubarMonitorTab,menubarPercent,menubarRate,menubarSummaries,metricsSampling,popoverLeft,type MetricsView,type SystemItemId} from '../../apps/web/src/menubar-state.ts';
import {metricTabs,pendingMetricTab,requestMetricTab,subscribeMetricTabRequests} from '../../apps/web/src/system-metrics-tabs.ts';
import {MenubarPanel} from '../../apps/web/src/menubar-panels.tsx';

const GiB=1024**3,now=Date.now();
const live=SystemMetrics.parse({
 sampledAt:now-400,reportedAt:now,
 host:{platform:'darwin',architecture:'arm64',uptimeSeconds:3600,publicIp:'203.0.113.24',
  cpu:{logicalCores:10,usagePercent:18.4,userPercent:12,systemPercent:6.4,loadAverage:[2.1,1.8,1.6]},
  memory:{totalBytes:32*GiB,freeBytes:3*GiB,breakdown:{usedBytes:20*GiB,availableBytes:8*GiB,cachedBytes:5*GiB,freeBytes:3*GiB,wiredBytes:4*GiB,compressedBytes:2*GiB}},
  memoryPressure:'normal',processes:null,
  disk:{totalBytes:1000*GiB,availableBytes:120*GiB,availableImportantBytes:180*GiB},
  gpu:{usagePercent:7},network:{receivedBytesPerSecond:120_000,sentBytesPerSecond:40_000,interfaceCount:1},power:{totalWatts:12.5,scope:'system'}},
 control:{rssBytes:300*1024**2,uptimeSeconds:60},compute:null,issues:[],
});
const unavailable=SystemMetrics.parse({...live,host:{...live.host,publicIp:null,cpu:{...live.host.cpu,usagePercent:null,userPercent:null,systemPercent:null},memory:{...live.host.memory,breakdown:null},memoryPressure:null,disk:null,gpu:null,network:null,power:null},
 issues:['host_disk_unavailable','host_gpu_unavailable','host_network_unavailable','host_power_unavailable','host_memory_breakdown_unavailable']});
const view=(snapshot:SystemMetrics|undefined,extra:Partial<MetricsView>={}):MetricsView=>({snapshot,stale:false,authorized:true,error:null,history:[],source:{kind:'prometheus',scrapeSec:5},gapMs:16_000,...extra});
const collectorOff:Partial<MetricsView>={source:{kind:'snapshot',collector:'off'},gapMs:16_000};
const noConnection={items:[],error:null,active:0,uncertain:0,earlierUncertain:false};
/** A literal zero reading rendered for a missing sensor, in any unit the popovers use. */
const zeroReading=/(^|[^\d.,])0(\.0)? ?(%|B\/s|KiB|MiB|GiB|W\b)/;

function panel(item:SystemItemId,metrics:MetricsView){
 const cache=new QueryClient();
 try{return renderToStaticMarkup(createElement(QueryClientProvider,{client:cache},createElement(MenubarPanel,{item,titleId:'t',view:metrics,connection:noConnection,health:{ready:true},healthError:false,actions:{monitor:()=>{},app:()=>{}}})));}
 finally{cache.clear();}
}
const text=(html:string)=>html.replace(/<[^>]+>/g,' ');

describe('menu bar status helpers',()=>{
 it('formats missing readings as a dash while a real zero stays zero',()=>{
  for(const value of [null,undefined,Number.NaN])expect(menubarPercent(value)).toBe('—');
  expect(menubarPercent(0)).toBe('0%');expect(menubarPercent(18.4)).toBe('18%');
  for(const value of [null,undefined,-1,Number.POSITIVE_INFINITY])expect(menubarRate(value)).toBe('—');
  expect(menubarRate(512)).toBe('512B/s');expect(menubarRate(1536)).toBe('1.5K/s');expect(menubarRate(120_000)).toBe('117K/s');expect(menubarRate(5*1024**2)).toBe('5M/s');
 });
 it('keeps the JS layout thresholds in lockstep with the CSS compact query',()=>{
  const [width,height]=[/max-width:(\d+)px/,/max-height:(\d+)px/].map(pattern=>Number(compactDesktopQuery.match(pattern)![1]));
  for(const [w,h] of [[width!,1000],[width!+1,height!+1],[2000,height!],[2000,height!+1]] as const)expect(isCompactDesktop(w,h)).toBe(w<=width!||h<=height!);
  expect(menubarLayout(1440,900)).toBe('full');expect(menubarLayout(984,761)).toBe('full');
  expect(menubarLayout(983,900)).toBe('icons');expect(menubarLayout(1440,760)).toBe('icons');expect(menubarLayout(600,700)).toBe('icons');
  expect(menubarLayout(599,1000)).toBe('single');expect(menubarLayout(390,844)).toBe('single');
 });
 it('clamps a popover fully inside the viewport from any anchor',()=>{
  for(const viewport of [390,900,1440])for(const anchor of [0,20,viewport/2,viewport-5,viewport])for(const width of [344,viewport-16]){
   const left=popoverLeft(anchor,width,viewport);expect(left).toBeGreaterThanOrEqual(8);expect(left+width).toBeLessThanOrEqual(viewport-8);
  }
  expect(popoverLeft(720,344,1440)).toBe(548);
 });
 it('maps every metric item to an existing resource-monitor tab',()=>{
  const keys=new Set<string>(metricTabs.map(tab=>tab.key));
  for(const id of menubarItemIds.filter(id=>id!=='host'))expect(keys.has(menubarMonitorTab[id as Exclude<SystemItemId,'host'>])).toBe(true);
 });
 it('reports sampling state with errors, stale and expired auth distinct from fresh',()=>{
  expect(metricsSampling(view(live))).toBe('Prometheus · 5초 수집');
  expect(metricsSampling(view(live,{source:{kind:'prometheus',scrapeSec:15}}))).toBe('Prometheus · 15초 수집');
  expect(metricsSampling(view(live,collectorOff))).toBe('수집기 꺼짐 · 현재 값만');
  expect(metricsSampling(view(live,{source:{kind:'snapshot',collector:'installing'}}))).toBe('수집기 설치 중 · 현재 값만');
  expect(metricsSampling(view(live,{stale:true}))).toBe('오래된 표본 · 현재 값 아님');
  expect(metricsSampling(view(live,{error:Error('x'),stale:true}))).toBe('연결 오류 · 마지막 표본');
  expect(metricsSampling(view(undefined,{error:Error('x')}))).toBe('연결 오류 · 측정 불가');
  expect(metricsSampling(view(undefined))).toBe('표본 대기');
  expect(metricsSampling(view(live,{authorized:false}))).toBe('인증 만료 · 갱신 중지');
 });
 it('names unavailable, waiting and stale items honestly instead of 0',()=>{
  const missing=menubarSummaries(view(unavailable),noConnection,{ready:true}).filter(item=>item.id!=='host');
  for(const item of missing){expect(item.value).toBe('—');expect(item.state).toBe('unavailable');expect(item.accessibleName).toContain('측정 불가');expect(item.accessibleName).not.toMatch(zeroReading);}
  for(const item of menubarSummaries(view(undefined),noConnection,undefined).filter(item=>item.id!=='host'))expect(item.accessibleName).toContain('측정 대기');
  const fresh=menubarSummaries(view(live),noConnection,{ready:true});
  expect(fresh.find(item=>item.id==='cpu')?.accessibleName).toBe('CPU 18%');
  expect(fresh.find(item=>item.id==='sensors')?.accessibleName).toBe('센서 GPU 7%, 전력 12.5 W');
  for(const item of menubarSummaries(view(live,{stale:true}),noConnection,{ready:true}).filter(item=>item.id!=='host')){expect(item.state).toBe('stale');expect(item.accessibleName.endsWith('최신 표본 아님')).toBe(true);}
 });
 it('uses the measured memory and APFS-aware disk capacity, in binary GB or TB',()=>{
  const readings=(snapshot:SystemMetrics)=>Object.fromEntries(menubarSummaries(view(snapshot),noConnection,undefined).map(item=>[item.id,item]));
  const values=readings(live);
  expect(values.memory?.value).toBe('63% · 20 / 32 GB');
  expect(values.disk?.value).toBe('820 / 1,000 GB');
  expect(values.disk?.accessibleName).toContain('APFS 회수 가능 공간');
  const disk=live.host.disk!,memory=live.host.memory;
  const sample={...live,host:{...live.host,memory:{...memory,totalBytes:8*GiB,breakdown:{...memory.breakdown!,usedBytes:5.97*GiB}},disk:{...disk,totalBytes:2048*GiB,availableImportantBytes:512*GiB}}};
  expect(readings(sample).memory?.value).toBe('75% · 6 / 8 GB');
  expect(readings(sample).disk?.value).toBe('1.5 / 2 TB');
  expect(readings({...sample,host:{...sample.host,disk:{...disk,availableImportantBytes:null}}}).disk?.value).toBe('—');
 });
 it('never reads an unconfirmed control connection as online',()=>{
  expect(hostConnectionSummary({...noConnection,items:undefined})).toMatchObject({state:'loading',value:'확인 중'});
  expect(hostConnectionSummary({...noConnection,items:[{status:'online'}],error:Error('denied')})).toMatchObject({state:'error',value:'확인 실패',attention:true});
  expect(hostConnectionSummary({...noConnection,items:[{status:'stale'},{status:'unseen'}]})).toMatchObject({state:'stale',online:0,value:'응답 대기'});
  expect(hostConnectionSummary({...noConnection,items:[{status:'online'},{status:'stale'}],active:1,uncertain:2})).toMatchObject({state:'online',online:1,extras:['도구 1개 진행','결과 미확인 2개'],attention:true});
  expect(menubarSummaries(view(live),noConnection,{ready:false}).find(item=>item.id==='host')).toMatchObject({state:'attention',accessibleName:'호스트 연결 · 제어 연결 미등록 · AgentOS 작업 접수 확인 필요'});
 });
});

describe('resource monitor tab deep link',()=>{
 // Node has EventTarget/CustomEvent but no window: the deep link only needs an event target.
 const original=Reflect.get(globalThis,'window');
 afterEach(()=>{if(original===undefined)Reflect.deleteProperty(globalThis,'window');else Reflect.set(globalThis,'window',original);});
 it('starts a monitor that mounts later on the requested tab and switches an open one',()=>{
  Reflect.set(globalThis,'window',new EventTarget());
  requestMetricTab('memory');expect(pendingMetricTab()).toBe('memory');
  const seen:string[]=[],stop=subscribeMetricTabRequests(key=>seen.push(key));
  expect(pendingMetricTab()).toBeNull();
  requestMetricTab('network');expect(seen).toEqual(['network']);expect(pendingMetricTab()).toBeNull();
  stop();requestMetricTab('disk');expect(seen).toEqual(['network']);expect(pendingMetricTab()).toBe('disk');
  subscribeMetricTabRequests(()=>{})();
 });
});

describe('menu bar popover contents',()=>{
 it('renders real values with the hero, card rows and footer actions',()=>{
  const cpu=text(panel('cpu',view(live)));
  for(const value of ['10코어 전체 = 100%','18','유저','12%','시스템','6.4%','유휴','81.6%','2.1 / 1.8 / 1.6','20 GiB / 32 GiB','작업 관리자 열기'])expect(cpu).toContain(value);
  expect(panel('cpu',view(live))).toContain('aria-label="설정 열기"');
  const network=text(panel('network',view(live)));for(const value of ['203.0.113.24','인터페이스 1개','117.2 KiB/s'])expect(network).toContain(value);
  const disk=text(panel('disk',view(live)));for(const value of ['82','180 GiB','120 GiB','1,000 GiB'])expect(disk).toContain(value);
  expect(text(panel('sensors',view(live)))).toContain('12.5 W');
  expect(text(panel('memory',view(live)))).toContain('정상 · 녹색');
 });
 it('keeps every unavailable sensor unavailable and never prints a zero reading',()=>{
  for(const item of ['cpu','memory','network','disk','sensors'] as const){
   const html=text(panel(item,view(unavailable)));
   expect(html,item).toContain('측정 불가');expect(html,item).not.toMatch(zeroReading);
  }
  expect(text(panel('network',view(unavailable)))).toContain('확인 불가');
  expect(text(panel('cpu',view(undefined)))).toContain('측정 대기');
 });
 it('draws the collector history, or says in the graph\'s place how to get one (current values stay)',()=>{
  const history=[{at:now-10_000,cpu:20,cpuUser:15,cpuSystem:5,gpu:3,memory:60,memoryParts:[40,10,10,20,10,10],rx:1000,tx:500,npuWatts:null,npuUsage:null},{at:now-5000,cpu:30,cpuUser:20,cpuSystem:10,gpu:4,memory:61,memoryParts:[41,10,10,19,10,10],rx:2000,tx:600,npuWatts:null,npuUsage:null}];
  for(const item of ['cpu','memory','network','sensors'] as const){
   const withCollector=panel(item,view(live,{history})),without=panel(item,view(live,{...collectorOff,history}));
   expect(withCollector,item).toContain('class="metric-graph');expect(text(withCollector),item).toContain('Prometheus · 5초 수집');
   expect(without,item).not.toContain('class="metric-graph');
   expect(text(without),item).toContain('수집기를 켜면 기록이 보입니다.');expect(text(without),item).toContain('수집기 켜기');expect(text(without),item).toContain('수집기 꺼짐 · 현재 값만');
  }
  expect(text(panel('cpu',view(live,collectorOff)))).toContain('18');
  const installing=text(panel('cpu',view(live,{source:{kind:'snapshot',collector:'installing'}})));
  expect(installing).toContain('수집기 설치가 끝나면 기록이 보입니다.');expect(installing).not.toContain('수집기 켜기');
 });
 it('discloses stale and failed sampling inside the popover',()=>{
  expect(text(panel('memory',view(live,{stale:true})))).toContain('오래된 표본 · 현재 값 아님');
  expect(text(panel('memory',view(live,{stale:true})))).toContain('확인 불가 · 최신 표본 필요');
  expect(text(panel('cpu',view(live,{...collectorOff,error:Error('down'),stale:true})))).toContain('연결 오류 · 마지막 표본 · 5초마다 재시도');
 });
 it('keeps the former system status content in the host popover',()=>{
  const html=text(panel('host',view(live)));
  for(const value of ['호스트 연결','미등록','AgentOS 작업 접수 가능','로컬 에이전트 · AgentOS 제어 연결','OpenShell 격리','별도 승인입니다','호스트 연결 · 도구 접근 보기'])expect(html).toContain(value);
  const cache=new QueryClient();
  try{
   const failed=text(renderToStaticMarkup(createElement(QueryClientProvider,{client:cache},createElement(MenubarPanel,{item:'host',titleId:'t',view:view(live),connection:noConnection,health:{ready:true},healthError:true,actions:{monitor:()=>{},app:()=>{}}}))));
   expect(failed).toContain('상태 연결을 다시 확인하세요');expect(failed).toContain('AgentOS 확인 중');expect(failed).not.toContain('작업 접수 가능');
  }finally{cache.clear();}
 });
});
