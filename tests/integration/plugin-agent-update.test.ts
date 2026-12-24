import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PACKAGE_MANIFEST_FORMAT,PACKAGE_NAME} from '@agent-os/contracts/npm-package';
import {parsePluginManifest} from '@agent-os/contracts/plugin';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {PluginHost} from '../../apps/control/src/plugin-host.ts';
import {registerPluginRoutes} from '../../apps/control/src/plugin-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import type {FetchLike} from '../../apps/control/src/package-registry.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {updateGuidance,updateTool} from '../../apps/control/src/plugins/agent-update/tool.ts';
import {updateSummary,type UpdateStatus} from '../../apps/web/src/plugins/agent-update/panel.tsx';

/* agent-update plugin (docs/plugins.md §7.2, §8.2) on the real plugin host with a fake registry. The agent is never offered applying (the owner's routes: unified-update.test.ts). */
const root=fileURLToPath(new URL('../../apps/control/src/plugins/',import.meta.url));
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
const sha512=(bytes:Buffer)=>'sha512-'+createHash('sha512').update(bytes).digest('base64');
const bytes=Buffer.from('tarball 1.1.0');
const registry:FetchLike=async url=>url.endsWith('.tgz')?{ok:true,status:200,json:async()=>({}),arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length) as ArrayBuffer}:
 {ok:true,status:200,json:async()=>({name:PACKAGE_NAME,'dist-tags':{latest:'1.1.0'},versions:{'1.1.0':{version:'1.1.0',dist:{tarball:'https://r.test/a-1.1.0.tgz',integrity:sha512(bytes)}}}}),arrayBuffer:async()=>new ArrayBuffer(0)};

let dir='',pkg='',app:FastifyInstance,host:PluginHost,store:PrivateStore;
async function boot(installMethod:'npm'|'container'|'source'='npm',releaseBridge?:unknown){
 pkg=join(dir,'pkg');await mkdir(pkg,{recursive:true});
 await writeFile(join(pkg,'manifest.json'),JSON.stringify({format:PACKAGE_MANIFEST_FORMAT,name:PACKAGE_NAME,version:'1.0.0',builtAt:new Date().toISOString(),sourceHash:'0'.repeat(64),node:'>=24',packageJson:'0'.repeat(64),platforms:[],files:{}}));
 store=new PrivateStore(join(dir,'private'));await store.initialize();
 host=new PluginHost({root,privateStore:store,dataRoot:join(dir,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod,edition:'macos',devEnvironment:false},auth,
  services:{'host-bridge:package-update':{home:join(dir,'home'),store,root:pkg,fetch:registry,installMethod,env:{AGENTOS_NPM_REGISTRY:'https://r.test/'},firstCheckDelayMs:3_600_000},docker:{proxy:{},createHost:()=>({})},
   ...releaseBridge?{'host-bridge:release-update':releaseBridge}:{}}});
 app=Fastify();app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
  return reply.code(500).send({error:{code:'internal_error'}});
 });
 await host.load();host.register(app);registerPluginRoutes(app,{plugins:host,auth});await app.ready();await host.start();
}
const call=(method:'GET'|'POST'|'PUT',url:string,whoIs:string|null='owner',payload?:unknown)=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{},...payload!==undefined?{payload:payload as object}:{}});
const run=(over:{role?:'main'|'coding';requester?:unknown;taintedBy?:unknown}={})=>({runId:'r',sessionId:'s',role:over.role??'main',afterRun:()=>undefined,
 authority:()=>({requester:over.requester===undefined?{kind:'owner'}:over.requester,taintedBy:over.taintedBy})}) as unknown as NativeRunContext;
const toolText=async(run:NativeRunContext,action:string)=>{
 const tool=host.toolsFor(run).find(t=>t.name==='agentos_update')!;
 const result=await tool.execute('1',{action},undefined as never);
 return (result.content[0] as {text:string}).text;
};

beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'plugin-update-'));});
afterEach(async()=>{await app?.close();await rm(dir,{recursive:true,force:true});});

