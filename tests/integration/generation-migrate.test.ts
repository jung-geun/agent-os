import {mkdtemp,mkdir,readdir,readFile,rm,writeFile,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {Database} from '@agent-os/db';
import {migrateGeneration,migrationsDir,pendingMigrations} from '../../apps/control/src/generation-migrate.ts';

// Regression (0.1.17 → 0.1.18 in production): a zero-downtime switch started the new release without running its migrations, and its
// first query of a new table ("no such table: project_usage_archive") ended the generation, so the switch rolled back.
// 0089 adds triggers to existing tables; 0092 pins execution to a host that older Control would ignore.
const executionHostMigration='0092_session_execution_host.sql';
const restartOnly=new Set(['0089_collaboration_projects.sql',executionHostMigration]);
const homes:string[]=[];
afterEach(async()=>{for(const home of homes.splice(0))await rm(home,{recursive:true,force:true});});

/** A database migrated by an older release: every migration of this one before `before` (none missing when undefined). */
async function olderDatabase(before?:string){
 const home=await mkdtemp(join(tmpdir(),'aos-genmig-'));homes.push(home);
 const privateDir=join(home,'private'),older=join(home,'older-migrations');
 await mkdir(privateDir,{recursive:true});await mkdir(older);
 const all=(await readdir(migrationsDir)).filter(name=>name.endsWith('.sql')).sort();
 const kept=before?all.filter(name=>name<before):all;
 for(const name of kept)await copyFile(join(migrationsDir,name),join(older,name));
 const databasePath=join(privateDir,'agent-os.db'),db=new Database(databasePath);
 await db.migrate(older);
 return {home,privateDir,databasePath,db,missingNames:all.filter(name=>!kept.includes(name))};
}

describe('a Control generation migrates its own database on start (zero-downtime update)',()=>{
 it('applies the additive migrations the old release did not have, after a copy of the database, so the new tables exist',async()=>{
  const {home,privateDir,databasePath,db,missingNames}=await olderDatabase('0043');
  try{
   const dir=join(home,'additive-migrations');await mkdir(dir);
   for(const name of (await readdir(migrationsDir)).filter(name=>name.endsWith('.sql')&&!restartOnly.has(name)))await copyFile(join(migrationsDir,name),join(dir,name));
   const additive=missingNames.filter(name=>!restartOnly.has(name));
   expect(missingNames[0]).toBe('0043_project_checks_usage.sql');
   expect(await pendingMigrations(db,dir)).toEqual(additive);
   await expect(db.sql`SELECT count(*) AS n FROM project_usage_archive`).rejects.toThrow(/no such table/);
   const result=await migrateGeneration(db,{databasePath,privateDir,version:'9.9.9',dir,now:Date.parse('2026-12-17T07:00:00Z')});
   expect(result.applied).toEqual(additive);
   expect(result.snapshot).toContain('generation-9.9.9');
   // The copy is the database before the migration: the new table is not in it.
   const copy=new Database(join(result.snapshot!,'agent-os.db'));
   try{await expect(copy.sql`SELECT count(*) AS n FROM project_usage_archive`).rejects.toThrow(/no such table/);}finally{await copy.close();}
   const [row]=await db.sql<{n:number}[]>`SELECT count(*) AS n FROM project_usage_archive`;
   expect(Number(row!.n)).toBe(0);
   expect(await pendingMigrations(db,dir)).toEqual([]);
   // Again (the next generation, a restart): nothing to do, no copy.
   expect(await migrateGeneration(db,{databasePath,privateDir,version:'9.9.9',dir})).toEqual({applied:[],snapshot:null});
   // The full release is refused while a restart-only migration is pending.
   await expect(migrateGeneration(db,{databasePath,privateDir,version:'9.9.9'})).rejects.toThrow(/0089_collaboration_projects/);
  }finally{await db.close();}
 });

 it('requires a restart to add the execution host pin to existing sessions',async()=>{
  const {privateDir,databasePath,db}=await olderDatabase(executionHostMigration);
  try{
   const pending=await pendingMigrations(db);
   expect(pending[0]).toBe(executionHostMigration);
   await expect(migrateGeneration(db,{databasePath,privateDir,version:'9.9.9'})).rejects.toThrow(/0092_session_execution_host\.sql.*update with a restart/);
   expect(await pendingMigrations(db)).toEqual(pending);
   await expect(db.sql`SELECT execution_host FROM native_sessions LIMIT 1`).rejects.toThrow(/no such column/);
   expect(await readdir(privateDir)).not.toContain('update-backups');
   await db.migrate(migrationsDir);
   await expect(db.sql`SELECT execution_host FROM native_sessions LIMIT 1`).resolves.toEqual([]);
   expect(await pendingMigrations(db)).toEqual([]);
  }finally{await db.close();}
 });

 it('refuses to start on a migration the running generation cannot work with, and changes nothing',async()=>{
  const {home,privateDir,databasePath,db}=await olderDatabase();
  try{
   const dir=join(home,'next-migrations');await mkdir(dir);
   for(const name of (await readdir(migrationsDir)).filter(name=>name.endsWith('.sql')))await copyFile(join(migrationsDir,name),join(dir,name));
   await writeFile(join(dir,'0999_drop_projects.sql'),'-- aos:compat expand\nDROP TABLE project_usage_archive;\n');
   await expect(migrateGeneration(db,{databasePath,privateDir,version:'9.9.9',dir})).rejects.toThrow(/cannot work with/);
   const [row]=await db.sql<{n:number}[]>`SELECT count(*) AS n FROM project_usage_archive`;
   expect(Number(row!.n)).toBe(0);
   expect(await readdir(privateDir)).not.toContain('update-backups');
  }finally{await db.close();}
 });

 it('is wired into Control start before the generation is built',async()=>{
  const main=await readFile(new URL('../../apps/control/src/main.ts',import.meta.url),'utf8');
  const migrate=main.indexOf('await migrateGeneration(db'),build=main.indexOf('new ControlGeneration(db');
  expect(migrate).toBeGreaterThan(0);expect(migrate).toBeLessThan(build);
 });
});
