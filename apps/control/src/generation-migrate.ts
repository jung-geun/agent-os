import {DatabaseSync} from 'node:sqlite';
import {chmod,mkdir,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Database} from '@agent-os/db';
import {classifyMigrations,migrationsAllowCoexistence} from './migration-compat.ts';

/*
 * Migrations of a Control generation (zero-downtime update, docs/zero-downtime-update.md §5).
 *
 * A full restart migrates in the supervisor (scripts/services.ts) before Control starts. A zero-downtime switch does not restart: the
 * running CLI of the *old* release asks the supervisor to start the new release beside the old one, and nothing ran the new release's
 * migrations, so its first query of a new table failed ("no such table: project_usage_archive", 0.1.17 → 0.1.18) and the switch rolled
 * back. The new generation therefore applies its own pending migrations as it starts — only when every one is additive (expand), which
 * the old generation keeps working with; a breaking one refuses the start (the supervisor rolls back, the update falls back to a
 * restart). The database is copied first (online backup, the old generation keeps writing), so a failed migration can be undone.
 */
export const migrationsDir=fileURLToPath(new URL('../../../packages/db/migrations/',import.meta.url));

export interface GenerationMigration {applied:string[];snapshot:string|null}

/** The migration files of this release that the database has not recorded. */
export async function pendingMigrations(db:Database,dir=migrationsDir):Promise<string[]>{
 const files=(await readdir(dir)).filter(name=>name.endsWith('.sql')).sort();
 const known=await db.sql<{name:string}[]>`SELECT name FROM aos_migrations`.then(rows=>new Set([...rows].map(row=>row.name)),()=>new Set<string>());
 return files.filter(name=>!known.has(name));
}

/** A consistent copy of the live database (SQLite online backup) into private/update-backups/<time>-generation-<version>. */
async function snapshot(databasePath:string,privateDir:string,version:string,now:number):Promise<string>{
 const root=join(privateDir,'update-backups'),dir=join(root,new Date(now).toISOString().replace(/[:.]/g,'-')+'-generation-'+version);
 await mkdir(dir,{recursive:true,mode:0o700});
 const target=join(dir,'agent-os.db'),source=new DatabaseSync(databasePath,{readOnly:true});
 try{const {backup}=await import('node:sqlite');await backup(source,target);}finally{source.close();}
 await chmod(target,0o600);
 const all=(await readdir(root)).sort();
 for(const old of all.slice(0,Math.max(0,all.length-3)))await rm(join(root,old),{recursive:true,force:true});
 return dir;
}

/**
 * Applies this release's pending migrations when they are all additive; throws (refusing the start) when one is not. No pending
 * migration: nothing is copied or changed.
 */
export async function migrateGeneration(db:Database,input:{databasePath:string;privateDir:string;version:string;dir?:string;now?:number}):Promise<GenerationMigration>{
 const dir=input.dir??migrationsDir;
 const pending=await pendingMigrations(db,dir);
 if(!pending.length)return {applied:[],snapshot:null};
 const verdict=migrationsAllowCoexistence(await classifyMigrations(dir,pending));
 if(!verdict.ok)throw new Error('This release has migrations that the running generation cannot work with ('+verdict.reasons.join('; ')+'); update with a restart instead.');
 const copy=await snapshot(input.databasePath,input.privateDir,input.version,input.now??Date.now());
 await db.migrate(dir);
 return {applied:pending,snapshot:copy};
}
