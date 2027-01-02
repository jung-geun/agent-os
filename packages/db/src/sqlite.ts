// postgres.js-compatible facade over node:sqlite (design: .qa/sqlite-port-design.md).
// One DatabaseSync connection per process. Transactions are serialised through an async mutex;
// statements from the transaction's own async chain (AsyncLocalStorage) join it, all other chains wait.
// Contention is diagnosable from the log: slow holds, slow waits (with the holder's call site) and
// busy/locked failures caused by another process emit pino-compatible JSON lines to a pluggable sink.
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {existsSync, writeFileSync, readdirSync, readFileSync} from 'node:fs';
import {relative} from 'node:path';
import {DatabaseSync, type StatementSync} from 'node:sqlite';
import {setImmediate as macrotask,setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {flattenCteChains, nestedTooDeep} from './cte-flatten.ts';
import {translate, translateExpression, SCALAR, LIST, type DecodeClass, type Hint, type Part, type Translation, type AdvisoryCall} from './dialect.ts';

export type Row=Record<string,any>;
export type RowList<T extends readonly unknown[]>=T&{count:number;command:string};
export interface PendingQuery<T extends readonly unknown[]> extends Promise<RowList<T>> {values():PendingQuery<unknown[][]>;execute():PendingQuery<T>}
export interface Listener {unlisten():Promise<void>;state:{state:'listening'}}
export interface Sql {
 <T extends readonly unknown[]=Row[]>(strings:TemplateStringsArray,...values:readonly unknown[]):PendingQuery<T>;
 /** `IN ${sql(list)}` value list, or a quoted identifier for a string. */
 (value:readonly unknown[]|string):Fragment;
 json(value:unknown):JsonParam;
 unsafe<T extends readonly unknown[]=Row[]>(text:string,params?:readonly unknown[]):PendingQuery<T>;
 begin<T>(fn:(sql:TransactionSql)=>T|Promise<T>):Promise<T>;
 listen(channel:string,listener:(payload:string)=>void):Promise<Listener>;
 reserve():Promise<ReservedSql>;
 end(options?:{timeout?:number}):Promise<void>;
}
export interface TransactionSql extends Sql {savepoint<T>(fn:(sql:TransactionSql)=>T|Promise<T>):Promise<T>}
export interface ReservedSql extends Sql {release():void}

export class JsonParam {readonly value:unknown;constructor(value:unknown){this.value=value;}}
export class Fragment {readonly list?:readonly unknown[];readonly identifier?:string;constructor(list?:readonly unknown[],identifier?:string){this.list=list;this.identifier=identifier;}}
export class DatabaseError extends Error {
 readonly code:string;readonly query?:string;
 constructor(message:string,code:string,query?:string,options?:ErrorOptions){super(message,options);this.name='DatabaseError';this.code=code;this.query=query;}
}

/** PostgreSQL jsonb key order: shorter UTF-8 byte length first, then bytewise. */
const jsonbKeyOrder=(a:string,b:string)=>Buffer.byteLength(a)-Buffer.byteLength(b)||Buffer.compare(Buffer.from(a),Buffer.from(b));
/** JSON text with jsonb canonical key order, so stored text equality matches jsonb equality and read-back key order matches PostgreSQL. */
export function canonicalJson(value:unknown):string {
 const write=(v:unknown,inArray:boolean):string|undefined=>{
  if(v!==null&&typeof v==='object'&&typeof (v as {toJSON?:unknown}).toJSON==='function')v=(v as {toJSON():unknown}).toJSON();
  if(v===undefined||typeof v==='function'||typeof v==='symbol')return inArray?'null':undefined;
  if(typeof v==='bigint')throw new TypeError('Do not know how to serialize a BigInt');
  if(v===null||typeof v!=='object')return JSON.stringify(v);
  if(Array.isArray(v))return '['+v.map(x=>write(x,true)).join(',')+']';
  const parts:string[]=[];for(const key of Object.keys(v).sort(jsonbKeyOrder)){const item=write((v as Record<string,unknown>)[key],false);if(item!==undefined)parts.push(JSON.stringify(key)+':'+item);}
  return '{'+parts.join(',')+'}';
 };
 return write(value,false)??'null';
}
function encode(v:unknown):null|number|bigint|string|Uint8Array {
 if(v===undefined||v===null)return null;
 if(typeof v==='string'||typeof v==='number'||typeof v==='bigint')return v;
 if(typeof v==='boolean')return v?1:0;
 if(v instanceof Date)return v.toISOString();
 if(v instanceof Uint8Array)return v;
 if(v instanceof JsonParam)return canonicalJson(v.value);
 if(typeof v==='object')return canonicalJson(v);
 throw new TypeError('Unsupported SQL parameter type '+typeof v);
}

const ISO=/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)$/;
function classOf(declared:string|null|undefined):DecodeClass {
 const t=(declared??'').trim().toLowerCase();
 if(!t)return 'raw';if(t.endsWith('[]'))return 'array';
 if(t==='boolean'||t==='bool')return 'bool';if(t==='bigint'||t==='int8'||t==='bigserial')return 'bigint';
 if(t==='integer'||t==='int'||t==='int4'||t==='int2'||t==='smallint'||t==='serial')return 'int';
 if(t.startsWith('numeric')||t.startsWith('decimal'))return 'numeric';
 if(t==='real'||t==='double precision'||t==='double'||t==='float4'||t==='float8')return 'real';
 if(t==='jsonb'||t==='json')return 'json';if(t.startsWith('timestamp'))return 'ts';
 if(t==='bytea'||t==='blob'||t==='vector')return 'bytes';
 return 'raw';
}
const raw=(v:unknown)=>typeof v==='bigint'?(v>=Number.MIN_SAFE_INTEGER&&v<=Number.MAX_SAFE_INTEGER?Number(v):String(v)):v instanceof Uint8Array&&!Buffer.isBuffer(v)?Buffer.from(v.buffer,v.byteOffset,v.byteLength):v;
/** postgres.js-shaped result array: `count`/`command` are non-enumerable, so rows compare like plain arrays. */
function rowList<T extends unknown[]>(rows:T,count:number,command:string):T&{count:number;command:string}{return Object.defineProperties(rows,{count:{value:count,writable:true},command:{value:command,writable:true}}) as T&{count:number;command:string};}
/** Value decoder for a class; `guarded` decoders (inferred, not declared) only convert values of the expected storage shape. */
function decoder(cls:DecodeClass,guarded:boolean):(v:unknown)=>unknown {
 switch(cls){
  case 'bool':return v=>typeof v==='bigint'||typeof v==='number'?(guarded&&v!=0&&v!=1?raw(v):v!=0):v;
  case 'bigint':return v=>typeof v==='bigint'||typeof v==='number'?String(v):v;
  case 'int':case 'real':return v=>typeof v==='bigint'?Number(v):v;
  case 'numeric':return v=>typeof v==='bigint'||typeof v==='number'?String(v):v;
  case 'json':return v=>{if(typeof v!=='string')return raw(v);try{return JSON.parse(v);}catch(error){if(guarded)return v;throw error;}};
  case 'array':return v=>{if(typeof v!=='string'||(guarded&&!v.startsWith('[')))return raw(v);return JSON.parse(v);};
  case 'ts':return v=>{if(typeof v!=='string'||(guarded&&!ISO.test(v)))return raw(v);const d=new Date(v);return Number.isNaN(d.getTime())?v:d;};
  case 'bytes':return raw;
  default:return raw;
 }
}
function mapError(error:unknown,query?:string):unknown {
 if(!(error instanceof Error)||(error as {code?:unknown}).code!=='ERR_SQLITE_ERROR')return error;
 const errcode=(error as {errcode?:number}).errcode??0;let message=error.message,code:string;
 switch(errcode){
  case 2067:case 1555:code='23505';break;
  case 787:code='23503';break;
  case 1299:code='23502';break;
  case 275:code='23514';break;
  case 1811:{const m=/^([0-9A-Z]{5}): ([\s\S]*)$/.exec(message);if(m){code=m[1]!;message=m[2]!;}else code='P0001';break;}
  case 5:case 261:case 517:case 6:case 262:code='55P03';break;
  default:code=/no such table/.test(message)?'42P01':/no such column/.test(message)?'42703':/no such function/.test(message)?'42883':/syntax error|incomplete input|unrecognized token/.test(message)?'42601':'SQLITE_'+errcode;
 }
 const mapped=new DatabaseError(message,code,query,{cause:error});(mapped as {errcode?:number}).errcode=errcode;return mapped;
}

