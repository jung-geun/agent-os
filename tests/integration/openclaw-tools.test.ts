import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Principal} from '@agent-os/contracts';
import {defaultRolePolicies} from '@agent-os/contracts/run-policy';
import type {ToolRule} from '@agent-os/contracts/tool-permissions';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {agentLimitHidden,agentLimitOf} from '../../apps/control/src/agent-definitions.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {detectExecIsolation,workspaceTools,type NativeToolContext} from '../../apps/control/src/native-agent-tools.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {isOptional} from '../../apps/control/src/native-prompt.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {taintRiskOf} from '../../apps/control/src/native-safety.ts';
import {allowTool,toolRisk,visibleTools} from '../../apps/control/src/run-policy.ts';
import {judgeCall} from '../../apps/control/src/tool-permissions.ts';
import {aliasTargets,entryCovers,openClawNewTools,openClawTools,profileIncludes} from '../../apps/control/src/native-tools-openclaw/catalog.ts';
import {hiddenReason,installToolRules,openClawToolSettingRows,ruleHides,toolRulesFor,type ToolRules} from '../../apps/control/src/native-tools-openclaw/policy.ts';
import {applyHunks,parsePatch,type PatchOp} from '../../apps/control/src/native-tools-openclaw/patch.ts';
import {mediaAvailability,messageSettingRows,openClawRunTools,themeResultLine,type OpenClawRunDeps} from '../../apps/control/src/native-tools-openclaw/run-tools.ts';
import {progressCardTodos} from '../../apps/web/src/agent-chat-model.ts';
import {themeFromEvent} from '../../apps/web/src/agent-chat-session.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,toolResults} from './native-model.ts';

/** exec (and so code_execution) runs only inside the OS sandbox on macOS; Linux host scope may run unconfined. */
const isolation=await detectExecIsolation();
const memoryStore=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};
const rules=(patch:Partial<ToolRules>={}):ToolRules=>({profile:'agentos',allow:[],deny:[],...patch});