describe('agent-update plugin manifest',()=>{
 it('is default-on first-party for every install method, with one read/download tool (no apply for the agent), owner-only apply and rollback routes and the release routes of a source install',()=>{
  const parsed=parsePluginManifest(readFileSync(join(root,'agent-update','plugin.json'),'utf8'));
  if(!parsed.ok)throw new Error(parsed.errors.join('; '));
  const m=parsed.manifest;
  expect(m).toMatchObject({id:'agent-update',dev:false,defaultEnabled:true,installMethods:['source','npm','container','os'],tools:[{name:'agentos_update',roles:['main'],risk:'network'}]});
  expect(m.capabilities).toContain('host-bridge:release-update');
  expect(m.routes.map(r=>r.method+' '+r.path)).toEqual(['GET /status','GET /progress','POST /check','GET /releases','POST /apply','POST /rollback','PUT /settings','GET /notice','POST /notice/dismiss']);
  expect(m.legacyRoutes.map(r=>r.method+' '+r.path)).toEqual(['GET /api/upgrade','GET /api/upgrade/:id','POST /api/upgrade/:id/revert','PUT /api/upgrade/releases','POST /api/upgrade/releases/check']);
  expect([...m.routes,...m.legacyRoutes].every(r=>r.agent==='deny')).toBe(true);
  for(const r of m.legacyRoutes)expect(agentRoutePolicy(r.method,r.path),r.path).toBe('deny');
  // What replaces the running AgentOS (and what belongs to it) has explicit rows, beside the manifest's.
  for(const r of m.routes.filter(r=>!['/status','/check'].includes(r.path)))expect(agentRoutePolicy(r.method,'/api/plugins/agent-update'+r.path),r.path).toBe('deny');
  expect(agentRoutePolicy('GET','/api/plugins/agent-update/status')).toBeUndefined();// served by plugin-policy.ts once the host loaded it
 });
});

describe('agent-update plugin on the host (npm install)',()=>{
 it('reports status and runs an owner check against the registry, recording check.json',async()=>{
  await boot();
  expect(host.get('agent-update')).toMatchObject({state:'active',enabled:true});
  const status=(await call('GET','/api/plugins/agent-update/status')).json();
  expect(status).toMatchObject({installMethod:'npm',applies:true,settings:{channel:'stable',auto:'check'},last:null,applyCommand:'agentos update'});
  const checked=(await call('POST','/api/plugins/agent-update/check','owner',{})).json();
  expect(checked.last).toMatchObject({current:'1.0.0',latest:'1.1.0',available:true,downloaded:null,error:null});
  expect(JSON.parse(await readFile(join(dir,'home','update','check.json'),'utf8'))).toMatchObject({latest:'1.1.0'});
  expect((await call('GET','/api/plugins/agent-update/status')).json().last).toMatchObject({available:true});
  expect((await call('GET','/api/plugins/agent-update/status','agent')).statusCode).toBe(403);
  expect((await call('POST','/api/plugins/agent-update/check','agent',{})).statusCode).toBe(403);
  expect((await call('GET','/api/plugins/agent-update/status',null)).statusCode).toBe(401);
 });
 it('gives the chat tool status, check and download — download leaves update.auto alone and nothing is ever installed',async()=>{
  await boot();
  expect(await toolText(run(),'status')).toMatch(/npm 패키지[\s\S]*채널: stable, 자동\(update\.auto\): check[\s\S]*아직 확인한 적이 없습니다/);
  const checked=await toolText(run(),'check');
  expect(checked).toMatch(/레지스트리 최신: 1\.1\.0 — 새 버전이 있습니다/);expect(checked).toMatch(/agentos update/);expect(checked).not.toMatch(/내려받아 검증해 둔/);
  const downloaded=await toolText(run(),'download');
  expect(downloaded).toMatch(/내려받아 검증해 둔 버전: 1\.1\.0/);expect(downloaded).toMatch(/소유자가 설정 › 업데이트에서 버전을 골라 적용하거나 터미널에서 `agentos update`/);expect(downloaded).toMatch(/채팅에서는 적용·되돌리기를 하지 않습니다/);
  const state=JSON.parse(await readFile(join(dir,'home','update','state.json'),'utf8'));
  expect(state.downloaded).toMatchObject({version:'1.1.0'});
  expect(await store.get('package-update-settings.json')).toBeUndefined();// the stored setting was not changed
  expect(JSON.stringify(host.toolsFor(run()).map(t=>t.name))).not.toMatch(/apply|install/);
 });
 it('offers the tool to main runs only and refuses non-managers and tainted runs',async()=>{
  await boot();
  const names=(r:NativeRunContext)=>host.toolsFor(r).map(t=>t.name);
  expect(names(run())).toContain('agentos_update');
  expect(names(run({role:'coding'}))).not.toContain('agentos_update');
  await expect(toolText(run({requester:{kind:'discord',userId:'1',manager:false}}),'status')).rejects.toMatchObject({status:403});
  await expect(toolText(run({requester:{kind:'discord',userId:'1',manager:true},taintedBy:{kind:'discord',userId:'2',manager:false}}),'status')).rejects.toMatchObject({status:403});
  expect(await toolText(run({requester:{kind:'discord',userId:'1',manager:true}}),'status')).toMatch(/npm 패키지/);
  await expect(toolText(run(),'apply')).rejects.toThrow();
 });
 it('turns off and on without a restart: routes 404, tool gone',async()=>{
  await boot();
  await call('POST','/api/plugins/agent-update/disable');
  expect((await call('GET','/api/plugins/agent-update/status')).json().error.code).toBe('plugin_disabled');
  expect(host.toolsFor(run()).map(t=>t.name)).not.toContain('agentos_update');
  await call('POST','/api/plugins/agent-update/enable');
  expect((await call('GET','/api/plugins/agent-update/status')).statusCode).toBe(200);
  expect(host.toolsFor(run()).map(t=>t.name)).toContain('agentos_update');
 });
});