/** Receives one pino-compatible JSON line (`{"level":40,"time":<ms>,"msg":...}`, no trailing newline) per diagnostic event. */
export type DiagnosticsSink=(line:string)=>void;
export interface DatabaseOptions {
 /** Warn once while a transaction still holds the connection after this many ms. */
 slowTransactionMs?:number;
 /** Warn once while a statement or transaction has waited this many ms for the connection. */
 slowWaitMs?:number;
 /** Warn when one statement ran (and so blocked the process) this many ms. */
 slowStatementMs?:number;
 /** Maximum time to retry another connection's transient write lock, without blocking the event loop. */
 busyTimeoutMs?:number;
 /** Minimum ms between busy/locked warnings; failures in between are counted as `suppressed`. */
 busyWarningIntervalMs?:number;
 /** Diagnostic line sink; defaults to process.stderr. */
 diagnostics?:DiagnosticsSink;
}
const DEFAULT_OPTIONS={slowTransactionMs:1000,slowWaitMs:1000,slowStatementMs:250,busyTimeoutMs:5000,busyWarningIntervalMs:10000};
const stderrSink:DiagnosticsSink=line=>{process.stderr.write(line+'\n');};
/** Captured entry-point stack; V8 formats it only when a diagnostic actually reads it. */
interface Site {stack?:string;text?:string}
function capture():Site{const limit=Error.stackTraceLimit;Error.stackTraceLimit=30;const site:Site={};Error.captureStackTrace(site);Error.stackTraceLimit=limit;return site;}
const DB_SOURCE=fileURLToPath(new URL('./',import.meta.url));
/** First three caller frames outside packages/db/src and Node internals, as file:line only (no function names, SQL or values). */
function callSite(site:Site|undefined):string{
 if(!site)return 'unknown';
 if(site.text!==undefined)return site.text;
 const frames:string[]=[];
 for(const line of (site.stack??'').split('\n')){
  const at=line.trim();if(!at.startsWith('at '))continue;
  const location=at.endsWith(')')?at.slice(at.lastIndexOf('(')+1,-1):at.replace(/^at (?:async )?/,'');
  const match=/^(.*):(\d+):\d+$/.exec(location);if(!match)continue;
  let file=match[1]!;
  if(file.startsWith('file://'))try{file=fileURLToPath(file);}catch{continue;}
  if(!file.startsWith('/')||file.startsWith(DB_SOURCE))continue;
  const short=relative(process.cwd(),file);
  frames.push((short.startsWith('..')?file:short)+':'+match[2]);
  if(frames.length===3)break;
 }
 return site.text=frames.join(' < ')||'unknown';
}
const elapsed=(since:number)=>Math.round(performance.now()-since);
/** SQLite errcode when the error is SQLITE_BUSY / SQLITE_LOCKED (any extended code): only another connection can hold the lock. */
function busyErrcode(error:unknown):number|undefined{
 if(typeof error!=='object'||error===null||!('errcode' in error)||typeof error.errcode!=='number')return undefined;
 const primary=error.errcode&0xff;return primary===5||primary===6?error.errcode:undefined;
}

