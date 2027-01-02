import {randomUUID} from 'node:crypto';
import {readdirSync} from 'node:fs';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {Database, type DatabaseOptions, type Sql} from '@agent-os/db';
import {translate} from '../../packages/db/src/dialect.ts';

const SCHEMA=`
CREATE TABLE items(id uuid PRIMARY KEY, n bigint NOT NULL DEFAULT 0 CHECK (n>=0), small integer, flag boolean NOT NULL DEFAULT 0,
 doc jsonb, tags text[] NOT NULL DEFAULT '[]', at timestamptz, amount numeric, blob bytea, note text NOT NULL DEFAULT '');
CREATE TABLE parents(id uuid PRIMARY KEY);
CREATE TABLE children(id uuid PRIMARY KEY, parent_id uuid REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE events(seq bigint PRIMARY KEY, body text NOT NULL);
CREATE TABLE versions(resource_id uuid NOT NULL, version integer NOT NULL, hash text NOT NULL, PRIMARY KEY(resource_id,version));
CREATE TRIGGER items_note_immutable BEFORE UPDATE OF note ON items WHEN OLD.note<>'' BEGIN SELECT RAISE(ABORT,'23514: note is immutable'); END;
CREATE TRIGGER items_refused BEFORE DELETE ON items WHEN OLD.note='keep' BEGIN SELECT RAISE(ABORT,'Deletion refused'); END;`;
/** Translated statement text with parameters shown as `?`/`(?…)`. */
const sqlOf=(source:string)=>translate(source.replace(/\$(\d+)/g,(_,n)=>'\u0001'+(Number(n)-1)+'\u0001')).parts.map(p=>typeof p==='string'?p:p.list?'?…':'?').join('');

