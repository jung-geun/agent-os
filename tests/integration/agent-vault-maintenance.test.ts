import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {AgentVaultMaintenance,macosMajor,type MaintenanceVault} from '../../apps/control/src/agent-vault-maintenance.ts';
import {AgentVaultService,embeddingOf} from '../../apps/control/src/agent-vault-service.ts';
import {agentVaultUpdateSettingRows} from '../../apps/control/src/agent-vault-updater.ts';

/*
 * The owner's Agent Vault 1.4/1.5 upkeep (agent-vault-maintenance.ts) over a stand-in for the MCP client and the CLI: re-embedding
 * every scope in the background with progress, the wiki lint as the checks show it, the embedding state in the status, the Neural Engine
 * advice and the agentVault.autoUpdate setting row. The real bundle side is covered by agent-vault-updater.test.ts.
 */
const owner={kind:'owner',id:'owner',permissions:['*'],prefixes:[]} as never;
const delegated={kind:'owner',id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
type Row=Record<string,unknown>;
const stats={embedding:{provider:'auto',available:true,model:'embeddinggemma:300m',endpoint:'http://127.0.0.1:11434',coverage:{embedded:3,total:10}},memories:{byScope:[]},reviews:{pending:0,ready:0}};

function fakeVault(version='1.5.0',answers:Record<string,Row>={}):MaintenanceVault&{calls:[string,Row][]}{
 const calls:[string,Row][]=[];
 return {calls,bundle:'/bundle',vaultPath:'/vault',version,
  tool:async(name,args={})=>{calls.push([name,args]);if(name in answers)return answers[name]!;
   if(name==='project_list')return {projects:[{id:'agentos-agent'},{id:'demo'}]};
   if(name==='stats')return stats;
   if(name==='diagnose')return {checks:[{name:'vectors',status:'info',detail:'12 stored vectors across 2 model(s).',fix:'Run vault-cli memory vectors --prune.'}]};
   return {};}};
}

let dir='',store:PrivateStore;
beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'aos-avm-'));store=new PrivateStore(join(dir,'private'));await store.initialize();});
afterEach(async()=>{await rm(dir,{recursive:true,force:true});});

describe('re-embedding',()=>{
 it('embeds global memory and every project in the background, following "remaining" until done',async()=>{
  const calls:string[][]=[];
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const answers=new Map<string,Row[]>([['global',[{model:'m',embedded:2,remaining:0}]],['agentos-agent',[{model:'m',embedded:5000,remaining:3},{model:'m',embedded:3,remaining:0}]],['demo',[{model:'m',embedded:0,remaining:0}]]]);
  const maintenance=new AgentVaultMaintenance({vault:fakeVault(),homePath:'/home',store,cli:async args=>{
   calls.push(args);await gate;
   const scope=args.includes('--scope')?'global':args[args.indexOf('--project')+1]!;
   return JSON.stringify(answers.get(scope)!.shift());
  }});
  const started=await maintenance.embedStart(owner);
  expect(started).toMatchObject({state:'running',scopes:{done:0,total:3}});
  expect(maintenance.busy()).toBe('임베딩 다시 만들기');
  await expect(maintenance.embedStart(owner)).rejects.toMatchObject({code:'revision_conflict'});
  const during=await maintenance.embedStatus(owner);
  expect(during.job).toMatchObject({state:'running',current:'global'});
  expect(during.embedding).toMatchObject({model:'embeddinggemma:300m',coverage:{embedded:3,total:10}});
  release();
  for(let index=0;index<50&&maintenance.busy();index++)await new Promise(resolve=>setTimeout(resolve,5));
  const done=(await maintenance.embedStatus(owner)).job!;
  expect(done).toMatchObject({state:'succeeded',embedded:5005,remaining:0,model:'m',scopes:{done:3,total:3},current:null});
  expect(calls).toEqual([
   ['memory','embed','--scope','global','--limit','5000'],
   ['memory','embed','--project','agentos-agent','--limit','5000'],
   ['memory','embed','--project','agentos-agent','--limit','5000'],
   ['memory','embed','--project','demo','--limit','5000']]);
 });
 it('explains a missing embedding server and refuses while the bundle is replaced or for a delegated agent',async()=>{
  let updating=false;
  const maintenance=new AgentVaultMaintenance({vault:fakeVault(),homePath:'/home',store,updating:()=>updating,cli:async()=>{
   throw Object.assign(new Error('Command failed'),{stderr:'Error: No embedding server found. Start a local embedding server with an installed model (for example, ollama pull all-minilm)'});
  }});
  const job=await maintenance.embedStart(owner,{wait:true});
  expect(job.state).toBe('failed');
  expect((await maintenance.embedStatus(owner)).job?.detail).toContain('임베딩 서버를 찾지 못했습니다');
  updating=true;
  await expect(maintenance.embedStart(owner)).rejects.toMatchObject({code:'revision_conflict'});
  await expect(maintenance.embedStatus(delegated)).rejects.toMatchObject({code:'forbidden'});
  await expect(new AgentVaultMaintenance({vault:undefined,homePath:'/home',store}).embedStart(owner)).rejects.toMatchObject({code:'agent_vault_missing'});
 });
});