// BUSY_SNAPSHOT requires a new transaction; LOCKED does not use SQLite's busy handler either.
const retryableBusy=(error:unknown)=>{const code=busyErrcode(error);return code===5||code===261;};
const busyBackoffMs=10;

interface Ctx {active:boolean;now:string;notices:{channel:string;payload:string}[];locks:Set<string>;sp:number}
interface Handle {ctx?:Ctx;owner:object}
interface Entry {stmt:StatementSync;columns:{name:string;type:string|null}[];decoders?:((v:unknown)=>unknown)[];hints?:Map<string,Hint>}
type Mode='objects'|'values';

class Query {
 promise?:Promise<unknown>;mode:Mode='objects';
 readonly db:SqliteDatabase;readonly handle:Handle;readonly strings:TemplateStringsArray|string;readonly args:readonly unknown[];
 /** Caller stack, captured only when the statement is created while another chain holds the connection. */
 readonly site?:Site;
 constructor(db:SqliteDatabase,handle:Handle,strings:TemplateStringsArray|string,args:readonly unknown[]){this.db=db;this.handle=handle;this.strings=strings;this.args=args;if(db.contended(handle))this.site=capture();}
 values(){this.mode='values';return this;}
 execute(){void this.then(undefined,()=>{});return this;}
 then<A=unknown,B=never>(onfulfilled?:((value:unknown)=>A|PromiseLike<A>)|null,onrejected?:((reason:unknown)=>B|PromiseLike<B>)|null):Promise<A|B>{return (this.promise??=this.db.run(this)).then(onfulfilled,onrejected);}
 catch<B=never>(onrejected?:((reason:unknown)=>B|PromiseLike<B>)|null){return this.then(undefined,onrejected);}
 finally(onfinally?:(()=>void)|null){return this.then().finally(onfinally);}
 get [Symbol.toStringTag](){return 'PendingQuery';}
 /** Sentinel source text and parameter values, inlining nested fragments. */
 source():{text:string;values:unknown[];qmark:boolean} {
  if(typeof this.strings==='string')return {text:this.strings,values:[...this.args],qmark:true};
  const out={text:'',values:[] as unknown[],qmark:false};build(this.strings,this.args,out);return out;
 }
}
function build(strings:readonly string[],args:readonly unknown[],out:{text:string;values:unknown[]}){
 strings.forEach((part,i)=>{
  out.text+=part;if(i>=args.length)return;const v=args[i];
  if(v instanceof Query&&typeof v.strings!=='string'){if(v.promise)throw new TypeError('An awaited query cannot be used as a fragment');build(v.strings,v.args,out);}
  else if(v instanceof Fragment&&v.list){out.text+='('+LIST+out.values.length+LIST+')';out.values.push(v.list);}
  else if(v instanceof Fragment)out.text+='"'+v.identifier!.replaceAll('"','""')+'"';
  else {out.text+=SCALAR+out.values.length+SCALAR;out.values.push(v);}
 });
}