describe('OpenClaw tool catalogue',()=>{
 it('answers the 70 OpenClaw built-in tools and the AgentOS task lookup',async()=>{
  expect(openClawTools).toHaveLength(71);
  expect(new Set(openClawTools.map(tool=>tool.name)).size).toBe(71);
  for(const tool of openClawTools){
   expect(tool.note.length,tool.name).toBeGreaterThan(3);
   if(tool.status==='skipped')expect(tool.agentos,tool.name).toEqual([]);else expect(tool.agentos.length,tool.name).toBeGreaterThan(0);
   if(tool.status==='same')expect(tool.agentos,tool.name).toContain(tool.name);
  }
  expect([...openClawNewTools].sort()).toEqual(['apply_patch','code_execution','image_generate','message','progress_card','secrets','sessions_history','sessions_list','sessions_send','tasks_list','theme','tts','view_image']);
  // Every added tool is optional (behind enable_tools once on) and classified for the run policy.
  for(const name of openClawNewTools){expect(isOptional(name),name).toBe(true);expect(toolRisk(name),name).not.toBeNull();}
  // The parity document lists each of them.
  const doc=await readFile(new URL('../../docs/openclaw-tool-parity.md',import.meta.url),'utf8');
  for(const tool of openClawTools)expect(doc,tool.name).toMatch(new RegExp('\\| `'+tool.name+'` \\|'));
 });
 it('reads OpenClaw names, aliases, groups and patterns as AgentOS tools',()=>{
  expect(entryCovers('read','read_file')).toBe(true);
  expect(entryCovers('bash','exec')).toBe(true);
  expect(entryCovers('BASH','exec')).toBe(true);
  expect(entryCovers('process','jobs')).toBe(true);
  expect(entryCovers('cron','automation_save')).toBe(true);
  expect(entryCovers('sessions_spawn','spawn_agent')).toBe(true);
  expect(aliasTargets('subagents')).toEqual(['spawn_agent','wait_agent','list_agents','cancel_agent','resume_agent']);
  expect(aliasTargets('group:runtime').sort()).toEqual(['code_execution','exec','jobs','secrets']);
  expect(aliasTargets('group:fs').sort()).toEqual(['apply_patch','edit_file','list_dir','read_file','write_file']);
  expect(entryCovers('group:media','read_pdf')).toBe(true);
  expect(entryCovers('group:memory','memory_remember')).toBe(true);
  expect(entryCovers('group:plugins','mcp__srv__x')).toBe(true);
  expect(entryCovers('bundle-mcp','mcp__srv__x')).toBe(true);
  expect(entryCovers('bundle-mcp','exec')).toBe(false);
  expect(entryCovers('web_*','web_fetch')).toBe(true);
  expect(entryCovers('group:web','exec')).toBe(false);
 });
 it('maps the profiles: agentos is today\'s set, minimal keeps the run going, coding and messaging follow OpenClaw',()=>{
  for(const name of ['exec','browser','web_search','agentos_settings','remote_vm'])expect(profileIncludes('agentos',name),name).toBe(true);
  for(const name of openClawNewTools)expect(profileIncludes('agentos',name),name).toBe(false);
  for(const name of [...openClawNewTools,'browser','exec'])expect(profileIncludes('full',name),name).toBe(true);
  expect(profileIncludes('minimal','exec')).toBe(false);
  for(const name of ['agentos_status','agentos_settings','todo_write','enable_tools','jobs'])expect(profileIncludes('minimal',name),name).toBe(true);
  for(const name of ['exec','read_file','apply_patch','web_fetch','spawn_agent','memory_search','automation_save','view_image','image_generate','theme','progress_card','mcp__srv__x'])expect(profileIncludes('coding',name),name).toBe(true);
  for(const name of ['browser','message','terminal'])expect(profileIncludes('coding',name),name).toBe(false);
  for(const name of ['message','sessions_send','sessions_list','spawn_agent','ask_user','theme'])expect(profileIncludes('messaging',name),name).toBe(true);
  for(const name of ['exec','read_file','write_file'])expect(profileIncludes('messaging',name),name).toBe(false);
 });
 it('combines profile, allow and deny into one rule; deny wins, write carries apply_patch, ask_user and todo_write stay',()=>{
  expect(ruleHides(rules(),'apply_patch')).toBe(true);
  expect(ruleHides(rules(),'exec')).toBe(false);
  expect(ruleHides(rules({allow:['apply_patch']}),'apply_patch')).toBe(false);
  expect(ruleHides(rules({allow:['write'],profile:'minimal'}),'apply_patch')).toBe(false);
  expect(ruleHides(rules({allow:['group:media']}),'view_image')).toBe(false);
  expect(ruleHides(rules({allow:['apply_patch'],deny:['group:fs']}),'apply_patch')).toBe(true);
  expect(ruleHides(rules({deny:['bash']}),'exec')).toBe(true);
  expect(ruleHides(rules({deny:['*']}),'ask_user')).toBe(false);
  expect(ruleHides(rules({deny:['*']}),'todo_write')).toBe(false);
  expect(ruleHides(rules({profile:'minimal'}),'exec')).toBe(true);
  expect(ruleHides(rules({profile:'full'}),'tts',new Set(['tts']))).toBe(true);
  expect(hiddenReason(rules(),'apply_patch')).toMatch(/기본 꺼짐/);
  // The owner's own run in "메인" gets the conversation tools with the default profile; a deny or another profile still decides there.
  expect(hiddenReason(rules(),'sessions_send')).toMatch(/메인 대화에서만/);
  for(const name of openClawNewTools){
   const mains=['sessions_list','sessions_history','sessions_send','tasks_list'].includes(name);
   expect(ruleHides(rules(),name),name).toBe(true);
   expect(ruleHides(rules(),name,new Set(),true),name).toBe(!mains);
   for(const patch of [{deny:[name]},{deny:['*']},{profile:'minimal'}] as Partial<ToolRules>[])expect(ruleHides(rules(patch),name,new Set(),true),name).toBe(true);
  }
  expect(hiddenReason(rules({profile:'coding'}),'browser')).toMatch(/coding/);
  expect(hiddenReason(rules({deny:['group:web']}),'web_fetch')).toMatch(/group:web/);
 });
 it('settings rows validate entries and ask for confirm when tools become available',async()=>{
  const store=memoryStore(),[profile,allow,deny]=openClawToolSettingRows(store);
  expect(profile!.key).toBe('agent.toolProfile');
  expect(await profile!.read()).toBe('agentos');
  expect(()=>profile!.parse('everything')).toThrow(/agentos/);
  expect(()=>allow!.parse(['group:nope'])).toThrow(/알 수 없는/);
  expect(allow!.parse('apply_patch, group:media')).toEqual(['apply_patch','group:media']);
  expect(allow!.risk!(['apply_patch'],{} as never,[])).toMatch(/apply_patch/);
  expect(deny!.risk!(['exec'],{} as never,[])).toBeNull();
  await allow!.write(['apply_patch']);
  expect(toolRulesFor(store).hides('apply_patch')).toBe(false);
  expect(JSON.parse(store.files.get('agent-tool-profile.json')!)).toEqual({profile:'agentos',allow:['apply_patch'],deny:[]});
  // Message settings: report-route places, never the DM.
  const [targets,confirm]=messageSettingRows(store);
  expect(()=>targets!.parse(['dm'])).toThrow();
  expect(targets!.parse(['telegram:-1001','slack:C0FAKE01'])).toEqual(['telegram:-1001','slack:C0FAKE01']);
  expect(await confirm!.read()).toBe(true);
 });
 it('lets sub-agent definitions name tools the OpenClaw way',()=>{
  const limit=agentLimitOf({name:'oc',tools:['read','ls','process','sessions_spawn','group:web'],disallowedTools:[]});
  expect(limit.allow).toEqual(expect.arrayContaining(['read_file','list_dir','jobs','spawn_agent','web_search','web_fetch']));
  expect(agentLimitHidden(limit,['exec','read_file','spawn_agent','browser'])).toEqual(new Set(['exec','browser']));
  const runtime=agentLimitOf({name:'rt',tools:['group:runtime'],disallowedTools:['cron']});
  expect(runtime.allow).toContain('exec');
  expect(runtime.bash).toBeNull();
  expect(runtime.deny).toEqual(expect.arrayContaining(['automation_list','automation_save']));
 });
});

