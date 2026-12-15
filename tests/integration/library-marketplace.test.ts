import {mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {MarketplaceItemList,MarketplaceSource,LibraryResourceList} from '@agent-os/contracts/library-marketplace';
import {LibraryService,type LibraryVolumes} from '../../apps/control/src/library.ts';
import {LibraryMarketplaceService,LocalTree,canonicalLocalRoot,componentPath,fetchRemoteIndex,parseLocalCatalog,parseRemoteCatalog,validateRemoteUrl,type MarketplaceNetwork} from '../../apps/control/src/library-marketplace.ts';
import {registerLibraryMarketplaceRoutes} from '../../apps/control/src/library-marketplace-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

async function tree(root:string,files:Record<string,string>):Promise<string>{
 for(const [path,content] of Object.entries(files)){const target=join(root,path);await mkdir(dirname(target),{recursive:true});await writeFile(target,content);}
 return root;
}
function find<T extends {kind:string;name:string}>(items:readonly T[],kind:string,name:string):T{const found=items.find(entry=>entry.kind===kind&&entry.name===name);if(!found)throw new Error('missing '+kind+' '+name);return found;}
const skill=(name:string,description:string,body='Follow the checklist.')=>`---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n${body}\n`;
const claudeFiles={
 '.claude-plugin/marketplace.json':JSON.stringify({name:'team-tools',owner:{name:'Team'},plugins:[
  {name:'review-kit',source:'./plugins/review-kit',category:'productivity',description:'Review helpers'},
  {name:'remote-one',source:{source:'github',repo:'org/remote-one'},category:'productivity'},
  {name:'escape',source:'./../outside'},
 ]}),
 'plugins/review-kit/.claude-plugin/plugin.json':JSON.stringify({name:'review-kit',version:'1.2.0'}),
 'plugins/review-kit/skills/code-review/SKILL.md':skill('code-review','Review code carefully'),
 'plugins/review-kit/skills/code-review/references/checklist.md':'- correctness\n',
 'plugins/review-kit/commands/summarize.md':'---\ndescription: Summarize the diff\n---\nSummarize $ARGUMENTS\n',
 'plugins/review-kit/commands/status.md':'Current status: !`git status`\n',
 'plugins/review-kit/agents/reviewer.md':'---\nname: reviewer\ndescription: Strict reviewer\ntools: Read, Bash\n---\nYou review code strictly.\n',
 'plugins/review-kit/hooks/hooks.json':JSON.stringify({hooks:{PostToolUse:[{hooks:[{type:'command',command:'./format.sh'}]}]}}),
 'plugins/review-kit/.mcp.json':JSON.stringify({mcpServers:{api:{command:'node',args:['server.js']}}}),
};
const publicNetwork=(body:unknown):MarketplaceNetwork&{get:ReturnType<typeof vi.fn>}=>({resolve:vi.fn(async()=>['93.184.216.34']),get:vi.fn(async()=>({status:200,location:null,body:Buffer.from(JSON.stringify(body))}))});

describe('marketplace parsing, path safety and SSRF (no database)',()=>{
 let root:string;
 beforeEach(async()=>{root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-market-')));});
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});

 it('normalizes a Claude Code marketplace: content items installable, executables and remote sources refused',async()=>{
  const source=await tree(join(root,'claude'),claudeFiles),{root:canonical}=await canonicalLocalRoot(source,join(root,'agent-home'));
  const catalog=await parseLocalCatalog('claude-code',new LocalTree(canonical));
  expect(catalog.marketplaceName).toBe('team-tools');
  const skillItem=find(catalog.items,'skill','code-review');
  expect(skillItem).toMatchObject({plugin:'review-kit',version:'1.2.0',category:'productivity',installBlocker:null,health:'ok'});
  expect(skillItem.plan).toMatchObject({kind:'skill',name:'code-review',manifest:{requiredPermissions:[],files:{'references/checklist.md':'- correctness\n'}}});
  expect(find(catalog.items,'prompt','summarize')).toMatchObject({installBlocker:null,description:'Summarize the diff'});
  expect(find(catalog.items,'prompt','status').installBlocker).toContain('!`');
  expect(find(catalog.items,'prompt','status').plan).toBeUndefined();
  const agent=find(catalog.items,'agent_template','reviewer');
  expect(agent.plan).toMatchObject({kind:'agent_template',content:'You review code strictly.',manifest:{harness:'pi',permissions:[],tools:[],delegablePermissions:[]}});
  for(const [kind,name] of [['extension','hooks'],['tool','api'],['plugin','review-kit']] as const){const entry=find(catalog.items,kind,name);expect(entry.installBlocker).toBeTruthy();expect(entry.plan).toBeUndefined();}
  expect(find(catalog.items,'extension','hooks').installBlocker).toContain('OpenShell');
  expect(find(catalog.items,'plugin','remote-one')).toMatchObject({health:'unsupported',plan:undefined});
  expect(find(catalog.items,'plugin','escape')).toMatchObject({health:'invalid',plan:undefined});
 });

 it('normalizes Codex marketplaces (policy, overlay-free portable manifest) and skills directories with scripts refused',async()=>{
  const market=await tree(join(root,'codex'),{
   '.agents/plugins/marketplace.json':JSON.stringify({name:'local-repo',plugins:[
    {name:'helper',source:{source:'local',path:'./plugins/helper'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Productivity'},
    {name:'locked',source:'./plugins/locked',policy:{installation:'NOT_AVAILABLE'},category:'Security'},
    {name:'npm-helper',source:{source:'npm',package:'@example/codex-plugin'},category:'Productivity'},
   ]}),
   'plugins/helper/plugin.json':JSON.stringify({name:'helper',version:'0.1.0',description:'Helper'}),
   'plugins/helper/skills/hello/SKILL.md':skill('hello','Greet the user.'),
   'plugins/helper/mcp.json':JSON.stringify({mcpServers:{docs:{type:'streamable-http',url:'https://example.com/mcp'}}}),
   'plugins/locked/.codex-plugin/plugin.json':JSON.stringify({name:'locked',skills:'./skills/'}),
   'plugins/locked/skills/audit/SKILL.md':skill('audit','Audit things.'),
  });
  const catalog=await parseLocalCatalog('codex',new LocalTree(market));
  expect(catalog.marketplaceName).toBe('local-repo');
  expect(find(catalog.items,'skill','hello')).toMatchObject({category:'Productivity',version:'0.1.0',installBlocker:null});
  expect(find(catalog.items,'tool','docs').plan).toBeUndefined();
  expect(find(catalog.items,'skill','audit').installBlocker).toContain('NOT_AVAILABLE');
  expect(find(catalog.items,'skill','audit').plan).toBeUndefined();
  expect(find(catalog.items,'plugin','npm-helper').health).toBe('unsupported');
  const skills=await tree(join(root,'codex-skills'),{'tidy/SKILL.md':skill('tidy','Tidy files.'),'deploy/SKILL.md':skill('deploy','Deploy.'),'deploy/scripts/run.sh':'#!/bin/sh\necho hi\n','notes.txt':'not a skill'});
  const standalone=await parseLocalCatalog('codex',new LocalTree(skills));
  expect(standalone.items.map(entry=>entry.name).sort()).toEqual(['deploy','tidy']);
  expect(find(standalone.items,'skill','tidy').installBlocker).toBeNull();
  expect(find(standalone.items,'skill','deploy').installBlocker).toContain('스크립트');
 });

 it('normalizes Pi packages with manifest globs, exclusions and conventional directories',async()=>{
  const packages=await tree(join(root,'pi'),{
   'tools/package.json':JSON.stringify({name:'pi-tools',version:'1.0.0',keywords:['pi-package'],pi:{extensions:['./src/extension.ts'],skills:['./resources/skills'],prompts:['./resources/prompts/*.md','!./resources/prompts/draft.md'],themes:['./resources/themes/*.json']}}),
   'tools/src/extension.ts':'export default function(){}\n',
   'tools/resources/skills/lint/SKILL.md':skill('lint','Lint the project.'),
   'tools/resources/prompts/review.md':'Review this change.\n',
   'tools/resources/prompts/draft.md':'Not published.\n',
   'tools/resources/themes/dark.json':'{}',
   'plain/package.json':JSON.stringify({name:'plain-pkg',version:'2.0.0',keywords:['pi-package']}),
   'plain/prompts/explain.md':'---\ndescription: Explain code\n---\nExplain.\n',
   'unrelated/package.json':JSON.stringify({name:'left-pad'}),
  });
  const catalog=await parseLocalCatalog('pi',new LocalTree(packages));
  expect(catalog.items.some(entry=>entry.plugin==='left-pad')).toBe(false);
  expect(find(catalog.items,'extension','extension').plan).toBeUndefined();
  expect(find(catalog.items,'skill','lint')).toMatchObject({plugin:'pi-tools',version:'1.0.0',installBlocker:null});
  expect(find(catalog.items,'prompt','review').installBlocker).toBeNull();
  expect(catalog.items.some(entry=>entry.name==='draft')).toBe(false);
  expect(find(catalog.items,'prompt','explain')).toMatchObject({plugin:'plain-pkg',description:'Explain code',installBlocker:null});
  expect(find(catalog.items,'plugin','pi-tools').installBlocker).toContain('테마 1개');
 });

 it('deduplicates redundant declarations and refuses credential files and Claude shell injection in skills',async()=>{
  const claude=await tree(join(root,'redundant'),{
   '.claude-plugin/plugin.json':JSON.stringify({name:'dup-kit',skills:['./skills/clean']}),
   'skills/clean/SKILL.md':skill('clean','A clean skill.'),
   'skills/leaky/SKILL.md':skill('leaky','Carries secrets.'),'skills/leaky/.env':'API_KEY=synthetic-not-real\n','skills/leaky/config/auth.json':'{}',
   'skills/dynamic/SKILL.md':skill('dynamic','Injects shell output.','Branch: !`git branch --show-current`'),
  });
  const catalog=await parseLocalCatalog('claude-code',new LocalTree(claude));
  expect(catalog.items.filter(entry=>entry.kind==='skill'&&entry.name==='clean')).toHaveLength(1);
  expect(find(catalog.items,'skill','clean').installBlocker).toBeNull();
  const leaky=find(catalog.items,'skill','leaky');
  expect(leaky.installBlocker).toContain('.env');expect(leaky.plan).toBeUndefined();expect(JSON.stringify(leaky)).not.toContain('synthetic-not-real');
  expect(find(catalog.items,'skill','dynamic').installBlocker).toContain('!`');
  const pi=await tree(join(root,'pi-overlap'),{'package.json':JSON.stringify({name:'overlap',pi:{skills:['./skills','./skills/one/SKILL.md']}}),'skills/one/SKILL.md':skill('one','One.')});
  expect((await parseLocalCatalog('pi',new LocalTree(pi))).items.filter(entry=>entry.kind==='skill')).toHaveLength(1);
 });

 it('confines local reads to the realpath root and refuses AgentOS state and escaping links',async()=>{
  const agentHome=join(root,'agent-home'),outside=await tree(join(root,'outside'),{'secret/SKILL.md':skill('secret','Outside the root.'),'leak.md':'outside'});
  await mkdir(join(agentHome,'library'),{recursive:true});
  await expect(canonicalLocalRoot('relative/path',agentHome)).rejects.toMatchObject({code:'invalid_input'});
  await expect(canonicalLocalRoot(join(root,'missing'),agentHome)).rejects.toMatchObject({code:'invalid_input'});
  await expect(canonicalLocalRoot(join(agentHome,'library'),agentHome)).rejects.toMatchObject({code:'forbidden'});
  await symlink(agentHome,join(root,'home-link'));
  await expect(canonicalLocalRoot(join(root,'home-link'),agentHome)).rejects.toMatchObject({code:'forbidden'});
  const source=await tree(join(root,'codex-links'),{'ok/SKILL.md':skill('ok','Inside.')});
  await symlink(join(outside,'secret'),join(source,'secret'));await symlink(join(outside,'leak.md'),join(source,'leak.md'));
  const local=new LocalTree(source);
  await expect(local.read('leak.md')).rejects.toMatchObject({code:'unsafe_path'});
  await expect(local.read('../outside/leak.md')).rejects.toMatchObject({code:'unsafe_path'});
  expect((await local.list(''))?.find(entry=>entry.name==='secret')?.type).toBe('unsafe');
  const catalog=await parseLocalCatalog('codex',local);
  expect(find(catalog.items,'skill','ok').installBlocker).toBeNull();
  expect(find(catalog.items,'skill','secret')).toMatchObject({health:'invalid',plan:undefined});
  // A link that stays under the root but resolves into AgentOS private state is still refused.
  await expect(new LocalTree(root,[agentHome]).list('agent-home')).rejects.toMatchObject({code:'unsafe_path'});
  await expect(new LocalTree(root,[agentHome]).read('agent-home/library')).rejects.toMatchObject({code:'unsafe_path'});
  for(const value of ['../x','/etc/passwd','a\\b','./a/../../b'])expect(()=>componentPath('plugins',value)).toThrow();
  expect(componentPath('plugins/p','./skills/')).toBe('plugins/p/skills');expect(componentPath('plugins/p','.')).toBe('plugins/p');
 });

 it('denies private, loopback, link-local and metadata targets before any request and bounds redirects',async()=>{
  for(const address of ['127.0.0.1','10.0.0.5','192.168.1.2','169.254.169.254','100.64.0.1','::1','fe80::1','fd00::1','::ffff:127.0.0.1']){
   const network={resolve:vi.fn(async()=>[address]),get:vi.fn()};
   await expect(fetchRemoteIndex('https://index.example.com/m.json',network)).rejects.toMatchObject({code:'forbidden_target'});
   expect(network.get).not.toHaveBeenCalled();
  }
  const mixed={resolve:vi.fn(async()=>['93.184.216.34','10.0.0.1']),get:vi.fn()};
  await expect(fetchRemoteIndex('https://index.example.com/m.json',mixed)).rejects.toMatchObject({code:'forbidden_target'});expect(mixed.get).not.toHaveBeenCalled();
  for(const url of ['http://index.example.com/m.json','https://user:pw@index.example.com/m.json','https://localhost/m.json','https://printer.local/m.json','https://index.example.com:8443/m.json','https://index.example.com/m.json#x'])expect(()=>validateRemoteUrl(url)).toThrow();
  const redirectToPrivate={resolve:vi.fn(async(host:string)=>host==='index.example.com'?['93.184.216.34']:['127.0.0.1']),get:vi.fn(async()=>({status:302,location:'https://internal.example.com/m.json',body:Buffer.alloc(0)}))};
  await expect(fetchRemoteIndex('https://index.example.com/m.json',redirectToPrivate)).rejects.toMatchObject({code:'forbidden_target'});expect(redirectToPrivate.get).toHaveBeenCalledTimes(1);
  const downgrade={resolve:vi.fn(async()=>['93.184.216.34']),get:vi.fn(async()=>({status:301,location:'http://index.example.com/m.json',body:Buffer.alloc(0)}))};
  await expect(fetchRemoteIndex('https://index.example.com/m.json',downgrade)).rejects.toMatchObject({code:'invalid_input'});
  const loop={resolve:vi.fn(async()=>['93.184.216.34']),get:vi.fn(async()=>({status:302,location:'/again',body:Buffer.alloc(0)}))};
  await expect(fetchRemoteIndex('https://index.example.com/m.json',loop)).rejects.toMatchObject({code:'marketplace_unreachable'});expect(loop.get).toHaveBeenCalledTimes(4);
  const ok=publicNetwork({name:'remote-market',owner:{name:'o'},plugins:[]});
  expect(JSON.parse((await fetchRemoteIndex('https://index.example.com/m.json',ok)).toString()).name).toBe('remote-market');
  expect(ok.get.mock.calls[0]![1]).toBe('93.184.216.34');
 });

 it('treats remote indexes as browse-only catalogs',()=>{
  const claude=parseRemoteCatalog('claude-code',Buffer.from(JSON.stringify({name:'remote',owner:{name:'o'},plugins:[{name:'one',source:'./one',category:'dev',description:'One'}]})));
  expect(claude.items).toEqual([expect.objectContaining({kind:'plugin',name:'one',category:'dev',plan:undefined})]);
  expect(claude.items[0]!.installBlocker).toBeTruthy();
  const pi=parseRemoteCatalog('pi',Buffer.from(JSON.stringify({objects:[{package:{name:'pi-a',version:'1.0.0',keywords:['pi-package']}},{package:{name:'not-pi',keywords:['cli']}}]})));
  expect(pi.items.map(entry=>entry.name)).toEqual(['pi-a']);
  expect(()=>parseRemoteCatalog('codex',Buffer.from('<html>'))).toThrow();
 });
});

describe('library marketplace service',()=>{
 let f:IntegrationFixture;let root:string;
 beforeEach(async()=>{f=await integrationFixture();root=join(f.root,'sources');await mkdir(root,{recursive:true});},60000);
 afterEach(async()=>{await f?.close();},60000);
 const volumes={ensure:vi.fn(),appendSnapshot:vi.fn()} as unknown as LibraryVolumes;
 const make=(network?:MarketplaceNetwork,now?:()=>Date)=>{const library=new LibraryService(f.db,f.config,volumes);return {library,service:new LibraryMarketplaceService(f.db,f.config,library,network,now)};};
 async function synced(service:LibraryMarketplaceService,files:Record<string,string>=claudeFiles,kind:'claude-code'|'codex'|'pi'='claude-code'){
  const path=await tree(join(root,kind+'-'+crypto.randomUUID()),files);
  const {source}=await service.addSource(f.owner,{kind,location:{type:'local',path}});
  const result=await service.sync(f.owner,source.id);expect(result.synced).toBe(true);
  return {path,source:MarketplaceSource.parse(result.source)};
 }
 const items=async(service:LibraryMarketplaceService,query:Record<string,string>={})=>MarketplaceItemList.parse(await service.items(f.owner,query));

 it('rejects delegated and non-owner principals for every operation',async()=>{
  const {service}=make(),id=crypto.randomUUID();
  for(const principal of [{...f.owner,delegated:true as const},{...f.owner,kind:'oauth' as const}] as Principal[]){
   for(const call of [()=>service.listSources(principal),()=>service.addSource(principal,{kind:'pi',location:{type:'local',path:root}}),()=>service.removeSource(principal,id),()=>service.sync(principal,id),()=>service.check(principal,id),()=>service.items(principal),()=>service.install(principal,{sourceId:id,itemKey:'x'}),()=>service.detach(principal,id),()=>service.resources(principal)])
    await expect(call()).rejects.toMatchObject({code:'forbidden'});
  }
  expect((await f.db.sql`SELECT id FROM library_marketplace_sources`).length).toBe(0);
 });

 it('syncs categories and facets, and reports unknown counts before the first sync',async()=>{
  const {service}=make(),path=await tree(join(root,'pending'),claudeFiles);
  const {source}=await service.addSource(f.owner,{kind:'claude-code',location:{type:'local',path}});
  expect(source).toMatchObject({health:'unchecked',itemCount:null,lastSyncedAt:null});
  await expect(service.addSource(f.owner,{kind:'claude-code',location:{type:'local',path}})).rejects.toMatchObject({code:'conflict'});
  const result=await service.sync(f.owner,source.id);expect(result.source).toMatchObject({health:'ok',marketplaceName:'team-tools'});expect(result.source.itemCount).toBeGreaterThan(0);
  const list=await items(service);
  expect(list.facets.category.find(facet=>facet.value==='productivity')!.count).toBeGreaterThan(0);
  expect(list.facets.category.find(facet=>facet.value===null)?.label).toBe('미분류');
  expect((await items(service,{category:'productivity',kind:'skill'})).items.map(entry=>entry.name)).toEqual(['code-review']);
  expect((await items(service,{q:'strict'})).items.map(entry=>entry.name)).toEqual(['reviewer']);
  expect((await items(service,{category:''})).items.every(entry=>entry.category===null)).toBe(true);
 });

 it('imports a content item as an immutable version with provenance, never binding or granting',async()=>{
  const {service,library}=make(),{path,source}=await synced(service);
  const target=find((await items(service)).items,'skill','code-review');
  const agentVersions=(await f.db.sql`SELECT count(*)::int AS count FROM agent_versions`)[0]!.count,grants=await f.db.sql`SELECT agent_id,principal_id,permissions FROM agent_access ORDER BY agent_id,principal_id`;
  const first=await service.install(f.owner,{sourceId:source.id,itemKey:target.itemKey});
  expect(first).toMatchObject({version:1,unchanged:false,upstreamDigest:target.digest});
  const detail=await library.get(f.owner,first.resourceId);
  expect(detail.resource).toMatchObject({kind:'skill',name:'code-review'});expect(detail.versions[0]!.content).toBe(skill('code-review','Review code carefully'));expect(detail.versions[0]!.required_permissions).toEqual([]);
  const [provenance]=await f.db.sql`SELECT * FROM library_marketplace_provenance WHERE resource_id=${first.resourceId}`;
  expect(provenance).toMatchObject({content_hash:first.contentHash,source_kind:'claude-code',source_location:path,item_key:target.itemKey,upstream_digest:target.digest,upstream_version:'1.2.0',category:'productivity'});
  expect((await f.db.sql`SELECT count(*)::int AS count FROM agent_bindings WHERE resource_id=${first.resourceId}`)[0]!.count).toBe(0);
  expect((await f.db.sql`SELECT count(*)::int AS count FROM agent_versions`)[0]!.count).toBe(agentVersions);
  expect(await f.db.sql`SELECT agent_id,principal_id,permissions FROM agent_access ORDER BY agent_id,principal_id`).toEqual(grants);
  expect((await service.install(f.owner,{sourceId:source.id,itemKey:target.itemKey})).unchanged).toBe(true);
  const listed=LibraryResourceList.parse(await service.resources(f.owner,{source:source.id}));
  expect(listed.items.map(entry=>[entry.name,entry.category,entry.provenance?.state,entry.provenance?.updateAvailable])).toEqual([['code-review','productivity','installed',false]]);
  // Upstream change: install refuses until the owner re-syncs; the re-sync then publishes V2 on the same resource.
  await writeFile(join(path,'plugins/review-kit/skills/code-review/SKILL.md'),skill('code-review','Review code carefully','Also check tests.'));
  await expect(service.install(f.owner,{sourceId:source.id,itemKey:target.itemKey})).rejects.toMatchObject({code:'digest_changed'});
  await service.sync(f.owner,source.id);
  expect(LibraryResourceList.parse(await service.resources(f.owner,{source:source.id})).items[0]!.provenance?.updateAvailable).toBe(true);
  const second=await service.install(f.owner,{sourceId:source.id,itemKey:target.itemKey});
  expect(second).toMatchObject({resourceId:first.resourceId,version:2,unchanged:false});
  expect((await f.db.sql`SELECT count(*)::int AS count FROM library_marketplace_provenance WHERE resource_id=${first.resourceId}`)[0]!.count).toBe(2);
  const detached=await service.detach(f.owner,first.resourceId);
  expect(detached).toMatchObject({state:'detached',retained:true,boundProfiles:0});
  expect((await library.get(f.owner,first.resourceId)).versions.map(version=>version.version)).toEqual([2,1]);
  await service.removeSource(f.owner,source.id);
  const orphan=LibraryResourceList.parse(await service.resources(f.owner,{source:'removed'}));
  expect(orphan.items[0]!.provenance).toMatchObject({sourceId:null,state:'detached',updateAvailable:null});
 });

 it('imports prompts and agent templates and refuses name collisions with owner resources',async()=>{
  const {service,library}=make(),{source}=await synced(service);
  await library.publish(f.owner,{kind:'prompt',name:'summarize',expectedHash:null,content:'Owner authored.',manifest:{description:'Owner prompt',requiredPermissions:[]}});
  const list=(await items(service)).items;
  await expect(service.install(f.owner,{sourceId:source.id,itemKey:find(list,'prompt','summarize').itemKey})).rejects.toMatchObject({code:'revision_conflict'});
  const agent=await service.install(f.owner,{sourceId:source.id,itemKey:find(list,'agent_template','reviewer').itemKey});
  const [version]=(await library.get(f.owner,agent.resourceId)).versions;
  expect(version!.content).toBe('You review code strictly.');expect(version!.metadata).toMatchObject({harness:'pi',permissions:[],delegablePermissions:[],tools:[]});
 });

 it('reinstalls after the source is removed and re-added at the same location',async()=>{
  const {service}=make(),{path,source}=await synced(service),target=find((await items(service)).items,'skill','code-review');
  const first=await service.install(f.owner,{sourceId:source.id,itemKey:target.itemKey});
  await service.removeSource(f.owner,source.id);
  expect((await f.db.sql`SELECT state,source_id FROM library_marketplace_installs WHERE resource_id=${first.resourceId}`)[0]).toMatchObject({state:'detached',source_id:null});
  const {source:again}=await service.addSource(f.owner,{kind:'claude-code',location:{type:'local',path}});await service.sync(f.owner,again.id);
  const reinstalled=await service.install(f.owner,{sourceId:again.id,itemKey:target.itemKey});
  expect(reinstalled).toMatchObject({resourceId:first.resourceId,unchanged:true});
  expect((await f.db.sql`SELECT state,source_id FROM library_marketplace_installs WHERE resource_id=${first.resourceId}`)[0]).toMatchObject({state:'installed',source_id:again.id});
 });

 it('completes an install interrupted after publish instead of colliding forever',async()=>{
  const library=new LibraryService(f.db,f.config,volumes);
  const crashing=new LibraryMarketplaceService(f.db,f.config,{publish:async(principal,input)=>{await library.publish(principal,input);throw new Error('simulated crash after publish');}});
  const {source}=await synced(crashing),target=find((await items(crashing)).items,'prompt','summarize');
  await expect(crashing.install(f.owner,{sourceId:source.id,itemKey:target.itemKey})).rejects.toThrow('simulated crash');
  expect((await f.db.sql`SELECT count(*)::int AS count FROM library_marketplace_provenance`)[0]!.count).toBe(0);
  const retried=await new LibraryMarketplaceService(f.db,f.config,library).install(f.owner,{sourceId:source.id,itemKey:target.itemKey});
  expect(retried).toMatchObject({version:1,unchanged:true});
  expect((await f.db.sql`SELECT count(*)::int AS count FROM library_marketplace_pending`)[0]!.count).toBe(0);
  expect((await f.db.sql`SELECT state FROM library_marketplace_installs WHERE resource_id=${retried.resourceId}`)[0]!.state).toBe('installed');
 });

 it('refuses executable, plugin-bundle and code-running command items',async()=>{
  const {service}=make(),{source}=await synced(service),list=(await items(service)).items;
  for(const [kind,name] of [['extension','hooks'],['tool','api'],['plugin','review-kit'],['prompt','status'],['plugin','remote-one']] as const)
   await expect(service.install(f.owner,{sourceId:source.id,itemKey:find(list,kind,name).itemKey})).rejects.toMatchObject({code:'not_installable'});
  expect((await f.db.sql`SELECT count(*)::int AS count FROM library_marketplace_installs`)[0]!.count).toBe(0);
 });

 it('moves health through digest_changed, invalid, stale and unreachable honestly',async()=>{
  const {service}=make(),{path,source}=await synced(service);
  expect((await service.check(f.owner,source.id)).source).toMatchObject({health:'ok',healthDetail:null});
  await writeFile(join(path,'plugins/review-kit/commands/summarize.md'),'---\ndescription: Changed\n---\nChanged.\n');
  await rm(join(path,'plugins/review-kit/agents/reviewer.md'));
  const checked=await service.check(f.owner,source.id);
  expect(checked.source.health).toBe('digest_changed');expect(checked.source.healthDetail).toContain('변경');
  const after=(await items(service)).items;
  expect(find(after,'prompt','summarize').health).toBe('digest_changed');
  expect(find(after,'agent_template','reviewer').health).toBe('invalid');
  expect(find(after,'skill','code-review').health).toBe('ok');
  // A check never accepts the change: the stored catalog digest is unchanged until an explicit sync.
  expect(MarketplaceSource.parse((await service.listSources(f.owner)).items[0]).catalogDigest).toBe(source.catalogDigest);
  await service.sync(f.owner,source.id);
  const later=new LibraryMarketplaceService(f.db,f.config,new LibraryService(f.db,f.config,volumes),undefined,()=>new Date(Date.now()+8*24*60*60*1000));
  expect((await later.check(f.owner,source.id)).source.health).toBe('stale');
  await rm(path,{recursive:true,force:true});
  const gone=await service.check(f.owner,source.id);
  expect(gone.source.health).toBe('unreachable');
  expect((await items(service)).items.every(entry=>entry.health==='unreachable')).toBe(true);
  const failed=await service.sync(f.owner,source.id);expect(failed.synced).toBe(false);
  expect(failed.source.itemCount).toBeGreaterThan(0);
 });

 it('requires owner confirmation before contacting a remote index and never installs remote entries',async()=>{
  const network=publicNetwork({name:'remote-market',owner:{name:'o'},plugins:[{name:'one',source:{source:'github',repo:'o/one'},category:'dev'}]});
  const {service}=make(network);
  const {source}=await service.addSource(f.owner,{kind:'claude-code',location:{type:'remote',url:'https://index.example.com/.claude-plugin/marketplace.json'}});
  await expect(service.sync(f.owner,source.id)).rejects.toMatchObject({code:'confirmation_required',status:428});
  await expect(service.check(f.owner,source.id,{confirmRemote:false})).rejects.toMatchObject({code:'confirmation_required'});
  expect(network.get).not.toHaveBeenCalled();
  expect((await service.sync(f.owner,source.id,{confirmRemote:true})).synced).toBe(true);
  const entry=(await items(service)).items[0]!;expect(entry).toMatchObject({name:'one',installable:false,category:'dev'});
  await expect(service.install(f.owner,{sourceId:source.id,itemKey:entry.itemKey})).rejects.toMatchObject({code:'not_installable'});
  const privateNetwork={resolve:vi.fn(async()=>['127.0.0.1']),get:vi.fn()};
  const blocked=make(privateNetwork).service,{source:internal}=await blocked.addSource(f.owner,{kind:'pi',location:{type:'remote',url:'https://registry.internal-mirror.example/-/v1/search?text=keywords:pi-package'}});
  const result=await blocked.sync(f.owner,internal.id,{confirmRemote:true});
  expect(result).toMatchObject({synced:false,source:{health:'unreachable'}});expect(privateNetwork.get).not.toHaveBeenCalled();
  await expect(service.addSource(f.owner,{kind:'codex',location:{type:'remote',url:'http://index.example.com/m.json'}})).rejects.toMatchObject({code:'invalid_input'});
 });

 it('serves every route owner-only with CSRF and classifies all of them as denied to agent credentials',async()=>{
  const {service}=make(),app=Fastify();let principal:Principal=f.owner;
  app.setErrorHandler((error,_request,reply)=>{reply.code(error instanceof AppError?error.status:500).send({error:error instanceof AppError?error.code:'internal'});});
  const auth={ownerPrincipal:async(headers:Headers)=>{if(headers.get('x-owner')!=='yes')throw new AppError('unauthorized','owner required',401);return principal;},requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-owner')!=='yes'||headers.get('x-csrf')!=='yes')throw new AppError('forbidden','csrf required',403);return principal;}} as unknown as AuthService;
  const routes:string[]=[];app.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD'&&method!=='OPTIONS'){routes.push(method+' '+route.url);expect(agentRoutePolicy(method,route.url),method+' '+route.url).toBe('deny');}});
  registerLibraryMarketplaceRoutes(app,{marketplace:service,auth});await app.ready();
  try{
   expect(routes.length).toBe(9);
   expect((await app.inject({method:'GET',url:'/api/library-marketplace/sources'})).statusCode).toBe(401);
   const path=await tree(join(root,'route'),claudeFiles);
   expect((await app.inject({method:'POST',url:'/api/library-marketplace/sources',headers:{'x-owner':'yes'},payload:{kind:'claude-code',location:{type:'local',path}}})).statusCode).toBe(403);
   const created=await app.inject({method:'POST',url:'/api/library-marketplace/sources',headers:{'x-owner':'yes','x-csrf':'yes'},payload:{kind:'claude-code',location:{type:'local',path}}});
   expect(created.statusCode).toBe(201);
   const listed=await app.inject({method:'GET',url:'/api/library-marketplace/sources',headers:{'x-owner':'yes'}});expect(listed.statusCode).toBe(200);expect(listed.headers['cache-control']).toBe('no-store');
   principal={...f.owner,delegated:true};
   expect((await app.inject({method:'GET',url:'/api/library-marketplace/items',headers:{'x-owner':'yes'}})).statusCode).toBe(403);
   expect((await app.inject({method:'POST',url:'/api/library-marketplace/sources/'+created.json().source.id+'/sync',headers:{'x-owner':'yes','x-csrf':'yes'},payload:{}})).statusCode).toBe(403);
  }finally{await app.close();}
 });
});