describe('agent-update plugin on other installs',()=>{
 it('loads on a source install without a release service: guidance only, the upgrade routes answer 404',async()=>{
  await boot('source');
  expect(host.get('agent-update')).toMatchObject({state:'active'});
  expect((await call('GET','/api/plugins/agent-update/status')).json()).toMatchObject({installMethod:'source',applies:false,releases:null});
  expect((await call('GET','/api/upgrade')).statusCode).toBe(404);
  expect((await call('PUT','/api/upgrade/releases','owner',{auto:false})).statusCode).toBe(404);
  expect(await toolText(run(),'status')).toMatch(/소스\(git\)[\s\S]*릴리스 감시가 설정되지 않았습니다/);
  expect((await call('GET','/api/plugins')).statusCode).toBe(200);
 });
 it('explains instead of checking on a container install',async()=>{
  await boot('container');
  expect(host.get('agent-update')).toMatchObject({state:'active'});
  expect((await call('GET','/api/plugins/agent-update/status')).json()).toMatchObject({installMethod:'container',applies:false,guidance:expect.stringContaining('docker pull')});
  const check=await call('POST','/api/plugins/agent-update/check','owner',{});expect(check.statusCode).toBe(409);expect(check.json().error.code).toBe('update_not_applicable');
  expect(await toolText(run(),'download')).toMatch(/docker pull/);
  expect((await call('GET','/api/upgrade')).statusCode).toBe(404);// no upgrade records outside source installs
  expect(updateGuidance('os')).toMatch(/bootc upgrade/);expect(updateGuidance('source')).toMatch(/upgrade\.autoRelease/);
 });
});

/*
 * Production after `.agentos-dev` is removed (docs/release.md "운영 전환"): a git checkout, development mode off. The dev-only
 * agent-upgrade plugin does not load, yet the release tags are still watched and applied by agent-update.
 */
