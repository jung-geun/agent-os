import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {z} from 'zod';
import {NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {historyPageBytes,historyPageTurns} from '../../apps/control/src/native-history-page.ts';
import {boundSql,chatLoadServer,fullScans,type ChatLoadServer} from './chat-load-fixture.ts';

let server:ChatLoadServer;
beforeAll(async()=>{server=await chatLoadServer({runs:84,tools:84,deltas:4,children:4,childEvents:30,others:1,otherEvents:200,transcript:20});},120_000);
afterAll(async()=>{await server?.close();});

it('tarsus-history: pages whole turn trees exactly once across ties and pins backdated active runs without changing the old response',async()=>{
 const {f,seeded,base,service}=server,id=seeded.sessionId,path=base+'/api/native-agent/sessions/'+id;
 const old=await (await fetch(path+'?waitReasons=1')).json();
 expect(NativeSessionDetail.safeParse(old).success).toBe(true);
 const [parent]=await f.db.sql`SELECT id,session_id FROM native_runs WHERE session_id=${seeded.childSessions[0]!}`;
 const childSession=randomUUID(),child=randomUUID(),active=randomUUID();
 await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${childSession},'Nested','console',${String(parent!.session_id)})`;
 await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state) VALUES(${child},${childSession},${String(parent!.id)},'task','nested',${'0'.repeat(64)},'running')`;
 await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${childSession},${child},'message.delta',${f.db.sql.json({text:'nested step'})})`;
 await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${active},${id},'main','resumed',${'0'.repeat(64)},'queued')`;
 const at='2020-01-01T00:00:00.000Z';
 await f.db.sql`UPDATE native_runs SET created_at=${at} WHERE session_id=${id}`;
 // The backdated continuation sorts below the first page regardless of the random UUIDs in the fixture.
 await f.db.sql`UPDATE native_runs SET created_at='2019-01-01T00:00:00.000Z' WHERE id=${active}`;
 const {result:first,statements}=await boundSql(async()=>{const response=await fetch(path+'?history=1&waitReasons=1');expect(response.status).toBe(200);return response.text();});
 const pageType=NativeSessionDetail.extend({before:z.string().nullable()});
 let page=pageType.parse(JSON.parse(first));
 expect(page.before).toBeTruthy();expect(page.runs.map(run=>run.id)).toContain(active);expect(page.runs.map(run=>run.id)).toContain(child);
 expect(Buffer.byteLength(first)).toBeLessThanOrEqual(historyPageBytes);
 const scans=statements.flatMap(statement=>fullScans(f.config.databasePath,statement.sql,statement.params));
 expect(scans.filter(scan=>/^SCAN (?:e|native_events|native_runs)\b/.test(scan))).toEqual([]);
 expect((await service.replayPage(id,page.lastSeq-1,32,true)).events.map(event=>event.runId)).toContain(child);
 // Changing state between requests cannot make the pinned runs show up again.
 await f.db.sql`UPDATE native_runs SET state='succeeded' WHERE id IN ${f.db.sql([active,child])}`;
 const seen=new Set<string>(),events=new Set<number>();
 for(let i=0;;i++){
  expect(i).toBeLessThan(12);
  expect(page.runs.filter(run=>run.sessionId===id).length).toBeLessThanOrEqual(historyPageTurns+(i===0?2:0));
  const local=new Set(page.runs.map(run=>run.id));
  for(const run of page.runs){expect(seen.has(run.id)).toBe(false);seen.add(run.id);if(run.parentRunId)expect(local.has(run.parentRunId)).toBe(true);}
  for(const event of page.events){expect(events.has(event.seq)).toBe(false);events.add(event.seq);expect(local.has(event.runId)).toBe(true);}
  if(!page.before)break;
  const response=await fetch(path+'?history=1&before='+encodeURIComponent(page.before));
  expect(response.status).toBe(200);const body=await response.text();expect(Buffer.byteLength(body)).toBeLessThanOrEqual(historyPageBytes);
  page=pageType.parse(JSON.parse(body));
 }
 expect(seen.size).toBe(84+4+2);
 expect(events.size).toBe((await service.replayPage(id,0,10_000,true)).events.length);
 expect((await fetch(path+'?history=1&before=invalid')).status).toBe(422);
});

it('tarsus-history: packs by bytes without dropping an oversized turn',async()=>{
 const {f,seeded,service}=server,id=seeded.sessionId;
 const [root]=await f.db.sql`SELECT id FROM native_runs WHERE session_id=${id} ORDER BY created_at DESC,id DESC LIMIT 1`;
 const runId=String(root!.id);
 const payload=f.db.sql.json({summary:'x'.repeat(8000),toolCallId:'large',name:'exec',isError:false});
 const append=async(count:number)=>{await f.db.sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count}) INSERT INTO native_events(session_id,run_id,type,payload) SELECT ${id},${runId},'tool.result',${payload} FROM n`;};
 await append(48);
 const first=await service.historyPage(id);
 expect(first.runs.filter(run=>run.sessionId===id).length).toBeLessThan(historyPageTurns);
 expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(historyPageBytes);
 await append(28);
 const big=await service.historyPage(id);
 expect(big.runs.filter(run=>run.sessionId===id).map(run=>run.id)).toEqual([runId]);
 expect(big.events.filter(event=>event.runId===runId&&(event.payload as Record<string,unknown>).toolCallId==='large')).toHaveLength(76);
 expect(big.before).toBeTruthy();
});
