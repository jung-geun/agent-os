import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PACKAGE_MANIFEST_FORMAT,PACKAGE_NAME,UpdateSettings,periodicCheckOf} from '@agent-os/contracts/npm-package';
import {PrivateStore,initializeConfig} from '../../apps/control/src/config.ts';
import {PluginHost} from '../../apps/control/src/plugin-host.ts';
import {registerPluginRoutes} from '../../apps/control/src/plugin-routes.ts';
import {PackageUpdateWatcher,writeUpdateSettings} from '../../apps/control/src/package-update.ts';
import {ReleaseWatcher} from '../../apps/control/src/upgrade-releases.ts';
import {keptReleases,switchCompat} from '../../apps/control/src/update-service.ts';
import type {FetchLike} from '../../apps/control/src/package-registry.ts';
import {UpdateProgressRecorder} from '../../apps/control/src/update-progress.ts';

/*
 * One update feature (설정 › 업데이트, docs/install.md §3) on temporary homes with a fake registry; nothing is downloaded, installed or
 * restarted (what would start `agentos update` is a recorder):
 *  - automatic updates are off on a new install only: a stored value stays, an older install without one behaves as before;
 *  - which kept releases may read the database; the owner-only, CSRF-guarded apply and rollback routes, one at a time.
 */
const pluginRoot=fileURLToPath(new URL('../../apps/control/src/plugins/',import.meta.url));
let base='',home='',vault='';
beforeEach(async()=>{base=await mkdtemp(join(tmpdir(),'aos-unified-'));home=join(base,'home');vault=join(base,'vault');await mkdir(vault);await mkdir(home);});
afterEach(()=>rm(base,{recursive:true,force:true}));

const latest='1.1.0';
const registry=(asked:string[]):FetchLike=>async url=>{
 asked.push(url);
 return {ok:true,status:200,json:async()=>({name:PACKAGE_NAME,'dist-tags':{latest},versions:{[latest]:{version:latest,dist:{tarball:'https://r.test/a.tgz',integrity:'sha512-x'}},'1.0.0':{version:'1.0.0',dist:{tarball:'https://r.test/b.tgz',integrity:'sha512-x'}}}}),arrayBuffer:async()=>{throw new Error('nothing is downloaded in this test');}};
};
const manifest=(version:string)=>JSON.stringify({format:PACKAGE_MANIFEST_FORMAT,name:PACKAGE_NAME,version,builtAt:'2026-12-01T00:00:00.000Z',sourceHash:'0'.repeat(64),node:'>=24',packageJson:'0'.repeat(64),platforms:[],files:{}});
/** A kept release under <home>/releases with its migrations. */
async function release(version:string,migrations:Record<string,string>={}){
 const root=join(home,'releases',version,'lib','node_modules',...PACKAGE_NAME.split('/'));
 await mkdir(join(root,'packages','db','migrations'),{recursive:true});
 await writeFile(join(root,'package.json'),JSON.stringify({name:PACKAGE_NAME,version}));await writeFile(join(root,'manifest.json'),manifest(version));
 for(const [name,text] of Object.entries(migrations))await writeFile(join(root,'packages','db','migrations',name),text);
 return root;
}
const activate=(root:string)=>symlink(root,join(home,'current'));
async function database(applied:string[]){
 await mkdir(join(home,'private'),{recursive:true,mode:0o700});
 const db=new DatabaseSync(join(home,'private','agent-os.db'));db.exec('CREATE TABLE aos_migrations(name text)');
 for(const name of applied)db.prepare('INSERT INTO aos_migrations VALUES(?)').run(name);
 db.close();
}
const store=()=>new PrivateStore(join(home,'private'));
const stored=async(name:string)=>JSON.parse(await store().get(name)??'null') as unknown;
/** An install made before new installs stored their choice: configured, without the two files. */
async function olderInstall(){
 await initializeConfig(vault,home);
 for(const name of ['package-update-settings.json','upgrade-releases.json'])await rm(join(home,'private',name));
}

