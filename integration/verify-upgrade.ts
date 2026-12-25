import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {SqliteDatabase} from '../packages/db/src/sqlite.ts';
import {classifyMigration} from '../apps/control/src/migration-compat.ts';

const root=import.meta.dirname, tmp=join(root,'tmp');
const migrations=join(root,'../packages/db/migrations');
const added=['0063_native_agent_boards.sql','0064_workspace_projects.sql','0065_content_forwarding.sql'];
const cutoff='0062_native_manual_titles.sql';
const files=readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort();
const baseline=files.filter(name=>name<=cutoff);
const legacy=['projects','native_sessions','native_runs','native_events','project_assignments','project_todos','project_todo_events','native_task_graphs','native_task_graph_nodes'];
const fresh=['native_agent_boards','native_agent_board_workers','native_agent_board_messages','native_agent_board_conclusions','native_agent_board_verifications','native_agent_board_mentions','native_agent_board_wake_log','native_agent_board_run_trust','native_agent_board_waits','project_workspaces','project_channel_groups','project_origins','project_sessions','native_forwarded_content','automation_forward_claims'];
assert.equal(baseline.at(-1),cutoff);
assert.deepEqual(files.slice(baseline.length),added);
assert.equal(new Set(files.map(name=>/^\d{4}(?=_)/.exec(name)?.[0])).size,files.length,'unique numeric prefixes');
for(const name of added) assert.deepEqual(classifyMigration(name,readFileSync(join(migrations,name),'utf8')),{name,marker:'expand',compat:'expand',reasons:[]});