export class SqliteDatabase {
 readonly raw:DatabaseSync;
 private readonly als=new AsyncLocalStorage<Ctx>();
 private readonly statements=new Map<string,Entry>();
 private readonly translations=new Map<string,Translation>();
 private readonly listeners=new Map<string,Set<(payload:string)=>void>>();
 private readonly locks=new Map<string,{owner:object;count:number;xact:boolean}>();
 private readonly lockWaiters=new Map<string,(()=>void)[]>();
 private advisoryWaiting=0;
 private held=false;private current?:Ctx;
 private readonly txWaiters:(()=>void)[]=[];private idleWaiters:(()=>void)[]=[];
 private clock='';private lastClock=0;private collected:{channel:string;payload:string}[]=[];
 private names?:Map<string,DecodeClass|null>;private jsonNames=new Set<string>();
 private closed=false;
 private readonly limits:typeof DEFAULT_OPTIONS;
 /** Contention diagnostics sink (one JSON line per event); replaceable at runtime. */
 diagnostics:DiagnosticsSink;
 private holder?:{site:Site;since:number;timer:NodeJS.Timeout;slow:boolean};
 private busyWarnedAt=-Infinity;private busySuppressed=0;
 readonly root:Handle={owner:{}};
 constructor(path:string,options:DatabaseOptions={}){
  const {diagnostics=stderrSink,...overrides}=options;
  this.limits={...DEFAULT_OPTIONS};
  for(const [key,value] of Object.entries(overrides) as [keyof typeof DEFAULT_OPTIONS,number|undefined][]){
   if(!(key in DEFAULT_OPTIONS))throw new TypeError('Unknown database option '+key);
   if(value===undefined)continue;
   if(!Number.isSafeInteger(value)||value<0)throw new TypeError('Database option '+key+' must be a non-negative integer');
   this.limits[key]=value;
  }
  this.diagnostics=diagnostics;
  if(path!==':memory:'&&!existsSync(path))writeFileSync(path,'',{mode:0o600,flag:'wx'});
  this.raw=new DatabaseSync(path);
  this.raw.exec('PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=0;PRAGMA trusted_schema=OFF;');
  const fn=(name:string,impl:(...args:any[])=>unknown,varargs=false)=>this.raw.function(name,{varargs,directOnly:true,deterministic:false},impl as (...args:unknown[])=>null);
  fn('now',()=>this.clock||this.tick());
  fn('aos_clock',()=>this.tick());
  fn('gen_random_uuid',()=>randomUUID());
  fn('aos_ts_add',(ts:unknown,ms:unknown)=>ts===null||ms===null?null:new Date(Date.parse(String(ts))+Number(ms)).toISOString());
  fn('aos_timestamptz',(v:unknown)=>{if(v===null)return null;const d=new Date(typeof v==='number'?v:String(v));if(Number.isNaN(d.getTime()))throw new DatabaseError('invalid input syntax for type timestamp with time zone: '+JSON.stringify(v),'22007');return d.toISOString();});
  const parse=(j:unknown)=>{if(j===null)return undefined;if(typeof j!=='string')return j;try{return JSON.parse(j);}catch{throw new DatabaseError('invalid input syntax for type json','22P02');}};
  fn('aos_jsonb_text',(j:unknown,key:unknown)=>{const doc=parse(j);if(doc===undefined||doc===null||typeof doc!=='object')return null;
   const v=Array.isArray(doc)?typeof key==='number'?doc.at(key):undefined:typeof key==='string'||typeof key==='number'?(doc as Record<string,unknown>)[String(key)]:undefined;
   return v===undefined||v===null?null:typeof v==='string'?v:typeof v==='object'?canonicalJson(v):String(v);});
  const has=(doc:unknown,key:unknown)=>typeof key==='string'&&(Array.isArray(doc)?doc.includes(key):doc!==null&&typeof doc==='object'&&Object.hasOwn(doc,key));
  fn('aos_jsonb_exists',(j:unknown,key:unknown)=>has(parse(j),key)?1:0);
  fn('aos_jsonb_exists_any',(j:unknown,keys:unknown)=>{const doc=parse(j),list=parse(keys);return Array.isArray(list)&&list.some(k=>has(doc,k))?1:0;});
  fn('aos_jsonb_exists_all',(j:unknown,keys:unknown)=>{const doc=parse(j),list=parse(keys);return Array.isArray(list)&&list.every(k=>has(doc,k))?1:0;});
  const pick=(sign:number)=>(...args:unknown[])=>{let best:unknown=null;for(const v of args)if(v!==null&&(best===null||compare(v,best)*sign>0))best=v;return best;};
  fn('greatest',pick(1),true);fn('least',pick(-1),true);
  fn('hashtextextended',(text:unknown,seed:unknown)=>String(seed)+':'+String(text));
  fn('pg_notify',(channel:unknown,payload:unknown)=>{this.collected.push({channel:String(channel),payload:payload===null?'':String(payload)});return null;});
  fn('aos_pg_stat_activity',()=>{
   const rows:{datname:string;wait_event:string;pid:number}[]=[];
   for(let i=0;i<this.advisoryWaiting;i++)rows.push({datname:'main',wait_event:'advisory',pid:process.pid});
   const event=this.current&&this.current.locks.size?'advisory':'transactionid';
   for(let i=0;i<this.txWaiters.length+this.idleWaiters.length;i++)rows.push({datname:'main',wait_event:event,pid:process.pid});
   return JSON.stringify(rows);
  });
 }
 private tick(){const t=Math.max(Date.now(),this.lastClock);this.lastClock=t;return new Date(t).toISOString();}

 sql(handle:Handle):Sql {
  const sql=((first:unknown,...rest:unknown[])=>{
   if(Array.isArray(first)&&'raw' in first)return new Query(this,handle,first as unknown as TemplateStringsArray,rest);
   if(Array.isArray(first))return new Fragment(first);
   if(typeof first==='string')return new Fragment(undefined,first);
   throw new TypeError('Unsupported sql() helper argument');
  }) as unknown as TransactionSql&ReservedSql;
  sql.json=value=>new JsonParam(value);
  sql.unsafe=((text:string,params:readonly unknown[]=[])=>new Query(this,handle,text,params)) as Sql['unsafe'];
  sql.begin=fn=>handle.ctx?this.savepoint(handle.ctx,fn):this.transaction(fn);
  if(handle.ctx){const ctx=handle.ctx;sql.savepoint=fn=>this.savepoint(ctx,fn);}
  sql.listen=async(channel,listener)=>{const set=this.listeners.get(channel)??new Set();set.add(listener);this.listeners.set(channel,set);return {state:{state:'listening'},unlisten:async()=>{set.delete(listener);if(!set.size)this.listeners.delete(channel);}};};
  // Releasing a reserved handle drops every session advisory lock it still owns.
  sql.reserve=async()=>{const owner={},reserved=this.sql({owner}) as ReservedSql;reserved.release=()=>{for(const [key,held] of [...this.locks])if(held.owner===owner&&!held.xact)this.freeLock(key);};return reserved;};
  sql.end=()=>this.close();
  return sql;
 }