describe('automatic updates: off for a new install, unchanged for an existing one',()=>{
 const scheduled=async()=>{
  const asked:string[]=[],applied:string[]=[];
  const root=await release('1.0.0');
  const watcher=new PackageUpdateWatcher({home,root,store:store(),fetch:registry(asked),installMethod:'npm',env:{AGENTOS_NPM_REGISTRY:'https://r.test/'},apply:({version})=>{applied.push(version);}});
  return {settings:(await watcher.status()).settings,check:await watcher.check(),asked,applied};
 };
 const releaseAuto=async()=>new ReleaseWatcher({upgrade:{} as never,liveRoot:base,home,privateDir:join(home,'private'),git:async()=>{throw new Error('no git');},extract:async()=>undefined}).status().then(status=>status.auto);

 it('new install: off is stored; it still looks and tells, and neither downloads nor applies',async()=>{
  await initializeConfig(vault,home);
  expect(await stored('package-update-settings.json')).toEqual({channel:'stable',auto:'off',periodicCheck:true});
  expect(await stored('upgrade-releases.json')).toEqual({auto:false});
  const seen=await scheduled();
  expect(seen.settings).toMatchObject({auto:'off'});
  expect(seen.check).toMatchObject({latest,available:true,downloaded:null,applying:null,error:null});
  expect(seen.applied).toEqual([]);
  expect(await releaseAuto()).toBe(false);
 });
 it('stored apply stays apply — and so does every other stored value — when setup runs again and when other keys are written',async()=>{
  await olderInstall();
  await store().set('package-update-settings.json',JSON.stringify({channel:'stable',auto:'apply'}));
  await store().set('upgrade-releases.json',JSON.stringify({auto:true}));
  await initializeConfig(vault,home);
  expect(await stored('package-update-settings.json')).toEqual({channel:'stable',auto:'apply'});
  expect(await releaseAuto()).toBe(true);
  expect(await writeUpdateSettings(store(),{keepReleases:4})).toMatchObject({auto:'apply',keepReleases:4});
  // A stored off never looked by itself; it still does not.
  await store().set('package-update-settings.json',JSON.stringify({channel:'stable',auto:'off'}));
  const off=await scheduled();
  expect(off.check).toMatchObject({latest:null});expect(off.asked).toEqual([]);
  await store().set('upgrade-releases.json',JSON.stringify({auto:false}));
  expect(await releaseAuto()).toBe(false);
 });
 it('existing install without a value: package installs look and tell (check), source installs apply release tags, as before; setup again changes nothing',async()=>{
  await olderInstall();
  await initializeConfig(vault,home);
  expect(await store().get('package-update-settings.json')).toBeUndefined();
  expect(await store().get('upgrade-releases.json')).toBeUndefined();
  const seen=await scheduled();
  expect(seen.settings).toEqual({channel:'stable',auto:'check'});
  expect(seen.check).toMatchObject({latest,available:true,downloaded:null,applying:null});
  expect(await releaseAuto()).toBe(true);
  // A lost config.json over a database that is still there is not a new install either.
  await rm(join(home,'private','config.json'));await database([]);
  await initializeConfig(vault,home);
  expect(await store().get('package-update-settings.json')).toBeUndefined();
  expect(periodicCheckOf(UpdateSettings.parse({}))).toBe(true);
 });
 it('a new version is told once across restarts; periodicCheck=false stops the scheduled look while auto does not act',async()=>{
  await initializeConfig(vault,home);
  const root=await release('1.0.0'),asked:string[]=[];
  const make=()=>new PackageUpdateWatcher({home,root,store:store(),fetch:registry(asked),installMethod:'npm',env:{AGENTOS_NPM_REGISTRY:'https://r.test/'}});
  await make().check();
  const notice=await make().notice();
  expect(notice).toMatchObject({id:'available:'+latest,kind:'available'});
  await make().dismissNotice(notice!.id);await make().check();
  expect(await make().notice()).toBeNull();
  await writeUpdateSettings(store(),{periodicCheck:false});asked.length=0;
  await make().check();expect(asked).toEqual([]);
  expect(await make().checkNow({apply:false})).toMatchObject({latest});
 });
});

describe('which release may read the database',()=>{
 it('additive migrations allow going back; any other, or one whose file is gone, does not',async()=>{
  const old=await release('1.0.0',{'0001_init.sql':'CREATE TABLE a(x);'});
  const now=await release('1.2.0',{'0001_init.sql':'CREATE TABLE a(x);','0002_add.sql':'-- aos:compat expand\nCREATE TABLE b(y);','0003_drop.sql':'ALTER TABLE a DROP COLUMN x;'});
  const going=(applied:string[]|null)=>switchCompat({home,current:{version:'1.2.0',root:now},target:{version:'1.0.0',root:old},applied});
  expect(await going(['0001_init.sql','0002_add.sql'])).toMatchObject({downgrade:true,ok:true,migrations:['0002_add.sql']});
  expect(await going(['0001_init.sql','0002_add.sql','0003_drop.sql'])).toMatchObject({ok:false,breaking:[{name:'0003_drop.sql'}]});
  expect(await going(['0001_init.sql','0009_unknown.sql'])).toMatchObject({ok:false,breaking:[{name:'0009_unknown.sql'}]});
  // The database cannot be read: what the running release ships decides.
  expect(await going(null)).toMatchObject({ok:false});
 });
 it('going up is not refused over a migration neither release ships',async()=>{
  const now=await release('1.0.0',{'0001_init.sql':'CREATE TABLE a(x);'}),next=await release('1.1.0',{'0001_init.sql':'CREATE TABLE a(x);','0002_drop.sql':'DROP TABLE a;'});
  expect(await switchCompat({home,current:{version:'1.0.0',root:now},target:{version:'1.1.0',root:next},applied:['0001_init.sql','0099_dev.sql']})).toMatchObject({downgrade:false,ok:true,migrations:[]});
 });
 it('lists the kept releases with their verdict and the one rollback picks',async()=>{
  await release('1.0.0',{});await release('1.1.0',{'0001_drop.sql':'DROP TABLE a;'});
  await activate(await release('1.2.0',{'0001_drop.sql':'DROP TABLE a;'}));await database(['0001_drop.sql']);
  await mkdir(join(home,'update'));await writeFile(join(home,'update','state.json'),JSON.stringify({current:'1.2.0',previous:'1.1.0',successfulRuns:['1.2.0','1.1.0']}));
  const kept=await keptReleases(home);
  expect(kept).toMatchObject({current:'1.2.0',previous:'1.1.0',rollbackTarget:'1.1.0',keep:2});
  expect(Object.fromEntries(kept.items.map(item=>[item.version,item.compat?.ok??null]))).toEqual({'1.2.0':null,'1.1.0':true,'1.0.0':false});
 });
});