describe('wiki lint',()=>{
 it('keeps the last lint of the tidy tool with wiki for the checks area',async()=>{
  const vault=fakeVault('1.5.0',{tidy:{auditedAt:'2026-12-16T09:00:00.000Z',wiki:{scope:{notes:7,roots:['projects/*/wiki','shared/knowledge'],project:null,optedIn:0,optedOut:0},counts:{error:1,warn:2,info:0},
   checks:{'id-duplicate':{total:1,items:[{note:'projects/demo/wiki/a.md',line:2,detail:'id x also used by b.md'}]},'not-indexed':{total:2,items:[{note:'shared/knowledge/c.md',detail:'not linked'}]}},links:{broken:1,fixable:0,note:'…'}}}});
  const maintenance=new AgentVaultMaintenance({vault,homePath:'/home',store});
  expect(await maintenance.wikiLintStatus(owner)).toEqual({last:null,supported:true});
  const lint=await maintenance.wikiLintRun(owner,{});
  expect(vault.calls.find(([name])=>name==='tidy')![1]).toEqual({wiki:true,limit:20});
  expect(lint).toMatchObject({scope:{notes:7,project:null},counts:{error:1,warn:2,info:0},links:{broken:1,fixable:0}});
  expect(lint.checks).toEqual([
   {id:'id-duplicate',severity:'error',total:1,items:[{note:'projects/demo/wiki/a.md',line:2,detail:'id x also used by b.md'}]},
   {id:'not-indexed',severity:'warn',total:2,items:[{note:'shared/knowledge/c.md',line:null,detail:'not linked'}]}]);
  // kept across restarts (the private store)
  expect((await new AgentVaultMaintenance({vault,homePath:'/home',store}).wikiLintStatus(owner)).last).toEqual(lint);
 });
 it('says an older skill has no wiki lint',async()=>{
  const maintenance=new AgentVaultMaintenance({vault:fakeVault('1.3.1',{tidy:{tags:{}}}),homePath:'/home',store});
  expect((await maintenance.wikiLintStatus(owner)).supported).toBe(false);
  await expect(maintenance.wikiLintRun(owner,{})).rejects.toMatchObject({message:expect.stringContaining('1.4.0')});
 });
});

describe('Neural Engine advice',()=>{
 it('maps Darwin to macOS and advises only on macOS 27+ Apple silicon',()=>{
  expect(macosMajor(26)).toBe(27);expect(macosMajor(24)).toBe(15);
  const mac27=new AgentVaultMaintenance({vault:fakeVault(),homePath:'/home',store,machine:{platform:'darwin',arch:'arm64',darwin:26}});
  expect(mac27.neuralEngine(null)).toMatchObject({supported:true,active:false,hint:expect.stringContaining('coreai-embed/install.sh')});
  expect(mac27.neuralEngine({...stats.embedding,endpoint:'http://127.0.0.1:11435',reason:null} as never)).toMatchObject({active:true,hint:expect.stringContaining('작업 관리자')});
  const old=new AgentVaultMaintenance({vault:fakeVault('1.3.1'),homePath:'/home',store,machine:{platform:'darwin',arch:'arm64',darwin:26}});
  expect(old.neuralEngine(null).hint).toContain('1.5.0 이상으로 업데이트');
  for(const machine of [{platform:'darwin',arch:'arm64',darwin:25},{platform:'darwin',arch:'x64',darwin:26},{platform:'linux',arch:'arm64',darwin:0}])
   expect(new AgentVaultMaintenance({vault:fakeVault(),homePath:'/home',store,machine}).neuralEngine(null)).toEqual({supported:false,active:false,hint:null});
 });
});

describe('status and settings',()=>{
 it('reads the embedding block of stats and passes the fix of each check',async()=>{
  expect(embeddingOf(stats.embedding)).toEqual({provider:'auto',available:true,model:'embeddinggemma:300m',endpoint:'http://127.0.0.1:11434',coverage:{embedded:3,total:10},reason:null});
  expect(embeddingOf({available:true})).toBeNull();
  const service=new AgentVaultService(fakeVault() as never);
  const status=await service.status(owner);
  expect(status.embedding).toMatchObject({model:'embeddinggemma:300m',coverage:{embedded:3,total:10}});
  expect(status.checks).toContainEqual({name:'vectors',status:'info',detail:'12 stored vectors across 2 model(s).',fix:'Run vault-cli memory vectors --prune.'});
 });
 it('agentVault.autoUpdate is an owner-only row writing the updater settings',async()=>{
  const [row]=agentVaultUpdateSettingRows(store);
  expect(row).toMatchObject({key:'agentVault.autoUpdate',who:'owner'});
  expect(await row!.read()).toBe('notify');
  expect(row!.parse(' Apply ')).toBe('apply');
  expect(()=>row!.parse('always')).toThrow();
  await row!.write('off');
  expect(await row!.read()).toBe('off');
 });
});
