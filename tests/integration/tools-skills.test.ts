import {mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import {AgentToolCatalog} from '@agent-os/contracts/agent-tools';
import {SkillImportResult,SkillScanResult} from '@agent-os/contracts/skill-workshop';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {AgentToolSettings,agentToolCatalog,installAgentTools,shortDescription} from '../../apps/control/src/agent-tools.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {findSkillFiles,importSkills,registerSkillRoutes,resolveSkillFolder,scanSkills} from '../../apps/control/src/skill-import.ts';
import {SkillWorkshop,installSkillWorkshop,parseSkillMarkdown} from '../../apps/control/src/skill-workshop.ts';
import {application,applicationForPath,webApplications} from '../../apps/web/src/web-desktop-apps.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,type Turn} from './native-model.ts';

const run=(runId='r1'):NativeRunContext=>({runId,sessionId:'s1',role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{}});
const skillMd=(name:string,description:string,body='# 절차\n\n## 단계\n1. 상태를 확인한다.\n2. 결과를 보고한다.\n')=>'---\nname: '+name+'\ndescription: '+description+'\n---\n\n'+body;
/** A fake owner auth: requests with x-test-agent act as a delegated (agent) credential. */
const fakeAuth=(owner:Principal)=>{
 const pick=async(headers:Headers)=>headers.get('x-test-agent')?{...owner,delegated:true}:owner;
 return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;
};

describe('도구·스킬 app registration',()=>{
 it('is a launcher app at /tools and the shared desktop knows it',async()=>{
  expect(application('tools-skills')).toMatchObject({title:'도구·스킬',path:'/tools',launcher:true,group:'시스템'});
  expect(applicationForPath('/tools')).toBe('tools-skills');
  expect(applicationForPath('/tools?tab=skills')).toBe('tools-skills');
  const {SharedDesktopApp,safeSharedPath}=await import('@agent-os/contracts/shared-desktop');
  expect(SharedDesktopApp.options).toContain('tools-skills');
  expect(safeSharedPath('/tools','tools-skills')).toBe('/tools');
  expect(new Set(webApplications.map(app=>app.id)).size).toBe(webApplications.length);
 });
 it('classifies every new route as owner-only for agents',()=>{
  for(const [method,path] of [['POST','/api/skills'],['PUT','/api/skills/:id'],['PATCH','/api/skills/:id'],['POST','/api/skills/scan'],['POST','/api/skills/import'],['GET','/api/tools'],['PUT','/api/tools/disabled']] as const)expect(agentRoutePolicy(method,path),method+' '+path).toBe('deny');
 });
});

describe('skills the owner adds',()=>{
 let f:IntegrationFixture,workshop:SkillWorkshop|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60_000);
 afterEach(async()=>{await workshop?.close();workshop=undefined;await f.close();},60_000);
 const delegated=():Principal=>({...f.owner,delegated:true});

 it('reads SKILL.md frontmatter and keeps the body',()=>{
  expect(parseSkillMarkdown(skillMd('a-b','두 줄\n  설명'))).toMatchObject({name:'a-b',body:expect.stringContaining('## 단계')});
  expect(parseSkillMarkdown('# 제목만\n본문')).toEqual({name:null,description:null,body:'# 제목만\n본문'});
  expect(()=>parseSkillMarkdown('---\nname: [x\n---\nbody')).toThrow();
 });

 it('adds, publishes, offers, switches off, edits, replaces and refuses duplicates',async()=>{
  const library=new LibraryService(f.db,f.config,{ensure:async()=>{},appendSnapshot:async()=>''} as never);
  workshop=new SkillWorkshop({db:f.db,store:f.store,agent:{} as never,library});
  await workshop.start();
  const agent:{runTools:(run:NativeRunContext)=>never[];extraGuide:(role:string)=>string;skillIndex?:(role:'main'|'coding'|'task')=>{name:string;description:string}[]}={runTools:(_run:NativeRunContext)=>[] as never[],extraGuide:(_role:string)=>''};
  installSkillWorkshop(agent,workshop);

  await expect(workshop.add(delegated(),{content:skillMd('deploy-check','배포 점검')})).rejects.toMatchObject({status:403});
  await expect(workshop.add(f.owner,{name:'Bad Name',description:'x',body:'1. 첫 단계를 한다.'})).rejects.toMatchObject({status:422});
  await expect(workshop.add(f.owner,{name:'a'.repeat(65),description:'x',body:'1. 첫 단계를 한다.'})).rejects.toMatchObject({status:422});
  await expect(workshop.add(f.owner,{name:'no-description',body:'1. 첫 단계를 한다.'})).rejects.toMatchObject({status:422});
  await expect(workshop.add(f.owner,{name:'too-long',description:'d',body:'가'.repeat(60_000)})).rejects.toMatchObject({status:422});

  const {skill,replaced}=await workshop.add(f.owner,{content:skillMd('deploy-check','배포 전에 상태를 점검하는 절차')});
  expect(replaced).toBe(false);
  expect(skill).toMatchObject({name:'deploy-check',state:'approved',source:'manual',enabled:true,library:{name:'deploy-check',version:1}});
  expect(skill.content).toMatch(/^---\nname: deploy-check\ndescription: "배포 전에/);
  expect((await library.get(f.owner,skill.library!.id)).versions[0]!.content).toBe(skill.content);
  // The agent is offered it like an approved workshop skill: tool_search finds it (no list in the system prompt).
  expect(agent.skillIndex!('main')).toContainEqual({name:'deploy-check',description:expect.stringMatching(/^배포 전에/)});
  expect(agent.extraGuide('main')).not.toContain('deploy-check');
  const read=workshop.tools(run()).find(tool=>tool.name==='skill_read')!;
  expect(((await read.execute('1',{name:'deploy-check'} as never)).content[0] as {text:string}).text).toContain('## 단계');

  // Duplicate names are refused unless replaced.
  await expect(workshop.add(f.owner,{name:'deploy-check',description:'다른 설명',body:'1. 다른 절차를 따른다.'})).rejects.toMatchObject({status:409});
  const again=await workshop.add(f.owner,{name:'deploy-check',description:'다른 설명',body:'1. 다른 절차를 따른다.',replace:true});
  expect(again).toMatchObject({replaced:true,skill:{id:skill.id,description:'다른 설명',library:{version:2}}});

  // Off: kept but not offered; on again.
  await workshop.setEnabled(f.owner,skill.id,false);
  expect(workshop.tools({...run(),role:'task'}).map(tool=>tool.name)).toEqual(['skill_read']); // only the shipped agentos-panes skill: every role reads it
  expect(workshop.skills('task').map(item=>item.name)).toEqual(['security-review','agentos-panes']); // shipped for every role; no approved or pending skill
  await workshop.setEnabled(f.owner,skill.id,true);
  expect(workshop.tools(run())).toHaveLength(1);

  // Edit: new body, a new Library version, the name stays.
  const edited=await workshop.edit(f.owner,skill.id,{description:'고친 설명',body:'1. 고친 절차를 따른다.\n2. 확인한다.'});
  expect(edited).toMatchObject({name:'deploy-check',description:'고친 설명',library:{version:3}});
  expect(edited.content).toContain('고친 절차');
  await expect(workshop.edit(delegated(),skill.id,{description:'x'})).rejects.toMatchObject({status:403});

  // Delete, then add again: allowed (the owner's explicit add lifts the tombstone). Library versions are immutable and the old
  // resource keeps its name, so the new one is published beside it, as a workshop approval would be.
  await workshop.remove(f.owner,skill.id);
  expect(workshop.tools({...run(),role:'task'}).map(tool=>tool.name)).toEqual(['skill_read']); // only the shipped agentos-panes skill: every role reads it
  expect((await workshop.add(f.owner,{name:'deploy-check',description:'다시',body:'1. 고친 절차를 따른다.\n2. 확인한다.'})).skill).toMatchObject({name:'deploy-check',library:{name:'deploy-check-ws2',version:1}});

  // Stored and loaded again.
  const reloaded=new SkillWorkshop({db:f.db,store:f.store,agent:{} as never});
  expect((await reloaded.view(f.owner)).items.map(item=>[item.name,item.source,item.enabled])).toEqual([['deploy-check','manual',true]]);
 });

 it('never replaces a skill the workshop drafted',async()=>{
  await f.store.set('skill-workshop.json',JSON.stringify({drafts:[{id:'7d0c6f1e-2a4b-4c8d-9e0f-1a2b3c4d5e6f',name:'release-check',description:'릴리스 점검',content:skillMd('release-check','릴리스 점검'),hash:'h',state:'approved',previousState:'pending',sourceRunId:'r',sourceSessionId:'s',toolCalls:9,model:null,createdAt:new Date().toISOString(),decidedAt:new Date().toISOString(),library:null,lastUsedAt:null,uses:0}],considered:[],tombstones:[]}));
  workshop=new SkillWorkshop({db:f.db,store:f.store,agent:{} as never});
  await workshop.start();
  expect((await workshop.view(f.owner)).items[0]).toMatchObject({source:'workshop',enabled:true});
  await expect(workshop.add(f.owner,{name:'release-check',description:'덮어쓰기',body:'1. 다른 절차를 따른다.',replace:true})).rejects.toMatchObject({status:409});
 });

 it('serves owner-only routes and refuses agent credentials',async()=>{
  workshop=new SkillWorkshop({db:f.db,store:f.store,agent:{} as never});
  await workshop.start();
  const app=Fastify();
  registerSkillRoutes(app,{workshop,auth:fakeAuth(f.owner),protectedRoots:[f.config.privateDir]});
  expect((await app.inject({method:'POST',url:'/api/skills',headers:{'x-test-agent':'1'},payload:{content:skillMd('route-skill','라우트로 추가')}})).statusCode).toBe(403);
  const created=await app.inject({method:'POST',url:'/api/skills',payload:{content:skillMd('route-skill','라우트로 추가')}});
  expect(created.statusCode).toBe(201);
  expect(created.headers['cache-control']).toBe('no-store');
  const id=created.json().skill.id as string;
  expect((await app.inject({method:'PATCH',url:'/api/skills/'+id,payload:{enabled:false}})).json()).toMatchObject({enabled:false});
  expect((await app.inject({method:'PATCH',url:'/api/skills/'+id,headers:{'x-test-agent':'1'},payload:{enabled:true}})).statusCode).toBe(403);
  expect((await app.inject({method:'PUT',url:'/api/skills/'+id,payload:{description:'바뀐 설명'}})).json()).toMatchObject({description:'바뀐 설명'});
  expect((await app.inject({method:'POST',url:'/api/skills/scan',headers:{'x-test-agent':'1'},payload:{path:'/tmp'}})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:'/api/skills/scan',payload:{path:f.config.privateDir}})).statusCode).toBe(403);
  await app.close();
 });
});