const [phase, supplied]=process.argv.slice(2);
if(!phase){
 mkdirSync(tmp,{recursive:true});
 const dir=mkdtempSync(join(tmp,'upgrade-'));
 try{
  for(const next of ['seed','upgrade','restart']){
   const child=spawnSync(process.execPath,[import.meta.filename,next,dir],{stdio:'inherit'});
   if(child.error) throw child.error;
   assert.equal(child.status,0,`${next} child failed (${child.signal??child.status})`);
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
}else{
 assert(supplied && dirname(resolve(supplied))===tmp && /^upgrade-[a-zA-Z0-9]+$/.test(supplied.split('/').at(-1)!), 'disposable integration fixture only');
 const dir=resolve(supplied), db=new SqliteDatabase(join(dir,'fixture.sqlite'));
 const rows=(text:string)=>db.raw.prepare(text).all().map(row=>({...row}));
 const tables=(names:string[])=>Object.fromEntries(names.map(name=>[name,rows(`SELECT * FROM ${name} ORDER BY rowid`)]));
 const schema=()=>rows("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
 const ledger=()=>rows('SELECT rowid,name,applied_at FROM aos_migrations ORDER BY rowid');
 const save=(name:string,value:unknown)=>writeFileSync(join(dir,name),JSON.stringify(value));
 const load=(name:string)=>JSON.parse(readFileSync(join(dir,name),'utf8'));
 const names=()=>ledger().map(row=>row.name);
 const checkIntegrity=()=>{
  assert.deepEqual(rows('PRAGMA foreign_keys'),[{foreign_keys:1}]);
  assert.deepEqual(rows('PRAGMA foreign_key_check'),[]);
  assert.deepEqual(rows('PRAGMA integrity_check'),[{integrity_check:'ok'}]);
 };
 try{
  if(phase==='seed'){
   const old=join(dir,'v0.1.51'); mkdirSync(old);
   for(const name of baseline) copyFileSync(join(migrations,name),join(old,name));
   await db.migrate(old);
   db.raw.exec(`
    INSERT INTO native_sessions(id,title,channel,title_manual) VALUES ('lead-a','합성 A','console',1),('lead-b','합성 B','console',0),('member-a','합성 대화','console',1);
    INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES ('project-a','sample-a','합성 프로젝트 A','/synthetic/a','sample-a','lead-a'),('project-b','sample-b','합성 프로젝트 B','/synthetic/b','sample-b','lead-b');
    UPDATE native_sessions SET project_id=CASE WHEN id='lead-b' THEN 'project-b' ELSE 'project-a' END;
    INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,final_text) VALUES ('run-a','lead-a','main','합성 질문','${'0'.repeat(64)}','succeeded','합성 답변');
    INSERT INTO native_events(seq,session_id,run_id,type,payload) VALUES (1,'lead-a','run-a','test','{"text":"합성 이력"}');
    INSERT INTO project_assignments(id,project_id,from_session,run_id,message,state) VALUES ('assignment-a','project-a','member-a','run-a','합성 할당','done');
    INSERT INTO project_todos(id,project_id,number,title,proposed_by) VALUES ('todo-a','project-a',1,'합성 기존 할 일','{}');
    INSERT INTO project_todo_events(id,todo_id,project_id,actor,action) VALUES ('todo-event-a','todo-a','project-a','{}','added');
    INSERT INTO native_task_graphs(id,session_id,run_id,title,concurrency,requester) VALUES ('graph-a','lead-a','run-a','합성 그래프',1,'{}');
    INSERT INTO native_task_graph_nodes(graph_id,node_id,position,title,task,role,depends_on,options) VALUES ('graph-a','node-a',0,'합성 노드','합성 작업','task','[]','{}');`);
   assert.deepEqual(names(),baseline);checkIntegrity();
   save('before.json',{legacy:tables(legacy),schema:schema(),ledger:ledger()});
  }else{
   const before=load('before.json');
   assert.deepEqual(names(),phase==='upgrade'?baseline:files);
   await db.migrate();
   checkIntegrity();
   assert.deepEqual(names(),files);
   assert.deepEqual(ledger().slice(0,baseline.length),before.ledger);
   assert.deepEqual(tables(legacy),before.legacy);
   const oldSchemaNames=new Set(before.schema.map((item:{name:string})=>item.name));
   assert.deepEqual(schema().filter(item=>oldSchemaNames.has(item.name)),before.schema);
   if(phase==='upgrade'){
    for(const [table,data] of Object.entries(tables(fresh)))assert.equal(data.length,0,table+' should not be backfilled');
    db.raw.exec(`
     INSERT INTO native_agent_boards(id,session_id,graph_id,parent_run_id,created_ms) VALUES ('board-a','lead-a','graph-a','run-a',1);
     INSERT INTO project_workspaces(id,project_id,host_id,root,root_kind) VALUES ('workspace-a','project-a','test-host','/synthetic/a','dir');
     INSERT INTO project_sessions(session_id,project_id,workspace_id) VALUES ('member-a','project-a','workspace-a');
     INSERT INTO native_forwarded_content(delivery_id,session_id,content,created_at) VALUES ('delivery-a','member-a','합성 전달','2026-01-01T00:00:00Z');
     INSERT INTO automation_forward_claims(id,created_at) VALUES ('claim-a','2026-01-01T00:00:00Z');`);
    assert.throws(()=>db.raw.exec("INSERT INTO native_forwarded_content VALUES ('orphan','missing-session','no','now')"),/FOREIGN KEY/);
    assert.throws(()=>db.raw.exec("INSERT INTO project_workspaces(id,project_id,host_id,root,root_kind) VALUES ('duplicate','project-a','test-host','/synthetic/a','dir')"),/UNIQUE/);
    save('upgraded.json',{fresh:tables(fresh),schema:schema(),ledger:ledger()});
   }else{
    assert.equal(phase,'restart');
    assert.deepEqual({fresh:tables(fresh),schema:schema(),ledger:ledger()},load('upgraded.json'));
   }
   checkIntegrity();
  }
  console.log(`${phase} OK (pid=${process.pid}, ${names().length} ledger entries, FK/integrity OK)`);
 }finally{await db.close();}
}
