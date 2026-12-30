import {DatabaseError,type Database,type Sql} from '@agent-os/db';
import {DashboardUsageQuery,type DashboardUsage,type UsageRow} from '@agent-os/contracts/native-dashboard';
import {localDayStart} from './native-statusbar.ts';

const hour=3_600_000,day=24*hour;
const unknown='모델 기록 없음';
const empty=(key:string,label:string):UsageRow=>({key,label,requests:0,success:0,failure:0,refused:0,input:0,cached:0,output:0,tokens:0,averageMs:null,p95Ms:null,cost:null,reasons:[]});
interface Aggregate {row:UsageRow;durations:Map<number,number>;reasons:Map<string,number>;durationSum:number;timed:number}
const aggregate=(key:string,label:string):Aggregate=>({row:empty(key,label),durations:new Map(),reasons:new Map(),durationSum:0,timed:0});
const increment=<T>(map:Map<T,number>,key:T,n:number)=>map.set(key,(map.get(key)??0)+n);
function add(target:Aggregate,raw:Record<string,unknown>){
 const row=target.row,n=Number(raw.n),reason=String(raw.reason);
 row.requests+=n;row[reason?'failure':'success']+=n;
 if(reason==='permission_refused')row.refused+=n;
 if(reason)increment(target.reasons,reason,n);
 for(const key of ['input','cached','output','tokens'] as const)row[key]+=Number(raw[key]);
 if(raw.cost!==null)row.cost=(row.cost??0)+Number(raw.cost);
 if(raw.duration!==null){const duration=Number(raw.duration);increment(target.durations,duration,n);target.durationSum+=duration*n;target.timed+=n;}
}
function finish(target:Aggregate):UsageRow{
 const {row,timed}=target;
 if(timed){
  row.averageMs=Math.round(target.durationSum/timed);
  let rank=Math.ceil(0.95*timed);
  for(const [duration,n] of [...target.durations].sort(([a],[b])=>a-b)){rank-=n;if(rank<=0){row.p95Ms=duration;break;}}
 }
 row.reasons=[...target.reasons].sort(([a,n],[b,m])=>m-n||a.localeCompare(b)).slice(0,3).map(([reason,count])=>({reason,count}));
 return row;
}

const usagePageSize=400;
const collectionState=async(sql:Sql)=>{
 const [state]=await sql`SELECT CASE WHEN e.run_id=b.cursor_run AND e.created_at=b.cursor_at THEN b.cursor ELSE 0 END AS cursor,
   (SELECT coalesce(max(seq),0) FROM native_events) AS target
   FROM native_dashboard_backfill b LEFT JOIN native_events e ON e.seq=b.cursor WHERE b.id=1`;
 return {cursor:Number(state!.cursor),target:Number(state!.target)};
};

