import {describe,it,expect} from 'vitest';
import {PluginManifest,parsePluginManifest,parseCapability,satisfiesRange,isPluginRoutePath,isPluginSettingKey,isOwnPluginSettingKey,pluginRoutePath,pluginSettingKey,pluginEnabledKey,
 pluginLoadBlocker,pluginRoutePolicyRows,pluginEnabled,PluginStateFile,PluginListResponse,parseRpcLine,parseRpcParams,isDevOnlyPlugin,isFirstPartyPlugin,pluginLimits,capabilityRisk,capabilitiesWithin,isPluginFilePath} from './plugin.ts';

const vault=()=>({
 format:'agentos-plugin/1',id:'agent-vault',name:'Agent Vault',version:'1.4.0',publisher:'agentos',description:'에이전트의 기억과 지식 저장소',
 engines:{agentos:'>=0.9.0 <2'},dev:false,installMethods:['source','npm','container','os'],editions:['macos','linux','os'],
 capabilities:['routes','agent.tools','agent.memory-provider','settings.own','secrets.own','fs.data','fs.read:home/tools/agent-vault','process.spawn:node','events.publish:vault.*'],
 server:{entry:'./server.ts'},web:{entry:'./web.tsx'},
 apps:[{id:'agent-vault',title:'Agent Vault',icon:'./icons/vault.svg',tone:'violet',group:'자료',path:'/vault',aliases:['/knowledge','/memory'],width:1040,height:760,launcher:true,summary:'에이전트의 기억과 지식을 담는 저장소입니다.'}],
 controlPanel:[{id:'vault-dream',title:'기억 정리',group:'저장소·지식',path:'/agent-settings/plugins/agent-vault/dream'}],
 routes:[{method:'GET',path:'/status',agent:'deny'},{method:'POST',path:'/uploads/:id/apply',agent:'deny',bodyLimit:1048576}],
 legacyRoutes:[{method:'GET',path:'/api/agent-vault/status',agent:'deny'}],
 tools:[{name:'memory_search',roles:['main','coding','task'],risk:'read'},{name:'memory_remember',roles:['main','coding','task'],risk:'write-own'},{name:'vault_read',roles:['main','coding','task'],risk:'read'}],
 settings:[{key:'dream.enabled',type:'boolean',default:true,who:'manager',level:'normal',description:'매일 기억 정리를 실행합니다.'},{key:'dream.hour',type:'integer',min:0,max:23,default:4,who:'manager',level:'normal'}],
 secrets:[{key:'apiKey',label:'외부 임베딩 API 키'}],skills:['./skills/agent-vault-usage'],
 data:{dir:'plugin-data/agent-vault',legacy:['native-agent/vault','native-agent/vault-home','native-agent/vault-backups']},
 legacy:{appIds:['agent-vault'],settingKeys:['dream.enabled','dream.hour']},
 integrity:{files:{'server.ts':'sha256-'+'a'.repeat(64),'web.tsx':'sha256-'+'b'.repeat(64),'icons/vault.svg':'sha256-'+'c'.repeat(64)},signature:null}
});
const weather=()=>({
 format:'agentos-plugin/1',id:'weather',name:'Weather',version:'1.2.0',publisher:'acme',engines:{agentos:'>=0.9.0'},
 capabilities:['routes','agent.tools','net.outbound:api.weather.example'],server:{entry:'./server/index.mjs'},web:{ui:'./ui/index.html'},
 apps:[{id:'plugin.weather',title:'날씨',path:'/apps/weather'}],routes:[{method:'GET',path:'/now'}],
 tools:[{name:'weather_now',roles:['main'],risk:'network'}]
});
const bad=(m:object)=>PluginManifest.safeParse(m).success;
const mod=(base:()=>Record<string,unknown>,f:(m:Record<string,any>)=>void)=>{const m=base();f(m);return m;};