 /** Run fn in a serialised transaction; joins as a SAVEPOINT when called from inside the active transaction's chain. */
 async transaction<T>(fn:(sql:TransactionSql)=>T|Promise<T>,begin:'BEGIN IMMEDIATE'|'BEGIN DEFERRED'='BEGIN IMMEDIATE'):Promise<T> {
  const store=this.als.getStore();
  if(store?.active&&store===this.current)return this.savepoint(store,fn);
  if(this.closed)throw new DatabaseError('Database is closed','08003');
  const site=capture();
  await this.acquire(site);
  this.hold(site);
  try{await this.retryBoundary(begin);}catch(error){this.unhold();this.release();throw this.fail(error,begin,site);}
  const ctx:Ctx={active:true,now:this.tick(),notices:[],locks:new Set(),sp:0};
  this.current=ctx;let committed=false;
  try{
   const result=await this.als.run(ctx,()=>fn(this.sql({ctx,owner:this.root.owner}) as TransactionSql));
   ctx.active=false; // Late queries must not join once COMMIT has started.
   try{await this.retryBoundary('COMMIT');}catch(error){throw this.fail(error,'COMMIT',site);}
   committed=true;return result;
  }finally{
   if(!committed&&this.raw.isTransaction)try{this.raw.exec('ROLLBACK');}catch{/* connection already outside a transaction */}
   ctx.active=false;this.current=undefined;
   for(const key of ctx.locks)this.freeLock(key);
   this.unhold();
   this.release();
   if(committed)this.deliver(ctx.notices);
  }
 }
 /** Retry only while BEGIN has not started or COMMIT still owns the same transaction. Never replay fn. */
 private async retryBoundary(sql:'BEGIN IMMEDIATE'|'BEGIN DEFERRED'|'COMMIT'){
  const deadline=performance.now()+this.limits.busyTimeoutMs;
  for(;;){
   try{this.raw.exec(sql);return;}
   catch(error){
    const remaining=deadline-performance.now();
    if(!retryableBusy(error)||remaining<=0||this.raw.isTransaction!==(sql==='COMMIT'))throw error;
    await delay(Math.min(remaining,busyBackoffMs));
   }
  }
 }
 async savepoint<T>(ctx:Ctx,fn:(sql:TransactionSql)=>T|Promise<T>):Promise<T> {
  if(!ctx.active)throw new DatabaseError('Transaction has already completed','25000');
  const name='aos_sp_'+(++ctx.sp),mark=ctx.notices.length;
  this.raw.exec('SAVEPOINT '+name);
  try{const result=await fn(this.sql({ctx,owner:this.root.owner}) as TransactionSql);if(ctx.active)this.raw.exec('RELEASE '+name);return result;}
  catch(error){if(ctx.active){try{this.raw.exec('ROLLBACK TO '+name);this.raw.exec('RELEASE '+name);}catch{/* outer transaction already ended */}ctx.notices.length=mark;}throw error;}
 }
 private acquire(site:Site):Promise<void>{
  if(!this.held&&!this.txWaiters.length){this.held=true;return Promise.resolve();}
  const timer=this.waiting('transaction',site),{promise,resolve}=Promise.withResolvers<void>();
  this.txWaiters.push(()=>{clearTimeout(timer);resolve();});
  return promise;
 }
 private release(){
  this.held=false;const idle=this.idleWaiters;this.idleWaiters=[];for(const resolve of idle)resolve();
  queueMicrotask(()=>{if(!this.held&&this.txWaiters.length){this.held=true;this.txWaiters.shift()!();}});
 }
 /** True when a statement created now on this handle would have to wait for another chain's transaction. */
 contended(handle:Handle):boolean{return this.held&&!handle.ctx&&(!this.current||this.als.getStore()!==this.current);}
 private emit(level:number,msg:string,fields:Record<string,unknown>){
  try{this.diagnostics(JSON.stringify({level,time:Date.now(),msg,...fields}));}catch{/* diagnostics must never affect database work */}
 }
 /** Arm the slow-hold warning for the transaction that just acquired the connection. */
 private hold(site:Site){
  const since=performance.now();
  const holder={site,since,slow:false,timer:setTimeout(()=>{
   holder.slow=true;
   this.emit(40,'sqlite transaction held the connection',{holdMs:elapsed(since),callSite:callSite(site),waiters:this.txWaiters.length+this.idleWaiters.length});
  },this.limits.slowTransactionMs)};
  holder.timer.unref();this.holder=holder;
 }
 private unhold(){
  const holder=this.holder;if(!holder)return;
  this.holder=undefined;clearTimeout(holder.timer);
  if(holder.slow)this.emit(30,'sqlite slow transaction released the connection',{holdMs:elapsed(holder.since),callSite:callSite(holder.site)});
 }
 /** Arm the slow-wait warning for a statement or transaction queued behind the current holder; the caller clears it. */
 private waiting(kind:'statement'|'transaction',site:Site):NodeJS.Timeout{
  const since=performance.now();
  const timer=setTimeout(()=>{
   const holder=this.holder;
   this.emit(40,'sqlite '+kind+' waited for the connection',{waitMs:elapsed(since),callSite:callSite(site),holderCallSite:callSite(holder?.site),holdMs:holder?elapsed(holder.since):undefined,waiters:this.txWaiters.length+this.idleWaiters.length});
  },this.limits.slowWaitMs);
  timer.unref();return timer;
 }
 /** Map a SQLite error, warning (rate-limited) when another process's lock caused it. */
 private fail(error:unknown,query:string,site:Site):unknown{
  const mapped=mapError(error,query),errcode=busyErrcode(mapped);
  if(errcode!==undefined&&this.busyDue())this.warnBusy(errcode,site);
  return mapped;
 }
 private busyDue():boolean{
  const now=performance.now();
  if(now-this.busyWarnedAt<this.limits.busyWarningIntervalMs){this.busySuppressed++;return false;}
  this.busyWarnedAt=now;return true;
 }
 private warnBusy(errcode:number,site:Site){
  const suppressed=this.busySuppressed;this.busySuppressed=0;
  this.emit(40,'sqlite statement failed: database busy or locked by another connection',{code:(errcode&0xff)===5?'SQLITE_BUSY':'SQLITE_LOCKED',errcode,callSite:callSite(site),busyTimeoutMs:this.limits.busyTimeoutMs,suppressed});
 }
 private deliver(notices:{channel:string;payload:string}[]){
  if(!notices.length)return;
  this.als.exit(()=>setImmediate(()=>{for(const {channel,payload} of notices)for(const listener of [...this.listeners.get(channel)??[]])try{listener(payload);}catch{/* listener errors must not break delivery */}}));
 }
 /** Run work joined to the caller's transaction, or once no other chain holds the connection. */
 private async schedule<T>(handle:Handle,work:(ctx:Ctx|undefined)=>T|Promise<T>,catalog=false,site?:Site,retryStatement=false):Promise<T> {
  if(this.closed)throw new DatabaseError('Database is closed','08003');
  let timer:NodeJS.Timeout|undefined;
  try{
   if(handle.ctx){if(!handle.ctx.active)throw new DatabaseError('Transaction has already completed','25000');return work(handle.ctx);}
   for(;;){
    const store=this.als.getStore();
    if(store?.active&&store===this.current)return work(store);
    if(!this.held||catalog){
     try{return work(undefined);}
     catch(error){
      if(!retryStatement||this.held||this.raw.isTransaction||!retryableBusy(error))throw error;
      if(!this.limits.busyTimeoutMs)throw error;
      // Keep ownership across retries so a local transaction cannot interleave and close() drains the write.
      this.held=true;this.hold(site??capture());
      try{return await this.retryStandalone(()=>work(undefined),error);}
      finally{this.unhold();this.release();}
     }
    }
    timer??=this.waiting('statement',site??capture());
    await new Promise<void>(resolve=>this.idleWaiters.push(resolve));
    if(this.closed)throw new DatabaseError('Database is closed','08003');
   }
  }catch(error){
   // After one macrotask the awaiting caller's promise chain is linked, so V8 appends its async frames to the capture.
   const errcode=busyErrcode(error);
   if(errcode!==undefined&&this.busyDue()){if(!site)await macrotask();this.warnBusy(errcode,site??capture());}
   throw error;
  }finally{clearTimeout(timer);}
 }

