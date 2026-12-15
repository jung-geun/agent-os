import {constants} from 'node:fs';
import {chmod,link,lstat,mkdtemp,open,readdir,rm,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {DatabaseSync,type StatementSync} from 'node:sqlite';
import postgres from 'postgres';
import {Database,canonicalJson} from '@agent-os/db';
import {defaultHome,loadConfig,readPrivateConfig,PrivateStore} from '../apps/control/src/config.ts';
import {inspectService} from './services.ts';

/**
 * One-time conversion of a pre-SQLite installation: reads the PostgreSQL Control database inside one
 * REPEATABLE READ READ ONLY transaction (never writes it), builds a fresh SQLite file through the facade's
 * Database.migrate(), copies every row with typed encoding and proves equality per table with canonical-JSON
 * checksums computed by the same canonicaliser from both engines. Reports contain counts and hashes only, never row data.
 */
export type Kind='text'|'int'|'int64'|'bool'|'timestamp'|'json'|'vector';
/** SQLite declared type -> value kind (design decision 2). Unknown declarations are refused, never guessed. */
export function sqliteKind(declared:string):Kind{
 const type=declared.trim().toLowerCase();
 if(type.endsWith('[]')||type==='jsonb'||type==='json')return 'json';
 const kinds:Record<string,Kind>={text:'text',uuid:'text',inet:'text',integer:'int',int:'int',bigint:'int64',boolean:'bool',timestamptz:'timestamp',vector:'vector'};
 const kind=kinds[type];if(!kind)throw new Error('Unsupported SQLite declared type: '+declared);return kind;
}
/** int8 may land in an INTEGER rowid alias (identity columns); both integer kinds compare as exact decimal strings. */
const compatible:Record<Kind,(udt:string)=>boolean>={text:udt=>['text','uuid','inet','varchar'].includes(udt),int:udt=>['int4','int2','int8'].includes(udt),int64:udt=>['int8','int4'].includes(udt),bool:udt=>udt==='bool',timestamp:udt=>udt==='timestamptz',json:udt=>udt==='jsonb'||udt==='json'||udt.startsWith('_'),vector:udt=>udt==='vector'};
const quote=(name:string)=>'"'+name.replaceAll('"','""')+'"';
/** INTEGER columns are read as bigint so int8 values beyond 2^53 are compared exactly. */
const bigints=(statement:StatementSync)=>{statement.setReadBigInts(true);return statement;};
/** PostgreSQL select expression yielding a text/number/boolean the codecs below understand exactly (no client-side Date or float parsing). */
function pgExpression(column:string,udt:string){
 const c=quote(column);
 if(udt==='timestamptz')return `CASE WHEN ${c} IS NULL THEN NULL WHEN isfinite(${c}) THEN to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US') ELSE 'non-finite' END AS ${c}`;
 if(udt==='jsonb'||udt==='json')return `${c}::text AS ${c}`;
 if(udt.startsWith('_'))return `to_jsonb(${c})::text AS ${c}`;
 // inet::text would append the /32 netmask; the type's own output (what postgres.js returned to Control) has none.
 if(['int4','int2','bool','text','varchar','uuid','inet'].includes(udt))return c;
 return `${c}::text AS ${c}`;
}
const TIMESTAMP=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{3})(\d{3})$/;
/** Truncates PostgreSQL microseconds to the facade's millisecond ISO form; reports whether precision was lost. */
export function pgTimestamp(text:string):{iso:string;truncated:boolean}{const match=TIMESTAMP.exec(text);if(!match)throw new Error('Unsupported PostgreSQL timestamp value: '+text);return {iso:match[1]+'.'+match[2]+'Z',truncated:match[3]!=='000'};}
/** JSON numbers JavaScript cannot represent exactly would silently change; refuse them instead of migrating altered data. */
export function losslessJson(text:string):unknown{
 let lossy=false;
 const value=JSON.parse(text,(_key,parsed,context?:{source?:string})=>{if(typeof parsed==='number'&&context?.source!==undefined){const source=context.source;if(/^-?\d+$/.test(source)?!Number.isSafeInteger(parsed):source.replace(/[-+.]|e.*$/gi,'').replace(/^0+/,'').length>15&&String(parsed)!==source)lossy=true;}return parsed;});
 if(lossy)throw new Error('JSON value contains a number JavaScript cannot represent exactly');return value;
}
export function pgVector(text:string):Float32Array{if(!/^\[[^\]]*\]$/.test(text))throw new Error('Unsupported vector text');const values=text.slice(1,-1).split(',').map(Number);if(values.some(value=>!Number.isFinite(value)))throw new Error('Vector contains a non-finite value');return Float32Array.from(values);}
/** knowledge_chunks.embedding contract: little-endian float32 BLOB; NULL stays NULL. */
export function vectorBlob(vector:Float32Array):Buffer{const bytes=Buffer.alloc(vector.length*4),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);vector.forEach((value,index)=>view.setFloat32(index*4,value,true));return bytes;}
function blobVector(blob:Uint8Array):number[]{if(blob.byteLength%4)throw new Error('Vector BLOB length is not a float32 multiple');const view=new DataView(blob.buffer,blob.byteOffset,blob.byteLength);return Array.from({length:blob.byteLength/4},(_,index)=>view.getFloat32(index*4,true));}
/** PostgreSQL value (as selected by pgExpression) -> SQLite parameter plus its canonical form. */
export function encodePg(kind:Kind,value:unknown):{param:null|string|number|bigint|Buffer;canonical:unknown;truncated?:boolean}{
 if(value===null||value===undefined)return {param:null,canonical:null};
 switch(kind){
  case 'text':return {param:String(value),canonical:String(value)};
  case 'int':case 'int64':{const text=String(value);if(!/^-?\d+$/.test(text))throw new Error('Unexpected integer value');const exact=BigInt(text);return {param:exact,canonical:exact.toString()};}
  case 'bool':{if(typeof value!=='boolean')throw new Error('Unexpected boolean value');return {param:value?1:0,canonical:value};}
  case 'timestamp':{const {iso,truncated}=pgTimestamp(String(value));return {param:iso,canonical:iso,truncated};}
  // The facade's sql.json form (PostgreSQL jsonb key order, compact) so migrated and app-written JSON compare equal as text.
  case 'json':{const text=canonicalJson(losslessJson(String(value)));return {param:text,canonical:text};}
  case 'vector':{const vector=pgVector(String(value));return {param:vectorBlob(vector),canonical:Array.from(vector)};}
 }
}
/** Raw node:sqlite value (read with readBigInts) -> canonical form; strict about the stored representation. */
export function canonicalSqlite(kind:Kind,value:unknown):unknown{
 if(value===null)return null;
 switch(kind){
  case 'text':if(typeof value!=='string')throw new Error('Stored text is not TEXT');return value;
  case 'int':case 'int64':if(typeof value!=='bigint')throw new Error('Stored integer is not INTEGER');return value.toString();
  case 'bool':if(value!==0n&&value!==1n)throw new Error('Stored boolean is not 0/1');return value===1n;
  case 'timestamp':if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))throw new Error('Stored timestamp is not millisecond ISO UTC');return value;
  case 'json':if(typeof value!=='string')throw new Error('Stored JSON is not TEXT');return value;
  case 'vector':if(!(value instanceof Uint8Array))throw new Error('Stored vector is not a BLOB');return blobVector(value);
 }
}
const digestRows=(rows:string[])=>{const hash=createHash('sha256');for(const row of rows.sort())hash.update(row+'\n');return hash.digest('hex');};
const rowKey=(columns:{name:string}[],values:unknown[])=>JSON.stringify(columns.map((column,index)=>[column.name,values[index]]));
type Column={name:string;kind:Kind;udt:string};
type TableProof={name:string;rows_pg:number;rows_sqlite:number;sha256_pg:string;sha256_sqlite:string;equal:boolean;only_pg:number;only_sqlite:number;timestamps_truncated:number};
type SequenceProof={table:string;column:string;pg_last_value:string|null;pg_is_called:boolean;pg_next:string;max_stored:string|null;sqlite_next:string;collision_free:boolean;reuses_unused_pg_values:boolean;mechanism:string};
export interface MigrationReport {
 mode:'dry-run'|'write';ok:boolean;source:{host:string;port:number;database:string;server_version:string;snapshot:'repeatable read, read only'};
 target:{path:string;retained:boolean;sha256:string|null};migrations:{pg:string[];sqlite:string[];equal:boolean};tables:TableProof[];sequences:SequenceProof[];
 event_counter:{pg:string|null;sqlite:string|null;max_event_seq:string|null;equal:boolean};triggers:{count:number;recreated_identical:boolean};
 integrity_check:string[];foreign_key_violations:number;timestamps_truncated:number;notes:string[];failures:string[];
}
const migrationNames=async()=>(await readdir(fileURLToPath(new URL('../packages/db/migrations/',import.meta.url)))).filter(name=>name.endsWith('.sql')).sort();
const nextAfter=(last:bigint|null,called:boolean)=>last===null?1n:called?last+1n:last;

