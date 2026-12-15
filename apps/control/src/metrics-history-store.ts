import {DatabaseSync,type StatementSync} from 'node:sqlite';
import {existsSync,mkdirSync,renameSync,statSync} from 'node:fs';
import {dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {redactSecretText} from './secret-patterns.ts';

/*
 * Time-series storage for the metrics history: one SQLite file of its own (<home>/metrics/metrics.sqlite), separate from the Control
 * database so that it needs no Control migration. Its schema version lives in PRAGMA user_version.
 *
 *   series(id, hash, name, labels, kind, first_ts, last_ts)   one row per metric name + label set
 *   raw(series_id, ts, v)                                     every sample (default every 15 s), kept 48 h
 *   minute(series_id, ts, avg, max, last)                     1-minute roll-up, kept 14 days
 *   hour(series_id, ts, avg, max, last)                       1-hour roll-up, kept 400 days
 *
 * All timestamps are Unix seconds. `last` is the newest value of the bucket: a counter's rate is derived from the `last` values of
 * consecutive buckets (a drop is a counter reset). Roll-ups run from watermarks kept in `meta`, so a restart continues where it stopped.
 * The file is kept below a size cap by deleting the oldest rows first.
 */
export type SeriesKind='gauge'|'counter';
export type Aggregation='avg'|'max'|'sum'|'rate';
export interface Retention {rawHours:number;minuteDays:number;hourDays:number}
export const defaultRetention:Retention={rawHours:48,minuteDays:14,hourDays:400};
export const schemaVersion=1;
export const maxSeries=2000;
export const maxQuerySeries=300;
export const maxQueryPoints=2000;
export interface SampleInput {name:string;labels:Record<string,string>;kind:SeriesKind;value:number}
export interface SeriesInfo {id:number;name:string;labels:Record<string,string>;kind:SeriesKind;firstAt:number;lastAt:number}
export interface QueryInput {name:string;match?:Record<string,string>;from:number;to:number;step:number;agg?:Aggregation;by?:string[]}
export interface QueryResultSeries {name:string;labels:Record<string,string>;kind:SeriesKind|'mixed';points:[number,number][]}
export interface QueryResult {tier:'raw'|'minute'|'hour';step:number;from:number;to:number;agg:Aggregation;truncated:boolean;series:QueryResultSeries[]}
export interface StoreStatus {path:string;sizeBytes:number;series:number;samples:number;lastSampleAt:number|null;schemaVersion:number;rejected:number;droppedSeries:number;lastCapAt:number|null}
type Tier='raw'|'minute'|'hour';
const tierRes:Record<Tier,number>={raw:1,minute:60,hour:3600};
const nameRule=/^[a-z_:][a-z0-9_:]{0,99}$/,labelKeyRule=/^[a-z_][a-z0-9_]{0,31}$/;
const maxLabels=8,maxLabelValue=100;
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');

/**
 * A label value that is safe to keep: bounded plain words. E-mail addresses, paths (absolute, home, relative, Windows) and anything
 * that looks like a secret or token are replaced by a short hash, never stored. (Same rule as safeLabel() in metrics-export.ts, plus
 * the secret patterns of the agent output filter.)
 */
export function historyLabelValue(value:unknown):string{
 const text=typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').trim():'';
 if(!text)return 'unknown';
 if(/@/.test(text)||/^(~|\/|[A-Za-z]:[\\/]|\.\.?[\\/])/.test(text)||/\\/.test(text)||redactSecretText(text)!==text||/^[A-Za-z0-9_-]{40,}$/.test(text))return 'redacted-'+sha(text).slice(0,8);
 return text.length>maxLabelValue?text.slice(0,maxLabelValue):text;
}
/** The sample with a clean name and labels, or null when it must be rejected (bad name or label key, too many labels, no finite value). */
export function cleanSample(sample:SampleInput):SampleInput|null{
 if(!nameRule.test(sample.name)||!Number.isFinite(sample.value)||(sample.kind!=='gauge'&&sample.kind!=='counter'))return null;
 const keys=Object.keys(sample.labels);
 if(keys.length>maxLabels||keys.some(key=>!labelKeyRule.test(key)))return null;
 const labels:Record<string,string>={};
 for(const key of keys.sort())labels[key]=historyLabelValue(sample.labels[key]);
 return {name:sample.name,labels,kind:sample.kind,value:sample.value};
}
const labelsJson=(labels:Record<string,string>)=>JSON.stringify(Object.entries(labels).sort(([a],[b])=>a<b?-1:a>b?1:0));
const seriesHash=(name:string,labels:Record<string,string>)=>sha(name+'\n'+labelsJson(labels)).slice(0,24);

/** Series selector text such as `agentos_runs_active{state="running",role="main"}`; label values may be quoted with "". */
export function parseSelector(text:string):{name:string;match:Record<string,string>}|null{
 const found=/^\s*([a-z_:][a-z0-9_:]*)\s*(?:\{(.*)\})?\s*$/s.exec(text);
 if(!found)return null;
 const match:Record<string,string>={};
 const body=found[2]?.trim();
 if(body){
  const pair=/\s*([a-z_][a-z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(,|$)/gy;
  let consumed=0,item:RegExpExecArray|null;
  while((item=pair.exec(body))){match[item[1]!]=item[2]!.replace(/\\(.)/g,'$1');consumed=pair.lastIndex;if(item[3]==='')break;}
  if(consumed!==body.length)return null;
 }
 return {name:found[1]!,match};
}

/** One stored row as [ts, avg, max, last] (arrays are much cheaper than objects for the hundreds of thousands of rows of a long query). */
type Entry=[number,number,number,number];
export class MetricsHistoryStore {
 private db!:DatabaseSync;
 private readonly ids=new Map<string,SeriesInfo>();
 private readonly lastTouch=new Map<number,number>();
 private pending:{sample:SampleInput}[]=[];
 private rejected=0;private droppedSeries=0;private lastCapAt:number|null=null;
 private sampleCount?:{at:number;value:number};
 private statements:Record<string,StatementSync>={};
 constructor(readonly path:string,private readonly options:{now?:()=>number}={}){this.open();}
 private now(){return this.options.now?.()??Date.now();}
 private open(){
  mkdirSync(dirname(this.path),{recursive:true,mode:0o700});
  try{this.db=this.connect();}
  catch(error){
   // A damaged history file must not stop Control: set it aside and start a new one.
   if(!existsSync(this.path)||!/malformed|not a database|corrupt/i.test(String(error)))throw error;
   renameSync(this.path,this.path+'.corrupt-'+Math.floor(this.now()/1000));
   this.db=this.connect();
  }
  for(const row of this.db.prepare('SELECT id,name,labels,kind,first_ts,last_ts FROM series').all()){
   const labels=Object.fromEntries(JSON.parse(String(row.labels)) as [string,string][]);
   const info:SeriesInfo={id:Number(row.id),name:String(row.name),labels,kind:row.kind==='counter'?'counter':'gauge',firstAt:Number(row.first_ts),lastAt:Number(row.last_ts)};
   this.ids.set(seriesHash(info.name,labels),info);
  }
 }
 private connect():DatabaseSync{
  const db=new DatabaseSync(this.path);
  const version=Number(db.prepare('PRAGMA user_version').get()?.user_version??0);
  // auto_vacuum only takes effect on a database without tables; it lets the size cap give pages back.
  if(version===0)db.exec('PRAGMA auto_vacuum=INCREMENTAL');
  db.exec('PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA busy_timeout=2000');
  if(version>schemaVersion)throw new Error('metrics history schema '+version+' is newer than this build ('+schemaVersion+')');
  if(version<1){
   db.exec(`BEGIN;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS series(id INTEGER PRIMARY KEY,hash TEXT NOT NULL UNIQUE,name TEXT NOT NULL,labels TEXT NOT NULL,kind TEXT NOT NULL,first_ts INTEGER NOT NULL,last_ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS series_name ON series(name);
CREATE TABLE IF NOT EXISTS raw(series_id INTEGER NOT NULL,ts INTEGER NOT NULL,v REAL NOT NULL,PRIMARY KEY(series_id,ts)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS minute(series_id INTEGER NOT NULL,ts INTEGER NOT NULL,avg REAL NOT NULL,max REAL NOT NULL,last REAL NOT NULL,PRIMARY KEY(series_id,ts)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hour(series_id INTEGER NOT NULL,ts INTEGER NOT NULL,avg REAL NOT NULL,max REAL NOT NULL,last REAL NOT NULL,PRIMARY KEY(series_id,ts)) WITHOUT ROWID;
PRAGMA user_version=${schemaVersion};
COMMIT`);
  }
  return db;
 }
 private arrayStmt(sql:string){const key='array:'+sql;let statement=this.statements[key];if(!statement){statement=this.db.prepare(sql);statement.setReturnArrays(true);this.statements[key]=statement;}return statement;}
 private stmt(sql:string){return this.statements[sql]??=this.db.prepare(sql);}
 close(){try{this.flush();}catch{/* closing */}try{this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}catch{/* ignore */}this.db.close();}

 // ---- writing ------------------------------------------------------------------------------------------------------
 /** Queues samples; flush() writes the queue in one transaction. Returns how many were accepted. */
 append(samples:readonly SampleInput[]):number{
  let accepted=0;
  for(const raw of samples){const sample=cleanSample(raw);if(sample){this.pending.push({sample});accepted++;}else this.rejected++;}
  return accepted;
 }
 get queued(){return this.pending.length;}
 /** Writes the queued samples at `atMs`. */
 flush(atMs=this.now()):number{
  if(!this.pending.length)return 0;
  const batch=this.pending;this.pending=[];
  const ts=Math.floor(atMs/1000);let written=0;
  this.db.exec('BEGIN');
  try{
   const insert=this.stmt('INSERT OR REPLACE INTO raw(series_id,ts,v) VALUES(?,?,?)');
   for(const {sample} of batch){
    const hash=seriesHash(sample.name,sample.labels);
    let info=this.ids.get(hash);
    if(!info){
     if(this.ids.size>=maxSeries){this.droppedSeries++;continue;}
     const result=this.stmt('INSERT INTO series(hash,name,labels,kind,first_ts,last_ts) VALUES(?,?,?,?,?,?)').run(hash,sample.name,labelsJson(sample.labels),sample.kind,ts,ts);
     info={id:Number(result.lastInsertRowid),name:sample.name,labels:sample.labels,kind:sample.kind,firstAt:ts,lastAt:ts};this.ids.set(hash,info);this.lastTouch.set(info.id,ts);
    }else if(ts-(this.lastTouch.get(info.id)??info.lastAt)>=60){this.stmt('UPDATE series SET last_ts=? WHERE id=?').run(ts,info.id);info.lastAt=ts;this.lastTouch.set(info.id,ts);}
    insert.run(info.id,ts,sample.value);written++;
   }
   this.stmt('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('last_sample',String(ts));
   this.db.exec('COMMIT');
  }catch(error){try{this.db.exec('ROLLBACK');}catch{/* already rolled back */}throw error;}
  if(this.sampleCount)this.sampleCount.value+=written;
  return written;
 }
 private meta(key:string):number|null{const row=this.stmt('SELECT value FROM meta WHERE key=?').get(key);return row?Number(row.value):null;}
 private setMeta(key:string,value:number){this.stmt('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key,String(value));}

 // ---- roll-ups -----------------------------------------------------------------------------------------------------
 /** Rolls complete minutes of raw into `minute` and complete hours of `minute` into `hour`. */
 rollup(atMs=this.now()):void{
  const nowSec=Math.floor(atMs/1000);
  this.rollTier('raw','minute','minute_done',Math.floor(nowSec/60)*60);
  this.rollTier('minute','hour','hour_done',Math.floor(nowSec/3600)*3600);
 }
 private rollTier(source:'raw'|'minute',target:'minute'|'hour',key:string,end:number){
  const res=tierRes[target];
  let from=this.meta(key);
  if(from===null){
   const first=this.db.prepare('SELECT min(ts) AS t FROM '+source).get()?.t;
   if(first===null||first===undefined)return;
   from=Math.floor(Number(first)/res)*res;
  }
  if(end<=from)return;
  const ids=this.stmt('SELECT id FROM series WHERE last_ts>=?').all(from).map(row=>Number(row.id));
  const read=this.arrayStmt(source==='raw'?'SELECT ts,v,v,v FROM raw WHERE series_id=? AND ts>=? AND ts<? ORDER BY ts':'SELECT ts,avg,max,last FROM minute WHERE series_id=? AND ts>=? AND ts<? ORDER BY ts');
  const write=this.stmt('INSERT OR REPLACE INTO '+target+'(series_id,ts,avg,max,last) VALUES(?,?,?,?,?)');
  this.db.exec('BEGIN');
  try{
   for(const id of ids){
    const rows=read.all(id,from,end) as unknown as Entry[];
    let bucket=-1,sum=0,count=0,max=0,last=0;
    const emit=()=>{if(count>0)write.run(id,bucket,sum/count,max,last);};
    for(const row of rows){
     const b=Math.floor(row[0]/res)*res;
     if(b!==bucket){emit();bucket=b;sum=0;count=0;max=-Infinity;}
     sum+=row[1];count++;if(row[2]>max)max=row[2];last=row[3];
    }
    emit();
   }
   this.setMeta(key,end);
   this.db.exec('COMMIT');
  }catch(error){try{this.db.exec('ROLLBACK');}catch{/* already rolled back */}throw error;}
 }

 // ---- retention and the size cap ---------------------------------------------------------------------------------------
 /** Deletes rows older than the retention of their tier, and series that have no data left. Returns the deleted row count. */
 prune(retention:Retention,atMs=this.now()):number{
  const nowSec=Math.floor(atMs/1000);
  const cut={raw:nowSec-retention.rawHours*3600,minute:nowSec-retention.minuteDays*86400,hour:nowSec-retention.hourDays*86400};
  let deleted=0;
  this.db.exec('BEGIN');
  try{
   for(const info of this.ids.values()){
    deleted+=Number(this.stmt('DELETE FROM raw WHERE series_id=? AND ts<?').run(info.id,cut.raw).changes);
    deleted+=Number(this.stmt('DELETE FROM minute WHERE series_id=? AND ts<?').run(info.id,cut.minute).changes);
    deleted+=Number(this.stmt('DELETE FROM hour WHERE series_id=? AND ts<?').run(info.id,cut.hour).changes);
   }
   for(const [hash,info] of [...this.ids]){
    if(info.lastAt<cut.hour){this.stmt('DELETE FROM series WHERE id=?').run(info.id);this.ids.delete(hash);this.lastTouch.delete(info.id);}
   }
   this.db.exec('COMMIT');
  }catch(error){try{this.db.exec('ROLLBACK');}catch{/* already rolled back */}throw error;}
  this.sampleCount=undefined;
  return deleted;
 }
 sizeBytes():number{
  let size=0;
  for(const file of [this.path,this.path+'-wal'])try{size+=statSync(file).size;}catch{/* no file */}
  return size;
 }
 /** While the files are larger than `maxBytes`, deletes the oldest 20% of the tier that holds the oldest data. Returns the deleted row count. */
 enforceCap(maxBytes:number,atMs=this.now()):number{
  let deleted=0;
  const settle=()=>{try{this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);PRAGMA incremental_vacuum');this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}catch{/* busy: next round */}};
  settle();
  for(let round=0;round<12&&this.sizeBytes()>maxBytes;round++){
   const nowSec=Math.floor(atMs/1000);
   let oldest:{tier:Tier;ts:number}|null=null;
   for(const tier of ['hour','minute','raw'] as const){
    const ts=this.db.prepare('SELECT min(ts) AS t FROM '+tier).get()?.t;
    if(ts!==null&&ts!==undefined&&(!oldest||Number(ts)<oldest.ts))oldest={tier,ts:Number(ts)};
   }
   if(!oldest)break;
   const cutoff=oldest.ts+Math.max(res(oldest.tier),Math.ceil((nowSec-oldest.ts)*0.2));
   this.db.exec('BEGIN');
   try{for(const info of this.ids.values())deleted+=Number(this.stmt('DELETE FROM '+oldest.tier+' WHERE series_id=? AND ts<?').run(info.id,cutoff).changes);this.db.exec('COMMIT');}
   catch(error){try{this.db.exec('ROLLBACK');}catch{/* already rolled back */}throw error;}
   settle();
  }
  if(deleted>0){this.lastCapAt=Math.floor(atMs/1000);this.sampleCount=undefined;}
  return deleted;
 }

 // ---- reading ------------------------------------------------------------------------------------------------------
 listSeries(name?:string):SeriesInfo[]{
  return [...this.ids.values()].filter(info=>!name||info.name===name).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:labelsJson(a.labels)<labelsJson(b.labels)?-1:1);
 }
 status():StoreStatus{
  const nowMs=this.now();
  if(!this.sampleCount||nowMs-this.sampleCount.at>60_000){
   const [raw,minute,hour]=(['raw','minute','hour'] as const).map(table=>Number(this.db.prepare('SELECT count(*) AS n FROM '+table).get()?.n??0));
   this.sampleCount={at:nowMs,value:(raw??0)+(minute??0)+(hour??0)};
  }
  return {path:this.path,sizeBytes:this.sizeBytes(),series:this.ids.size,samples:this.sampleCount.value,lastSampleAt:this.meta('last_sample'),schemaVersion,rejected:this.rejected,droppedSeries:this.droppedSeries,lastCapAt:this.lastCapAt};
 }
 /** The tier for a query: the coarsest tier that is at least as fine as `step` and still covers `from`; step is raised to the tier's resolution. */
 pickTier(from:number,step:number,retention:Retention,nowSec:number):{tier:Tier;step:number}{
  const keep:Record<Tier,number>={raw:retention.rawHours*3600,minute:retention.minuteDays*86400,hour:retention.hourDays*86400};
  const order:Tier[]=['raw','minute','hour'];
  let tier:Tier='raw';
  for(const candidate of order)if(tierRes[candidate]<=step||candidate==='raw')tier=candidate;
  while(tier!=='hour'&&nowSec-from>keep[tier])tier=order[order.indexOf(tier)+1]!;
  return {tier,step:Math.max(step,tierRes[tier])};
 }
 private entries(tier:Tier,id:number,from:number,to:number,watermarks:{minute:number|null;hour:number|null}):Entry[]{
  const read=(t:Tier,a:number,b:number)=>{
   const statement=this.arrayStmt(t==='raw'?'SELECT ts,v,v,v FROM raw WHERE series_id=? AND ts>=? AND ts<=? ORDER BY ts':'SELECT ts,avg,max,last FROM '+t+' WHERE series_id=? AND ts>=? AND ts<=? ORDER BY ts');
   return statement.all(id,a,b) as unknown as Entry[];
  };
  const rows=read(tier,from,to);
  // The newest, not yet rolled-up part comes from the finer tiers.
  if(tier==='hour'&&watermarks.hour!==null&&to>=watermarks.hour)rows.push(...read('minute',Math.max(from,watermarks.hour),to));
  if(tier!=='raw'&&watermarks.minute!==null&&to>=watermarks.minute)rows.push(...read('raw',Math.max(from,watermarks.minute),to));
  return rows;
 }
 query(input:QueryInput,retention:Retention=defaultRetention):QueryResult{
  const nowSec=Math.floor(this.now()/1000);
  const to=Math.floor(input.to),from=Math.floor(Math.min(input.from,to));
  const requested=Math.max(1,Math.ceil(input.step||0),Math.ceil((to-from)/maxQueryPoints));
  const picked=this.pickTier(from,requested,retention,nowSec),step=picked.step;
  const matched=this.listSeries(input.name).filter(info=>Object.entries(input.match??{}).every(([key,value])=>info.labels[key]===value));
  const truncated=matched.length>maxQuerySeries,chosen=matched.slice(0,maxQuerySeries);
  const marks={minute:this.meta('minute_done'),hour:this.meta('hour_done')};
  const lowest=Math.floor(from/step)*step,first=lowest-step; // one bucket earlier so a counter's first bucket has a predecessor
  const defaultAgg=(kind:SeriesKind):Aggregation=>kind==='counter'?'rate':'avg';
  const results:QueryResultSeries[]=[];
  const grouped=new Map<string,{labels:Record<string,string>;kinds:Set<SeriesKind>;cells:Map<number,{sum:number;count:number;max:number}>}>();
  const usedAgg=input.agg??(chosen[0]?defaultAgg(chosen[0].kind):'avg');
  for(const info of chosen){
   const rows=this.entries(picked.tier,info.id,Math.max(0,first),to,marks);
   if(!rows.length)continue;
   if(rows.length>1&&rows.some((row,i)=>i>0&&row[0]<rows[i-1]![0]))rows.sort((a,b)=>a[0]-b[0]);
   // Step buckets: mean of means, maximum, newest value.
   const buckets:{ts:number;avg:number;max:number;last:number}[]=[];
   let cursor:{ts:number;sum:number;count:number;max:number;last:number}|null=null;
   const close=()=>{if(cursor)buckets.push({ts:cursor.ts,avg:cursor.sum/cursor.count,max:cursor.max,last:cursor.last});};
   for(const row of rows){
    const b=Math.floor(row[0]/step)*step;
    if(!cursor||cursor.ts!==b){close();cursor={ts:b,sum:0,count:0,max:-Infinity,last:0};}
    cursor.sum+=row[1];cursor.count++;if(row[2]>cursor.max)cursor.max=row[2];cursor.last=row[3];
   }
   close();
   const agg=input.agg??defaultAgg(info.kind);
   const points:[number,number][]=[];
   if(info.kind==='counter'&&(agg==='rate'||agg==='sum')){
    for(let i=1;i<buckets.length;i++){
     const now=buckets[i]!,before=buckets[i-1]!;
     if(now.ts<lowest||now.ts-before.ts>3*step)continue;
     const delta=now.last>=before.last?now.last-before.last:now.last; // a drop is a counter reset
     points.push([now.ts*1000,agg==='rate'?delta/(now.ts-before.ts):delta]);
    }
   }else{
    for(const bucket of buckets){
     if(bucket.ts<lowest)continue;
     const value=info.kind==='counter'?bucket.last:agg==='max'?bucket.max:bucket.avg;
     points.push([bucket.ts*1000,value]);
    }
   }
   if(!points.length)continue;
   if(input.by){
    const labels=Object.fromEntries(input.by.map(key=>[key,info.labels[key]??'']));
    const key=labelsJson(labels);
    const group=grouped.get(key)??{labels,kinds:new Set<SeriesKind>(),cells:new Map()};group.kinds.add(info.kind);grouped.set(key,group);
    for(const [t,value] of points){const cell=group.cells.get(t)??{sum:0,count:0,max:-Infinity};cell.sum+=value;cell.count++;if(value>cell.max)cell.max=value;group.cells.set(t,cell);}
   }else results.push({name:info.name,labels:info.labels,kind:info.kind,points});
  }
  for(const group of grouped.values()){
   const sums=usedAgg==='rate'||usedAgg==='sum',points=[...group.cells].sort(([a],[b])=>a-b).map(([t,cell])=>[t,sums?cell.sum:usedAgg==='max'?cell.max:cell.sum/cell.count] as [number,number]);
   results.push({name:input.name,labels:group.labels,kind:group.kinds.size===1?[...group.kinds][0]!:'mixed',points});
  }
  return {tier:picked.tier,step,from,to,agg:usedAgg,truncated,series:results};
 }
}
const res=(tier:Tier)=>tierRes[tier];
