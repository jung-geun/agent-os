import {describe,it,expect} from 'vitest';
import {ClaudeMarketplaceManifest,ClaudeMarketplaceEntry,ClaudePluginManifest,ClaudeCommandEntry,CodexMarketplaceManifest,CodexMarketplaceEntry,CodexPluginManifest,PiPackageManifest,NpmSearchResponse,MarketplaceSourceInput,MarketplaceItemQuery,LibraryResourceQuery,MarketplaceInstallInput} from './library-marketplace.ts';

describe('upstream marketplace manifests (verified fields only)',()=>{
 it('accepts the documented Claude Code marketplace and ignores unknown keys like upstream',()=>{
  const value=ClaudeMarketplaceManifest.parse({$schema:'https://json.schemastore.org/claude-code-marketplace.json',name:'company-tools',owner:{name:'DevTools Team',email:'devtools@example.com'},metadata:{pluginRoot:'./plugins'},plugins:[{name:'deploy-kit',source:'./deploy-kit'}],futureField:true});
  expect(value.name).toBe('company-tools');expect(value.metadata?.pluginRoot).toBe('./plugins');
  expect(()=>ClaudeMarketplaceManifest.parse({name:'x',plugins:[]})).toThrow();
  expect(()=>ClaudeMarketplaceManifest.parse({name:'../escape',owner:{name:'o'},plugins:[]})).toThrow();
  expect(()=>ClaudeMarketplaceManifest.parse({name:'-bad',owner:{name:'o'},plugins:[]})).toThrow();
 });
 it('parses Claude plugin entries with relative or typed sources, category and strict',()=>{
  expect(ClaudeMarketplaceEntry.parse({name:'formatter',source:{source:'github',repo:'org/formatter',ref:'v2.0.0'},category:'productivity',strict:false}).source).toMatchObject({source:'github'});
  expect(ClaudeMarketplaceEntry.parse({name:'local',source:'./plugins/local',tags:['a']}).source).toBe('./plugins/local');
  expect(()=>ClaudeMarketplaceEntry.parse({name:'missing-source'})).toThrow();
 });
 it('parses plugin.json component declarations and command maps with exactly one body',()=>{
  const manifest=ClaudePluginManifest.parse({name:'deploy-tools',version:'1.2.0',skills:['./extra-skills/'],commands:{status:{source:'./commands/status.md'},about:{content:'Explain.'}},agents:['./agents/reviewer.md'],hooks:'./config/hooks.json',mcpServers:{api:{command:'node'}},experimental:{monitors:'./m.json'}});
  expect(manifest.version).toBe('1.2.0');
  expect(ClaudeCommandEntry.safeParse({source:'./a.md',content:'b'}).success).toBe(false);
  expect(ClaudeCommandEntry.safeParse({}).success).toBe(false);
  expect(()=>ClaudePluginManifest.parse({name:'bad name'})).toThrow();
  expect(()=>ClaudePluginManifest.parse({name:'a@b'})).toThrow();
 });
 it('parses the Codex marketplace with local and git-backed sources and the portable/overlay manifests',()=>{
  const market=CodexMarketplaceManifest.parse({name:'local-example-plugins',interface:{displayName:'Local Example Plugins'},plugins:[{name:'my-plugin',source:{source:'local',path:'./plugins/my-plugin'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Productivity'}]});
  expect(CodexMarketplaceEntry.parse(market.plugins[0]).category).toBe('Productivity');
  expect(CodexMarketplaceEntry.parse({name:'remote-helper',source:{source:'git-subdir',url:'https://github.com/example/codex-plugins.git',path:'./plugins/remote-helper'}}).source).toMatchObject({source:'git-subdir'});
  expect(CodexMarketplaceEntry.parse({name:'plain',source:'./plugins/plain'}).source).toBe('./plugins/plain');
  const portable=CodexPluginManifest.parse({$schema:'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',name:'my-plugin',version:'0.1.0',extensions:{'com.openai':{hooks:'./hooks/hooks.json',interface:{category:'Productivity'}}}});
  expect(portable.extensions?.['com.openai']?.interface?.category).toBe('Productivity');
 });
 it('parses Pi package manifests and npm registry search responses',()=>{
  const pkg=PiPackageManifest.parse({name:'my-pi-package',keywords:['pi-package'],pi:{extensions:['./src/extension.ts'],skills:['./resources/skills'],prompts:['./resources/prompts/*.md'],themes:['./resources/themes/*.json']}});
  expect(pkg.pi?.prompts).toEqual(['./resources/prompts/*.md']);
  expect(()=>PiPackageManifest.parse({name:'x',pi:{skills:'not-an-array'}})).toThrow();
  const search=NpmSearchResponse.parse({objects:[{package:{name:'pi-tools',version:'1.0.0',description:'d',keywords:['pi-package']},score:{final:1}}],total:1});
  expect(search.objects[0]!.package.name).toBe('pi-tools');
 });
});

describe('AgentOS marketplace inputs are strict',()=>{
 it('requires an absolute local path or a remote URL and rejects extra fields',()=>{
  expect(MarketplaceSourceInput.parse({kind:'pi',location:{type:'local',path:'/Users/me/pi'}}).kind).toBe('pi');
  expect(()=>MarketplaceSourceInput.parse({kind:'pi',location:{type:'local',path:'relative/dir'}})).toThrow();
  expect(()=>MarketplaceSourceInput.parse({kind:'npm',location:{type:'local',path:'/x'}})).toThrow();
  expect(()=>MarketplaceSourceInput.parse({kind:'codex',location:{type:'remote',url:'https://example.com/m.json',token:'secret'}})).toThrow();
  expect(()=>MarketplaceInstallInput.parse({sourceId:'00000000-0000-4000-8000-000000000000',itemKey:'a',grant:['*']})).toThrow();
 });
 it('distinguishes all, uncategorized and named categories and restricts source filters',()=>{
  expect(MarketplaceItemQuery.parse({category:''}).category).toBe('');
  expect(MarketplaceItemQuery.parse({}).category).toBeUndefined();
  expect(LibraryResourceQuery.parse({source:'owner'}).source).toBe('owner');
  expect(()=>LibraryResourceQuery.parse({source:'anything'})).toThrow();
 });
});