describe('SQLite dialect translation',()=>{
 it.each([
  ['SELECT id FROM items WHERE id=$1 FOR UPDATE','SELECT id FROM items WHERE id=?'],
  ['SELECT id FROM items i JOIN parents p ON true WHERE i.id=$1 FOR NO KEY UPDATE OF i, p SKIP LOCKED','SELECT id FROM items i JOIN parents p ON true WHERE i.id=?'],
  ['SELECT count(*)::int AS c, $1::bigint AS b, n::text AS t, $2::jsonb AS j, \'{}\'::jsonb AS e, $3::uuid AS u, $4::text[] AS a','SELECT CAST(count(*) AS INTEGER) AS c, CAST(? AS INTEGER) AS b, CAST(n AS TEXT) AS t, json(?) AS j, json(\'{}\') AS e, ? AS u, ? AS a'],
  ['SELECT $1::timestamptz AS at, \'t\'::boolean AS b','SELECT aos_timestamptz(?) AS at, 1 AS b'],
  ['SELECT 1 WHERE note ILIKE $1 AND a IS DISTINCT FROM b AND c IS NOT DISTINCT FROM d','SELECT 1 WHERE note LIKE ? AND a IS NOT b AND c IS d'],
  ["UPDATE items SET at=now()+interval '5 minutes', small=1 WHERE at<now()-interval '1 day 2 hours'","UPDATE items SET at=aos_ts_add(now(),300000), small=1 WHERE at<aos_ts_add(now(),-93600000)"],
  ["UPDATE items SET at=clock_timestamp()+$1*interval '1 second'","UPDATE items SET at=aos_ts_add(aos_clock(),(?)*1000)"],
  ['SELECT 1 FROM items WHERE id = ANY($1::uuid[]) AND note <> ALL($2) AND $3 = ANY(tags)','SELECT 1 FROM items WHERE id IN (?…) AND note NOT IN (?…) AND ? IN (SELECT value FROM json_each(tags))'],
  ["SELECT doc->>'a' AS a, doc->'b'->>'c' AS c FROM items WHERE doc->>'flag'='true'","SELECT aos_jsonb_text(doc,'a') AS a, aos_jsonb_text(doc->'b','c') AS c FROM items WHERE aos_jsonb_text(doc,'flag')='true'"],
  ["SELECT 1 FROM items WHERE doc ? 'a' AND NOT doc->'b' ? $1 AND doc ?| ARRAY['x','y']","SELECT 1 FROM items WHERE aos_jsonb_exists(doc,'a') AND NOT aos_jsonb_exists(doc->'b',?) AND aos_jsonb_exists_any(doc,json_array('x','y'))"],
  ['SELECT r.id,v.hash FROM parents r JOIN LATERAL (SELECT hash FROM versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true','SELECT r.id,v.hash FROM parents r JOIN versions v ON v.rowid=(SELECT versions.rowid FROM versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1)'],
  ["UPDATE items i SET note='x' FROM parents p WHERE p.id=i.id","UPDATE items AS i SET note='x' FROM parents p WHERE p.id=i.id"],
  ['INSERT INTO events(seq,body) SELECT seq+1,body FROM events ON CONFLICT DO NOTHING','INSERT INTO events(seq,body) SELECT seq+1,body FROM events WHERE true ON CONFLICT DO NOTHING'],
  ['SELECT bool_or(flag) AS any, GREATEST(n,1) AS g, jsonb_agg(id) AS ids, jsonb_build_object(\'a\',1) AS o FROM items','SELECT max(flag) AS any, GREATEST(n,1) AS g, json_group_array(id) AS ids, json_object(\'a\',1) AS o FROM items'],
  ["UPDATE settings SET value=jsonb_set(value,'{a,b}',to_jsonb($1))","UPDATE settings SET value=json_set(value,'$.a.b',json_quote(?))"],
  ['SELECT 1 FROM t WHERE id IN (\u00020\u0002)','SELECT 1 FROM t WHERE id IN (?…)'],
 ])('%s',(source,expected)=>{expect(sqlOf(source)).toBe(expected);});
 it('passes plain SQLite through unchanged for unsafe() with ? placeholders',()=>{
  const text='SELECT "t"."c" FROM "t" WHERE lower("t"."c") like lower(?) AND "t"."d" = ?2 LIMIT ?';
  expect(translate(text,true).parts.map(p=>typeof p==='string'?p:'?').join('')).toBe('SELECT "t"."c" FROM "t" WHERE lower("t"."c") like lower(?) AND "t"."d" = ? LIMIT ?');
  expect(translate(text,true).parts.filter(p=>typeof p!=='string').map(p=>typeof p==='string'?-1:p.param)).toEqual([0,1,2]);
 });
 it('classifies statements that need no SQL or verbatim execution',()=>{
  expect(translate("SET LOCAL statement_timeout='2s'").kind).toBe('noop');
  expect(translate('CREATE TABLE x(a int); CREATE INDEX x_a ON x(a);').kind).toBe('multi');
  expect(translate('SELECT pg_advisory_xact_lock(hashtextextended(\u00010\u0001,0))').advisory).toEqual([{fn:'pg_advisory_xact_lock',alias:'pg_advisory_xact_lock',arg:'hashtextextended(\u00010\u0001,0)'}]);
 });
 it.each([
  ['SELECT DISTINCT ON (a) a FROM t','DISTINCT ON'],
  ['SELECT similarity(a,b) FROM t','similarity'],
  ['SELECT a <=> $1 FROM t','<=>'],
  ['SELECT jsonb_array_elements_text(doc) FROM t','set-returning'],
  ["UPDATE t SET doc=doc || jsonb_build_object('a',1)",'jsonb ||'],
  ['SELECT ARRAY[1,2]','ARRAY[]'],
  ['SELECT $1::vector','::vector'],
  ['SELECT x FROM t JOIN LATERAL (SELECT a FROM u JOIN v ON true LIMIT 1) z ON true','LATERAL'],
  ["SELECT now() + interval '1 month'",'interval unit'],
 ])('rejects %s at translate time',(source,message)=>{expect(()=>sqlOf(source)).toThrow(message);});
});

