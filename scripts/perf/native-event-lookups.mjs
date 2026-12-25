// Run from the checkout with Node 24. No Control home or existing DB is used.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {loadavg} from 'node:os';
import assert from 'node:assert/strict';
const db=new DatabaseSync(':memory:');
db.exec(`PRAGMA trusted_schema=OFF; CREATE TABLE native_events(seq INTEGER PRIMARY KEY,session_id TEXT,run_id TEXT,type TEXT,payload TEXT);
CREATE INDEX native_events_session ON native_events(session_id,seq);
CREATE INDEX native_events_run ON native_events(run_id,type,seq);
WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<300000)
INSERT INTO native_events SELECT i,'s'||(i%30),'r'||(i%60),CASE i%233 WHEN 0 THEN 'run.steered' WHEN 1 THEN 'run.queued' WHEN 2 THEN 'run.merged' ELSE 'model.delta' END,json_object('key','k'||i,'origin',CASE WHEN i%233=1 THEN 'chat' END) FROM series;`);
const cases=[['dedupe',`SELECT 1 FROM native_events WHERE session_id=? AND (type='run.steered' OR type='run.merged') AND json_extract(payload,'$.key')=? LIMIT 1`,['s23','k233']],['steer' ,`SELECT run_id FROM native_events WHERE session_id=? AND type='run.steered' AND json_extract(payload,'$.key')=?`,['s1','missing']],['resumed',`SELECT run_id FROM native_events WHERE type='run.queued' AND json_extract(payload,'$.resumedFrom')=? ORDER BY seq DESC LIMIT 1`,['missing']],['origin',`SELECT json_extract(payload,'$.origin') FROM native_events WHERE session_id=? AND type IN ('run.queued','run.steered') AND json_extract(payload,'$.origin') IS NOT NULL ORDER BY seq DESC LIMIT 1`,['s1']]];
const measure=()=>cases.map(([name,sql,args])=>{
 const query=db.prepare(sql),samples=[]; const result=query.all(...args);
 for(let i=0;i<100;i++){const start=performance.now();query.all(...args);samples.push(performance.now()-start);}
 samples.sort((a,b)=>a-b);return {name,result,plan:db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(r=>r.detail),ms:[49,94,98].map(i=>+samples[i].toFixed(4))};
});
console.log({node:process.version,loadavg:loadavg(),rows:300000,percentiles:[50,95,99]});
const before=measure(); console.log(JSON.stringify({before}));
if(process.argv[2]){db.exec(readFileSync(process.argv[2],'utf8'));const after=measure();assert.deepEqual(after.map(r=>r.result),before.map(r=>r.result)); for(const [i,index] of ['input_key','input_key','resumed','origin'].entries())assert.ok(after[i].plan.some(line=>line.includes('native_events_'+index)),after[i].plan.join('; '));console.log(JSON.stringify({after}));}
