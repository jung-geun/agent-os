import type {Database} from '@agent-os/db';
import {arenaEffort,arenaKind,type ArenaCell,type ArenaLocalStat} from '@agent-os/contracts/model-arena';
import {arenaTaskKind} from './model-arena-rules.ts';
import type {ModelArena} from './model-arena.ts';

export interface ArenaStart {runId:string;role:'coding'|'task';prompt:string;actualId:string;actualEffort:string|null}
export class ArenaRecorder{
 constructor(private readonly db:Database,private readonly arena:Pick<ModelArena,'pick'>){}
 async start(input:ArenaStart){
  const kind=arenaTaskKind(input.role,input.prompt),at=new Date().toISOString();
  const {first,revision}=await this.arena.pick(kind).catch(()=>({first:null,revision:null}));
  // Native fallback attempts may emit another run.started; retain only the first model and compare the final run outcome.
  await this.db.sql`INSERT INTO model_arena_runs(run_id,kind,approved_sha,would_id,would_effort,actual_id,actual_effort,started_at)
   VALUES(${input.runId},${kind},${revision},${first?.id??null},${first?.effort??null},${input.actualId},${input.actualEffort},${at}) ON CONFLICT(run_id) DO NOTHING`;
 }
 async stats():Promise<ArenaLocalStat[]>{
  const rows=await this.db.sql`SELECT a.kind,a.actual_id,a.actual_effort,count(*) AS n,
   avg(CASE WHEN r.state='succeeded' AND coalesce(substr(ltrim(r.final_text),1,7),'')<>'FAILED:' THEN 1.0 ELSE 0.0 END) AS success_rate
   FROM model_arena_runs a JOIN native_runs r ON r.id=a.run_id WHERE r.state IN ('succeeded','failed')
   GROUP BY a.kind,a.actual_id,a.actual_effort ORDER BY n DESC,a.kind,a.actual_id,a.actual_effort LIMIT 10000`;
  return rows.map(row=>({kind:arenaKind.parse(row.kind),id:String(row.actual_id),effort:row.actual_effort==null?null:String(row.actual_effort),runs:Number(row.n),successRate:Number(row.success_rate)}));
 }
 async cells():Promise<ArenaCell[]>{
  const rows=await this.db.sql`SELECT a.kind,a.would_id,a.would_effort,a.actual_id,a.actual_effort,count(*) AS n,
   avg(CASE WHEN r.state='succeeded' AND coalesce(substr(ltrim(r.final_text),1,7),'')<>'FAILED:' THEN 1.0 ELSE 0.0 END) AS success_rate,
   avg(nullif(r.total_tokens,0)) AS tokens,avg(max(0,(julianday(r.finished_at)-julianday(a.started_at))*86400000)) AS duration
   FROM model_arena_runs a JOIN native_runs r ON r.id=a.run_id WHERE r.state IN ('succeeded','failed')
   GROUP BY a.kind,a.would_id,a.would_effort,a.actual_id,a.actual_effort ORDER BY n DESC,a.kind,a.actual_id,a.actual_effort,a.would_id,a.would_effort LIMIT 200`;
  return rows.map(row=>({kind:arenaKind.parse(row.kind),
   wouldPick:row.would_id==null?null:{id:String(row.would_id),effort:arenaEffort.nullable().parse(row.would_effort)},
   actual:{id:String(row.actual_id),effort:row.actual_effort==null?null:String(row.actual_effort)},count:Number(row.n),
   result:Number(row.n)<20?null:{successRate:Number(row.success_rate),meanTokens:row.tokens==null?null:Number(row.tokens),meanDurationMs:row.duration==null?null:Number(row.duration)},
  }));
 }
}