describe('apply_patch, view_image, code_execution',()=>{
 let base:string,root:string,protectedDir:string;
 const audits:string[]=[];
 beforeEach(async()=>{base=await realpath(await mkdtemp(join(tmpdir(),'oc-tools-')));root=join(base,'workspace');protectedDir=join(base,'private');await mkdir(root);await mkdir(protectedDir);audits.length=0;});
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});
 const context=(scope:NativeToolContext['scope']='host'):NativeToolContext=>({scope,root,protectedRoots:[protectedDir],execIsolation:isolation,audit:async type=>{audits.push(type);}});
 const tool=(name:string,scope?:NativeToolContext['scope'])=>workspaceTools(context(scope)).find(item=>item.name===name) as AgentTool;
 const textOf=(result:{content:{type:string;text?:string}[]})=>result.content.map(block=>block.type==='text'?block.text:'[image]').join('');

 it('parses both formats and names the hunk that does not fit',()=>{
  const codex=parsePatch('*** Begin Patch\n*** Add File: a.txt\n+one\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-x\n+y\n*** Delete File: d.txt\n*** End Patch');
  expect(codex.map(op=>op.kind)).toEqual(['add','update','delete']);
  expect(codex[1]).toMatchObject({path:'b.txt',moveTo:'c.txt'});
  const unified=parsePatch('--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n');
  expect(unified[0]).toMatchObject({kind:'update',path:'src/x.ts'});
  expect(applyHunks('x',"a\nb\nc\n",(unified[0] as Extract<PatchOp,{kind:'update'}>).hunks)).toBe('a\nB\nc\n');
  expect(()=>applyHunks('x','q\n',(unified[0] as Extract<PatchOp,{kind:'update'}>).hunks)).toThrow(/x: hunk 1 of 1 .*not found/);
  expect(()=>parsePatch('*** Begin Patch\n*** Update File: a\n@@\n-x\n')).toThrow(/End Patch/);
  expect(()=>parsePatch('just text')).toThrow(/No file in the patch/);
 });
 it('applies a multi-file patch in the work folder and changes nothing when one hunk fails',async()=>{
  await writeFile(join(root,'app.ts'),'const a=1;\nconst b=2;\nexport {a,b};\n');
  await writeFile(join(root,'old.txt'),'bye\n');
  const patch='*** Begin Patch\n*** Update File: app.ts\n@@\n const a=1;\n-const b=2;\n+const b=3;\n*** Add File: notes/new.md\n+# hi\n*** Delete File: old.txt\n*** End Patch';
  const result=await tool('apply_patch').execute('c1',{input:patch});
  expect(textOf(result)).toMatch(/M app\.ts \(1 hunk\)[\s\S]*A notes\/new\.md[\s\S]*D old\.txt/);
  expect(await readFile(join(root,'app.ts'),'utf8')).toBe('const a=1;\nconst b=3;\nexport {a,b};\n');
  expect(await readFile(join(root,'notes','new.md'),'utf8')).toBe('# hi\n');
  await expect(readFile(join(root,'old.txt'))).rejects.toThrow();
  expect(audits).toContain('native_agent.apply_patch');
  // The second file's hunk does not fit: the first file stays as it was.
  const bad='*** Begin Patch\n*** Update File: app.ts\n@@\n-const a=1;\n+const a=9;\n*** Update File: notes/new.md\n@@\n-# missing\n+# x\n*** End Patch';
  await expect(tool('apply_patch').execute('c2',{input:bad})).rejects.toThrow(/notes\/new\.md: hunk 1 of 1[\s\S]*Nothing was changed/);
  expect(await readFile(join(root,'app.ts'),'utf8')).toContain('const a=1;');
 });
 it('refuses files outside the work folder and protected AgentOS state',async()=>{
  await writeFile(join(base,'outside.txt'),'x\n');
  await expect(tool('apply_patch').execute('c3',{input:'*** Begin Patch\n*** Update File: ../outside.txt\n@@\n-x\n+y\n*** End Patch'})).rejects.toThrow(/inside the work folder/);
  await expect(tool('apply_patch').execute('c4',{input:'*** Begin Patch\n*** Add File: '+join(protectedDir,'k')+'\n+x\n*** End Patch'})).rejects.toThrow(/protected AgentOS state/);
  await expect(tool('apply_patch','workspace').execute('c5',{input:'*** Begin Patch\n*** Add File: '+join(base,'w.txt')+'\n+x\n*** End Patch'})).rejects.toThrow(/outside the agent workspace/);
  expect(await readFile(join(base,'outside.txt'),'utf8')).toBe('x\n');
 });
 it('shows a local image and refuses other files',async()=>{
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
  await writeFile(join(root,'dot.png'),png);await writeFile(join(root,'fake.png'),'not an image');
  const result=await tool('view_image').execute('i1',{path:'dot.png'});
  expect(result.content.map(block=>block.type)).toEqual(['text','image']);
  expect(result.content[1]).toMatchObject({type:'image',mimeType:'image/png',data:png.toString('base64')});
  await expect(tool('view_image').execute('i2',{path:'fake.png'})).rejects.toThrow(/Not a PNG/);
  await expect(tool('view_image').execute('i3',{path:join(protectedDir,'x.png')})).rejects.toThrow(/protected/);
 });
 it.skipIf(process.platform==='darwin'&&isolation==='none')('runs a snippet in a temporary folder that is gone afterwards, with a time limit',async()=>{
  const result=await tool('code_execution').execute('x1',{language:'python',code:'import os\nprint(sum(range(10)), os.getcwd().endswith(os.path.basename(os.getcwd())))'});
  expect(textOf(result)).toMatch(/45 True/);
  expect(result.details).toMatchObject({language:'python',exitCode:0});
  const node=await tool('code_execution').execute('x2',{language:'node',code:'console.log(6*7)'});
  expect(textOf(node)).toMatch(/42/);
  const slow=await tool('code_execution').execute('x3',{language:'bash',code:'sleep 5',timeoutMs:1000});
  expect(textOf(slow)).toMatch(/timed out/);
  const left=await import('node:fs/promises').then(fs=>fs.readdir(join(root,'.tmp','code-execution')).catch(()=>[]));
  expect(left).toEqual([]);
 },30_000);
});