export async function migratePostgresToSqlite(options:{postgresUrl:string;target:string;dryRun:boolean;keep?:boolean}):Promise<MigrationReport>{
 const url=new URL(options.postgresUrl),notes:string[]=[],failures:string[]=[];
 const target=resolve(options.target);try{await lstat(target);throw new Error('SQLite target already exists; nothing was overwritten: '+target);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 const workDir=options.dryRun?await mkdtemp(join(tmpdir(),'agent-os-sqlite-migration-')):dirname(target),temp=join(workDir,'.agent-os.db.migrating-'+randomUUID());
 if(options.dryRun)await chmod(workDir,0o700);
 const pg=postgres(options.postgresUrl,{max:1,onnotice:()=>{},prepare:false,connection:{application_name:'agent-os-sqlite-migration',default_transaction_read_only:true,TimeZone:'UTC'}});
 let completed=false;
 try{
  // Schema exclusively from the converted migrations through the facade runner (aos_migrations included).
  const facade=new Database(temp);try{await facade.migrate();}finally{await facade.close();}
  await chmod(temp,0o600);
  const files=await migrationNames();
  const sqlite=new DatabaseSync(temp);
  const tables=new Map<string,Column[]>(),proofs:TableProof[]=[],sequences:SequenceProof[]=[];
  let pgMigrations:string[]=[],serverVersion='',counter:{pg:string|null;sqlite:string|null;max_event_seq:string|null;equal:boolean}={pg:null,sqlite:null,max_event_seq:null,equal:false},triggerCount=0,triggersIdentical=false,truncatedTotal=0;
  const pgCanonical=new Map<string,string[]>();
  try{
   const sqliteTables=sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all().map(row=>String(row.name));
   await pg.begin('isolation level repeatable read read only',async tx=>{
    serverVersion=String((await tx`SHOW server_version`)[0]!.server_version);
    pgMigrations=(await tx`SELECT name FROM aos_migrations ORDER BY name`).map(row=>String(row.name));
    if(JSON.stringify(pgMigrations)!==JSON.stringify(files))throw new Error('PostgreSQL migration set differs from this release ('+pgMigrations.length+' applied, '+files.length+' shipped); upgrade the PostgreSQL installation with its own release first');
    const pgColumns=await tx`SELECT c.table_name,c.column_name,c.udt_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name WHERE c.table_schema='public' AND t.table_type='BASE TABLE' AND c.is_generated='NEVER' ORDER BY c.table_name,c.ordinal_position`;
    const pgTables=new Map<string,Map<string,string>>();for(const row of pgColumns){const table=String(row.table_name);if(!pgTables.has(table))pgTables.set(table,new Map());pgTables.get(table)!.set(String(row.column_name),String(row.udt_name));}
    const missing=[...pgTables.keys()].filter(name=>!sqliteTables.includes(name)),extra=sqliteTables.filter(name=>!pgTables.has(name));
    if(missing.length||extra.length)throw new Error('Table inventories differ: PostgreSQL-only ['+missing.join(',')+'], SQLite-only ['+extra.join(',')+']');
    for(const table of sqliteTables){
     const declared=sqlite.prepare('SELECT name,type FROM pragma_table_xinfo(?) WHERE hidden=0').all(table).map(row=>({name:String(row.name),type:String(row.type)}));
     const source=pgTables.get(table)!,columns:Column[]=[];
     if(declared.length!==source.size||declared.some(column=>!source.has(column.name)))throw new Error('Column inventories differ for '+table);
     for(const column of declared){const kind=sqliteKind(column.type),udt=source.get(column.name)!;if(!compatible[kind](udt))throw new Error('Type mismatch '+table+'.'+column.name+': PostgreSQL '+udt+' vs SQLite '+column.type);columns.push({name:column.name,kind,udt});}
     tables.set(table,columns);
    }
    // Copy exactly as pg_restore would: data first, without trigger side effects or seeded migration rows, then the schema's triggers restored verbatim.
    const triggers=sqlite.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all().map(row=>({name:String(row.name),sql:String(row.sql)}));triggerCount=triggers.length;
    sqlite.exec('PRAGMA foreign_keys=OFF');sqlite.exec('BEGIN IMMEDIATE');
    try{
     for(const trigger of triggers)sqlite.exec('DROP TRIGGER '+quote(trigger.name));
     for(const table of sqliteTables)sqlite.exec('DELETE FROM '+quote(table));
     for(const [table,columns] of tables){
      const rows=await tx.unsafe('SELECT '+columns.map(column=>pgExpression(column.name,column.udt)).join(',')+' FROM '+quote(table));
      const insert=sqlite.prepare('INSERT INTO '+quote(table)+'('+columns.map(column=>quote(column.name)).join(',')+') VALUES('+columns.map(()=>'?').join(',')+')');
      const canonical:string[]=[];let truncated=0;
      for(const row of rows){const encoded=columns.map(column=>{try{return encodePg(column.kind,row[column.name]);}catch(error){throw new Error(table+'.'+column.name+': '+(error as Error).message);}});truncated+=encoded.filter(value=>value.truncated).length;insert.run(...encoded.map(value=>value.param));canonical.push(rowKey(columns,encoded.map(value=>value.canonical)));}
      pgCanonical.set(table,canonical);truncatedTotal+=truncated;
      proofs.push({name:table,rows_pg:rows.length,rows_sqlite:0,sha256_pg:digestRows([...canonical]),sha256_sqlite:'',equal:false,only_pg:0,only_sqlite:0,timestamps_truncated:truncated});
     }
     // Identity continuity: the next SQLite value must never reuse a value PostgreSQL already handed out.
     const identities=await tx`SELECT s.sequencename,c2.relname AS table_name,a.attname AS column_name,s.last_value::text AS last_value FROM pg_sequences s JOIN pg_class c ON c.relname=s.sequencename AND c.relkind='S' JOIN pg_depend d ON d.objid=c.oid AND d.deptype IN ('a','i') JOIN pg_class c2 ON c2.oid=d.refobjid JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid WHERE s.schemaname='public' ORDER BY 2,3`;
     for(const identity of identities){
      const [state]=await tx.unsafe('SELECT last_value::text AS last_value,is_called FROM '+quote(String(identity.sequencename)));
      const table=String(identity.table_name),column=String(identity.column_name),last=state!.last_value===null?null:BigInt(String(state!.last_value)),called=Boolean(state!.is_called),pgNext=nextAfter(last,called);
      const autoincrement=/\bAUTOINCREMENT\b/i.test(String(sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)?.sql??''));
      const key=sqlite.prepare('SELECT pk,type FROM pragma_table_info(?) WHERE name=?').get(table,column),rowidAlias=key?.pk===1&&String(key.type).toLowerCase()==='integer';
      let mechanism='max(column)+1',sqliteNext:bigint;
      const maxValue=bigints(sqlite.prepare('SELECT max('+quote(column)+') AS value FROM '+quote(table))).get()?.value;
      if(autoincrement&&rowidAlias){
       mechanism='sqlite_sequence (AUTOINCREMENT)';const floor=pgNext-1n;
       sqlite.prepare('INSERT INTO sqlite_sequence(name,seq) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name=?)').run(table,floor,table);
       sqlite.prepare('UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?').run(floor,table);
       const seq=bigints(sqlite.prepare('SELECT seq FROM sqlite_sequence WHERE name=?')).get(table)?.seq;if(typeof seq!=='bigint')throw new Error('sqlite_sequence row missing for '+table);sqliteNext=seq+1n;
      }else sqliteNext=(typeof maxValue==='bigint'?maxValue:0n)+1n;
      const stored=typeof maxValue==='bigint'?maxValue:null,collisionFree=sqliteNext>(stored??0n),reuses=sqliteNext<pgNext;
      if(!collisionFree)failures.push(table+'.'+column+' would reassign an existing value');
      if(reuses)notes.push(table+'.'+column+': SQLite assigns '+mechanism+' = '+sqliteNext+'; PostgreSQL had handed out up to '+(pgNext-1n)+' (values never stored: rolled-back inserts), so those unused numbers can be assigned again; no stored row collides');
      sequences.push({table,column,pg_last_value:last===null?null:last.toString(),pg_is_called:called,pg_next:pgNext.toString(),max_stored:stored===null?null:stored.toString(),sqlite_next:sqliteNext.toString(),collision_free:collisionFree,reuses_unused_pg_values:reuses,mechanism});
     }
     for(const trigger of triggers)sqlite.exec(trigger.sql);
     const restored=sqlite.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all().map(row=>({name:String(row.name),sql:String(row.sql)}));
     triggersIdentical=JSON.stringify(restored.map(row=>[row.name,row.sql]))===JSON.stringify(triggers.map(row=>[row.name,row.sql]));
     sqlite.exec('COMMIT');
    }catch(error){if(sqlite.isTransaction)sqlite.exec('ROLLBACK');throw error;}
    finally{sqlite.exec('PRAGMA foreign_keys=ON');}
    const [pgCounter]=await tx`SELECT value::text AS value FROM event_counter`;const [pgMax]=await tx`SELECT max(seq)::text AS value FROM events`;
    counter={pg:pgCounter?String(pgCounter.value):null,sqlite:null,max_event_seq:pgMax?.value===null||pgMax?.value===undefined?null:String(pgMax.value),equal:false};
   });
  }finally{sqlite.close();}
  // Independent read-only proof pass over the closed file.
  const proof=new DatabaseSync(temp,{readOnly:true});let integrity:string[]=[],violations=0;
  try{
   integrity=proof.prepare('PRAGMA integrity_check').all().map(row=>String(row.integrity_check));
   violations=proof.prepare('PRAGMA foreign_key_check').all().length;
   for(const entry of proofs){
    const columns=tables.get(entry.name)!,statement=bigints(proof.prepare('SELECT '+columns.map(column=>quote(column.name)).join(',')+' FROM '+quote(entry.name)));
    const canonical=statement.all().map(row=>rowKey(columns,columns.map(column=>{try{return canonicalSqlite(column.kind,row[column.name]);}catch(error){throw new Error(entry.name+'.'+column.name+': '+(error as Error).message);}})));
    const pgRows=pgCanonical.get(entry.name)!;entry.rows_sqlite=canonical.length;entry.sha256_sqlite=digestRows([...canonical]);entry.equal=entry.rows_pg===entry.rows_sqlite&&entry.sha256_pg===entry.sha256_sqlite;
    if(!entry.equal){const left=new Set(pgRows),right=new Set(canonical);entry.only_pg=pgRows.filter(row=>!right.has(row)).length;entry.only_sqlite=canonical.filter(row=>!left.has(row)).length;failures.push('Table '+entry.name+' differs');}
   }
   const sqliteCounter=bigints(proof.prepare('SELECT value FROM event_counter')).get()?.value;counter.sqlite=typeof sqliteCounter==='bigint'?sqliteCounter.toString():null;
   counter.equal=counter.pg===counter.sqlite&&(counter.max_event_seq===null||counter.sqlite!==null&&BigInt(counter.sqlite)>=BigInt(counter.max_event_seq));
   const sqliteMigrations=proof.prepare('SELECT name FROM aos_migrations ORDER BY name').all().map(row=>String(row.name));
   if(JSON.stringify(sqliteMigrations)!==JSON.stringify(pgMigrations))failures.push('aos_migrations rows differ');
   if(integrity.length!==1||integrity[0]!=='ok')failures.push('integrity_check failed');
   if(violations)failures.push(violations+' foreign-key violations');
   if(!triggersIdentical)failures.push('Triggers were not restored identically');
   if(!counter.equal)failures.push('event_counter continuity failed');
   if(truncatedTotal)notes.push(truncatedTotal+' timestamptz values carried sub-millisecond precision that the SQLite millisecond representation (design decision 2) truncates; per-table counts are listed');
   const report:MigrationReport={mode:options.dryRun?'dry-run':'write',ok:failures.length===0,source:{host:url.hostname,port:Number(url.port||5432),database:url.pathname.slice(1),server_version:serverVersion,snapshot:'repeatable read, read only'},target:{path:target,retained:false,sha256:null},migrations:{pg:pgMigrations,sqlite:sqliteMigrations,equal:JSON.stringify(sqliteMigrations)===JSON.stringify(pgMigrations)},tables:proofs,sequences,event_counter:counter,triggers:{count:triggerCount,recreated_identical:triggersIdentical},integrity_check:integrity,foreign_key_violations:violations,timestamps_truncated:truncatedTotal,notes,failures};
   proof.close();
   report.target.sha256=await fileSha256(temp);
   if(report.ok&&!options.dryRun){await link(temp,target);await unlink(temp);report.target.retained=true;}
   else if(options.dryRun&&options.keep){report.target={path:temp,retained:true,sha256:report.target.sha256};}
   completed=true;return report;
  }finally{if(proof.isOpen)proof.close();}
 }finally{
  await pg.end({timeout:5});
  if(!completed||!options.keep||!options.dryRun)for(const suffix of ['','-wal','-shm','-journal'])await rm(temp+suffix,{force:true});
  if(options.dryRun&&!(completed&&options.keep))await rm(workDir,{recursive:true,force:true});
 }
}
async function fileSha256(path:string){const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW),hash=createHash('sha256');try{for await(const chunk of file.createReadStream({autoClose:false}))hash.update(chunk);}finally{await file.close();}return hash.digest('hex');}
/** Legacy location: the pre-SQLite config kept postgresPort and private/postgres-password for the agent_os role. */
export async function legacyPostgresUrl(home:string){
 const stored=await readPrivateConfig(home),password=(await new PrivateStore(join(home,'private')).get('postgres-password'))?.trim();
 if(!password)throw new Error('private/postgres-password is missing; pass --postgres-url explicitly');
 return 'postgresql://agent_os:'+encodeURIComponent(password)+'@127.0.0.1:'+(stored.postgresPort??55432)+'/agent_os';
}

