import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {turnPage,visibleTurns} from '../../apps/web/src/agent-chat-model.ts';
import {boundSql,chatLoadServer,countSql,fullScans,type ChatLoadServer} from './chat-load-fixture.ts';

/**
 * Opening a long conversation stays cheap (owner report: the agent chat took seconds to show a long Discord conversation). The snapshot
 * of a conversation with hundreds of runs and thousands of steps reads a bounded page, in a few statements, each through an index:
 * before migration 0044 the runs query looked up every run's sender with a scan of the whole event journal, once per run.
 */
describe('a long conversation opens quickly',()=>{
 let server:ChatLoadServer;
 beforeAll(async()=>{server=await chatLoadServer({runs:220,tools:300,deltas:8,children:10,childEvents:120,others:12,otherEvents:1200,transcript:200});},300_000);
 afterAll(async()=>{await server?.close();},60_000);

 it('reads the snapshot in a few indexed statements and a bounded response',async()=>{
  const {base,seeded,f}=server;
  const {result,statements}=await boundSql(async()=>{const response=await fetch(base+'/api/native-agent/sessions/'+seeded.sessionId);expect(response.status).toBe(200);return response.text();});
  const detail=JSON.parse(result) as {runs:unknown[];events:unknown[];truncated:boolean};
  expect(detail.runs.length).toBeLessThanOrEqual(200);
  expect(detail.events.length).toBe(500);
  expect(detail.truncated).toBe(true);
  // A page, not the whole history: 500 steps of up to a few KB each.
  expect(Buffer.byteLength(result)).toBeLessThan(2_500_000);
  expect(statements.some(statement=>/FROM native_events e JOIN native_runs/.test(statement.sql))).toBe(true);
  expect(statements.length).toBeLessThanOrEqual(6);
  const scans=statements.flatMap(statement=>fullScans(f.config.databasePath,statement.sql,statement.params).map(line=>line+'  ← '+statement.sql.slice(0,120)));
  expect(scans.filter(line=>/native_events| [eqo] /.test(line))).toEqual([]);
 });

 it('answers the snapshot, the context panel and the stream in well under a second each',async()=>{
  const {base,seeded}=server,id=seeded.sessionId;
  for(const path of ['/api/native-agent/sessions/'+id,'/api/native-agent/sessions/'+id+'/context','/api/native-agent/sessions']){
   await fetch(base+path).then(response=>response.text());
   const began=performance.now();
   const {statements,sqlMs}=await countSql(async()=>{const response=await fetch(base+path);expect(response.ok,path).toBe(true);return response.text();},true);
   const ms=performance.now()-began;
   // Generous bounds (a loaded test machine), far under the seconds a scan per run took.
   expect(sqlMs,path).toBeLessThan(400);
   expect(ms,path).toBeLessThan(1500);
   expect(statements,path).toBeLessThanOrEqual(8);
  }
 });

 it('looks up a run’s own steps through the run index',async()=>{
  const {f,seeded}=server;
  for(const sql of [
   "SELECT json_extract(payload,'$.sender') FROM native_events WHERE run_id=? AND type='run.queued' LIMIT 1",
   "SELECT type,payload,created_at FROM native_events WHERE run_id=? AND type IN ('tool.start','tool.result','message.final','message.interim') ORDER BY seq DESC LIMIT 1",
   "SELECT payload FROM native_events WHERE run_id=? AND type='tool.start' ORDER BY seq DESC LIMIT 400",
  ])expect(fullScans(f.config.databasePath,sql,[seeded.firstRunId]),sql).toEqual([]);
  const [index]=await f.db.sql`SELECT name FROM sqlite_schema WHERE type='index' AND name='native_events_run'`;
  expect(index).toBeDefined();
 });
});

describe('the context panel measures a saved transcript once per version of its file',()=>{
 let server:ChatLoadServer;
 beforeAll(async()=>{server=await chatLoadServer({runs:4,tools:4,deltas:2,children:0,childEvents:0,others:0,otherEvents:0,transcript:40});},120_000);
 afterAll(async()=>{await server?.close();},60_000);
 it('reads the same counts again from its cache and new ones once the transcript changed',async()=>{
  const {base,seeded,f}=server,path='/api/native-agent/sessions/'+seeded.sessionId+'/context';
  const parts=async()=>{const report=await (await fetch(base+path)).json() as {parts:{key:string;count:number}[]};return Object.fromEntries(report.parts.map(part=>[part.key,part.count]));};
  const first=await parts();
  expect(first.messages).toBeGreaterThan(0);
  expect(await parts()).toEqual(first);
  const file=join(f.config.home,'native-agent','sessions',seeded.sessionId+'.json');
  const messages=JSON.parse(await readFile(file,'utf8')) as unknown[];
  await writeFile(file,JSON.stringify(messages.slice(0,8)));
  const after=await parts();
  expect(after.messages).toBeLessThan(first.messages!);
  expect(after.toolResults).toBeLessThan(first.toolResults!);
 });
});

describe('the chat draws a long conversation from its newest turns',()=>{
 it('shows the newest page and counts the older turns it leaves for later',()=>{
  const turns=Array.from({length:185},(_,index)=>index);
  expect(visibleTurns(turns,turnPage)).toEqual({hidden:155,visible:turns.slice(155)});
  expect(visibleTurns(turns,turnPage*2).hidden).toBe(125);
  expect(visibleTurns(turns,1000)).toEqual({hidden:0,visible:turns});
  expect(visibleTurns(turns.slice(0,12),turnPage)).toEqual({hidden:0,visible:turns.slice(0,12)});
  expect(visibleTurns([],turnPage)).toEqual({hidden:0,visible:[]});
 });
});
