import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {Sql} from '@agent-os/db';
import {workVolumeName,libraryVolumeName,sandboxName} from '@agent-os/runtime';
import {MainSandboxRecord} from '../apps/control/src/compute-budget.ts';

const Hash=z.string().regex(/^[a-f0-9]{64}$/);
const Archive=z.object({archive:z.string(),sha256:Hash}).strict();
export const MAIN_TRANSIENT_PATHS=['state/docker.sock','state/main/launch.json','state/main/stop-request','state/main/state.json','state/main/exit.json','state/openclaw/main-control.sock','state/native/codex/tmp/arg0-linux'] as const;
export const BackupMain=z.object({execution:z.literal('sandbox'),source:MainSandboxRecord.refine(value=>value.generation<2147483647&&value.desired==='stopped'&&(!value.ref||(value.ref.agentId===value.mainId&&value.ref.generation===value.generation&&value.ref.name===sandboxName(value.mainId,value.generation))),'Invalid stopped Main identity'),work:Archive.extend({name:z.string()}).strict(),library:Archive.extend({name:z.string()}).strict(),image_archive:Archive.optional(),transient_excluded:z.array(z.enum(MAIN_TRANSIENT_PATHS)).refine(value=>JSON.stringify(value)===JSON.stringify(MAIN_TRANSIENT_PATHS)),historical_host:z.enum(['stored','absent'])}).strict().superRefine((value,ctx)=>{
 for(const kind of ['work','library'] as const){const name=kind==='work'?workVolumeName(value.source.mainId):libraryVolumeName(value.source.mainId);if(value[kind].name!==name||value[kind].archive!=='volumes/main-'+kind+'-'+value.source.mainId+'.tar')ctx.addIssue({code:'custom',message:'Invalid canonical Main '+kind+' archive'});}
 if(value.image_archive&&value.image_archive.archive!=='images/main.tar')ctx.addIssue({code:'custom',message:'Invalid Main image archive'});
});
export type BackupMain=z.infer<typeof BackupMain>;

/** PostgreSQL jsonb equality (key order ignored) for values the SQLite facade decoded. */
export const sameJson=(stored:unknown,expected:unknown)=>isDeepStrictEqual(JSON.parse(JSON.stringify(stored)),JSON.parse(JSON.stringify(expected)));
/** Call only inside the restore transaction, after independently proving the source allocation absent/stopped on the destination engine. */
export async function restoreMainRecord(sql:Sql,main:BackupMain,backupId:string):Promise<void>{
 const source=main.source,next={mainId:source.mainId,generation:source.generation+1,imageDigest:source.imageDigest,cpu:source.cpu,memoryMiB:source.memoryMiB,desired:'stopped'};
 const identity=await sql`SELECT id FROM main_agents WHERE singleton AND id=${source.mainId}`,record=await sql`SELECT value FROM settings WHERE key='main-sandbox'`,image=await sql`SELECT value FROM settings WHERE key='main-image-digest'`;
 if(!identity.length||!record.some(row=>sameJson(row.value,source))||!image.some(row=>sameJson(row.value,source.imageDigest)))throw new Error('Main manifest/database identity mismatch');
 await sql`UPDATE settings SET value=${sql.json(next)},revision=revision+1 WHERE key='main-sandbox'`;
 await sql`UPDATE compute_reservations SET state='released',released_at=now(),updated_at=now() WHERE resource_kind='main' AND resource_id=${source.mainId} AND generation=${source.generation} AND state='held'`;
 await sql`INSERT INTO settings(key,value) SELECT ${'restore-history:'+backupId+':'}||key,value FROM settings WHERE key IN ('main-host-handoff','main-image-transition')`;
 await sql`DELETE FROM settings WHERE key IN ('main-host-handoff','main-image-transition')`;
}