describe('plugin manifest',()=>{
 it('parses the §4.1 example',()=>{
  const r=parsePluginManifest(JSON.stringify(vault()));
  expect(r.ok).toBe(true);
  if(r.ok){expect(r.manifest.apps[0]!.tone).toBe('violet');expect(isFirstPartyPlugin(r.manifest)).toBe(true);expect(isDevOnlyPlugin(r.manifest)).toBe(false);}
 });
 it('parses a minimal third-party manifest with defaults',()=>{
  const r=parsePluginManifest(weather());
  expect(r.ok).toBe(true);
  if(r.ok){expect(r.manifest.routes[0]!.agent).toBe('deny');expect(r.manifest.apps[0]!.group).toBe('플러그인');expect(r.manifest.defaultEnabled).toBe(true);expect(isFirstPartyPlugin(r.manifest)).toBe(false);}
 });
 it('rejects bad ids, versions, formats and unknown fields',()=>{
  for(const id of ['A','a','1abc','a_b','-ab','x'.repeat(41)])expect(bad(mod(vault,m=>{m.id=id;}))).toBe(false);
  expect(bad(mod(vault,m=>{m.version='1.4';}))).toBe(false);
  expect(bad(mod(vault,m=>{m.format='agentos-plugin/2';}))).toBe(false);
  expect(bad(mod(vault,m=>{m.surprise=1;}))).toBe(false);
  expect(bad(mod(vault,m=>{m.engines={agentos:'newer'};}))).toBe(false);
 });
 it('rejects route paths outside the plugin shape',()=>{
  for(const p of ['status','/a/../b','/a//b','/a?x=1','/a/*','/a b'])expect(isPluginRoutePath(p),p).toBe(false);
  expect(bad(mod(vault,m=>{m.routes=[{method:'GET',path:'/../x'}];}))).toBe(false);
  expect(bad(mod(vault,m=>{m.legacyRoutes=[{method:'GET',path:'/api/plugins/other/x'}];}))).toBe(false);
  expect(bad(mod(vault,m=>{m.legacyRoutes=[{method:'GET',path:'/other/x'}];}))).toBe(false);
  expect(pluginRoutePath('agent-vault','/status')).toBe('/api/plugins/agent-vault/status');
  expect(pluginRoutePath('agent-vault','/')).toBe('/api/plugins/agent-vault');
 });
 it('only allows relative setting keys and prefixes them',()=>{
  for(const k of ['plugin.x.a','plugins.x.enabled','A.b','a-b','a..b','','enabled'])expect(isPluginSettingKey(k),k).toBe(false);
  expect(bad(mod(vault,m=>{m.settings=[{key:'plugins.agent-vault.x',type:'boolean',default:true}];}))).toBe(false);
  expect(bad(mod(vault,m=>{m.settings=[{key:'enabled',type:'boolean',default:true}];}))).toBe(false);
  expect(isPluginSettingKey('enabled.mode')).toBe(true);
  expect(pluginSettingKey('agent-vault','dream.hour')).toBe('plugins.agent-vault.dream.hour');
  expect(pluginEnabledKey('agent-vault')).toBe('plugins.agent-vault.enabled');
  expect(isOwnPluginSettingKey('agent-vault','plugins.agent-vault.dream.hour')).toBe(true);
  expect(isOwnPluginSettingKey('agent-vault','plugin.agent-vault.dream.hour')).toBe(false);
  expect(isOwnPluginSettingKey('agent-vault','plugins.other.dream.hour')).toBe(false);
  expect(isOwnPluginSettingKey('agent-vault','plugins.agent-vault.enabled')).toBe(true);
  expect(isOwnPluginSettingKey('agent-vault','plugins.agent-vault-x.a')).toBe(false);
 });
 it('validates setting defaults against their type and range',()=>{
  expect(bad(mod(vault,m=>{m.settings=[{key:'dream.hour',type:'integer',min:0,max:23,default:24}];}))).toBe(false);
  expect(bad(mod(vault,m=>{m.settings=[{key:'mode',type:'enum',values:['a','b'],default:'c'}];}))).toBe(false);
  expect(bad(mod(vault,m=>{m.settings=[{key:'dream.hour',type:'integer',default:1.5}];}))).toBe(false);
  expect(bad(mod(vault,m=>{m.settings=[{key:'a',type:'boolean',default:true},{key:'a',type:'boolean',default:false}];}))).toBe(false);
 });
 it('enforces size and count limits',()=>{
  expect(bad(mod(vault,m=>{m.routes=Array.from({length:pluginLimits.routes+1},(_,i)=>({method:'GET',path:'/r'+i}));}))).toBe(false);
  expect(bad(mod(vault,m=>{m.tools=Array.from({length:17},(_,i)=>({name:'tool_'+i,roles:['main'],risk:'read'}));}))).toBe(false);
  expect(bad(mod(vault,m=>{m.skills=Array.from({length:9},(_,i)=>'./skills/s'+i);}))).toBe(false);
  expect(bad(mod(vault,m=>{m.apps=Array.from({length:9},(_,i)=>({id:'plugin.agent-vault.a'+i,title:'t',path:'/apps/agent-vault/a'+i}));}))).toBe(false);
  const big=JSON.stringify({...vault(),description:'x'.repeat(100)})+' '.repeat(70_000);
  const r=parsePluginManifest(big);expect(r.ok).toBe(false);
  expect(parsePluginManifest('{nope').ok).toBe(false);
 });
 it('checks file paths and app paths',()=>{
  for(const p of ['../x.ts','./.hidden','a/../b','/abs.ts','a\\b','node_modules/x.js','./'])expect(isPluginFilePath(p),p).toBe(false);
  expect(isPluginFilePath('./icons/vault.svg')).toBe(true);
  expect(bad(mod(weather,m=>{m.apps=[{id:'plugin.weather',title:'x',path:'/vault'}];}))).toBe(false);
  expect(bad(mod(weather,m=>{m.apps=[{id:'plugin.weather',title:'x',path:'/apps/weather/login'}];}))).toBe(false);
  expect(bad(mod(weather,m=>{m.apps=[{id:'weather',title:'x',path:'/apps/weather'}];}))).toBe(false);
  expect(bad(mod(weather,m=>{m.apps=[{id:'plugin.weather.b',title:'x',path:'/apps/weather/b'}];}))).toBe(true);
  expect(bad(mod(vault,m=>{m.apps[0].icon='./icons/../x.svg';}))).toBe(false);
  expect(bad(mod(vault,m=>{m.apps[0].icon='./icons/vault.png';}))).toBe(false);
 });
 it('requires capabilities for declared features',()=>{
  expect(bad(mod(vault,m=>{m.capabilities=m.capabilities.filter((c:string)=>c!=='agent.tools');}))).toBe(false);
  expect(bad(mod(vault,m=>{m.capabilities=m.capabilities.filter((c:string)=>c!=='routes');}))).toBe(false);
  expect(bad(mod(vault,m=>{m.capabilities.push('routes');}))).toBe(false);
  expect(bad(mod(vault,m=>{m.capabilities.push('dev');}))).toBe(false);
 });
});

