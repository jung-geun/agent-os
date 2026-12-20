import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {it,expect} from 'vitest';
import {integrationFixture} from './fixtures.ts';
import {AutomationService} from '../../apps/control/src/automation.ts';
import {SkillWorkshop} from '../../apps/control/src/skill-workshop.ts';
import {McpServerService} from '../../apps/control/src/mcp-servers.ts';
import {LifecycleHooks} from '../../apps/control/src/lifecycle-hooks.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {createHousekeeping} from '../../apps/control/src/housekeeping-inventory.ts';
import {DAY} from '../../apps/control/src/housekeeping-rules.ts';

it('실제 엔진: 크론/스킬 삭제·정의 복원, 라이브러리 갱신, SQLite 사용 기록, MCP 비밀 분리',async()=>{
 const f=await integrationFixture(),{db,store}=f,old=()=>new Date(Date.now()-42*DAY);
 const automations=new AutomationService({store,liveRoot:f.root,timers:false,now:old}),library=new LibraryService(db,f.config,{ensure:async()=>{},appendSnapshot:async()=>''} as never),skills=new SkillWorkshop({db,store,agent:{} as never,now:old,library}),mcp=new McpServerService(store),hooks=new LifecycleHooks({home:f.root,privateDir:f.config.privateDir});
 try{await automations.start();await skills.start();const secret=['fake','test','value'].join('-'),mid=randomUUID();await store.set('mcp-servers.json',JSON.stringify({servers:[{id:mid,name:'fake',transport:'http',url:'https://example.invalid/mcp',headers:{'x-test':secret},createdAt:old().toISOString(),updatedAt:old().toISOString()}]}));await mcp.start();
  const svc=createHousekeeping({db,store,automations,skills,mcp,hooks,library,accounts:async()=>[],hostAliases:async()=>new Set(),catalog:()=>[{name:'browser'}],onError:e=>{throw e;}});
  const a=await automations.create({name:'weekly',trigger:{type:'cron',expr:'0 9 * * 1',timezone:'UTC'},action:{type:'notify',message:'weekly report'}}),{skill:s}=await skills.add(f.owner,{name:'file-review',description:'파일 검토',body:'1. 검토할 파일을 고른다.\n2. 읽고 결과를 남긴다.'});
  await store.set('dev-hosts.json',JSON.stringify({hosts:{fake:{enabled:true,addedAt:old().toISOString(),label:'fake host'}}}));
  const sess=randomUUID(),run=randomUUID();await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sess},'fake','console')`;await db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${sess},'main','fake',${'0'.repeat(64)},'succeeded')`;
  for(const payload of [{name:'tool_search',loaded:['browser']},{name:'browser',isError:true}])await db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${sess},${run},'tool.result',${db.sql.json(payload)})`;
  const v=await svc.run('owner');expect(v.items.map(i=>i.key).sort()).toEqual(['automation:'+a.id,'mcp:'+mid,'skill:'+s.id,'host:fake'].sort());expect(v.items.find(i=>i.key==='host:fake')).toMatchObject({reason:'dangling',actions:['keep']});const log=JSON.parse((await store.get('housekeeping-usage.json'))!);expect(log.usage['tool:browser']).toMatchObject({loads:1,calls:1,failures:1});
  const batch=v.items.filter(i=>i.kind==='cron'||i.kind==='skill'),del=await svc.apply(batch,'delete',true);expect(skills.approved()).toHaveLength(0);expect(automations.list().items.some(i=>i.id===a.id)).toBe(false);
  for(const item of del.archive)await svc.restore(item.id);expect(automations.definition(a.id).action).toEqual(a.action);expect(skills.approved()[0]?.content).toBe(s.content);
  const mp=v.items.find(i=>i.kind==='mcp')!;expect(mp.actions).not.toContain('delete');const off=await svc.apply([mp],'disable');expect((await store.get('housekeeping.json'))).not.toContain(secret);await svc.restore(off.archive[0]!.id);expect(mcp.configured()[0]).toMatchObject({enabled:true,headers:{'x-test':secret}});
  const {skill:u}=await skills.add(f.owner,{name:'updated-skill',description:'설명',body:'1. 첫 번째 내용을 검토하고 적용한다.'});await library.publish(f.owner,{id:u.library!.id,kind:'skill',name:u.library!.name,expectedHash:u.library!.hash,content:'---\nname: updated-skill\ndescription: 갱신\n---\n\n1. 새 버전 내용을 검토하고 적용한다.',manifest:{description:'갱신',requiredPermissions:[],files:{}}});
  const outdated=(await svc.run('owner')).items.find(i=>i.key==='skill:'+u.id)!;expect(outdated.reason).toBe('outdated');await svc.apply([outdated],'update');expect((await skills.named(u.name))?.content).toContain('새 버전');expect((await skills.named(u.name))?.library?.version).toBe(2);const fixtureId=randomUUID(),at=old().toISOString();
  await mcp.restoreDefinition({id:fixtureId,name:'fake-fixture',transport:'stdio',command:process.execPath,args:[fileURLToPath(new URL('./mcp-fixture-server.mjs',import.meta.url))],createdAt:at,updatedAt:at});
  const server=(await svc.run('owner')).items.find(i=>i.key==='mcp:'+fixtureId)!;expect(server.reason).toBe('outdated');expect(mcp.cachedTools(fixtureId)).toBeNull();
  await svc.apply([server],'update');expect(mcp.reviewNeeded(fixtureId)).toBe(false);expect(mcp.cachedTools(fixtureId)?.some(t=>t.name==='echo')).toBe(true);await svc.close();
 }finally{await skills.close();await automations.close();await mcp.close();await f.close();}
},60000);