describe('importing skills from a folder',()=>{
 let dir:string,root:string,outside:string,privateDir:string,f:IntegrationFixture,workshop:SkillWorkshop|undefined;
 beforeEach(async()=>{
  f=await integrationFixture();
  dir=await realpath(await mkdtemp(join(tmpdir(),'aos-skill-import-')));
  root=join(dir,'skills');outside=join(dir,'outside');privateDir=join(dir,'private');
  for(const path of ['a','b/c','d/e/f','.hidden/x','big','noname','g','bad-yaml'])await mkdir(join(root,path),{recursive:true});
  await mkdir(outside,{recursive:true});await mkdir(join(privateDir,'secret-skill'),{recursive:true});
  await writeFile(join(root,'a','SKILL.md'),skillMd('alpha','첫 번째 스킬'));
  await writeFile(join(root,'b','c','SKILL.md'),skillMd('Gamma Skill','두 단계 아래 스킬'));
  await writeFile(join(root,'d','e','f','SKILL.md'),skillMd('too-deep','세 단계 아래'));
  await writeFile(join(root,'.hidden','x','SKILL.md'),skillMd('hidden','숨김 폴더'));
  await writeFile(join(root,'big','SKILL.md'),skillMd('big','큰 파일','x'.repeat(300*1024)));
  await writeFile(join(root,'noname','SKILL.md'),'# 이름 없는 스킬\n\n머리말 없이 쓴 절차 설명입니다.\n\n1. 확인한다.\n');
  await writeFile(join(root,'bad-yaml','SKILL.md'),'---\nname: [x\n---\n본문 본문 본문 본문');
  await writeFile(join(outside,'SKILL.md'),skillMd('outside','밖에 있는 스킬'));
  await writeFile(join(privateDir,'secret-skill','SKILL.md'),skillMd('secret','비공개 상태'));
  // Links below the folder are never followed: a linked directory and a linked SKILL.md file.
  await symlink(outside,join(root,'linked-dir'));
  await symlink(join(outside,'SKILL.md'),join(root,'g','SKILL.md'));
  await symlink(privateDir,join(root,'linked-private'));
 },60_000);
 afterEach(async()=>{await workshop?.close();workshop=undefined;await f.close();await rm(dir,{recursive:true,force:true});},60_000);
 const options=()=>({protectedRoots:[privateDir],home:dir});

 it('finds SKILL.md one and two levels deep without following links or entering hidden folders',async()=>{
  const {paths,truncated}=await findSkillFiles(root,options());
  expect(truncated).toBe(false);
  expect(paths).toEqual(['a/SKILL.md','b/c/SKILL.md','bad-yaml/SKILL.md','big/SKILL.md','noname/SKILL.md']);
  workshop=new SkillWorkshop({db:f.db,store:f.store,agent:{} as never});
  await workshop.start();
  const scan=SkillScanResult.parse(await scanSkills(workshop,{path:'~/skills'},options()));
  expect(scan.root).toBe(root);
  const byPath=Object.fromEntries(scan.items.map(item=>[item.path,item]));
  expect(byPath['a/SKILL.md']).toMatchObject({name:'alpha',description:'첫 번째 스킬',exists:false,problem:null});
  expect(byPath['b/c/SKILL.md']).toMatchObject({name:'gamma-skill',problem:null});
  expect(byPath['noname/SKILL.md']).toMatchObject({name:'noname',description:'머리말 없이 쓴 절차 설명입니다.',problem:null});
  expect(byPath['big/SKILL.md']!.problem).toContain('너무 큽니다');
  expect(byPath['bad-yaml/SKILL.md']!.problem).toContain('YAML');
 });

 it('refuses private state, relative paths, files and missing folders; a linked root is resolved',async()=>{
  await expect(resolveSkillFolder(privateDir,options())).rejects.toMatchObject({status:403});
  await expect(resolveSkillFolder(join(privateDir,'secret-skill'),options())).rejects.toMatchObject({status:403});
  await expect(resolveSkillFolder(join(root,'linked-private'),options())).rejects.toMatchObject({status:403});
  await expect(resolveSkillFolder('skills',options())).rejects.toMatchObject({status:422});
  await expect(resolveSkillFolder(join(root,'a','SKILL.md'),options())).rejects.toMatchObject({status:422});
  await expect(resolveSkillFolder(join(dir,'missing'),options())).rejects.toMatchObject({status:404});
  expect(await resolveSkillFolder(join(root,'linked-dir'),options())).toBe(outside);
 });

 it('imports chosen skills, re-checks every path and reports what it skipped',async()=>{
  workshop=new SkillWorkshop({db:f.db,store:f.store,agent:{} as never});
  await workshop.start();
  const result=SkillImportResult.parse(await importSkills(workshop,f.owner,{path:root,items:['a/SKILL.md','b/c/SKILL.md','g/SKILL.md','linked-dir/SKILL.md','../outside/SKILL.md','linked-private/secret-skill/SKILL.md','big/SKILL.md','a/notes.md']},options()));
  expect(result.imported).toEqual([{path:'a/SKILL.md',name:'alpha',replaced:false},{path:'b/c/SKILL.md',name:'gamma-skill',replaced:false}]);
  const skipped=Object.fromEntries(result.skipped.map(item=>[item.path,item.reason]));
  expect(skipped['g/SKILL.md']).toContain('심볼릭 링크');
  expect(skipped['linked-dir/SKILL.md']).toContain('심볼릭 링크');
  expect(skipped['linked-private/secret-skill/SKILL.md']).toContain('심볼릭 링크');
  expect(skipped['../outside/SKILL.md']).toContain('SKILL.md 경로가 아닙니다');
  expect(skipped['a/notes.md']).toContain('SKILL.md 경로가 아닙니다');
  expect(skipped['big/SKILL.md']).toContain('너무 큽니다');
  const view=await workshop.view(f.owner);
  expect(view.items.find(item=>item.name==='alpha')).toMatchObject({source:'import',state:'approved',origin:join(root,'a','SKILL.md')});
  expect(workshop.tools(run())).toHaveLength(1);

  // Importing the same again: refused without overwrite, replaced with it; scanning shows it exists.
  expect((await scanSkills(workshop,{path:root},options())).items.find(item=>item.path==='a/SKILL.md')).toMatchObject({exists:true});
  const second=await importSkills(workshop,f.owner,{path:root,items:['a/SKILL.md']},options());
  expect(second.imported).toEqual([]);expect(second.skipped[0]!.reason).toContain('같은 이름');
  expect((await importSkills(workshop,f.owner,{path:root,items:['a/SKILL.md'],overwrite:true},options())).imported).toEqual([{path:'a/SKILL.md',name:'alpha',replaced:true}]);
  await expect(importSkills(workshop,{...f.owner,delegated:true},{path:root,items:['a/SKILL.md'],overwrite:true},options())).rejects.toMatchObject({status:403});
  await expect(importSkills(workshop,f.owner,{path:privateDir,items:['secret-skill/SKILL.md']},options())).rejects.toMatchObject({status:403});
 });
});