/** Collect at most one page. The measurements, minute sums and cursor commit or roll back together. */
export async function collectUsagePage(db:Database,batch=usagePageSize):Promise<boolean>{
 if(!Number.isInteger(batch)||batch<1||batch>usagePageSize)throw new RangeError('Invalid dashboard usage page size');
 try{
  // Read first in a WAL snapshot. If another writer wins, the upgrade fails without waiting on its lock;
  // the next timer tick or read retries from the committed cursor instead of using a stale snapshot.
  return await db.readSnapshot(async sql=>{
   const {cursor,target}=await collectionState(sql);
   if(cursor>=target)return false;
   // Journal writers omit seq; SQLite assigns the rowid while holding the single writer lock and a
   // journal batch becomes visible all at once. Deleting the tail can reuse rowids: the cursor's run
   // and timestamp identify its anchor, and a missing/replaced anchor rewinds to rescan in pages.
   const [end]=await sql`SELECT seq,run_id,CAST(created_at AS TEXT) AS anchor_at FROM native_events WHERE seq=(
     SELECT max(seq) FROM (SELECT seq FROM native_events WHERE seq>${cursor} AND seq<=${target} ORDER BY seq LIMIT ${batch})
    )`;
   const last=Number(end!.seq);
   const inserted=await sql`INSERT OR IGNORE INTO native_dashboard_measurements
     SELECT source.* FROM native_dashboard_measurement_source source
     JOIN native_events event ON event.seq=source.seq
     WHERE source.seq>${cursor} AND source.seq<=${last}
       AND NOT (event.type='run.usage' AND coalesce(json_extract(event.payload,'$.provisional'),0)=1)
     ORDER BY source.seq
     RETURNING substr(at,1,16) AS minute,kind,provider,model,name,reason,coalesce(duration,-1) AS duration,input,cached,output,tokens,cost`;
   // RETURNING excludes ignored rows (both repeated requests and already collected events).
   // SUM(cost) and the UPSERT preserve NULL if no request in the group has an estimate.
   if(inserted.length)await sql`WITH inserted AS (
     SELECT value->>'minute' AS minute,value->>'kind' AS kind,value->>'provider' AS provider,value->>'model' AS model,
      value->>'name' AS name,value->>'reason' AS reason,value->>'duration' AS duration,value->>'input' AS input,
      value->>'cached' AS cached,value->>'output' AS output,value->>'tokens' AS tokens,value->>'cost' AS cost
     FROM json_each(${sql.json([...inserted])})
    ) INSERT INTO native_dashboard_usage_minutes
     SELECT minute,kind,provider,model,name,reason,duration,count(*),sum(input),sum(cached),sum(output),sum(tokens),sum(cost)
     FROM inserted GROUP BY minute,kind,provider,model,name,reason,duration
     ON CONFLICT(minute,kind,provider,model,name,reason,duration) DO UPDATE SET
      n=n+excluded.n,input=input+excluded.input,cached=cached+excluded.cached,output=output+excluded.output,tokens=tokens+excluded.tokens,
      cost=CASE WHEN cost IS NULL AND excluded.cost IS NULL THEN NULL ELSE coalesce(cost,0)+coalesce(excluded.cost,0) END`;
   await sql`UPDATE native_dashboard_backfill SET cursor=${last},cursor_run=${end!.run_id},cursor_at=${end!.anchor_at} WHERE id=1`;
   return last<target;
  });
 }catch(error){if(error instanceof DatabaseError&&error.code==='55P03')return true;throw error;}
}