describe('run policy of the added tools',()=>{
 const p=defaultRolePolicies;
 it('lets owners and managers use the owner-data tools, automations the paid ones, members only what their role allows',()=>{
  for(const name of ['sessions_list','sessions_history','sessions_send','theme','secrets','message']){
   expect(allowTool(p.owner,'owner',name).allow,name).toBe(true);
   expect(allowTool(p.manager,'manager',name).allow,name).toBe(true);
   expect(allowTool(p.member,'member',name).allow,name).toBe(false);
   expect(allowTool(p.system,'system',name).allow,name).toBe(false);
  }
  expect(allowTool(p.system,'system','image_generate').allow).toBe(true);
  expect(allowTool(p.member,'member','tts').allow).toBe(false);
  expect(allowTool(p.member,'member','apply_patch').allow).toBe(true);
  expect(allowTool(p.member,'member','code_execution',{execIsolated:false}).allow).toBe(false);
  expect(visibleTools(p.guest,'guest',[...openClawNewTools],{guestChatOnly:false}).sort()).toEqual(['progress_card','view_image']);
  expect(visibleTools(p.guest,'guest',[...openClawNewTools],{})).toEqual([]);
 });
 it('asks after untrusted input like the tools they resemble, and exec deny rules reach code_execution',()=>{
  const ctx={root:'/w',readSecret:false};
  expect(taintRiskOf('apply_patch',{input:'*** Update File: a.ts'},ctx).risk).toBe('write');
  expect(taintRiskOf('code_execution',{language:'bash',code:'ls'},ctx).risk).toBe('exec');
  expect(taintRiskOf('message',{target:'slack:C1',text:'hi'},ctx).risk).toBe('network');
  expect(taintRiskOf('sessions_send',{message:'hi'},ctx).risk).toBe('admin');
  expect(taintRiskOf('view_image',{path:'a.png'},ctx).risk).toBe('none');
  const rule:ToolRule={id:'tr-0001',tool:'exec',pattern:'rm -rf',effect:'deny',scope:'global',scopeId:null,createdAt:new Date().toISOString(),createdBy:'test',lastUsedAt:null,uses:0};
  expect(judgeCall([rule],{tool:'code_execution',args:{language:'bash',code:'cd /tmp\nrm -rf build'},root:'/w'},{readOnly:false,exfil:false}).effect).toBe('deny');
  expect(judgeCall([rule],{tool:'code_execution',args:{language:'python',code:'print(1)'},root:'/w'},{readOnly:false,exfil:false}).effect).not.toBe('deny');
 });
 it('classifies the new routes as owner-only',()=>{
  const find=(method:string,path:string)=>agentRoutePolicy(method,path);
  expect(find('GET','/api/tools/profile')).toBe('deny');
  expect(find('PUT','/api/tools/profile')).toBe('deny');
 });
});

