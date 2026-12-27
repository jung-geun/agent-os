import {mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {classifyMigration,compatMarkerSince,migrationsAllowCoexistence,sqlStatements} from '../../apps/control/src/migration-compat.ts';
import {Database} from '@agent-os/db';
import {NativeRunRows} from '../../apps/control/src/native-rows.ts';
import {generationText,planZeroDowntime,readGenerations} from '../../scripts/agentos-cli/zero-downtime.ts';
import {renderStatus} from '../../scripts/agentos-cli/views.ts';

/*
 * Two Control generations share the database during a zero-downtime update, so a new migration must let the old code keep running
 * (docs/zero-downtime-update.md §4). Every migration from 0042 on carries `-- aos:compat expand|breaking`, and the statements must
 * agree with an `expand` marker; anything else makes `agentos update` fall back to the drain-and-restart path.
 */
const dir=join(import.meta.dirname,'../../packages/db/migrations');

describe('migration compatibility markers',()=>{
 it('every migration since the marker states its compatibility, and an expand marker matches its statements',async()=>{
  const names=(await readdir(dir)).filter(name=>name.endsWith('.sql')&&name>=compatMarkerSince).sort();
  expect(names).toContain('0042_control_generations.sql');
  for(const name of names){
   const verdict=classifyMigration(name,await readFile(join(dir,name),'utf8'));
   expect(verdict.marker,name).not.toBeNull();
   if(verdict.marker==='expand')expect(verdict,name).toMatchObject({compat:'expand',reasons:[]});
  }
 });

 it('tells additive changes from destructive ones',()=>{
  const expand=(sql:string)=>classifyMigration('x.sql','-- aos:compat expand\n'+sql);
  expect(expand("CREATE TABLE t(id text PRIMARY KEY, note text DEFAULT ';'); CREATE UNIQUE INDEX t_note ON t(note); CREATE INDEX t_id ON t(id);").compat).toBe('expand');
  expect(expand('ALTER TABLE native_runs ADD COLUMN x text; ALTER TABLE native_runs ADD COLUMN y integer NOT NULL DEFAULT 0;').compat).toBe('expand');
  expect(expand("INSERT INTO settings(key,value) VALUES('a','1') ON CONFLICT(key) DO NOTHING;").compat).toBe('expand');
  for(const sql of ['DROP TABLE native_runs;','ALTER TABLE native_runs DROP COLUMN model;','ALTER TABLE native_runs RENAME COLUMN model TO model_id;','ALTER TABLE native_runs RENAME TO runs2;',
   'ALTER TABLE native_runs ADD COLUMN z text NOT NULL;','CREATE UNIQUE INDEX native_runs_model ON native_runs(model);',"UPDATE native_runs SET state='failed';",'DELETE FROM native_events;',
   'CREATE TRIGGER t BEFORE INSERT ON native_runs BEGIN SELECT RAISE(ABORT,\'no\'); END;',"INSERT OR REPLACE INTO settings(key,value) VALUES('a','1');",'PRAGMA foreign_keys=off;']){
   const verdict=expand(sql);
   expect(verdict.compat,sql).toBe('breaking');
   expect(verdict.reasons.length,sql).toBeGreaterThan(0);
  }
  // No marker, or a breaking one, is breaking whatever the statements are.
  expect(classifyMigration('y.sql','CREATE TABLE t(id text);')).toMatchObject({marker:null,compat:'breaking'});
  expect(classifyMigration('y.sql','-- aos:compat breaking\nCREATE TABLE t(id text);')).toMatchObject({marker:'breaking',compat:'breaking'});
  // Comments and strings do not split or hide statements.
  expect(sqlStatements("-- a; b\nCREATE TABLE t(v text DEFAULT 'x;y'); /* DROP TABLE x; */ CREATE INDEX i ON t(v);")).toEqual(["CREATE TABLE t(v text DEFAULT 'x;y')",'CREATE INDEX i ON t(v)']);
  expect(migrationsAllowCoexistence([expand('DROP TABLE a;'),expand('CREATE TABLE b(id text);')])).toMatchObject({ok:false,reasons:[expect.stringContaining('삭제')]});
 });
});

describe('zero-downtime plan',()=>{
 let base:string|undefined;
 afterEach(async()=>{if(base)await rm(base,{recursive:true,force:true});base=undefined;});
 async function install(migration:string){
  base=await mkdtemp(join(tmpdir(),'aos-zd-'));
  const home=join(base,'home'),root=join(base,'new');
  await mkdir(join(home,'private'),{recursive:true});await mkdir(join(root,'apps','control','src'),{recursive:true});await mkdir(join(root,'packages','db','migrations'),{recursive:true});
  await writeFile(join(root,'apps','control','src','control-generation.ts'),'');
  await writeFile(join(root,'packages','db','migrations','0099_new.sql'),migration);
  await writeFile(join(home,'private','supervisor-state.json'),JSON.stringify({pid:1,started:'x',paused:false,generations:1}));
  await writeFile(join(home,'private','generations.json'),JSON.stringify({format:1,active:{id:'g-1',version:'1',root:'/r',port:4311,pid:1},draining:[],updatedAt:new Date().toISOString()}));
  return {home,root};
 }
 const memory={free:8*1024**3,total:16*1024**3};
 it('allows an additive migration and falls back (with the reason) on a destructive one or without generation mode',async()=>{
  const ok=await install('-- aos:compat expand\nCREATE TABLE t(id text);');
  expect(await planZeroDowntime({home:ok.home,currentRoot:'/old',newRoot:ok.root,added:['0099_new.sql'],env:{},memory})).toMatchObject({ok:true,reasons:[]});
  expect((await planZeroDowntime({home:ok.home,currentRoot:'/old',newRoot:ok.root,added:['0099_new.sql'],env:{AGENTOS_ZERO_DOWNTIME:'off'},memory})).reasons).toEqual(['AGENTOS_ZERO_DOWNTIME=off']);
  expect((await planZeroDowntime({home:ok.home,currentRoot:'/old',newRoot:ok.root,added:[],env:{},memory:{free:100*1024**2,total:4*1024**3}})).reasons[0]).toContain('메모리 부족');
  await rm(base!,{recursive:true,force:true});
  const bad=await install('-- aos:compat expand\nALTER TABLE native_runs DROP COLUMN model;');
  const plan=await planZeroDowntime({home:bad.home,currentRoot:'/old',newRoot:bad.root,added:['0099_new.sql'],env:{},memory});
  expect(plan.ok).toBe(false);
  expect(plan.reasons.join(' ')).toContain('이전 코드와 함께 쓸 수 없는 DB 마이그레이션: 0099_new.sql');
  await rm(join(bad.home,'private','supervisor-state.json'));
  expect((await planZeroDowntime({home:bad.home,currentRoot:'/old',newRoot:bad.root,added:[],env:{},memory})).reasons[0]).toContain('supervisor가 세대 모드');
 });

 it('reuses prepared child-run reads after a second connection adds a column',async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-zd-'));
  const path=join(base,'agent-os.db'),older=new Database(path);
  try{
   await older.migrate();
   const session='6f0c1d2e-0000-4000-8000-000000000001',parent='6f0c1d2e-0000-4000-8000-000000000002',child='6f0c1d2e-0000-4000-8000-000000000003',hash='0'.repeat(64);
   await older.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session},'t','console')`;
   await older.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state) VALUES(${parent},${session},NULL,'main','parent',${hash},'running'),(${child},${session},${parent},'task','child',${hash},'running')`;
   const runs=new NativeRunRows(older),wildcard=()=>older.sql`SELECT * FROM native_runs WHERE id=${child}`;
   const before=await runs.childOf(child,parent),wide=await wildcard();
   expect(before).toEqual([expect.objectContaining({id:child,state:'running',role:'task',parent_run_id:parent,total_tokens:0})]);
   const newer=new Database(path);
   try{await newer.sql`ALTER TABLE native_runs ADD COLUMN next_generation INTEGER NOT NULL DEFAULT 7`;}finally{await newer.close();}
   expect(await runs.childOf(child,parent)).toEqual(before);
   expect(await wildcard()).toEqual([{...wide[0],next_generation:7}]);
  }finally{await older.close();}
 });

 it('tarsus: keeps both generations reading and writing project and chat state across the messenger expansions',async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-zd-messenger-'));
  const oldMigrations=join(base,'old'),path=join(base,'agent-os.db');await mkdir(oldMigrations);
  for(const name of (await readdir(dir)).filter(name=>name.endsWith('.sql')&&name<'0076'))await writeFile(join(oldMigrations,name),await readFile(join(dir,name)));
  const older=new Database(path);
  try{
   await older.migrate(oldMigrations);
   const pid='6f0c1d2e-0000-4000-8000-000000000010',sid='6f0c1d2e-0000-4000-8000-000000000011',history='6f0c1d2e-0000-4000-8000-000000000012';
   await older.sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${sid},'orchestrator','console',NULL),(${history},'shared history','discord','4242420111')`;
   await older.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${pid},'release','Release','/work','proj-release',${sid})`;
   const oldView=()=>older.sql`SELECT s.id,s.title,p.name,ps.checkout FROM project_sessions ps JOIN native_sessions s ON s.id=ps.session_id JOIN projects p ON p.id=ps.project_id WHERE p.id=${pid}`;
   expect(await oldView()).toEqual([]);
   const newer=new Database(path);
   try{
    await newer.migrate();
    expect(await newer.sql`SELECT state FROM project_channel_rollout`).toEqual([{state:'pending'}]);
    expect(await oldView()).toEqual([]);
    const defaults=JSON.stringify({environment:{kind:'local'},workDir:'/work/next',preferredHarness:'native'});
    await newer.sql`INSERT INTO project_run_defaults(project_id,settings) VALUES(${pid},${defaults})`;
    await newer.sql`INSERT INTO project_sessions(session_id,project_id) VALUES(${history},${pid})`;
    expect(await oldView()).toEqual([{id:history,title:'shared history',name:'Release',checkout:'none'}]);
    await older.sql`UPDATE native_sessions SET title='same history, old writer' WHERE id=${history}`;
    expect(await newer.sql`SELECT title FROM native_sessions WHERE id=${history}`).toEqual([{title:'same history, old writer'}]);
    expect(await newer.sql`SELECT settings FROM project_run_defaults WHERE project_id=${pid}`).toEqual([{settings:JSON.parse(defaults)}]);
   }finally{await newer.close();}
  }finally{await older.close();}
 });

 it('agentos status shows the generations: active and draining, version and the runs each still owns',async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-zd-'));
  const home=join(base,'home');await mkdir(join(home,'private'),{recursive:true});
  const db=new Database(join(home,'private','agent-os.db'));
  try{
   await db.migrate();
   const now=new Date().toISOString();
   await db.sql`INSERT INTO control_generations(id,version,root,port,pid,state,heartbeat_at,promoted_at) VALUES('g-new-00000001','0.2.0','/r2',4312,2,'active',${now},${now})`;
   await db.sql`INSERT INTO control_generations(id,version,root,port,pid,state,heartbeat_at,drain_started_at) VALUES('g-old-00000001','0.1.0','/r1',4311,1,'draining',${now},${now})`;
   await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES('6f0c1d2e-0000-4000-8000-000000000001','t','console')`;
   for(const [id,owner] of [['6f0c1d2e-0000-4000-8000-0000000000a1','g-old-00000001'],['6f0c1d2e-0000-4000-8000-0000000000a2','g-old-00000001']])
    await db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,owner_generation) VALUES(${id},'6f0c1d2e-0000-4000-8000-000000000001','main','p',${'0'.repeat(64)},'running',${owner})`;
  }finally{await db.close();}
  const lines=await readGenerations(home);
  expect(lines.map(line=>line.state+' '+line.version+' '+line.runs).sort()).toEqual(['active 0.2.0 0','draining 0.1.0 2']);
  const text=generationText(lines).join('\n');
  expect(text).toContain('▶ 활성 0.2.0');expect(text).toContain('⏳ drain 중 0.1.0');expect(text).toContain('남은 실행 2개');
  const rendered=renderStatus({home,port:4310,at:new Date().toISOString(),services:[],paused:false,health:{ok:true,detail:'ok'},overview:null,overviewProblem:'x',generations:lines},{width:100}).join('\n');
  expect(rendered).toContain('Control 세대 (무중단 업데이트)');expect(rendered).toContain('남은 실행 2개');
 });

});
