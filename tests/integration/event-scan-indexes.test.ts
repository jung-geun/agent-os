import {afterEach,beforeEach,expect,it} from 'vitest';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/* These lookups run on Control's only database connection: a full read of the journal stops the web console and every agent meanwhile. */
let f:IntegrationFixture;
beforeEach(async()=>{f=await integrationFixture();});
afterEach(async()=>{await f.close();});
const plan=(sql:string)=>(f.db.raw.prepare('EXPLAIN QUERY PLAN '+sql).all() as {detail:string}[]).map(row=>row.detail).join('\n');

it.each([
 ['the answer of one question',"SELECT payload FROM native_events WHERE type='run.question' AND created_at>=? AND json_extract(payload,'$.askId')=? AND json_extract(payload,'$.state') IN ('answered','closed') ORDER BY seq DESC LIMIT 1",'native_events_ask'],
 ['the questions of a period',"SELECT payload FROM native_events WHERE type='run.question' AND created_at>=? AND (run_id IN (?) OR json_extract(payload,'$.askerRunId') IN (?))",'native_events_question'],
 ['the run behind a confirmation card',"SELECT run_id FROM native_events WHERE type='safety.taint_confirm' AND json_extract(payload,'$.state')='asked' AND json_extract(payload,'$.askId') IN (?)",'native_events_taint_ask'],
 ['the open questions of a conversation',"SELECT 1 FROM native_events e WHERE e.session_id=? AND e.type='run.question' AND json_extract(e.payload,'$.state')='asked' AND NOT EXISTS (SELECT 1 FROM native_events d WHERE d.session_id=e.session_id AND d.type='run.question' AND d.seq>e.seq AND json_extract(d.payload,'$.askId')=json_extract(e.payload,'$.askId'))",'native_events_session_question'],
 ['background jobs to take over',"SELECT * FROM native_background_jobs WHERE (state='running' OR delivered_at IS NULL) AND (owner IS NULL OR owner<>?) ORDER BY started_at",'native_background_jobs_pending'],
])('finds %s through its index',(_what,sql,index)=>{
 expect(plan(sql)).toContain(index);
});
