import {DatabaseSync} from 'node:sqlite';
import {describe,expect,it} from 'vitest';
import {canonicalJson} from '@agent-os/db';
import {canonicalSqlite,encodePg,losslessJson,pgTimestamp,sqliteKind,vectorBlob,type Kind} from '../../scripts/migrate-postgres-to-sqlite.ts';

// Codec invariants behind the PostgreSQL -> SQLite equality proof; no PostgreSQL server is needed.
describe('PostgreSQL to SQLite migration codecs',()=>{
 it('maps declared SQLite types to value kinds and refuses unknown declarations',()=>{
  expect(['uuid','text','inet','integer','bigint','boolean','timestamptz','jsonb','text[]','vector'].map(sqliteKind)).toEqual(['text','text','text','int','int64','bool','timestamp','json','json','vector']);
  expect(()=>sqliteKind('numeric')).toThrow('Unsupported SQLite declared type');
 });
 it('truncates PostgreSQL microseconds to the facade millisecond form and reports the loss',()=>{
  expect(pgTimestamp('2026-11-08T07:00:00.123000')).toEqual({iso:'2026-11-08T07:00:00.123Z',truncated:false});
  expect(pgTimestamp('2026-11-08T07:00:00.123456')).toEqual({iso:'2026-11-08T07:00:00.123Z',truncated:true});
  expect(()=>pgTimestamp('non-finite')).toThrow('Unsupported PostgreSQL timestamp');
 });
 it('refuses JSON numbers JavaScript would silently alter',()=>{
  expect(losslessJson('{"a": 1.0, "b": [0.1, -2], "c": 9007199254740991}')).toEqual({a:1,b:[0.1,-2],c:9007199254740991});
  expect(()=>losslessJson('{"a": 9007199254740993}')).toThrow('cannot represent exactly');
  // Migrated jsonb text equals what the facade writes for the same value, so text equality keeps PostgreSQL jsonb equality.
  const migrated=encodePg('json','{"2": 2, "10": 1, "id": "x", "kind": "main"}').param;
  expect(migrated).toBe('{"2":2,"10":1,"id":"x","kind":"main"}');expect(migrated).toBe(canonicalJson({kind:'main',id:'x','10':1,'2':2}));
 });
 it('stores embeddings as exact little-endian float32 BLOBs',()=>{
  const values=Array.from({length:1536},(_,index)=>Math.fround(Math.sin(index)/3));
  const blob=vectorBlob(Float32Array.from(values));
  expect(blob.byteLength).toBe(6144);expect(blob.readFloatLE(4*7)).toBe(values[7]);
  expect(encodePg('vector','['+values.join(',')+']').param).toEqual(blob);
 });
 it('round-trips every kind through a real SQLite file to the identical canonical form',()=>{
  const cases:[Kind,string,unknown][]=[['text','uuid','6f1c1f4e-8a43-4b8e-9d0e-0c6b1b1f1f1f'],['int','integer',2147483647],['int64','bigint','9223372036854775807'],['bool','boolean',true],['bool','boolean',false],['timestamp','timestamptz','2026-11-08T07:00:00.123456'],['json','jsonb','{"b": [1, "한글"], "a": {"x": null}}'],['json','text[]','["agent:send", "agent:status"]'],['vector','vector','[0.5,-1.25,3]'],['text','text',null]];
  const db=new DatabaseSync(':memory:');
  try{
   db.exec('CREATE TABLE t('+cases.map(([,declared],index)=>'c'+index+' '+declared).join(',')+')');
   const encoded=cases.map(([kind,,value])=>encodePg(kind,value));
   db.prepare('INSERT INTO t VALUES('+cases.map(()=>'?').join(',')+')').run(...encoded.map(value=>value.param));
   const read=db.prepare('SELECT * FROM t');read.setReadBigInts(true);const row=read.get()!;
   expect(cases.map(([kind],index)=>canonicalSqlite(kind,row['c'+index]))).toEqual(encoded.map(value=>value.canonical));
   expect(db.prepare("SELECT typeof(c2) AS big,typeof(c3) AS flag,typeof(c8) AS vector FROM t").get()).toEqual({big:'integer',flag:'integer',vector:'blob'});
  }finally{db.close();}
 });
});