describe('agent tools: catalogue and switched-off tools',()=>{
 let f:IntegrationFixture,service:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60_000);
 afterEach(async()=>{await service?.close();service=undefined;await f.close();},60_000);

 it('keeps the first sentence of a description',()=>{
  expect(shortDescription('Run a bash command and return its output. Paths may be anywhere.')).toBe('Run a bash command and return its output.');
  expect(shortDescription('x'.repeat(300))).toHaveLength(240);
 });

 it('lists the real tools, refuses protected, MCP and unknown names, and leaves switched-off tools out of main and sub-agent runs',async()=>{
  const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS Agent');
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request);
   if(isChild(request))return {text:'child done'};
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'목록을 확인해 줘'}}]};
   const id=results.filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[])[0];
   if(id&&!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]};
   return {text:'done'};
  });
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const app=Fastify(),audits:string[]=[];
  const mcp={catalog:()=>({tools:[{serverId:'00000000-0000-4000-8000-000000000001',server:'github',tool:'search_issues',agentName:'mcp__github__search_issues',policy:'approval' as const,description:'Search issues. More text.',serverEnabled:true,mainOnly:false},{serverId:'00000000-0000-4000-8000-000000000001',server:'github',tool:'delete_repo',agentName:null,policy:'block' as const,description:'Delete.',serverEnabled:true,mainOnly:false}],unlisted:['notion']})};
  const settings=await installAgentTools(service,{app,auth:fakeAuth(f.owner),store:f.store,mcp,audit:async type=>{audits.push(type);}});

  const listed=await app.inject({method:'GET',url:'/api/tools'});
  expect(listed.statusCode).toBe(200);
  const catalog=AgentToolCatalog.parse(listed.json());
  const tool=(name:string)=>catalog.items.find(item=>item.name===name);
  expect(tool('exec')).toMatchObject({source:'builtin',disabled:false,protected:false,roles:['main','coding','task']});
  expect(tool('spawn_agent')).toMatchObject({roles:['main']});
  expect(tool('ask_user')).toMatchObject({protected:true});
  expect(tool('todo_write')).toMatchObject({protected:true});
  expect(tool('web_fetch')).toBeDefined();
  expect(tool('mcp__github__search_issues')).toMatchObject({source:'mcp',description:'Search issues.',disabled:false,mcp:{server:'github',policy:'approval'}});
  expect(tool('mcp__github__delete_repo')).toMatchObject({source:'mcp',disabled:true,mcp:{policy:'block'}});
  expect(catalog.unlistedMcpServers).toEqual(['notion']);
  expect((await app.inject({method:'GET',url:'/api/tools',headers:{'x-test-agent':'1'}})).statusCode).toBe(403);

  const put=(disabled:string[],headers:Record<string,string>={})=>app.inject({method:'PUT',url:'/api/tools/disabled',headers,payload:{disabled}});
  expect((await put(['ask_user'])).statusCode).toBe(422);
  expect((await put(['todo_write'])).statusCode).toBe(422);
  expect((await put(['mcp__github__search_issues'])).statusCode).toBe(422);
  expect((await put(['no_such_tool'])).statusCode).toBe(422);
  expect((await put(['Exec!'])).statusCode).toBe(422);
  expect((await put(['exec'],{'x-test-agent':'1'})).statusCode).toBe(403);
  const changed=await put(['exec','web_fetch','exec']);
  expect(changed.statusCode).toBe(200);
  expect(AgentToolCatalog.parse(changed.json())).toMatchObject({disabled:['exec','web_fetch']});
  expect(audits).toEqual(['agent_tools.disabled_changed']);
  expect([...service.disabledTools()]).toEqual(['exec','web_fetch']);
  // Stored: a new settings instance reads the same list.
  const reread=new AgentToolSettings(f.store);await reread.start();
  expect([...reread.disabled()]).toEqual(['exec','web_fetch']);
  expect(agentToolCatalog({agent:service,settings:reread}).items.find(item=>item.name==='exec')).toMatchObject({disabled:true});
  // The context report leaves them out too.
  expect(JSON.stringify(await service.context())).not.toContain('"exec"');

  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'하위 에이전트를 써 줘',idempotencyKey:'k-tools'});
  expect((await service.completion(accepted.runId,AbortSignal.timeout(60_000))).state).toBe('succeeded');
  const main=model.requests.find(request=>!isChild(request))!,child=model.requests.find(isChild)!;
  expect(child).toBeDefined();
  for(const request of [main,child]){
   expect(toolNamesOf(request)).not.toContain('exec');
   expect(toolNamesOf(request)).not.toContain('web_fetch');
   expect(toolNamesOf(request)).toEqual(expect.arrayContaining(['read_file','web_search','todo_write']));
   expect(systemPromptOf(request)).toContain('switched these tools off for now');
  }
  expect(toolNamesOf(main)).toEqual(expect.arrayContaining(['ask_user','spawn_agent']));

  // On again: the next run gets them back.
  expect((await put([])).statusCode).toBe(200);
  expect(service.disabledTools().size).toBe(0);
  await app.close();
 },120_000);
});