export class NativeDashboardUsage {
 constructor(private readonly db:Database,private readonly now:()=>number=Date.now){}
 async read(input:unknown):Promise<DashboardUsage>{
  const {period,tzOffset,provider,model,tool}=DashboardUsageQuery.parse(input??{}),now=this.now(),hourly=period==='24h';
  // Whole minutes: the rollups are per minute, and the filtered view must start at the same moment.
  const since=hourly?Math.floor((now-day)/60_000)*60_000:localDayStart(now,tzOffset)-(period==='7d'?6:29)*day;
  await collectUsagePage(this.db);
  const bucketMs=hourly?hour:day;
  // Bars are clock hours of the viewer, so the first one of the 24 hours is partial.
  const shift=-tzOffset*60_000,first=hourly?Math.floor((since+shift)/hour)*hour-shift:since;
  const {measurements,backfilling}=await this.db.readSnapshot(async sql=>{
   const end=new Date(now).toISOString(),minute=end.slice(0,16),start=new Date(since).toISOString(),zone=String(-tzOffset)+' minutes';
   const format=hourly?'%Y-%m-%dT%H:00':'%Y-%m-%d';
   // Unfiltered polling stays on minute rollups. Drill-down uses the compact measurements, not the event journal.
   const matchesModel=(provider!==undefined||model!==undefined)?sql`AND EXISTS (
     SELECT 1 FROM native_dashboard_measurements m WHERE m.run_id=d.run_id AND m.kind='model'
     AND m.at>=${start} AND m.at<=${end}
     ${provider===undefined?sql``:sql`AND m.provider=${provider}`}
     ${model===undefined?sql``:sql`AND (CASE WHEN m.model='' THEN '' ELSE json_array(m.provider,m.model) END)=${model}`}
    )`:sql``;
   const matchesTool=tool===undefined?sql``:sql`AND EXISTS (
     SELECT 1 FROM native_dashboard_measurements t WHERE t.kind='tool' AND t.name=${tool} AND t.run_id=d.run_id AND t.at>=${start} AND t.at<=${end}
    )`;
   const source=tool!==undefined||provider!==undefined||model!==undefined?sql`
       SELECT d.kind,d.provider,d.model,d.name,d.reason,d.duration,1 AS n,d.input,d.cached,d.output,d.tokens,d.cost,strftime(${format},d.at,${zone}) AS bucket
       FROM native_dashboard_measurements d WHERE d.at>=${start} AND d.at<=${end} AND (
        (d.kind='tool' ${matchesModel}) OR (d.kind<>'tool' ${matchesTool})
       )`:sql`
       SELECT kind,provider,model,name,reason,nullif(duration,-1) AS duration,n,input,cached,output,tokens,cost,strftime(${format},minute,${zone}) AS bucket
       FROM native_dashboard_usage_minutes WHERE minute>=${start.slice(0,16)} AND minute<${minute}
       UNION ALL
       SELECT kind,provider,model,name,reason,duration,1 AS n,input,cached,output,tokens,cost,strftime(${format},at,${zone}) AS bucket
       FROM native_dashboard_measurements WHERE at>=${minute+':00.000Z'} AND at<=${end}`;
   const measurements=await sql`WITH slices AS (${source})
     SELECT kind,provider,model,name,reason,duration,sum(n) AS n,sum(input) AS input,sum(cached) AS cached,sum(output) AS output,sum(tokens) AS tokens,sum(cost) AS cost,bucket
     FROM slices GROUP BY kind,provider,model,name,reason,duration,bucket`;
   const {cursor,target}=await collectionState(sql);
   return {measurements,backfilling:cursor<target};
  });
  const groups={providers:new Map<string,Aggregate>(),models:new Map<string,Aggregate>(),tools:new Map<string,Aggregate>()};
  const total=aggregate('','합계'),toolTotal=aggregate('','합계'),requestTrend=new Map<string,number>(),toolTrend=new Map<string,number>();
  const addGroup=(group:Map<string,Aggregate>,key:string,label:string,raw:Record<string,unknown>)=>{
   let item=group.get(key);if(!item){item=aggregate(key,label);group.set(key,item);}add(item,raw);
  };
  for(const raw of measurements){
   if(raw.kind==='tool'){addGroup(groups.tools,String(raw.name),String(raw.name)||'도구 기록 없음',raw);if(tool===undefined||tool===raw.name){add(toolTotal,raw);increment(toolTrend,String(raw.bucket),Number(raw.n));}continue;}
   const p=String(raw.provider),m=String(raw.model),key=m?JSON.stringify([p,m]):'';
   if(provider===undefined||p===provider){
    addGroup(groups.models,key,String(raw.name)||m||unknown,raw);
    if(model===undefined||key===model){add(total,raw);increment(requestTrend,String(raw.bucket),Number(raw.n));}
   }
   if(model===undefined||key===model)addGroup(groups.providers,p,p||unknown,raw);
  }
  const rows=(map:Map<string,Aggregate>)=>[...map.values()].map(finish).sort((a,b)=>b.requests-a.requests||a.label.localeCompare(b.label));
  const trend=Array.from({length:Math.floor((now-first)/bucketMs)+1},(_,i)=>{
   const date=new Date(first+i*bucketMs+shift).toISOString().slice(0,hourly?16:10);return {date,requests:requestTrend.get(date)??0,toolCalls:toolTrend.get(date)??0};
  });
  return {period,since:new Date(since).toISOString(),backfilling,providers:rows(groups.providers),models:rows(groups.models),tools:rows(groups.tools),total:finish(total),toolTotal:finish(toolTotal),trend};
 }
}