describe('message, sessions_*, progress_card, theme, secrets, tts, image_generate',()=>{
 const asked:{question:string;kind:string}[]=[];
 const runOf=(role:'owner'|'manager'|'member',answer:string|null='보내기'):NativeRunContext=>({runId:'00000000-0000-4000-8000-0000000000r1'.replace('r1','a1'),sessionId:'11111111-1111-4111-8111-111111111111',role:'main',mainSessionId:'11111111-1111-4111-8111-111111111111',
  authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{},runRole:()=>role,ask:async question=>{asked.push(question as {question:string;kind:string});return answer;}});
 const sessions=[
  {id:'11111111-1111-4111-8111-111111111111',title:'이 대화',channel:'console',parentSessionId:null},
  {id:'22222222-2222-4222-8222-222222222222',title:'빌드 정리',channel:'console',parentSessionId:null,preview:'빌드가 끝났습니다'},
  {id:'33333333-3333-4333-8333-333333333333',title:'디스코드 채널',channel:'discord',parentSessionId:null},
 ];
 let sent:{route:string;text:string}[]=[],submitted:{id:string;message:string}[]=[];
 let root:string;
 const deps=(store=memoryStore(),extra:Partial<OpenClawRunDeps>={}):OpenClawRunDeps=>({store,rules:toolRulesFor(store),workspaceRoot:root,
  reports:{send:async(route,text)=>{sent.push({route,text});}},
  sessions:{list:async()=>sessions,get:async id=>{const found=sessions.find(item=>item.id===id);if(!found)throw new Error('none');return found;},
   turns:async()=>[{prompt:'빌드 해 줘',answer:'끝났습니다',state:'succeeded',at:'2026-12-19T00:00:00Z'}],
   submit:async(id,input)=>{submitted.push({id,message:input.message});return {runId:'44444444-4444-4444-8444-444444444444'};},
   create:async()=>({id:'55555555-5555-4555-8555-555555555555'}),
   completion:async()=>({state:'succeeded',finalText:'다른 대화의 답',errorMessage:null})},
  placeholder:async(_session,value)=>value==='fake value for the test'?'⟪secret:secret:7⟫':null,
  ...extra});
 const toolOf=(list:AgentTool[],name:string)=>list.find(item=>item.name===name)!;
 const textOf=(result:{content:{type:string;text?:string}[]})=>result.content.map(block=>block.text??'').join('');
 beforeEach(async()=>{asked.length=0;sent=[];submitted=[];root=await realpath(await mkdtemp(join(tmpdir(),'oc-run-')));});
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});

 it('sends a message only to an allowed place, after the card',async()=>{
  const store=memoryStore();
  const tools=openClawRunTools(deps(store),runOf('owner'));
  expect(textOf(await toolOf(tools,'message').execute('m0',{action:'targets'}))).toMatch(/No target is allowed/);
  await messageSettingRows(store)[0]!.write(['slack:C0FAKE01']);
  await expect(toolOf(tools,'message').execute('m1',{target:'slack:C0OTHER1',text:'hi'})).rejects.toThrow(/허용한 곳/);
  expect(textOf(await toolOf(tools,'message').execute('m2',{text:'배포 끝'}))).toBe('Sent to slack:C0FAKE01.');
  expect(sent).toEqual([{route:'slack:C0FAKE01',text:'배포 끝'}]);
  expect(asked[0]).toMatchObject({kind:'single'});
  const refused=openClawRunTools(deps(store),runOf('owner','취소'));
  expect(textOf(await toolOf(refused,'message').execute('m3',{text:'또'}))).toMatch(/did not approve/);
  expect(sent).toHaveLength(1);
  await expect(toolOf(openClawRunTools(deps(store),runOf('member')),'message').execute('m4',{text:'x'})).rejects.toThrow(/소유자·관리자/);
  // Sub-agents get none of these tools.
  expect(openClawRunTools(deps(store),{...runOf('owner'),role:'task'})).toEqual([]);
 });
 it('sends an inert session reply without submitting or exposing the destination to managers',async()=>{
  const {contentDestinations}=await import('../../apps/control/src/content-destinations.ts');
  const store=memoryStore(),setup=deps(store),append=vi.fn(async()=>{});
  const destinations=contentDestinations({sessions:{list:setup.sessions!.list,get:setup.sessions!.get,append},connectorTargets:async()=>[],checkConnector:vi.fn(),sendConnector:vi.fn()});
  const target='session:'+sessions[1]!.id,input={action:'reply',target,text:'content only'};
  await toolOf(openClawRunTools({...setup,destinations},runOf('owner')),'message').execute('inert',input);
  expect(append).toHaveBeenCalledWith(sessions[1]!.id,expect.stringContaining('inert'),input.text);
  expect(submitted).toEqual([]);
  await expect(toolOf(openClawRunTools({...setup,destinations},runOf('manager')),'message').execute('inert',input)).rejects.toThrow();
  await messageSettingRows(store)[1]!.write(false);
  const tainted={...runOf('owner','취소'),transferBlocked:()=>true};
  expect(textOf(await toolOf(openClawRunTools({...setup,destinations},tainted),'message').execute('tainted',input))).toMatch(/did not approve/);
  expect(append).toHaveBeenCalledTimes(1);
 });
 it('rechecks an explicit connector reply grant after approval',async()=>{
  const store=memoryStore(),[grants]=messageSettingRows(store);
  await grants!.write(['slack:C0FAKE01']);
  const approving={...runOf('owner'),ask:async()=>{await grants!.write([]);return '보내기';}};
  await expect(toolOf(openClawRunTools(deps(store),approving),'message').execute('reply',{action:'reply',target:'slack:C0FAKE01',text:'fixture'})).rejects.toThrow(/permission changed/);
  expect(sent).toEqual([]);
 });
 it('lists and reads only the owner\'s console conversations and sends to them',async()=>{
  const tools=openClawRunTools(deps(),runOf('owner'));
  const listed=textOf(await toolOf(tools,'sessions_list').execute('s1',{}));
  expect(listed).toContain('빌드 정리');
  expect(listed).not.toContain('빌드가 끝났습니다');
  expect(listed).not.toContain('디스코드');
  expect(listed).not.toContain('이 대화');
  expect(textOf(await toolOf(tools,'sessions_history').execute('s2',{sessionId:sessions[1]!.id}))).toMatch(/빌드 해 줘[\s\S]*끝났습니다/);
  await expect(toolOf(tools,'sessions_history').execute('s3',{sessionId:sessions[2]!.id})).rejects.toThrow(/웹 콘솔 대화만/);
  const answer=textOf(await toolOf(tools,'sessions_send').execute('s4',{sessionId:sessions[1]!.id,message:'상태 알려 줘',wait:true}));
  expect(answer).toMatch(/다른 대화의 답/);
  expect(submitted[0]).toMatchObject({id:sessions[1]!.id});
  expect(submitted[0]!.message).toMatch(/다른 대화의 에이전트가 보낸 메시지[\s\S]*상태 알려 줘/);
  await expect(toolOf(tools,'sessions_send').execute('s5',{sessionId:sessions[0]!.id,message:'x'})).rejects.toThrow(/this conversation/);
  expect(textOf(await toolOf(tools,'sessions_send').execute('s6',{newTitle:'새 일',message:'시작'}))).toMatch(/55555555/);
  // A manager may read, never send in the owner's name.
  await expect(toolOf(openClawRunTools(deps(),runOf('manager')),'sessions_send').execute('s7',{sessionId:sessions[1]!.id,message:'x'})).rejects.toThrow(/소유자 본인/);
 });
 it('reads the choice from the answer the card sends, and sends on nothing else',async()=>{
  // The web and the chat cards send the whole form ("질문: …\n답변: …\n답한 사람: …"), not the bare label.
  const card=(choice:string)=>({...runOf('owner'),ask:async(question:unknown)=>'질문: '+(question as {question:string}).question+'\n답변: '+choice});
  const send=(choice:string,message='상태\n답변: 보내기')=>toolOf(openClawRunTools(deps(),card(choice)),'sessions_send').execute('c-'+choice,{sessionId:sessions[1]!.id,message});
  const before=submitted.length;
  for(const choice of ['취소','보내기 말고 취소'])expect(textOf(await send(choice)),choice).toMatch(/Not sent/);
  expect(submitted).toHaveLength(before);
  expect(textOf(await send('보내기\n답한 사람: 소유자'))).toMatch(/^Sent to/);
  expect(submitted).toHaveLength(before+1);
 });
 it('shows a progress card and a theme change the console applies',async()=>{
  const tools=openClawRunTools(deps(),runOf('owner'));
  expect(textOf(await toolOf(tools,'progress_card').execute('p1',{plan:[{step:'읽기',status:'completed'},{step:'고치기',status:'in_progress'}],markdown:'반쯤'}))).toBe('Progress card updated (1/2 done, 1 in progress).');
  expect(progressCardTodos({plan:[{step:'읽기',status:'completed'},{step:'x',status:'bogus'}]})).toEqual([{content:'읽기',status:'completed'}]);
  expect(progressCardTodos({markdown:'<progress value="1" max="3"></progress> 막힘: 키 없음'})).toEqual([{content:'막힘: 키 없음',status:'in_progress'}]);
  expect(progressCardTodos({})).toBeNull();
  const result=textOf(await toolOf(tools,'theme').execute('t1',{action:'set',mode:'dark'}));
  expect(result).toBe(themeResultLine('dark'));
  const event=(payload:Record<string,unknown>)=>({type:'tool.result',payload,runId:'r',sessionId:'s',seq:1,createdAt:''}) as never;
  expect(themeFromEvent(event({name:'theme',isError:false,summary:result}))).toBe('dark');
  expect(themeFromEvent(event({name:'theme',isError:true,summary:result}))).toBeNull();
  expect(themeFromEvent(event({name:'exec',summary:result}))).toBeNull();
 });
 it('hands over a secret by reference as a placeholder and never takes a pasted value',async()=>{
  process.env.OC_FAKE_SECRET_FOR_TEST='fake value for the test';
  try{
   const store=memoryStore();
   const given=textOf(await toolOf(openClawRunTools(deps(store),runOf('owner','env:OC_FAKE_SECRET_FOR_TEST')),'secrets').execute('k1',{action:'request',name:'FAKE_KEY',reason:'테스트'}));
   expect(given).toMatch(/FAKE_KEY → ⟪secret:secret:7⟫/);
   expect(given).not.toContain('fake value for the test');
   expect(asked.at(-1)).toMatchObject({kind:'text'});
   expect(textOf(await toolOf(openClawRunTools(deps(store),runOf('owner')),'secrets').execute('k2',{action:'list'}))).toMatch(/FAKE_KEY → ⟪secret:secret:7⟫ \(env/);
   expect(textOf(await toolOf(openClawRunTools(deps(store),runOf('owner','fake-pasted-value-999')),'secrets').execute('k3',{action:'request',name:'OTHER'}))).toMatch(/not a reference/);
   expect([...store.files.values()].join('')).not.toContain('fake value for the test');
  }finally{delete process.env.OC_FAKE_SECRET_FOR_TEST;}
 });
 it('makes speech and images only with a backend, and says which is missing',async()=>{
  const store=memoryStore();
  const voice={ttsBackend:async()=>'macos',speak:async()=>({state:'ready'}),audioFile:async()=>({data:Buffer.from('fake-audio'),mimeType:'audio/mp4',name:'x.m4a'})};
  let request:{url:string;body:string}|undefined;
  const fetcher=(async(url:string,init:RequestInit)=>{request={url,body:String(init.body)};return new Response(JSON.stringify({data:[{b64_json:Buffer.from('fake-png').toString('base64')}]}),{status:200});}) as unknown as typeof fetch;
  const all=deps(store,{voice,openaiKey:async()=>'fake-key',fetch:fetcher,openaiBase:'https://openai.invalid'});
  const tools=openClawRunTools(all,runOf('owner'));
  const spoken=textOf(await toolOf(tools,'tts').execute('v1',{text:'안녕하세요',name:'hello'}));
  expect(spoken).toContain(join(root,'generated','hello.m4a'));
  expect(await readFile(join(root,'generated','hello.m4a'),'utf8')).toBe('fake-audio');
  const image=textOf(await toolOf(tools,'image_generate').execute('g1',{prompt:'고양이'}));
  expect(image).toMatch(/Saved image to .*generated.*\.png/);
  expect(request).toMatchObject({url:'https://openai.invalid/v1/images/generations'});
  expect(JSON.parse(request!.body)).toMatchObject({model:'gpt-image-1',prompt:'고양이'});
  await expect(toolOf(openClawRunTools(all,runOf('member')),'image_generate').execute('g2',{prompt:'x'})).rejects.toThrow(/비용/);
  // Availability: a missing backend hides the tool with a reason.
  const bare=deps(memoryStore(),{voice:{...voice,ttsBackend:async()=>null},openaiKey:async()=>undefined});
  await mediaAvailability(bare)();
  expect(bare.rules.unavailable.get('tts')).toMatch(/음성 백엔드 없음/);
  expect(bare.rules.unavailable.get('image_generate')).toMatch(/OpenAI/);
  const ready=deps(memoryStore(),{voice,openaiKey:async()=>'fake-key'});
  await mediaAvailability(ready)();
  expect(ready.rules.unavailable.size).toBe(0);
 });
});

