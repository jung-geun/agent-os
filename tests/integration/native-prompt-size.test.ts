import {mkdir,writeFile} from 'node:fs/promises';
import {homedir,hostname} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {MemoryNote,NativeMemory} from '../../apps/control/src/native-memory.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {installAgentOSStatus} from '../../apps/control/src/agentos-status-tool.ts';
import type {AgentOSStatus} from '../../apps/control/src/agentos-status.ts';
import {installStudio} from '../../apps/control/src/studio-tools.ts';
import {StudioStore} from '../../apps/control/src/studio-store.ts';
import type {AgentOSSettingsDeps} from '../../apps/control/src/agentos-settings.ts';
import {installChatHistory} from '../../apps/control/src/chat-history.ts';
import {installSkillWorkshop,SkillWorkshop} from '../../apps/control/src/skill-workshop.ts';
import {installAgentTerminals} from '../../apps/control/src/agent-terminals-tool.ts';
import {AgentTerminals} from '../../apps/control/src/agent-terminals.ts';
import {installRemoteVm} from '../../apps/control/src/remote-vm-tool.ts';
import type {RemoteVmService} from '../../apps/control/src/remote-vm.ts';
import {installRemoteAgents} from '../../apps/control/src/remote-agents-tool.ts';
import type {RemoteAgentService} from '../../apps/control/src/remote-agents.ts';
import {installActivity} from '../../apps/control/src/activity-tool.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {installProjects} from '../../apps/control/src/project-tools.ts';
import {automationTools} from '../../apps/control/src/automation-tools.ts';
import type {AutomationService} from '../../apps/control/src/automation.ts';
import {installPluginAgent} from '../../apps/control/src/plugin-wiring.ts';
import {upgradeTool} from '../../apps/control/src/native-agent-tools.ts';
import {resolveExecIsolation} from '../../apps/control/src/native-exec-sandbox.ts';
import {upgradeGuide} from '../../apps/control/src/plugins/agent-upgrade/server.ts';
import {updateGuide,updateTool} from '../../apps/control/src/plugins/agent-update/tool.ts';
import {memoryGuide,optionalTools} from '../../apps/control/src/native-prompt.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults} from './native-model.ts';

/*
 * How big the standing part of every model request is (docs: the harness must stay light, like Pi's): the system prompt and the
 * tool definitions each role really sends, measured from the request the agent makes with everything main.ts installs (settings,
 * chat history, skills, terminals, remote VMs/agents, automations, the dev upgrade and update plugins, Agent Vault with a full
 * recall). The budgets below fail the test when the prompt grows again; raise one only on purpose.
 * PROMPT_SIZE_REPORT=<file> writes the tables as Markdown.
 */
type Tool={name:string;description:string;parameters:unknown};
const toolsOf=(request:ModelStreamRequest)=>((request.context as {tools?:Tool[]}).tools??[]);
const tokens=(chars:number)=>Math.round(chars/3.5);
const toolChars=(tools:Tool[])=>JSON.stringify(tools.map(({name,description,parameters})=>({name,description,parameters}))).length;

/** This computer's names, of which both prompts carry some, count as fixed short ones: the sizes are the same on every machine and in every checkout. */
const checkout=fileURLToPath(new URL('../../',import.meta.url));
const portable=(system:string,workspace:string)=>system.replaceAll(workspace,'/work').replace('directly on '+hostname()+' (','directly on host (').replace('(home '+homedir()+')','(home /home/owner)');