describe('capabilities',()=>{
 it('parses simple and parameterized ones',()=>{
  expect(parseCapability('routes')).toEqual({name:'routes'});
  expect(parseCapability('net.outbound:api.weather.example')).toEqual({name:'net.outbound',arg:'api.weather.example'});
  expect(parseCapability('events.publish:vault.*')?.arg).toBe('vault.*');
  expect(parseCapability('fs.read:workspace')?.name).toBe('fs.read');
 });
 it('rejects unknown, empty-argument and dangerous ones',()=>{
  for(const c of ['root','routes:x','net.outbound','net.outbound:','fs.read:home','fs.read:home/private','fs.read:home/private/x','fs.write:/etc','fs.read:home/../x','fs.read:other/x','process.spawn:/bin/sh','process.spawn:a b','settings.read:agent.apiKey','settings.read:*token*','events.publish:Bad','net.outbound:http://x'])expect(parseCapability(c),c).toBeNull();
  expect(bad(mod(weather,m=>{m.capabilities.push('fs.read:home/private');}))).toBe(false);
 });
 it('grades risk and subset checks',()=>{
  expect(capabilityRisk('routes')).toBe('low');expect(capabilityRisk('net.outbound:a.example')).toBe('medium');expect(capabilityRisk('docker')).toBe('high');expect(capabilityRisk('bogus')).toBe('high');
  expect(capabilitiesWithin(['routes'],['routes','fs.data'])).toBe(true);expect(capabilitiesWithin(['routes','docker'],['routes'])).toBe(false);
 });
});