describe('owner routes of the update screen',()=>{
 const csrf='t';
 const who=(headers:Headers)=>{
  const kind=headers.get('x-who');
  if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
  if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
  throw new AppError('unauthorized','login required',401);
 };
 const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>{const principal=who(headers);if(headers.get('x-csrf')!==csrf)throw new AppError('csrf','CSRF',403);return principal;}};
 let app:FastifyInstance,started:string[]=[];
 beforeEach(async()=>{
  await initializeConfig(vault,home);
  await release('1.0.0');await release('1.1.0',{'0001_drop.sql':'DROP TABLE a;'});
  const root=await release('1.2.0',{'0001_drop.sql':'DROP TABLE a;','0002_add.sql':'-- aos:compat expand\nCREATE TABLE b(y);'});
  await activate(root);await database(['0001_drop.sql','0002_add.sql']);started=[];
  const host=new PluginHost({root:pluginRoot,privateStore:store(),dataRoot:join(base,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'npm',edition:'macos',devEnvironment:false},auth,
   services:{'host-bridge:package-update':{home,store:store(),root,fetch:registry([]),installMethod:'npm',env:{AGENTOS_NPM_REGISTRY:'https://r.test/'},firstCheckDelayMs:3_600_000,
    operate:async({kind,version}:{kind:string;version:string})=>{started.push(kind+' '+version);},apply:()=>{started.push('auto');}},docker:{proxy:{},createHost:()=>({})}}});
  app=Fastify();app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code(500).send({error:{code:'internal_error'}}));
  await host.load();host.register(app);registerPluginRoutes(app,{plugins:host,auth});await app.ready();await host.start();
 });
 afterEach(()=>app.close());
 const call=(method:'GET'|'POST'|'PUT',path:string,payload?:object,headers:Record<string,string>={'x-who':'owner','x-csrf':csrf})=>app.inject({method,url:'/api/plugins/agent-update'+path,headers,...payload?{payload}:{}});

 it('apply, rollback, settings and dismiss need the owner and the CSRF token; the agent gets nothing',async()=>{
  const mutations=[['POST','/apply',{version:'1.3.0'}],['POST','/rollback',{version:'1.1.0',acknowledge:true}],['PUT','/settings',{auto:'apply'}],['POST','/notice/dismiss',{id:'x'}],['POST','/check',{}]] as const;
  for(const [method,path,body] of mutations){
   expect((await call(method,path,body,{'x-who':'agent','x-csrf':csrf})).statusCode,path).toBe(403);
   expect((await call(method,path,body,{'x-who':'owner'})).statusCode,path).toBe(403);
   expect((await call(method,path,body,{})).statusCode,path).toBe(401);
  }
  for(const path of ['/status','/progress','/releases','/notice'])expect((await call('GET',path,undefined,{'x-who':'agent'})).statusCode,path).toBe(403);
  expect(started).toEqual([]);expect(await stored('package-update-settings.json')).toMatchObject({auto:'off'});
 });
 it('goes back only to a kept release that can read the database, acknowledged',async()=>{
  expect((await call('GET','/status')).json()).toMatchObject({settings:{auto:'off',periodicCheck:true,keepReleases:2},kept:{current:'1.2.0'}});
  expect((await call('POST','/rollback',{version:'1.1.0'})).statusCode).toBe(422);
  const refused=await call('POST','/rollback',{version:'1.0.0',acknowledge:true});
  expect(refused.statusCode).toBe(409);expect(refused.json().error).toMatchObject({code:'rollback_incompatible'});expect(refused.json().error.message).toContain('0001_drop.sql');
  expect((await call('POST','/rollback',{version:'0.9.0',acknowledge:true})).json().error.code).toBe('rollback_unavailable');
  expect((await call('POST','/rollback',{version:'1.2.0',acknowledge:true})).json().error.code).toBe('rollback_unavailable');
  // --force is not offered on the web.
  expect((await call('POST','/rollback',{version:'1.0.0',acknowledge:true,force:true})).statusCode).toBe(422);
  expect(started).toEqual([]);
  expect((await call('POST','/rollback',{version:'1.1.0',acknowledge:true})).json().operation).toMatchObject({kind:'rollback',version:'1.1.0'});
  expect(started).toEqual(['rollback 1.1.0']);
 });
 it('starts one operation at a time: two clicks, one already started, or `agentos update` in a terminal',async()=>{
  const both=await Promise.all([call('POST','/apply',{version:'1.3.0'}),call('POST','/apply',{version:'1.4.0'})]);
  expect(both.map(reply=>reply.statusCode).sort()).toEqual([200,409]);expect(started).toHaveLength(1);
  expect((await call('POST','/rollback',{version:'1.1.0',acknowledge:true})).json().error.code).toBe('update_in_progress');
  await rm(join(home,'update','operation.json'));await writeFile(join(home,'update','update.lock'),String(process.pid));
  expect((await call('POST','/apply',{version:'1.3.0'})).json().error.code).toBe('update_in_progress');
  expect(started).toHaveLength(1);
  expect((await call('POST','/apply',{version:'../../x'})).statusCode).toBe(422);
 });
 it('/progress: the stages an updater wrote, the version that answers (not the installed one), and no path or pid of this machine',async()=>{
  expect((await call('GET','/progress')).json()).toMatchObject({format:1,running:'1.2.0',update:null,drain:null,blocked:null});
  const recorder=await UpdateProgressRecorder.begin(home,{kind:'apply',trigger:'automatic',from:'1.2.0',to:'1.3.0'});
  recorder.stage('download');recorder.download(30,120);await recorder.handOver();
  // Someone else's update (here an automatic one): refused with where it is, as the screen says beside its disabled buttons.
  await writeFile(join(home,'update','update.lock'),String(process.pid));
  const refused=(await call('POST','/apply',{version:'1.3.0'})).json().error;
  expect(refused.code).toBe('update_in_progress');expect(refused.message).toContain('1.3.0 설치가 진행 중입니다(다운로드 25%');
  await new Promise(done=>setTimeout(done,1_050));
  const reply=await call('GET','/progress');
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.json()).toMatchObject({running:'1.2.0',update:{trigger:'automatic',state:'running',download:{received:30,total:120}}});
  // The switch of <home>/current does not make this process another version.
  await rm(join(home,'current'));await activate(join(home,'releases','1.1.0','lib','node_modules',...PACKAGE_NAME.split('/')));
  await recorder.finish('failed','npm install 실패: '+home+'/releases/1.3.0/x /Users/someone/Library/Application Support/AgentOS/update https://dl.test/a.tgz?token=abcdef0123456789 Authorization: Bearer '+'a1B2'.repeat(12));
  await new Promise(done=>setTimeout(done,1_050));
  const ended=(await call('GET','/progress')).json();
  expect(ended.running).toBe('1.2.0');expect(ended.update.state).toBe('failed');expect(ended.update.reason).toContain('<홈>/releases/1.3.0/x');
  for(const hidden of [home,'/Users/','abcdef0123456789','a1B2a1B2','"pid"'])expect(JSON.stringify(ended),hidden).not.toContain(hidden);
  // The results /status tells are cleaned the same way.
  await writeFile(join(home,'update','state.json'),JSON.stringify({last:{at:new Date().toISOString(),from:'1.2.0',to:'1.3.0',outcome:'failed',error:'x '+home+'/releases'}}));
  expect((await call('GET','/status')).json().installed.last.error).toBe('x <홈>/releases');
 });
 it('"새 버전 확인" only looks, even with apply stored; settings change only what is sent',async()=>{
  expect((await call('PUT','/settings',{keepReleases:5})).json().settings).toMatchObject({auto:'off',periodicCheck:true,keepReleases:5});
  expect((await call('PUT','/settings',{auto:'nightly'})).statusCode).toBe(422);
  expect((await call('PUT','/settings',{auto:'apply'})).statusCode).toBe(200);
  await call('POST','/check',{});
  expect(started).toEqual([]);
  expect(JSON.parse(await readFile(join(home,'private','package-update-settings.json'),'utf8'))).toMatchObject({auto:'apply',keepReleases:5});
 });
});