/** Pi (@earendil-works/pi-coding-agent 1.4) with its default tools read/bash/edit/write: the yardstick. */
async function piBaseline(){
 const base='../../node_modules/@earendil-works/pi-coding-agent/dist/core/';
 const prompt=await import(/* @vite-ignore */ base+'system-prompt.js') as {buildSystemPrompt:(input:Record<string,unknown>)=>string};
 const tools=await import(/* @vite-ignore */ base+'tools/index.js') as Record<string,(cwd:string)=>{name:string;description:string;parameters:unknown;promptSnippet?:string;promptGuidelines?:string[]}>;
 const defs=['createReadToolDefinition','createBashToolDefinition','createEditToolDefinition','createWriteToolDefinition'].map(name=>tools[name]!('/work'));
 const system=prompt.buildSystemPrompt({selectedTools:['read','bash','edit','write'],toolSnippets:Object.fromEntries(defs.flatMap(def=>def.promptSnippet?[[def.name,def.promptSnippet]]:[])),toolGuidelines:Object.fromEntries(defs.flatMap(def=>def.promptGuidelines?[[def.name,def.promptGuidelines]]:[])),cwd:'/work'});
 // The docs section names Pi's install paths (long pnpm paths here); counted from the checkout on.
 return {system:system.replaceAll(checkout,'/agent-os/'),tools:defs.map(def=>({name:def.name,description:def.description,parameters:def.parameters}))};
}

/** Every optional tool there is: a run asks tool_search for all of them, and what it loaded is what it offered. */
const allOptional=Object.keys(optionalTools);
const loadAll={name:'tool_search',args:{names:allOptional}};
/** The optional tools tool_search loaded in a request's last result (the ones the run offered). */
const loadedBy=(request:ModelStreamRequest)=>(/^Loaded: ([^\n]*)\. Use them/.exec(toolResults(request).at(-1)?.text??'')?.[1]??'').split(', ').filter(Boolean);
/** Runs that ask for every optional tool once, after their first (measured) request. */
const probed=new Set(['channel-member','automation','project','mention']);
const longNote=(index:number):MemoryNote=>({title:'메모 '+index+' 제목이 꽤 긴 편인 기억',content:('이전 대화에서 정한 내용입니다. '.repeat(40)).trim(),kind:index%2?'knowledge':'log',date:'2026-12-1'+index,ref:'memory:'+(6400+index)});
class Memory implements NativeMemory {
 status(){return {state:'ready' as const,detail:'Agent Vault'};}
 async search(_query:string,limit=4){return Array.from({length:limit},(_,index)=>longNote(index));}
 async remember(){return {ref:'memory:1'};}
 async record(){}
 async read(ref:string){return {ref,title:'t',content:'c',kind:'knowledge',date:null,scope:'project' as const,project:null,tags:[],truncated:false};}
}