 private async retryStandalone<T>(work:()=>T|Promise<T>,error:unknown):Promise<T>{
  const deadline=performance.now()+this.limits.busyTimeoutMs;
  for(;;){
   const remaining=deadline-performance.now();
   if(remaining<=0)throw error;
   await delay(Math.min(remaining,busyBackoffMs));
   try{return work();}
   catch(next){if(this.raw.isTransaction||!retryableBusy(next))throw next;error=next;}
  }
 }

 translate(text:string,qmark:boolean):Translation {
  const key=(qmark?'q':'t')+text;let tr=this.translations.get(key);
  if(!tr){this.schema();tr=translate(text,qmark,this.jsonNames);if(this.translations.size>4000)this.translations.clear();this.translations.set(key,tr);}
  return tr;
 }
 async run(query:Query):Promise<unknown> {
  const {text,values,qmark}=query.source(),tr=this.translate(text,qmark);
  switch(tr.kind){
   case 'noop':return rowList([],0,'SET');
   case 'multi':{
    if(values.length)throw new DatabaseError('Multi-statement SQL cannot take parameters','42601',text);
    const work=()=>{try{this.raw.exec(text);}catch(error){throw mapError(error,text);}finally{this.invalidate();}return rowList([],0,'MULTI');};
    if(query.handle.ctx)return this.savepoint(query.handle.ctx,work);
    const store=this.als.getStore();if(store?.active&&store===this.current)return this.savepoint(store,work);
    return this.transaction(work);
   }
   case 'advisory':return this.schedule(query.handle,ctx=>this.advisory(tr.advisory!,values,qmark,query,ctx),false,query.site);
   default:{
    let ranMs=0;
    const result=await this.schedule(query.handle,ctx=>{const since=performance.now();try{return this.statement(tr,values,query.mode,ctx);}finally{ranMs=elapsed(since);}},tr.catalog,query.site,true);
    // As in schedule: after one macrotask the awaiting caller is part of the captured stack.
    if(ranMs>=this.limits.slowStatementMs){if(!query.site)await macrotask();this.emit(40,'sqlite statement blocked the process',{ranMs,callSite:callSite(query.site??capture())});}
    return result;
   }
  }
 }
 private bind(parts:Part[],values:readonly unknown[]):{sql:string;params:(null|number|bigint|string|Uint8Array)[]} {
  let sql='';const params:(null|number|bigint|string|Uint8Array)[]=[];
  for(const part of parts){
   if(typeof part==='string'){sql+=part;continue;}
   if(part.param>=values.length)throw new DatabaseError('Missing parameter '+(part.param+1),'08P01');
   const v=values[part.param];
   if(part.list){if(!Array.isArray(v))throw new DatabaseError('IN/ANY expects an array parameter','22023');sql+=v.map(()=>'?').join(',');for(const item of v)params.push(encode(item));}
   else {sql+='?';params.push(encode(v));}
  }
  return {sql,params};
 }
 private entry(sql:string):Entry {
  let entry=this.statements.get(sql);
  if(entry){this.statements.delete(sql);this.statements.set(sql,entry);return entry;}
  const stmt=this.raw.prepare(sql);
  entry={stmt,columns:stmt.columns().map(c=>({name:c.name,type:c.type}))};
  this.statements.set(sql,entry);
  if(this.statements.size>1000){const [oldest]=this.statements.keys();this.statements.get(oldest!)?.stmt.close?.();this.statements.delete(oldest!);}
  return entry;
 }
 private statement(tr:Translation,values:readonly unknown[],mode:Mode,ctx:Ctx|undefined) {
  const {sql,params}=this.bind(tr.parts,values);
  this.clock=ctx?ctx.now:this.tick();this.collected=[];
  let busy=false;
  try{
   let entry:Entry;try{entry=this.entry(sql);}catch(error){throw mapError(error,sql);}
   const command=/^\s*(?:WITH\b[\s\S]*?\)\s*)?([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase()??'';
   if(tr.kind==='raw'){try{entry.stmt.run(...params);}catch(error){throw mapError(error,sql);}finally{if(tr.ddl)this.invalidate();}return rowList([],0,command);}
   if(!entry.columns.length){let changes:number|bigint;try{changes=entry.stmt.run(...params).changes;}catch(error){throw mapError(error,sql);}return rowList([],Number(changes),command);}
   entry.stmt.setReadBigInts(true);entry.stmt.setReturnArrays(true);
   let rows:unknown[][];try{rows=entry.stmt.all(...params) as unknown as unknown[][];}catch(error){throw mapError(error,sql);}
   // SQLite can reprepare after another connection adds a column. The statement now returns the new
   // shape but our cached columns/decoders may still describe the old one. Refresh without rerunning it.
   if(rows.length&&rows[0]!.length!==entry.columns.length){
    entry.columns=entry.stmt.columns().map(c=>({name:c.name,type:c.type}));entry.decoders=undefined;
   }
   const decoders=this.decoders(entry,tr.hints);
   for(const row of rows)for(let i=0;i<row.length;i++)row[i]=decoders[i]!(row[i]);
   const out=mode==='values'?rows:rows.map(row=>{const o:Row={};entry.columns.forEach((c,i)=>{o[c.name]=row[i];});return o;});
   return rowList(out,out.length,command);
  }catch(error){busy=retryableBusy(error);throw error;}finally{
   this.clock='';const notices=this.collected;this.collected=[];
   if(!busy&&notices.length){if(ctx)ctx.notices.push(...notices);else this.deliver(notices);}
  }
 }
 private decoders(entry:Entry,hints:Map<string,Hint>):((v:unknown)=>unknown)[] {
  if(entry.decoders&&entry.hints===hints)return entry.decoders;
  entry.hints=hints;
  return entry.decoders=entry.columns.map(c=>{
   if(c.type)return decoder(classOf(c.type),false);
   const hint=hints.get(c.name);if(!hint)return raw;
   const cls='cls' in hint?hint.cls:this.nameClass(hint.name);
   return cls?decoder(cls,true):raw;
  });
 }
 /** Column-name type facts from the live schema (rebuilt after DDL). */
 private schema(){
  if(this.names)return;
  this.names=new Map();this.jsonNames=new Set();
  const rows=this.raw.prepare("SELECT p.name AS name,p.type AS type FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'").all() as {name:string;type:string}[];
  for(const row of rows){const cls=classOf(row.type),prior=this.names.get(row.name);this.names.set(row.name,prior===undefined||prior===cls?cls:null);if(cls==='json'||cls==='array')this.jsonNames.add(row.name);}
 }
 /** Decode class of a column name if every table declaring it agrees (inferred results only). */
 private nameClass(name:string):DecodeClass|undefined{this.schema();return this.names!.get(name)??undefined;}
 private invalidate(){this.names=undefined;this.translations.clear();for(const entry of this.statements.values())entry.decoders=undefined;}

 private freeLock(key:string){this.locks.delete(key);const waiters=this.lockWaiters.get(key);if(waiters){this.lockWaiters.delete(key);for(const resolve of waiters)resolve();}}
 private async waitLock(key:string){this.advisoryWaiting++;try{await new Promise<void>(resolve=>{const list=this.lockWaiters.get(key)??[];list.push(resolve);this.lockWaiters.set(key,list);});}finally{this.advisoryWaiting--;}}
 /** In-process advisory locks: session locks belong to the sql/reserve() handle, xact locks to the transaction. */
 private async advisory(calls:AdvisoryCall[],values:readonly unknown[],qmark:boolean,query:Query,ctx:Ctx|undefined) {
  const keys=calls.map(call=>{
   const {sql,params}=this.bind(translateExpression(call.arg,qmark),values);
   let entry:Entry;try{entry=this.entry('SELECT '+sql);}catch(error){throw mapError(error,sql);}
   entry.stmt.setReadBigInts(true);entry.stmt.setReturnArrays(true);
   const [value]=(entry.stmt.get(...params) as unknown as unknown[]);return String(value);
  });
  const row:Row={},owner=query.handle.owner;
  const blocked=(key:string)=>new DatabaseError('Advisory lock '+key+' is held outside this transaction; waiting inside a serialised SQLite transaction would deadlock','55P03');
  for(const [index,call] of calls.entries()){
   const key=keys[index]!;let result:unknown='';
   switch(call.fn){
    case 'pg_advisory_lock':for(;;){const held=this.locks.get(key);if(!held){this.locks.set(key,{owner,count:1,xact:false});break;}if(held.owner===owner&&!held.xact){held.count++;break;}if(ctx)throw blocked(key);await this.waitLock(key);}break;
    case 'pg_try_advisory_lock':{const held=this.locks.get(key);if(!held)this.locks.set(key,{owner,count:1,xact:false});else if(held.owner===owner&&!held.xact)held.count++;result=!held||(held.owner===owner&&!held.xact);break;}
    case 'pg_advisory_unlock':{const held=this.locks.get(key);result=!!held&&held.owner===owner&&!held.xact;if(result&&--held!.count===0)this.freeLock(key);break;}
    case 'pg_advisory_unlock_all':for(const [k,held] of [...this.locks])if(held.owner===owner&&!held.xact)this.freeLock(k);break;
    case 'pg_advisory_xact_lock':for(;;){const held=this.locks.get(key);if(!held){if(ctx){this.locks.set(key,{owner:ctx,count:1,xact:true});ctx.locks.add(key);}break;}if(held.owner===ctx)break;if(ctx)throw blocked(key);await this.waitLock(key);}break;
    case 'pg_try_advisory_xact_lock':{const held=this.locks.get(key);if(!held&&ctx){this.locks.set(key,{owner:ctx,count:1,xact:true});ctx.locks.add(key);}result=!held||held.owner===ctx;break;}
   }
   row[call.alias]=result;
  }
  return rowList(query.mode==='values'?[Object.values(row)]:[row],1,'SELECT');
 }
 async close():Promise<void> {
  if(this.closed)return;
  while(this.held||this.txWaiters.length)await new Promise<void>(resolve=>this.idleWaiters.push(resolve));
  this.closed=true;for(const resolve of this.idleWaiters.splice(0))resolve();
  for(const entry of this.statements.values())entry.stmt.close?.();this.statements.clear();
  this.raw.close();
 }
 /** Apply packages/db/migrations/*.sql in order, each in its own transaction, recording aos_migrations. */
 async migrate(dir=fileURLToPath(new URL('../migrations/',import.meta.url))):Promise<void> {
  await this.transaction(()=>{this.raw.exec("CREATE TABLE IF NOT EXISTS aos_migrations (name text NOT NULL PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))");});
  for(const name of readdirSync(dir).filter(v=>v.endsWith('.sql')).sort()){
   await this.transaction(()=>{
    if(this.raw.prepare('SELECT 1 FROM aos_migrations WHERE name=?').get(name))return;
    const text=readFileSync(dir+'/'+name,'utf8');
    try{
     // SQLite 3.54+ (Node 24.24+) refuses long CTE chains that 3.53 accepts (cte-flatten.ts): the released file stays as it is and,
     // only on that error, its equivalent TEMP-table form runs instead. The savepoint undoes whatever ran before the failure.
     this.raw.exec('SAVEPOINT aos_migration_attempt');
     try{this.raw.exec(text);this.raw.exec('RELEASE aos_migration_attempt');}
     catch(error){
      this.raw.exec('ROLLBACK TO aos_migration_attempt');this.raw.exec('RELEASE aos_migration_attempt');
      const flat=nestedTooDeep(error)?flattenCteChains(text):null;
      if(!flat)throw error;
      this.raw.exec(flat);
     }
    }catch(error){throw Object.assign(mapError(error,name) as Error,{migration:name});}
    this.raw.prepare('INSERT INTO aos_migrations(name,applied_at) VALUES(?,?)').run(name,this.tick());
   });
  }
  this.invalidate();
 }
}
/** SQLite cross-type ordering (NULL < numbers < text < blobs) with numeric/text comparison inside a class. */
function compare(a:unknown,b:unknown):number {
 const rank=(v:unknown)=>typeof v==='number'||typeof v==='bigint'?1:typeof v==='string'?2:3;
 const ra=rank(a),rb=rank(b);if(ra!==rb)return ra-rb;
 if(ra===1)return Number(a)-Number(b);
 if(ra===2)return (a as string)<(b as string)?-1:(a as string)>(b as string)?1:0;
 return Buffer.compare(Buffer.from(a as Uint8Array),Buffer.from(b as Uint8Array));
}