describe('release-tag updates without development mode',()=>{
 const tagLine=(tag:string)=>'a'.repeat(40)+'\trefs/tags/'+tag;
 async function production(tags:string[]){
  const live=join(dir,'live');await mkdir(join(live,'.git'),{recursive:true});
  await writeFile(join(live,'package.json'),JSON.stringify({name:'agent-os',version:'1.0.0',private:true}));
  const privateDir=join(dir,'release-private');await mkdir(privateDir,{recursive:true});
  const gitCalls:string[][]=[],recorded:unknown[]=[];let attached=0,watcher:unknown=null;
  const upgrade={edition:'macos',installMethod:'source',list:async()=>[],busy:async()=>false,recordRelease:async(input:unknown,apply:boolean)=>{recorded.push([input,apply]);},
   attachReleases:()=>{attached++;},status:async()=>({busy:false,items:[]}),detail:async(id:string)=>({id}),revert:async(id:string,body:unknown)=>({reverted:id,body})};
  const git=async(args:readonly string[])=>{
   gitCalls.push([...args]);
   if(args.includes('get-url'))return '/srv/agent-os.git\n';
   if(args[0]==='ls-remote')return tags.map(tagLine).join('\n')+'\n';
   if(args[0]==='init')return '';
   throw new Error('release fetch refused in this test: '+args.join(' '));
  };
  await boot('source',{upgrade,onReleases:(value:unknown)=>{watcher=value;},releases:{liveRoot:live,home:join(dir,'home'),privateDir,git,extract:async()=>{},firstCheckDelayMs:3_600_000}});
  return {gitCalls,recorded,attached:()=>attached,watcher:()=>watcher};
 }
 const settle=async()=>{
  for(let i=0;i<200;i++){const status=(await call('GET','/api/plugins/agent-update/status')).json();if(status.releases?.lastResult&&!status.releases.checking)return status;await new Promise(done=>setTimeout(done,10));}
  throw new Error('the release check did not finish');
 };
 it('watches tags, reports a new one when upgrade.autoRelease is off and tries to apply it when on; agent-upgrade stays off',async()=>{
  const fake=await production(['v1.1.0','v1.0.0','v1.2.0-rc.1']);
  expect(host.get('agent-upgrade')).toMatchObject({enabled:false});
  expect(host.toolsFor(run()).map(t=>t.name)).not.toContain('agentos_upgrade');
  expect(host.get('agent-update')).toMatchObject({state:'active'});
  expect(fake.attached()).toBe(1);expect(fake.watcher()).not.toBeNull();
  expect((await call('GET','/api/upgrade')).json()).toEqual({busy:false,items:[]});
  expect((await call('GET','/api/upgrade',null)).statusCode).toBe(401);
  expect((await call('POST','/api/upgrade/11111111-1111-4111-8111-111111111111/approve','owner',{})).statusCode).toBe(404);// proposals: dev only
  // check only
  expect((await call('PUT','/api/upgrade/releases','owner',{auto:false})).json()).toMatchObject({auto:false});
  await call('POST','/api/upgrade/releases/check','owner',{});
  let status=await settle();
  expect(status).toMatchObject({installMethod:'source',applies:true,releases:{auto:false,latestTag:'v1.1.0',installedVersion:'v1.0.0',lastResult:{state:'available',tag:'v1.1.0'}}});
  expect(fake.gitCalls.some(args=>args[0]==='ls-remote'&&args.includes('/srv/agent-os.git'))).toBe(true);
  expect(await toolText(run(),'check')).toMatch(/자동 적용\(upgrade\.autoRelease\): 꺼짐[\s\S]*v1\.1\.0[\s\S]*확인을 시작하지 않습니다/);
  // automatic: the watcher goes on to fetch the tag for the upgrade runner (refused here, so it is recorded as a failed check)
  expect((await call('PUT','/api/upgrade/releases','owner',{auto:true})).json()).toMatchObject({auto:true});
  expect((await call('POST','/api/plugins/agent-update/check','owner',{})).json()).toMatchObject({last:null,releases:{auto:true}});
  for(let i=0;i<200&&!fake.gitCalls.some(args=>args.includes('fetch'));i++)await new Promise(done=>setTimeout(done,10));
  status=await settle();
  expect(fake.gitCalls.some(args=>args.includes('fetch')&&args.some(arg=>arg.includes('refs/tags/v1.1.0')))).toBe(true);
  expect(status.releases.lastResult).toMatchObject({state:'failed'});
  expect(fake.recorded).toEqual([]);
  // revert (back to the previous release) is the owner's, through the same core service
  expect((await call('POST','/api/upgrade/11111111-1111-4111-8111-111111111111/revert','owner',{confirm:'x'})).json()).toMatchObject({reverted:'11111111-1111-4111-8111-111111111111'});
  expect((await call('POST','/api/upgrade/11111111-1111-4111-8111-111111111111/revert','agent',{confirm:'x'})).statusCode).toBe(403);
 });
 it('stops the watcher and hands it back when the plugin is turned off',async()=>{
  const fake=await production(['v1.0.0']);
  await call('POST','/api/plugins/agent-update/disable');
  expect(fake.watcher()).toBeNull();
  expect((await call('GET','/api/upgrade')).statusCode).toBe(404);
 });
});

describe('agent-update panel and tool helpers',()=>{
 it('summarizes the status for the panel',()=>{
  const base:UpdateStatus={installMethod:'npm',applies:true,guidance:'g',settings:{channel:'stable',auto:'check'},last:null,checking:false,applyCommand:'agentos update'};
  const last={at:'t',channel:'stable',distTag:'latest',current:'1.0.0',latest:'1.1.0',available:true,downloaded:null,error:null};
  expect(updateSummary(base)).toBe('아직 확인한 적이 없습니다.');
  expect(updateSummary({...base,last})).toMatch(/새 버전 1\.1\.0/);
  expect(updateSummary({...base,last:{...last,available:false}})).toBe('최신 버전입니다.');
  expect(updateSummary({...base,last:{...last,error:'x'}})).toMatch(/실패/);
  expect(updateSummary({...base,applies:false,guidance:'이미지로 교체'})).toBe('이미지로 교체');
 });
 it('updateTool is a plain function of its deps (no host needed)',async()=>{
  const tool=updateTool({method:'npm',watcher:{status:async()=>({applies:true,settings:{channel:'beta',auto:'off'},last:null,checking:true,intervalHours:24}),checkNow:async()=>{throw new Error('no');}},downloader:()=>({checkNow:async()=>{throw new Error('no');}})},run());
  const result=await tool.execute('1',{action:'status'},undefined as never);
  expect((result.content[0] as {text:string}).text).toMatch(/채널: beta, 자동\(update\.auto\): off[\s\S]*지금 확인 중/);
 });
});
