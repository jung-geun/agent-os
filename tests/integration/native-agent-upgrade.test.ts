import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {UpgradeAction} from '@agent-os/contracts/upgrade';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {PluginHost} from '../../apps/control/src/plugin-host.ts';
import {installPluginAgent} from '../../apps/control/src/plugin-wiring.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults} from './native-model.ts';

// The agent develops AgentOS only through agentos_upgrade, the tool of the dev-only agent-upgrade plugin (plugins/agent-upgrade) wired in
// the way main.ts does it (installPluginAgent); what the tool does is Control's UpgradeService, tested on its own.
describe('native agent: agentos_upgrade tool',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[],hosts:PluginHost[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();for(const host of hosts.splice(0))await host.close();await f?.close();},60000);
 async function make(model:ReturnType<typeof scriptedModel>,upgrade?:(input:UpgradeAction)=>Promise<unknown>){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  // The plugin host as Control builds it: development mode only when an upgrade service is handed in.
  const host=new PluginHost({privateStore:f.store,dataRoot:join(f.config.home,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'source',edition:'macos',devEnvironment:upgrade!==undefined},
   services:{'host-bridge:agent-upgrade':{upgrade:{status:async()=>({}),detail:async()=>({}),approve:async()=>({}),reject:async()=>({}),revert:async()=>({}),attachReleases:()=>{}},agentAction:async(input:UpgradeAction)=>upgrade!(input)}}});
  hosts.push(host);await host.load();await host.start();
  installPluginAgent(service,host);
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const ask=async(service:NativeAgentService,message:string)=>{
  const session=await service.createSession({}),accepted=await service.submit(session.id,{message,idempotencyKey:randomUUID()});
  return service.completion(accepted.runId,AbortSignal.timeout(20_000));
 };

 it('offers the tool and the workflow to the main agent, validates every call and hands the result back',async()=>{
  const calls:UpgradeAction[]=[];
  // An optional tool (native-prompt.ts): the prompt names it, the older loader name enable_tools still loads it (tool_search is the
  // one offered; no tool definition lists the optional tools), and its description carries the workflow.
  const model=scriptedModel((request,call)=>call===0?{tools:[{name:'enable_tools',args:{names:['agentos_upgrade']}}]}:call===1?{tools:[{name:'agentos_upgrade',args:{action:'prepare'}}]}:call===2?{tools:[{name:'agentos_upgrade',args:{action:'propose'}}]}:{text:'끝'});
  const service=await make(model,async input=>{calls.push(input);return {path:'/work/agentos-next',files:3};});
  expect((await ask(service,'AgentOS에 기능을 추가해줘')).state).toBe('succeeded');
  expect(toolNamesOf(model.requests[0]!)).not.toContain('agentos_upgrade');
  expect(toolNamesOf(model.requests[0]!)).toContain('tool_search');
  expect(toolNamesOf(model.requests[0]!)).not.toContain('enable_tools');
  expect(JSON.stringify((model.requests[0]!.context as {tools:unknown[]}).tools)).not.toContain('agentos_upgrade');
  expect(systemPromptOf(model.requests[0]!)).toMatch(/never edit the running install[\s\S]*agentos_upgrade/);
  expect(toolNamesOf(model.requests[1]!)).toContain('agentos_upgrade');
  const described=(model.requests[1]!.context as {tools:{name:string;description:string}[]}).tools.find(tool=>tool.name==='agentos_upgrade')!.description;
  expect(described).toMatch(/prepare[\s\S]*propose[\s\S]*owner approves/);
  expect(calls).toEqual([{action:'prepare'}]);
  const results=toolResults(model.requests.at(-1)!);
  expect(results[0]!.text).toMatch(/^Loaded: agentos_upgrade/);
  expect(results[1]!.text).toContain('/work/agentos-next');
  // A propose without a summary never reaches Control.
  expect(results[2]!.text).toMatch(/summary|invalid/i);
 });

 it('does not offer it outside development mode (the plugin is blocked)',async()=>{
  const model=scriptedModel(()=>({text:'ok'}));
  expect((await ask(await make(model),'안녕')).state).toBe('succeeded');
  expect(toolNamesOf(model.requests[0]!)).not.toContain('agentos_upgrade');
  expect(systemPromptOf(model.requests[0]!)).not.toContain('agentos_upgrade');
 });
});