describe('first-party / third-party / dev rules',()=>{
 it('keeps legacy features first-party only',()=>{
  expect(bad(mod(weather,m=>{m.legacyRoutes=[{method:'GET',path:'/api/x'}];}))).toBe(false);
  expect(bad(mod(weather,m=>{m.legacy={appIds:[],settingKeys:['a.b']};}))).toBe(false);
  expect(bad(mod(weather,m=>{m.data={legacy:['native-agent/x']};}))).toBe(false);
 });
 it('limits third-party capabilities, tools, routes and web',()=>{
  expect(bad(mod(weather,m=>{m.capabilities.push('restart');}))).toBe(false);
  expect(bad(mod(weather,m=>{m.capabilities.push('agent.memory-provider');}))).toBe(false);
  expect(bad(mod(weather,m=>{m.tools[0].risk='exec';}))).toBe(false);
  expect(bad(mod(weather,m=>{m.tools[0].risk='admin';}))).toBe(false);
  expect(bad(mod(weather,m=>{m.tools[0].name='memory_search';}))).toBe(false);
  expect(bad(mod(weather,m=>{m.routes[0].agent='allow';}))).toBe(false);
  expect(bad(mod(weather,m=>{m.dev=true;}))).toBe(false);
  expect(bad(mod(weather,m=>{m.web={entry:'./web.tsx'};}))).toBe(false);
  expect(bad(mod(vault,m=>{m.web={ui:'./ui/index.html'};}))).toBe(false);
 });
 it('accepts a first-party dev plugin and gates loading',()=>{
  const dev=mod(vault,m=>{m.id='agent-upgrade';m.dev=true;m.capabilities=['routes','dev','restart'];m.apps=[];m.web=undefined;m.controlPanel=[];m.tools=[];m.settings=[];m.secrets=[];m.skills=[];m.legacy={appIds:[],settingKeys:[]};m.data={legacy:[]};m.routes=[];m.legacyRoutes=[{method:'GET',path:'/api/upgrade',agent:'deny'}];m.integrity=undefined;m.data={};});
  const r=parsePluginManifest(dev);expect(r.ok,JSON.stringify(r)).toBe(true);if(!r.ok)return;
  expect(isDevOnlyPlugin(r.manifest)).toBe(true);
  const ctx={agentosVersion:'0.9.2',installMethod:'source' as const,edition:'macos' as const,devEnvironment:false};
  expect(pluginLoadBlocker(r.manifest,ctx)).toMatch(/개발 환경/);
  expect(pluginLoadBlocker(r.manifest,{...ctx,devEnvironment:true})).toBeNull();
  expect(pluginLoadBlocker(r.manifest,{...ctx,devEnvironment:true,agentosVersion:'2.0.0'})).toMatch(/engines/);
  expect(pluginLoadBlocker({...r.manifest,installMethods:['npm']},{...ctx,devEnvironment:true})).toMatch(/설치 방식/);
  expect(pluginEnabled(r.manifest,undefined,false)).toBe(false);expect(pluginEnabled(r.manifest,undefined,true)).toBe(true);
 });
 it('builds the route policy rows (third-party always deny)',()=>{
  const v=PluginManifest.parse(vault());
  const rows=pluginRoutePolicyRows(v);
  expect(rows.map(r=>r.path)).toEqual(['/api/plugins/agent-vault/status','/api/plugins/agent-vault/uploads/:id/apply','/api/agent-vault/status']);
  expect(rows[1]!.bodyLimit).toBe(1048576);expect(rows[2]!.legacy).toBe(true);
  const w=PluginManifest.parse(weather());
  expect(pluginRoutePolicyRows(w).every(r=>r.policy==='deny')).toBe(true);
  expect(pluginEnabled(w,undefined,true)).toBe(false);
 });
});