async function main(){
 const {values}=parseArgs({args:process.argv.slice(2),strict:true,allowPositionals:false,options:{home:{type:'string'},'postgres-url':{type:'string'},to:{type:'string'},'dry-run':{type:'boolean'},keep:{type:'boolean'},report:{type:'string'},help:{type:'boolean'}}});
 if(values.help){console.log('tsx scripts/migrate-postgres-to-sqlite.ts [--home HOME] [--postgres-url URL] [--to SQLITE_PATH] [--dry-run [--keep]] [--report ABSENT_FILE]\nReads the pre-SQLite PostgreSQL Control database in one REPEATABLE READ READ ONLY transaction (default: 127.0.0.1:<legacy postgresPort>, role agent_os, private/postgres-password) and never writes it. Builds the SQLite file with the release migrations, copies every table with typed encoding, and proves equality per table (row counts and canonical-JSON SHA-256 from both engines), aos_migrations, triggers, identity/event-counter continuity, integrity_check and foreign_key_check.\nWrite mode requires stopped Control and an absent target (default <home>/private/agent-os.db), publishes the file only when every proof passes, and leaves PostgreSQL and its volume untouched for rollback. --dry-run builds in a private temporary directory and removes it (--keep retains it and prints its path). The JSON report holds counts and hashes only.');return;}
 const home=resolve(values.home??defaultHome()),dryRun=Boolean(values['dry-run']);if(values.keep&&!dryRun)throw new Error('--keep applies only to --dry-run');
 const config=await loadConfig(home);
 if(!dryRun)for(const name of ['control','supervisor'] as const)if(await inspectService(config,name))throw new Error('Stop AgentOS ('+name+' is running) before writing the SQLite database; --dry-run may run against a live installation');
 const report=await migratePostgresToSqlite({postgresUrl:values['postgres-url']??await legacyPostgresUrl(home),target:values.to??config.databasePath,dryRun,keep:values.keep});
 const text=JSON.stringify(report,null,2);
 if(values.report){const file=await open(resolve(values.report),'wx',0o600);try{await file.writeFile(text+'\n');await file.sync();}finally{await file.close();}}
 console.log(text);if(!report.ok)process.exitCode=1;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{console.error(error instanceof Error?error.message:'PostgreSQL to SQLite migration failed');process.exitCode=1;});