describe('SQLite facade',()=>{
 let dir:string,db:Database,sql:Sql;
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'aos-facade-'));db=new Database(join(dir,'test.db'));db.raw.exec(SCHEMA);sql=db.sql;});
 afterEach(async()=>{await db.close();await rm(dir,{recursive:true,force:true});});
 /** One macrotask turn: lets already-queued facade work and post-commit notification delivery run. */
 const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));

 it('creates the database file owner-only with WAL and foreign keys enabled',async()=>{
  expect((await stat(join(dir,'test.db'))).mode&0o777).toBe(0o600);
  expect(db.raw.prepare('PRAGMA journal_mode').get()).toEqual({journal_mode:'wal'});
  expect(db.raw.prepare('PRAGMA foreign_keys').get()).toEqual({foreign_keys:1});
 });
 it('encodes parameters and decodes results by declared column type',async()=>{
  const id=randomUUID(),at=new Date('2026-11-08T07:00:00.123Z');
  const [row]=await sql`INSERT INTO items(id,n,small,flag,doc,tags,at,amount,blob) VALUES(${id},${'9007199254740993'},${7},${true},${sql.json({b:1,aa:{z:true,y:null},a:[1,'x']})},${['p','q']},${at},${'1.5'},${Buffer.from([1,2])}) RETURNING *`;
  expect(row).toEqual({id,n:'9007199254740993',small:7,flag:true,doc:{a:[1,'x'],b:1,aa:{y:null,z:true}},tags:['p','q'],at,amount:'1.5',blob:Buffer.from([1,2]),note:''});
  expect(Object.keys(row!.doc)).toEqual(['a','b','aa']);
  expect(db.raw.prepare('SELECT doc,tags,at,flag FROM items').get()).toEqual({doc:'{"a":[1,"x"],"b":1,"aa":{"y":null,"z":true}}',tags:'["p","q"]',at:'2026-11-08T07:00:00.123Z',flag:1});
  await sql`UPDATE items SET doc=${sql.json(5)},flag=${false},small=${undefined} WHERE id=${id}`;
  expect((await sql`SELECT doc,flag,small FROM items`)[0]).toEqual({doc:5,flag:false,small:null});
 });
 it('infers result types for expressions without a declared origin',async()=>{
  const id=randomUUID();await sql`INSERT INTO items(id,n,doc,at) VALUES(${id},${3},${sql.json({k:{v:1},flag:true,num:5})},now())`;
  const [row]=await sql`SELECT EXISTS(SELECT 1 FROM items) AS e, n>1 AS gt, count(*) AS c, count(*)::bigint AS cb, coalesce(doc,'{}'::jsonb) AS doc, doc->'k' AS k, doc->>'num' AS num, doc->>'flag' AS flag, max(at) AS at, now() AS current, n::int AS ni, (SELECT flag FROM items LIMIT 1) AS f FROM items GROUP BY id`;
  expect(row).toEqual({e:true,gt:true,c:1,cb:'1',doc:{k:{v:1},flag:true,num:5},k:{v:1},num:'5',flag:'true',at:expect.any(Date),current:expect.any(Date),ni:3,f:false});
  const values=await sql`SELECT id,n FROM items WHERE id=${id}`.values();expect(values).toEqual([[id,'3']]);expect([values.count,values.command,Object.keys(values)]).toEqual([1,'SELECT',['0']]);
 });
 it('supports IN-list helpers, ANY arrays, nested fragments and identifiers',async()=>{
  const ids=[randomUUID(),randomUUID(),randomUUID()];for(const [i,id] of ids.entries())await sql`INSERT INTO items(id,n,tags) VALUES(${id},${i},${['t'+i]})`;
  expect((await sql`SELECT n FROM items WHERE id IN ${sql(ids.slice(0,2))} ORDER BY n`).map(r=>r.n)).toEqual(['0','1']);
  expect(await sql`SELECT n FROM items WHERE id IN ${sql([])}`).toHaveLength(0);
  expect((await sql`SELECT n FROM items WHERE id = ANY(${ids.slice(1)}::uuid[]) ORDER BY n`).map(r=>r.n)).toEqual(['1','2']);
  expect((await sql`SELECT n FROM items WHERE ${'t2'} = ANY(tags)`).map(r=>r.n)).toEqual(['2']);
  const filter=(only?:string)=>only?sql`id=${only}`:sql`true`;
  expect(await sql`SELECT ${sql('n')} FROM items WHERE ${filter(ids[0])}`).toEqual([{n:'0'}]);
  expect(await sql`SELECT n FROM items WHERE ${filter()}`).toHaveLength(3);
  const update=await sql`UPDATE items SET small=1 WHERE n>${0}`;expect([update.count,update.command]).toEqual([2,'UPDATE']);
 });
 it('maps constraint and trigger errors to PostgreSQL SQLSTATE codes',async()=>{
  const id=randomUUID();await sql`INSERT INTO items(id,note) VALUES(${id},'keep')`;
  await expect(sql`INSERT INTO items(id) VALUES(${id})`).rejects.toMatchObject({code:'23505'});
  await expect(sql`INSERT INTO items(id,n) VALUES(${randomUUID()},${-1})`).rejects.toMatchObject({code:'23514'});
  await expect(sql`INSERT INTO items(id,note) VALUES(${randomUUID()},${null})`).rejects.toMatchObject({code:'23502'});
  await expect(sql`UPDATE items SET note='other' WHERE id=${id}`).rejects.toMatchObject({code:'23514',message:'note is immutable'});
  await expect(sql`DELETE FROM items WHERE id=${id}`).rejects.toMatchObject({code:'P0001',message:'Deletion refused'});
  await expect(sql`SELECT * FROM missing_table`).rejects.toMatchObject({code:'42P01'});
  await expect(db.tx(async tx=>{await tx`INSERT INTO children(id,parent_id) VALUES(${randomUUID()},${randomUUID()})`;})).rejects.toMatchObject({code:'23503'});
  expect(db.raw.isTransaction).toBe(false);
  expect(await sql`SELECT * FROM children`).toHaveLength(0);
 });
 it('serialises transactions: other chains wait, the owning chain joins, failures roll back',async()=>{
  const id=randomUUID(),order:string[]=[];await sql`INSERT INTO items(id) VALUES(${id})`;
  const entered=Promise.withResolvers<void>(),proceed=Promise.withResolvers<void>();
  const writer=db.tx(async tx=>{await tx`UPDATE items SET n=1 WHERE id=${id}`;order.push('tx-update');entered.resolve();await proceed.promise;
   const [joined]=await sql`SELECT n FROM items WHERE id=${id}`;order.push('joined:'+joined!.n);await tx`UPDATE items SET n=2 WHERE id=${id}`;});
  await entered.promise;
  const reader=(async()=>{const [row]=await sql`SELECT n FROM items WHERE id=${id}`;order.push('outside:'+row!.n);})();
  const second=db.tx(async tx=>{const [row]=await tx`SELECT n FROM items WHERE id=${id}`;order.push('second-tx:'+row!.n);});
  await turn();expect((await sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE wait_event='transactionid'`)[0]!.count).toBe(2);
  proceed.resolve();
  await Promise.all([writer,reader,second]);
  expect(order).toEqual(['tx-update','joined:1','outside:2','second-tx:2']);
  await expect(db.tx(async tx=>{await tx`UPDATE items SET n=5 WHERE id=${id}`;throw new Error('abort');})).rejects.toThrow('abort');
  expect((await sql`SELECT n FROM items`)[0]!.n).toBe('2');
  let leaked:Sql|undefined;await db.tx(async tx=>{leaked=tx;});
  await expect(leaked!`SELECT 1`).rejects.toThrow('Transaction has already completed');
 });
 it('nests savepoints for begin/savepoint and for db.tx inside the owning chain',async()=>{
  const id=randomUUID();await sql`INSERT INTO items(id) VALUES(${id})`;
  await db.tx(async tx=>{
   expect('savepoint' in tx).toBe(true);
   await tx`UPDATE items SET n=1`;
   await expect(sql.begin(async inner=>{await inner`UPDATE items SET n=2`;throw new Error('inner');})).rejects.toThrow('inner');
   expect((await tx`SELECT n FROM items`)[0]!.n).toBe('1');
   await (tx as Sql&{savepoint(fn:(s:Sql)=>Promise<void>):Promise<void>}).savepoint(async inner=>{await inner`UPDATE items SET n=3`;});
   await db.tx(async inner=>{await inner`UPDATE items SET small=9`;});
  });
  expect('savepoint' in sql).toBe(false);
  expect((await sql`SELECT n,small FROM items`)[0]).toEqual({n:'3',small:9});
 });
 it('delivers pg_notify to listeners only after commit and in order',async()=>{
  const seen:string[]=[];const listener=await sql.listen('aos_events',payload=>seen.push(payload));
  await db.tx(async tx=>{await tx`SELECT pg_notify('aos_events','1')`;await tx`SELECT pg_notify('aos_events',${'2'})`;await turn();expect(seen).toEqual([]);});
  await expect(db.tx(async tx=>{await tx`SELECT pg_notify('aos_events','rolled-back')`;throw new Error('no');})).rejects.toThrow('no');
  await db.tx(async tx=>{await tx.begin(async inner=>{await inner`SELECT pg_notify('aos_events','savepoint-undone')`;throw new Error('undo');}).catch(()=>{});});
  await sql`SELECT pg_notify('aos_events','3')`;
  await turn();expect(seen).toEqual(['1','2','3']);
  await listener.unlisten();await sql`SELECT pg_notify('aos_events','4')`;await turn();expect(seen).toEqual(['1','2','3']);
 });
 it('keeps now() stable within a transaction and returns canonical ISO timestamps',async()=>{
  const id=randomUUID();await sql`INSERT INTO items(id) VALUES(${id})`;
  // A real clock step is the behaviour under test: now() must not advance inside one transaction.
  await db.tx(async tx=>{const [a]=await tx`SELECT now() AS t`;await new Promise(resolve=>setTimeout(resolve,5));const [b]=await tx`SELECT now() AS t`;expect(a!.t).toEqual(b!.t);await tx`UPDATE items SET at=now()+interval '1 second'`;});
  expect(db.raw.prepare('SELECT at FROM items').get()).toEqual({at:expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)});
 });
 it('implements advisory locks in process with pg_stat_activity wait visibility',async()=>{
  const holder=await sql.reserve(),key='memory:id:1';
  await holder`SELECT pg_advisory_lock(hashtextextended(${key},431008))`;
  const waiter=await sql.reserve();let acquired=false;
  const waiting=waiter`SELECT pg_advisory_lock(hashtextextended(${key},431008))`.then(()=>{acquired=true;});
  await turn();
  expect((await sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`)[0]!.count).toBe(1);
  expect((await sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key},431008)) AS acquired`)[0]!.acquired).toBe(false);
  await expect(db.tx(async tx=>{await tx`SELECT pg_advisory_xact_lock(hashtextextended(${key},431008))`;})).rejects.toMatchObject({code:'55P03'});
  expect(acquired).toBe(false);holder.release();await waiting;expect(acquired).toBe(true);
  expect((await waiter`SELECT pg_advisory_unlock(hashtextextended(${key},431008)) AS released`)[0]!.released).toBe(true);
  await db.tx(async tx=>{await tx`SELECT pg_advisory_xact_lock(43100004)`;expect((await tx`SELECT pg_try_advisory_xact_lock(43100004) AS mine`)[0]!.mine).toBe(true);});
  expect((await sql`SELECT pg_try_advisory_xact_lock(43100004) AS free`)[0]!.free).toBe(true);
 });
 it('reports a transaction-mutex wait as pg_stat_activity activity without waiting for the holder',async()=>{
  const release=Promise.withResolvers<void>(),locked=Promise.withResolvers<void>();
  const held=db.tx(async tx=>{await tx`SELECT pg_advisory_xact_lock(1)`;locked.resolve();await release.promise;});await locked.promise;
  const blocked=db.tx(async tx=>{await tx`SELECT 1`;});await turn();
  expect((await sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE wait_event='advisory'`)[0]!.count).toBe(1);
  release.resolve();await Promise.all([held,blocked]);
 });
 it('runs multi-statement unsafe SQL atomically and SELECT unsafe with positional parameters',async()=>{
  await expect(sql.unsafe("INSERT INTO parents(id) VALUES('a'); INSERT INTO parents(id) VALUES('a');")).rejects.toMatchObject({code:'23505'});
  expect(await sql`SELECT * FROM parents`).toHaveLength(0);
  await sql.unsafe("INSERT INTO parents(id) VALUES('a'); INSERT INTO parents(id) VALUES('b');");
  expect(await sql.unsafe('SELECT id FROM parents WHERE id IN (?,?2) ORDER BY id',['a','b'])).toEqual([{id:'a'},{id:'b'}]);
  expect(await sql.unsafe('SELECT id FROM parents WHERE id=?',['b']).values()).toEqual([['b']]);
 });
 it('names unaliased expressions like PostgreSQL',async()=>{
  await sql`INSERT INTO items(id,n) VALUES(${randomUUID()},${4})`;
  expect(Object.keys((await sql`SELECT count(*), n::text, items.n::int, max(n), coalesce(small,0), EXISTS(SELECT 1), now(), (SELECT note FROM items LIMIT 1), 'x'::text, n FROM items GROUP BY n`)[0]!))
   .toEqual(['count','n','max','coalesce','exists','now','note','text']);
  expect((await sql`UPDATE items SET n=n+1 RETURNING n::int`)[0]).toEqual({n:5});
 });
 it('rejects || on jsonb/array columns instead of running text concatenation',async()=>{
  await sql`INSERT INTO items(id,doc,tags) VALUES(${randomUUID()},${sql.json(['a'])},${['b']})`;
  await expect(sql`SELECT doc||doc AS merged FROM items`).rejects.toMatchObject({code:'0A000'});
  await expect(sql`INSERT INTO items(id,tags) VALUES(${randomUUID()},'[]') ON CONFLICT(id) DO UPDATE SET tags=items.tags||excluded.tags`).rejects.toMatchObject({code:'0A000'});
  expect((await sql`SELECT note||'x'||id AS label FROM items`)[0]!.label).toMatch(/^x/);
 });
});