describe('state, list and rpc',()=>{
 it('validates the §4.5 state file',()=>{
  const ok=PluginStateFile.safeParse({format:'agentos-plugins-state/1',plugins:{'agent-vault':{enabled:true,source:'first-party',version:'builtin',changedAt:'2026-12-14T00:00:00Z',changedBy:'owner'},
   weather:{enabled:true,source:'third-party',version:'1.2.0',manifestHash:'a'.repeat(12),approvedAt:'x',approvedCapabilities:['routes','net.outbound:api.weather.example']}}});
  expect(ok.success).toBe(true);
  expect(PluginStateFile.safeParse({format:'agentos-plugins-state/1',plugins:{weather:{enabled:true,source:'third-party',version:'1.2.0'}}}).success).toBe(false);
  expect(PluginStateFile.safeParse({format:'agentos-plugins-state/1',plugins:{BAD:{enabled:true,source:'first-party',version:'builtin'}}}).success).toBe(false);
  expect(PluginStateFile.safeParse({format:'x',plugins:{}}).success).toBe(false);
 });
 it('validates the GET /api/plugins shape',()=>{
  const v=PluginManifest.parse(vault());
  const r=PluginListResponse.safeParse({items:[{id:'agent-vault',name:'Agent Vault',version:'builtin',source:'first-party',enabled:true,state:'active',apps:v.apps,controlPanel:v.controlPanel,settingsKeys:['dream.enabled']}],devMode:{active:false,reasons:[]}});
  expect(r.success).toBe(true);
  expect(PluginListResponse.safeParse({items:[{id:'x'}],devMode:{active:false,reasons:[]}}).success).toBe(false);
 });
 it('parses rpc lines and params',()=>{
  const req=parseRpcLine('{"jsonrpc":"2.0","id":1,"method":"store.get","params":{"name":"token"}}');
  expect(req.ok).toBe(true);
  expect(parseRpcLine('{"jsonrpc":"1.0","id":1,"method":"x"}').ok).toBe(false);
  expect(parseRpcLine('{"jsonrpc":"2.0","id":1,"result":1,"error":{"code":1,"message":"m"}}').ok).toBe(false);
  expect(parseRpcLine('{"jsonrpc":"2.0","id":1,"result":null}').ok).toBe(true);
  expect(parseRpcLine('x'.repeat(pluginLimits.rpcMessageBytes+1)).ok).toBe(false);
  expect(parseRpcParams('plugin','store.get',{name:'../x'}).ok).toBe(false);
  expect(parseRpcParams('plugin','store.get',{name:'token'}).ok).toBe(true);
  expect(parseRpcParams('plugin','fs.readAll',{}).ok).toBe(false);
  expect(parseRpcParams('plugin','constructor',{}).ok).toBe(false);
  expect(parseRpcParams('host','tool.call',{name:'weather_now',role:'main'}).ok).toBe(true);
 });
 it('range helper',()=>{
  expect(satisfiesRange('0.9.0','>=0.9.0 <2')).toBe(true);expect(satisfiesRange('2.0.0','>=0.9.0 <2.0.0')).toBe(false);
  expect(satisfiesRange('1.0.0','<1.0.0 || >=1.0.0')).toBe(true);expect(satisfiesRange('x','*')).toBe(false);expect(satisfiesRange('1.5.0','>1')).toBe(false);expect(satisfiesRange('2.0.0','>1')).toBe(true);expect(satisfiesRange('1.2.9','=1.2')).toBe(true);
 });
});
