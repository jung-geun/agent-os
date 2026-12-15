// Realistic answers of GET /api/metrics/query and GET /api/metrics/history/status for the 사용량 통계 > 기록 screen (ui-window-audit):
// a few labelled lines per chart (one with a very long name), a gap in the middle of one line, and one empty chart (no GPU).
const now=Date.parse('2026-12-09T09:30:00.000Z');
export const metricsHistoryStatus={enabled:true,path:'~/Library/Application Support/AgentOS/metrics/metrics.sqlite',sizeBytes:38_400_000,series:164,samples:2_845_000,lastSampleAt:Math.floor(now/1000),schemaVersion:1,rejected:0,droppedSeries:0,lastCapAt:null,intervalSec:15,maxMB:200,retention:{rawHours:48,minuteDays:14,hourDays:400},lastRecordAt:now-9000,lastError:null};
const labelsFor=(by:string[]|null)=>{
 if(!by?.length)return [{}];
 const names=['main','coding','worker-with-a-very-long-label-name-for-overflow-checks'];
 return names.map((name,index)=>Object.fromEntries(by.map(key=>[key,key==='window'?['5h','7d','1m'][index]!:key==='kind'?['input','output','cache_read'][index]!:name])));
};
const scaleOf=(name:string)=>/ratio|percent/.test(name)?(/ratio/.test(name)?0.6:60):/bytes/.test(name)?8e9:/watts/.test(name)?14:/pressure/.test(name)?1:/tokens/.test(name)?900:/cost/.test(name)?0.4:6;
export function metricsHistoryQuery(query:URLSearchParams){
 const to=Number(query.get('to')??now),from=Number(query.get('from')??to-3600_000),step=Math.max(1,Number(query.get('step')??60))*1000;
 const by=query.has('by')?(query.get('by')??'').split(',').filter(Boolean):null;
 return {from,to,results:query.getAll('series').map(expr=>{
  const name=/^[a-z_:][a-z0-9_:]*/.exec(expr)?.[0]??expr;
  const empty=name==='agentos_gpu_usage_ratio';
  const series=empty?[]:labelsFor(by).map((labels,index)=>{
   const points:[number,number][]=[];
   const count=Math.min(400,Math.floor((to-from)/step));
   for(let i=0;i<=count;i++){
    if(index===1&&i>count*0.4&&i<count*0.5)continue; // a recording gap
    const t=from+Math.round(i*(to-from)/Math.max(1,count));
    points.push([t,Math.max(0.01,scaleOf(name)*(0.55+0.4*Math.sin(i/9+index*1.7)+0.05*Math.cos(i*1.3))/(index+1))]);
   }
   return {name,labels,kind:'gauge',points};
  });
  return {expr,from,to,step:step/1000,tier:step>=3600_000?'hour':step>=120_000?'minute':'raw',agg:'avg',truncated:false,series};
 })};
}