// Real timers with small thresholds on purpose: the diagnostics are wall-clock hold/wait watchdogs, and
// performance.now() durations plus timers armed inside the facade must agree with the platform clock.
describe('SQLite contention diagnostics',()=>{
 let dir:string,db:Database,lines:Record<string,unknown>[];
 const open=(options:DatabaseOptions={})=>{db=new Database(join(dir,'diag.db'),{slowTransactionMs:50,slowWaitMs:50,...options,diagnostics:line=>lines.push(JSON.parse(line))});db.raw.exec('CREATE TABLE IF NOT EXISTS t(x integer)');return db;};
 const warnings=()=>lines.filter(line=>line.level===40);
 const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
 const inTestFile=/^tests\/integration\/sqlite-facade\.test\.ts:\d+/;
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'aos-facade-diag-'));lines=[];});
 afterEach(async()=>{await db?.close();await rm(dir,{recursive:true,force:true});});

 it('warns while a slow transaction holds the connection and when a waiter waits, naming both call sites',async()=>{
  open();
  const entered=Promise.withResolvers<void>();
  const holder=db.tx(async tx=>{await tx`INSERT INTO t VALUES(1)`;entered.resolve();await sleep(150);});
  await entered.promise;
  const waiter=db.tx(async tx=>{await tx`INSERT INTO t VALUES(2)`;});
  await vi.waitFor(()=>expect(warnings()).toHaveLength(2),{timeout:1000,interval:5});
  const held=warnings().find(line=>line.msg==='sqlite transaction held the connection')!;
  const waited=warnings().find(line=>line.msg==='sqlite transaction waited for the connection')!;
  expect(held).toMatchObject({level:40,time:expect.any(Number),holdMs:expect.any(Number),callSite:expect.stringMatching(inTestFile),waiters:1});
  expect(held.holdMs).toBeGreaterThanOrEqual(45);
  expect(waited).toMatchObject({level:40,waitMs:expect.any(Number),callSite:expect.stringMatching(inTestFile),holderCallSite:held.callSite,holdMs:expect.any(Number)});
  expect(waited.callSite).not.toBe(waited.holderCallSite);
  await Promise.all([holder,waiter]);
  expect(warnings()).toHaveLength(2);
  expect(lines.filter(line=>line.level===30)).toEqual([{level:30,time:expect.any(Number),msg:'sqlite slow transaction released the connection',holdMs:expect.any(Number),callSite:held.callSite}]);
  expect(lines.filter(line=>line.level===30)[0]!.holdMs).toBeGreaterThanOrEqual(140);
  expect(JSON.stringify(lines)).not.toMatch(/INSERT|VALUES/);
 });

 it('logs nothing for fast transactions and uncontended statements',async()=>{
  open();
  await db.tx(async tx=>{await tx`INSERT INTO t VALUES(1)`;});
  await Promise.all([db.tx(async tx=>{await tx`INSERT INTO t VALUES(2)`;}),db.sql`SELECT count(*) AS n FROM t`,db.tx(async tx=>{await tx`SELECT 1`;})]);
  await sleep(80);
  expect(lines).toEqual([]);
 });

 it('reports a deadlock-shaped stall while it is still stuck',async()=>{
  open();
  const entered=Promise.withResolvers<void>(),escape=Promise.withResolvers<void>();let settled=false;
  // A statement from another async chain: it can only run after the transaction below releases the connection.
  const needsDb=entered.promise.then(()=>db.sql`SELECT count(*)::int AS n FROM t`);
  const stuck=db.tx(async tx=>{await tx`INSERT INTO t VALUES(1)`;entered.resolve();await Promise.race([needsDb,escape.promise]);}).finally(()=>{settled=true;});
  await vi.waitFor(()=>expect(warnings()).toHaveLength(2),{timeout:1000,interval:5});
  expect(settled).toBe(false);
  const held=warnings().find(line=>line.msg==='sqlite transaction held the connection')!;
  const waited=warnings().find(line=>line.msg==='sqlite statement waited for the connection')!;
  expect(held).toMatchObject({callSite:expect.stringMatching(inTestFile),waiters:1});
  expect(waited).toMatchObject({callSite:expect.stringMatching(inTestFile),holderCallSite:held.callSite});
  expect(waited.callSite).not.toBe(held.callSite);
  escape.resolve();
  await stuck;expect((await needsDb)[0]!.n).toBe(1);
  expect(warnings()).toHaveLength(2);
 });

 it('names the caller of a statement that blocked the process, and stays quiet about fast ones',async()=>{
  open({slowStatementMs:40});
  await db.sql`SELECT x FROM t`;
  expect(lines).toEqual([]);
  const rows=await db.sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000000) SELECT count(*) AS total FROM n`;
  expect(Number(rows[0]!.total)).toBe(2_000_000);
  expect(lines).toEqual([{level:40,time:expect.any(Number),msg:'sqlite statement blocked the process',ranMs:expect.any(Number),callSite:expect.stringMatching(inTestFile)}]);
 });

 it.each(['statement','transaction'] as const)('keeps the event loop live and completes a blocked %s once',async(kind)=>{
  open({busyTimeoutMs:1500,slowTransactionMs:500,slowWaitMs:500});
  const other=new DatabaseSync(join(dir,'diag.db'));other.exec('BEGIN IMMEDIATE');
  const callback=vi.fn(async(tx:Sql)=>{await tx`INSERT INTO t VALUES(2)`;});
  try{
   other.exec('INSERT INTO t VALUES(1)');
   const finished=vi.fn();
   const writing=(kind==='statement'?db.sql`INSERT INTO t VALUES(2)`.then(()=>{}):db.tx(callback)).then(finished);
   const released=sleep(25).then(()=>{other.exec('COMMIT');});
   const reading=db.sql`SELECT x FROM t ORDER BY x`.then(rows=>rows);
   await sleep(5);
   expect(finished).not.toHaveBeenCalled();
   await Promise.all([released,writing]);
   expect(await reading).toEqual([{x:1},{x:2}]);
   expect(callback).toHaveBeenCalledTimes(kind==='transaction'?1:0);
   expect(warnings()).toEqual([]);
  }finally{other.close();}
 });

 it('drains a standalone write retry before closing the connection',async()=>{
  open({busyTimeoutMs:1500,slowTransactionMs:500});
  const other=new DatabaseSync(join(dir,'diag.db'));other.exec('BEGIN IMMEDIATE');
  try{
   const writing=db.sql`INSERT INTO t VALUES(1)`.then(()=>{});
   const released=sleep(25).then(()=>{other.exec('COMMIT');});
   await Promise.all([writing,db.close(),released]);
   expect(other.prepare('SELECT x FROM t').get()).toEqual({x:1});
  }finally{other.close();}
 });

 it('warns, rate-limited, when another process holds the write lock',async()=>{
  open({busyTimeoutMs:1});
  const other=new DatabaseSync(join(dir,'diag.db'));other.exec('BEGIN IMMEDIATE');
  try{
   let failure:unknown;
   try{await db.sql`INSERT INTO t VALUES(1)`;}catch(error){failure=error;}
   expect(failure).toMatchObject({code:'55P03',errcode:5});
   const second=await db.sql`INSERT INTO t VALUES(2)`.catch((error:unknown)=>error);expect(second).toMatchObject({code:'55P03'});
   await expect(db.tx(async tx=>{await tx`INSERT INTO t VALUES(3)`;})).rejects.toMatchObject({code:'55P03'});
  }finally{other.exec('ROLLBACK');other.close();}
  expect(lines).toEqual([{level:40,time:expect.any(Number),msg:'sqlite statement failed: database busy or locked by another connection',code:'SQLITE_BUSY',errcode:5,callSite:expect.stringMatching(inTestFile),busyTimeoutMs:1,suppressed:0}]);
  await db.sql`INSERT INTO t VALUES(4)`;
  expect((await db.sql`SELECT count(*)::int AS n FROM t`)[0]!.n).toBe(1);
 });

 it('rejects invalid thresholds',()=>{
  expect(()=>new Database(join(dir,'bad.db'),{slowTransactionMs:-1})).toThrow('slowTransactionMs must be a non-negative integer');
  open();
 });
});

describe('SQLite migrations',()=>{
 it('applies every packages/db/migrations file once and records aos_migrations',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'aos-migrate-')),db=new Database(join(dir,'m.db'));
  try{
   await db.migrate();await db.migrate();
   const rows=await db.sql`SELECT name FROM aos_migrations ORDER BY name`;
   expect(rows.map(row=>row.name)).toEqual(expect.arrayContaining(['0001_foundation.sql','0031_source_dev.sql']));
   expect(rows.map(row=>row.name)).toEqual(readdirSync(join(import.meta.dirname,'../../packages/db/migrations')).filter(name=>name.endsWith('.sql')).sort());
   expect(db.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
   expect(db.raw.prepare('PRAGMA integrity_check').get()).toEqual({integrity_check:'ok'});
  }finally{await db.close();await rm(dir,{recursive:true,force:true});}
 });
});