describe('a native run under the tool rules',()=>{
 let f:IntegrationFixture,service:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60_000);
 afterEach(async()=>{await service?.close();service=undefined;await f.close();},60_000);
 const fakeAuth=(owner:Principal)=>{const pick=async(headers:Headers)=>headers.get('x-test-agent')?{...owner,delegated:true}:owner;return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;};
 /** The tools tool_search loaded in the run's first step (what the run offered for loading). */
 const loadedIn=(request:Parameters<typeof toolNamesOf>[0])=>(/^Loaded: ([^\n]*)\. Use them/.exec(toolResults(request).find(result=>result.name==='tool_search')?.text??'')?.[1]??'').split(', ').filter(Boolean);

 it('keeps the added tools out by default, applies profile, allow and deny, and loads allowed ones with tool_search',async()=>{
  const model=scriptedModel(request=>{
   const results=toolResults(request);
   // Every run asks tool_search for the added tools first: what it may load is what the rules left (the older enable_tools still works too).
   if(!results.length)return {tools:[{name:'tool_search',args:{names:[...openClawNewTools]}}]};
   return {text:'done'};
  });
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  // Without the rules installed (older wiring, tests): the added tools are hidden all the same.
  const ask=async(text:string)=>{const session=await service!.createSession({});const accepted=await service!.submit(session.id,{message:text,idempotencyKey:'k-'+text});expect((await service!.completion(accepted.runId,AbortSignal.timeout(60_000))).state).toBe('succeeded');};
  await ask('first');
  const first=model.requests.at(-1)!;
  for(const name of openClawNewTools){expect(toolNamesOf(first),name).not.toContain(name);expect(loadedIn(first),name).not.toContain(name);}
  expect(toolResults(first).at(-1)!.text).toMatch(/Not available in this run: .*apply_patch/);
  expect(toolNamesOf(first)).toEqual(expect.arrayContaining(['exec','read_file','web_search']));

  const app=Fastify();
  const state=await installToolRules(service,{app,auth:fakeAuth(f.owner),store:f.store});
  expect((await app.inject({method:'GET',url:'/api/tools/profile',headers:{'x-test-agent':'1'}})).statusCode).toBe(403);
  const view=await app.inject({method:'GET',url:'/api/tools/profile'});
  expect(view.statusCode).toBe(200);
  expect(view.json().tools.find((item:{name:string})=>item.name==='apply_patch')).toMatchObject({hidden:expect.stringMatching(/기본 꺼짐/)});
  expect(view.json().tools.find((item:{name:string})=>item.name==='read_file')).toMatchObject({hidden:null,openclaw:['read']});
  expect((await app.inject({method:'PUT',url:'/api/tools/profile',payload:{allow:['group:nope']}})).statusCode).toBe(422);
  const put=await app.inject({method:'PUT',url:'/api/tools/profile',payload:{profile:'minimal',allow:['apply_patch','read'],deny:['group:web']}});
  expect(put.statusCode).toBe(200);
  expect(state.rules).toEqual({profile:'minimal',allow:['apply_patch','read'],deny:['group:web']});

  model.requests.length=0;
  await ask('second');
  const second=model.requests[0]!,after=model.requests.at(-1)!;
  expect(toolNamesOf(second)).not.toContain('exec');
  expect(toolNamesOf(second)).not.toContain('web_search');
  expect(toolNamesOf(second)).toEqual(expect.arrayContaining(['read_file','todo_write','ask_user','tool_search']));
  expect(loadedIn(after)).toEqual(['apply_patch']);
  // Loaded on request: the next model request carries it.
  expect(toolNamesOf(after)).toContain('apply_patch');
  // Not mentioned as switched off (only the 도구·스킬 app's switch is).
  expect(JSON.stringify(second.context)).not.toContain('switched these tools off');
  // The catalogue still lists everything, so the app can switch the hidden ones on.
  expect(service.toolCatalog().map(tool=>tool.name)).toEqual(expect.arrayContaining(['apply_patch','view_image','code_execution','exec']));
  await state.update({profile:'agentos',allow:[],deny:[]});
  await app.close();
 },120_000);
});