describe('native agent prompt size',()=>{
 let f:IntegrationFixture,service:NativeAgentService;
 const captured=new Map<string,ModelStreamRequest>();
 let pi:{system:string;tools:Tool[]};
 beforeAll(async()=>{
  f=await integrationFixture();
  // The exec description names the sandbox found so far; without this it changes during the test, by what this computer has and how fast it answers.
  await resolveExecIsolation(async()=>'sandbox-exec');
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const model=scriptedModel(request=>{
   const system=systemPromptOf(request);
   const role=/coding agent/.test(system)?'coding':/task agent/.test(system)?'task':'main';
   if(role!=='main'){if(!captured.has(role))captured.set(role,request);return {text:role+' done'};}
   const user=JSON.stringify((request.context as {messages:unknown[]}).messages[0]??'');
   const key=user.includes('PROJECTRUN')?'project':user.includes('SPAWN')?'main':user.includes('AUTOMATION')?'automation':user.includes('MANAGER')?'channel-manager':user.includes('MEMBER')?'channel-member':user.includes('GUEST')?'channel-guest':user.includes('MISSED')?'missed':user.includes('MENTION')?'mention':'other';
   if(!captured.has(key))captured.set(key,request);
   if(probed.has(key)){if(!toolResults(request).length)return {tools:[loadAll]};captured.set(key+'-offered',request);return {text:'ok'};}
   // A direct call of an optional tool that is not loaded yet loads it for the next step.
   if(key==='missed'){const results=toolResults(request);if(results.length<2)return {tools:[{name:'read_pdf',args:{path:'missing.pdf'}}]};captured.set('missed-after',request);return {text:'ok'};}
   if(key!=='main')return {text:'ok'};
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',task:'fix it',cwd:workspace}},{name:'spawn_agent',args:{role:'task',task:'look it up'}}]};
   const ids=results.flatMap(result=>[.../Started \w+ agent ([0-9a-f-]{36})/.exec(result.text)?.slice(1)??[]]);
   if(results.length===2&&ids.length)return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:60000}}]};
   // Then every optional tool is loaded, and one of them is used from the next step.
   if(results.length===3)return {tools:[loadAll]};
   if(results.length===4){captured.set('main-loaded',request);return {tools:[{name:'browser',args:{action:'read',url:'https://example.com'}}]};}
   if(results.length===5)captured.set('main-used',request);
   return {text:'done'};
  });
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},memory:new Memory(),browser:async()=>({text:'page'})});
  // As main.ts wires them (the order matters: settings replace runTools/extraGuide and later installers chain on them).
  installPluginAgent(service,{toolRisks:()=>new Map([['agentos_upgrade','admin'],['agentos_update','network']]),
   toolsFor:(run:NativeRunContext)=>[...run.role==='main'?[upgradeTool(async()=>({}))]:[],updateTool({method:'source',watcher:{applies:false,status:()=>({}),checkNow:async()=>null}} as unknown as Parameters<typeof updateTool>[0],run)],
   guidesFor:(role:NativeRole)=>role==='main'?[upgradeGuide,updateGuide('source')]:[]} as unknown as Parameters<typeof installPluginAgent>[1]);
  await service.start();
  service.extraMainTools=()=>automationTools({} as AutomationService);
  installAgentOSSettings(service,{} as AgentOSSettingsDeps);
  installAgentOSStatus(service,{} as AgentOSStatus);
  installStudio(service,{store:new StudioStore(f.db),origin:'http://127.0.0.1:4310',knownSecrets:()=>[]});
  service.chatRoster=()=>({isAllowed:()=>true,isManager:userId=>userId==='mgr'});
  service.discordManager=userId=>userId==='mgr';
  installChatHistory(service,{sources:[],attachments:service.attachments,getSession:id=>service.getSession(id)});
  const workshop=new SkillWorkshop({db:f.db,store:f.store,agent:service as unknown as ConstructorParameters<typeof SkillWorkshop>[0]['agent']});
  installSkillWorkshop(service,workshop);
  installAgentTerminals(service,new AgentTerminals({root:workspace}),f.store);
  installActivity(service,{settings:async()=>({agentAccess:'off'}),cachedSettings:()=>({agentAccess:'off'}),agentSummary:async()=>''} as unknown as Parameters<typeof installActivity>[1]);
  installRemoteVm(service,{} as RemoteVmService);
  installRemoteAgents(service,{} as RemoteAgentService);
  // Projects (O1): the project tool for main conversations, a project's own block and project_report for its orchestrator.
  const projects=new ProjectService({db:f.db,agent:service,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();installProjects(service,projects);
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  pi=await piBaseline();
  const finish=async(runId:string)=>{for(let i=0;i<400;i++){const run=await service.completion(runId,AbortSignal.timeout(30000)).catch(()=>null);if(run)return;}};
  const console=await service.createSession({});
  await finish((await service.submit(console.id,{message:'SPAWN two children',idempotencyKey:'k-main'})).runId);
  for(const [word,text] of [['missed','MISSED read it'],['mention','MENTION: look it up with session_search']] as const){const session=await service.createSession({});await finish((await service.submit(session.id,{message:text,idempotencyKey:'k-'+word})).runId);}
  // A project's orchestrator run (charter left empty: it has its own room, up to 8 KB).
  const project=await projects.create({name:'Prompt size project',slug:'prompt-size',workDir:workspace},{requester:{kind:'owner'},role:'owner'});
  const handed=await projects.assign(project.slug,{message:'PROJECTRUN do the work'},{sessionId:console.id,runId:'00000000-0000-4000-8000-0000000000aa',on:{kind:'owner'}});
  await finish(handed.accepted.runId);
  const auto=await service.createSession({});
  await finish((await service.submit(auto.id,{message:'AUTOMATION run',idempotencyKey:'automation:k'},{kind:'automation',id:'a1'})).runId);
  for(const [who,userId,guest] of [['MANAGER','mgr',false],['MEMBER','u1',false],['GUEST','g1',true]] as const){
   await finish((await service.submitExternal({channel:'discord',externalRef:'chan-'+who,message:who+' says hi',idempotencyKey:'k-'+who,sender:who,origin:{kind:'guild',channelId:'c-'+who,userId,...guest?{guest:true}:{}}} as Parameters<NativeAgentService['submitExternal']>[0])).runId);
  }
  await service.whenIdle();
 },120000);
 afterAll(async()=>{await service?.close();await f?.close();},60000);

 const roles=['main','coding','task','channel-manager','channel-member','channel-guest','automation','project'] as const;
 const measure=(request:ModelStreamRequest)=>{const system=portable(systemPromptOf(request),join(f.config.home,'native-workspace')),tools=toolsOf(request);return {system:system.length,tools:tools.length,toolChars:toolChars(tools),total:system.length+toolChars(tools)};};

 it('reports the standing prompt of every role next to Pi\'s',async()=>{
  for(const role of roles)expect(captured.has(role),role).toBe(true);
  const piSize={system:pi.system.length,tools:pi.tools.length,toolChars:toolChars(pi.tools),total:pi.system.length+toolChars(pi.tools)};
  const lines=['| 역할 | 시스템 프롬프트 (자) | 도구 수 | 도구 정의 (자) | 합계 (자) | ≈토큰 |','|---|---:|---:|---:|---:|---:|'];
  for(const role of roles){const size=measure(captured.get(role)!);lines.push('| '+role+' | '+size.system+' | '+size.tools+' | '+size.toolChars+' | '+size.total+' | '+tokens(size.total)+' |');}
  {const size=measure(captured.get('main-loaded')!);lines.push('| main (선택 도구 모두 로드 후) | '+size.system+' | '+size.tools+' | '+size.toolChars+' | '+size.total+' | '+tokens(size.total)+' |');}
  lines.push('| Pi 기본 (read/bash/edit/write) | '+piSize.system+' | '+piSize.tools+' | '+piSize.toolChars+' | '+piSize.total+' | '+tokens(piSize.total)+' |');
  // Sections of the main system prompt, found by the guides it is made of.
  const main=captured.get('main')!,system=systemPromptOf(main);
  const sections:[string,string][]=[['memory guide',memoryGuide],['upgrade guide (plugin)',upgradeGuide],['update guide (plugin)',updateGuide('source')]];
  const sectionLines=['| 메인 시스템 프롬프트 섹션 | 자 |','|---|---:|'];
  let rest=system.length;
  for(const [name,text] of sections){const found=text&&system.includes(text.trim());sectionLines.push('| '+name+' | '+(found?text.trim().length:0)+' |');if(found)rest-=text.trim().length;}
  const recall=/\n\nMaybe relevant from Agent Vault[^\n]*(?:\n- [^\n]*)*/.exec(system)?.[0]??'';
  const search=/\nMore tools, tools of connected services[^\n]*/.exec(system)?.[0]??'';
  sectionLines.push('| tool_search line | '+search.length+' |');rest-=search.length;
  sectionLines.push('| memory recall | '+recall.length+' |');rest-=recall.length;
  sectionLines.push('| base + other | '+rest+' |');
  const toolLines=['| 도구 (main) | description (자) | parameters (자) |','|---|---:|---:|'];
  for(const tool of [...toolsOf(main)].sort((a,b)=>(b.description.length+JSON.stringify(b.parameters).length)-(a.description.length+JSON.stringify(a.parameters).length)))toolLines.push('| '+tool.name+' | '+tool.description.length+' | '+JSON.stringify(tool.parameters).length+' |');
  const roleTools=roles.map(role=>'- '+role+': '+toolsOf(captured.get(role)!).map(tool=>tool.name).join(', '));
  const report=['## 역할별 고정 프롬프트',...lines,'','## 메인 시스템 프롬프트 섹션',...sectionLines,'','## 메인 도구',...toolLines,'','## 역할별 도구',...roleTools,'','## 메인 시스템 프롬프트 원문','```',system,'```'].join('\n');
  if(process.env.PROMPT_SIZE_REPORT){
   await writeFile(process.env.PROMPT_SIZE_REPORT,report);
   await writeFile(process.env.PROMPT_SIZE_REPORT+'.json',JSON.stringify(Object.fromEntries(roles.map(role=>[role,{system:systemPromptOf(captured.get(role)!),tools:toolsOf(captured.get(role)!)}])),null,1));
  }
  console.log(report.split('## 메인 시스템 프롬프트 원문')[0]);
 });

 /**
  * Characters of system prompt + tool definitions per role (2026-12-15: main 66,537 before slimming → ~16,600). Raise only on purpose.
  * 2026-12-19 (tool_search: no skill list, no optional-tool catalog, no MCP definitions): lowered by what that saved — main 17,333 →
  * ~16,350, channel-manager 18,212 → ~17,300, project 19,049 → ~18,030; task (no skills before) stays.
  * 2026-12-28 (todo_write `dropped` and `waitingOn`, main runs only: +373): project 19,000 → 19,500, which it had used up.
  * 2026-12-30 (persistent TODOs, #40: todo_write takes one change at a time by ID, +647 per run; sub-agents get the same tool):
  * task 14,000 → 14,800, project 19,500 → 19,700, and the ratio to Pi below 3.23 → 3.35.
  */
 const budgets:Record<(typeof roles)[number],number>={main:18_000,coding:11_800,task:14_800,'channel-manager':19_100,'channel-member':19_400,'channel-guest':1_000,automation:18_300,project:19_700};
 it('stays within the budget of every role, at most three times Pi\'s own harness for a main run',()=>{
  for(const role of roles)expect(measure(captured.get(role)!).total,role).toBeLessThanOrEqual(budgets[role]);
  // 2026-12-19: 3.2 → 3.22 for the read_document line of enable_tools (documents: PDF, HWP, DOCX… in one optional tool).
  // 2026-12-29: 3.2 → 3.23, now that the paths of the machine and the sandbox it finds are out of the count: as strict as before in a usual checkout.
  expect(measure(captured.get('main')!).total).toBeLessThanOrEqual(3.35*(pi.system.length+toolChars(pi.tools)));
  // Memory recall: a few short lines, never the notes themselves.
  const recall=/\n\nMaybe relevant from Agent Vault[^\n]*((?:\n- [^\n]*)*)/.exec(systemPromptOf(captured.get('main')!));
  expect(recall).not.toBeNull();
  expect(recall![1]!.split('\n').filter(Boolean).length).toBeLessThanOrEqual(3);
  expect(recall![1]!.length).toBeLessThanOrEqual(750);
 });

 it('keeps every tool definition short, the optional ones included',()=>{
  const all=toolsOf(captured.get('main-loaded')!);
  expect(all.map(tool=>tool.name)).toEqual(expect.arrayContaining(['browser','remote_vm','remote_agent','terminal','agentos_settings','automation_save','agentos_upgrade','project']));
  for(const tool of all){
   expect(tool.description.length,tool.name).toBeLessThanOrEqual(1_300);
   // automation_save carries the whole automation event enum (2026-12-30: ~2,035 with the git.remote.* events, the id's UUID regex left to the validator).
   expect(JSON.stringify(tool.parameters).length,tool.name).toBeLessThanOrEqual(tool.name==='automation_save'?2_100:2_000);
   // Validator-only schema noise never reaches the model.
   expect(JSON.stringify(tool.parameters),tool.name).not.toMatch(/"\$schema"|"~standard"|"maxLength"/);
  }
  for(const tool of toolsOf(captured.get('main')!))expect(tool.description.length,tool.name).toBeLessThanOrEqual(900);
  // tool_search carries no catalog: neither optional tools nor skills are named in it.
  const search=toolsOf(captured.get('main')!).find(tool=>tool.name==='tool_search')!;
  expect(search.description.length).toBeLessThanOrEqual(400);
  for(const name of [...allOptional,'adversarial-review'])expect(search.description,name).not.toContain(name);
 });

 it('starts a run with the core tools only and loads the optional ones on request',()=>{
  const start=toolsOf(captured.get('main')!).map(tool=>tool.name);
  expect(start).toEqual(expect.arrayContaining(['exec','read_file','write_file','edit_file','list_dir','todo_write','spawn_agent','wait_agent','ask_user','memory_search','memory_remember','web_search','web_fetch','tool_search']));
  // The older loaders run but are never declared to the model.
  for(const role of roles)for(const name of ['enable_tools','mcp_tool_search'])expect(toolsOf(captured.get(role)!).map(tool=>tool.name),role+' '+name).not.toContain(name);
  // No list in the system prompt: no skill names, no optional tool summaries; one line points to tool_search.
  const system=systemPromptOf(captured.get('main')!);
  expect(system).not.toMatch(/Skills \(read one|adversarial-review|agentos-plugin-dev/);
  for(const summary of Object.values(optionalTools))expect(system).not.toContain(summary);
  expect(system).toContain('find it with tool_search');
  for(const name of ['browser','remote_vm','remote_agent','terminal','agentos_settings','automation_save','agentos_upgrade','session_search','read_pdf'])expect(start,name).not.toContain(name);
  // Loaded from the next step on, and usable: the browser call ran.
  const loaded=captured.get('main-loaded')!;
  expect(toolResults(loaded).at(-1)!.text).toMatch(/^Loaded: .*browser.*Use them from your next step\./);
  expect(toolResults(captured.get('main-used')!).at(-1)).toMatchObject({name:'browser',text:'page'});
  // A task agent starts with the browser; a chat conversation with its history.
  expect(toolsOf(captured.get('task')!).map(tool=>tool.name)).toContain('browser');
  expect(toolsOf(captured.get('channel-manager')!).map(tool=>tool.name)).toContain('chat_history');
  // What a role may not use is never offered for loading either.
  const member=loadedBy(captured.get('channel-member-offered')!);
  expect(member.length).toBeGreaterThan(0);
  for(const name of ['agentos_upgrade','remote_vm','remote_agent','automation_save','agentos_status','artifact_create','artifact_read'])expect(member,name).not.toContain(name);
  expect(toolResults(captured.get('channel-member-offered')!).at(-1)!.text).toMatch(/Not available in this run: .*agentos_upgrade/);
  expect(loadedBy(captured.get('automation-offered')!)).toContain('agentos_status');
  expect(loadedBy(captured.get('main-loaded')!)).toEqual(expect.arrayContaining(['agentos_upgrade','remote_vm','project','agentos_status']));
  // A project's orchestrator starts with project_report (not the project tool), its block and the hand-over.
  const project=captured.get('project')!;
  expect(toolsOf(project).map(tool=>tool.name)).toContain('project_report');
  expect(loadedBy(captured.get('project-offered')!)).not.toContain('project');
  expect(systemPromptOf(project)).toMatch(/task orchestrator of project "Prompt size project"/);
  // Calling an optional tool before loading it loads it: the next request has it, with a note to call it again.
  const missed=captured.get('missed-after')!;
  expect(toolResults(missed)[0]).toMatchObject({name:'read_pdf',text:'Tool read_pdf not found'});
  expect(toolsOf(missed).map(tool=>tool.name)).toContain('read_pdf');
  expect(toolResults(missed)[1]!.text).toMatch(/Not a regular file|not found/i);
  // A message that names an optional tool starts with it.
  expect(toolsOf(captured.get('mention')!).map(tool=>tool.name)).toContain('session_search');
  expect(loadedBy(captured.get('mention-offered')!)).not.toContain('session_search');
  // A guest who may only chat gets no tools and nothing about the machine or the owner's memory.
  const guest=systemPromptOf(captured.get('channel-guest')!);
  expect(guest).not.toMatch(/Agent Vault|workspace|whole machine|memory:/);
 });
});
