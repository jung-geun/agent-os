import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import {containerUpdateMessage,detectEdition,detectInstallMethod,editionInfo,resetEditionCache,type EditionProbe} from '../../apps/control/src/edition.ts';
import {containerOrigin,controlListenHost,type AppConfig} from '../../apps/control/src/config.ts';
import {UpgradeService,readProposal,upgradeDirectory,writeProposal} from '../../apps/control/src/upgrade.ts';
import {ReleaseWatcher} from '../../apps/control/src/upgrade-releases.ts';
import {runUpgrade} from '../../scripts/upgrade.ts';
import {packageCommand} from '../../scripts/agentos-cli/update.ts';
import {editionReport,renderEdition} from '../../scripts/agentos-cli/edition.ts';
import {ownerCommand,type OwnerDeps,type OwnerResponse} from '../../scripts/agentos-cli/owner-bootstrap.ts';
import {collectSourceFiles,parseNativeDirs} from '../../scripts/build-npm-package.ts';
import {imageEnvironment} from '../../scripts/services.ts';
import {linuxHostChecks,type LinuxProbe} from '../../scripts/doctor.ts';

/*
 * The Docker image (infra/docker/agentos, docs/editions.md): AGENTOS_EDITION=container runs the Linux native edition with
 * installMethod 'container'; every in-place update path refuses with "replace the image"; Control's listen address and origin
 * overrides exist only there; the first owner is made inside the container (`agentos owner bootstrap`).
 */

const manifestStart='{\n "format": "agentos-package/1",\n "name": "@agentos-ai/agentos"';
function probe(over:{platform?:NodeJS.Platform;env?:NodeJS.ProcessEnv;files?:Record<string,string>;root?:string}={}):EditionProbe{
 const files=over.files??{};
 return {platform:over.platform??'linux',arch:'arm64',env:over.env??{},readText:path=>files[path]??null,exists:path=>path in files,...over.root?{installRoot:over.root}:{}};
}
const globalRoot='/usr/local/lib/node_modules/@agentos-ai/agentos',releaseRoot='/home/u/.local/share/agentos/releases/1.0.0/lib/node_modules/@agentos-ai/agentos';

describe('container detection',()=>{
 afterEach(()=>{resetEditionCache();});
 it('AGENTOS_EDITION=container is the Linux native edition; elsewhere the value is ignored',()=>{
  expect(detectEdition(probe({env:{AGENTOS_EDITION:'container'}}))).toEqual({edition:'linux',source:'env'});
  expect(detectEdition(probe({env:{AGENTOS_EDITION:' Container '}}))).toEqual({edition:'linux',source:'env'});
  expect(detectEdition(probe({env:{AGENTOS_EDITION:'container'},platform:'darwin'}))).toEqual({edition:'macos',source:'platform'});
 });
 it('installMethod container: the image variable, or /.dockerenv with a package run in place; checkouts and AgentOS releases keep theirs',()=>{
  const npmFiles=(root:string)=>({[join(root,'manifest.json')]:manifestStart});
  expect(detectInstallMethod(probe({env:{AGENTOS_EDITION:'container'},root:'/checkout'}))).toBe('container');
  expect(detectInstallMethod(probe({files:{...npmFiles(globalRoot),'/.dockerenv':''},root:globalRoot}))).toBe('container');
  // npm i -g + agentos setup inside a test container: the release layout is managed by agentos update, so it stays npm.
  expect(detectInstallMethod(probe({files:{...npmFiles(releaseRoot),'/.dockerenv':''},root:releaseRoot}))).toBe('npm');
  expect(detectInstallMethod(probe({files:npmFiles(globalRoot),root:globalRoot}))).toBe('npm');
  // A source checkout in a container (scripts/linux-test.sh) is still a source install.
  expect(detectInstallMethod(probe({files:{'/.dockerenv':''},root:'/src'}))).toBe('source');
  // The explicit override wins.
  expect(detectInstallMethod(probe({env:{AGENTOS_EDITION:'container',AGENTOS_INSTALL_METHOD:'source'},root:globalRoot}))).toBe('source');
  // A probe without exists (older callers) never claims container from files.
  expect(detectInstallMethod({env:{},readText:path=>path===join(globalRoot,'manifest.json')?manifestStart:null,installRoot:globalRoot})).toBe('npm');
  const info=editionInfo(probe({env:{AGENTOS_EDITION:'container'},files:{'/etc/os-release':'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n'},root:globalRoot}));
  expect(info).toMatchObject({edition:'linux',source:'env',installMethod:'container',updateMethod:'source'});
 });
 it('agentos edition names the image and how it is updated',async()=>{
  const info=editionInfo(probe({env:{AGENTOS_EDITION:'container'},root:globalRoot}));
  const report=await editionReport({info});
  expect(report.label).toContain('Docker 이미지');
  expect(report.updateHint).toContain('docker pull');
  expect(renderEdition(report).join('\n')).toContain('새 태그로 이미지 교체');
 });
});

describe('listen address and origin overrides',()=>{
 it('AGENT_OS_LISTEN_HOST: 127.0.0.1 by default; 0.0.0.0 / :: only in the image; anything else refused',()=>{
  expect(controlListenHost({})).toBe('127.0.0.1');
  expect(controlListenHost({AGENT_OS_LISTEN_HOST:'127.0.0.1'})).toBe('127.0.0.1');
  expect(controlListenHost({AGENT_OS_LISTEN_HOST:'0.0.0.0',AGENTOS_EDITION:'container'})).toBe('0.0.0.0');
  expect(controlListenHost({AGENT_OS_LISTEN_HOST:'::',AGENTOS_EDITION:'container'})).toBe('::');
  expect(()=>controlListenHost({AGENT_OS_LISTEN_HOST:'0.0.0.0'})).toThrow(/only honoured in the Docker image/);
  expect(()=>controlListenHost({AGENT_OS_LISTEN_HOST:'0.0.0.0',AGENTOS_EDITION:'linux'})).toThrow(AppError);
  expect(()=>controlListenHost({AGENT_OS_LISTEN_HOST:'192.168.1.5',AGENTOS_EDITION:'container'})).toThrow(/must be 127.0.0.1, 0.0.0.0 or ::/);
 });
 it('the supervisor hands the image variables to Control (its clean environment would drop them), never on a native install',()=>{
  expect(imageEnvironment({AGENTOS_EDITION:'container',AGENT_OS_LISTEN_HOST:'0.0.0.0',AGENT_OS_ORIGIN:'http://localhost:4310',SECRET:'x'})).toEqual({AGENTOS_EDITION:'container',AGENT_OS_LISTEN_HOST:'0.0.0.0',AGENT_OS_ORIGIN:'http://localhost:4310'});
  expect(imageEnvironment({AGENTOS_EDITION:'container'})).toEqual({AGENTOS_EDITION:'container'});
  expect(imageEnvironment({AGENTOS_EDITION:'linux',AGENT_OS_LISTEN_HOST:'0.0.0.0'})).toEqual({});
  expect(imageEnvironment({AGENT_OS_ORIGIN:'http://localhost:4310'})).toEqual({});
 });
 it('AGENT_OS_ORIGIN: an http loopback origin, only in the image',()=>{
  expect(containerOrigin({})).toBeUndefined();
  expect(containerOrigin({AGENT_OS_ORIGIN:'http://localhost:14340',AGENTOS_EDITION:'container'})).toBe('http://localhost:14340');
  expect(containerOrigin({AGENT_OS_ORIGIN:'http://127.0.0.1:4310/',AGENTOS_EDITION:'container'})).toBe('http://127.0.0.1:4310');
  expect(containerOrigin({AGENT_OS_ORIGIN:'http://[::1]:4310',AGENTOS_EDITION:'container'})).toBe('http://[::1]:4310');
  expect(()=>containerOrigin({AGENT_OS_ORIGIN:'http://localhost:4310'})).toThrow(/only honoured in the Docker image/);
  for(const bad of ['http://192.168.1.5:4310','http://agentos.example:4310','https://localhost:4310','http://localhost:4310/app','http://user:pw@localhost:4310','not a url'])
   expect(()=>containerOrigin({AGENT_OS_ORIGIN:bad,AGENTOS_EDITION:'container'}),bad).toThrow();
 });
});

describe('in-place updates refuse in the image',()=>{
 let base:string,live:string,privateDir:string,workspace:string,spawned:string[][];
 const write=async(root:string,path:string,text:string)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);};
 const service=(installMethod:'source'|'container')=>new UpgradeService({liveRoot:live,privateDir,workspaceRoot:workspace,edition:'linux',installMethod,spawnRunner:args=>{spawned.push(args);}});
 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-container-'));live=join(base,'live');privateDir=join(base,'private');workspace=join(base,'workspace');spawned=[];
  await mkdir(privateDir,{recursive:true});await mkdir(workspace,{recursive:true});
  await write(live,'apps/control/src/a.ts','export const a=1;\n');await write(live,'package.json','{"name":"agent-os","version":"0.1.0"}\n');await write(live,'tsconfig.json','{}\n');
 },30000);
 afterEach(async()=>{delete process.env.AGENTOS_EDITION;resetEditionCache();await rm(base,{recursive:true,force:true});});
 const refusal={code:'container_image_update',status:409,message:expect.stringContaining('docker pull')};

 it('agentos_upgrade: propose and approve refused with "replace the image"; the status hint says so',async()=>{
  const source=service('source');
  const path=(await source.agentAction({action:'prepare'}) as {path:string}).path;
  await write(path,'apps/control/src/a.ts','export const a=2;\n');
  const proposal=await source.agentAction({action:'propose',summary:'a를 2로'}) as UpgradeProposal;
  const image=service('container');
  for(const work of [image.agentAction({action:'propose',summary:'다시'}),image.approve(proposal.id,{confirm:proposal.confirm})]){
   const error=await work.then(()=>null,(caught:unknown)=>caught);
   expect(error).toBeInstanceOf(AppError);expect(error).toMatchObject(refusal);
  }
  expect(spawned).toEqual([]);
  expect((await readProposal(upgradeDirectory(privateDir,proposal.id))).state).toBe('pending');
  expect((await image.status()).edition).toMatchObject({edition:'linux',installMethod:'container',hint:expect.stringContaining('docker pull')});
 });
 it('the release watcher never looks for tags and says why',async()=>{
  const gitCalls:string[][]=[];
  const watcher=new ReleaseWatcher({upgrade:service('container'),liveRoot:live,home:base,privateDir,git:async args=>{gitCalls.push([...args]);return '';},extract:async()=>{},firstCheckDelayMs:0});
  expect(watcher.applies).toBe(false);
  expect((await watcher.check()).lastResult).toMatchObject({state:'skipped',message:containerUpdateMessage});
  watcher.start();watcher.close();
  expect(gitCalls).toEqual([]);
 });
 it('the upgrade runner refuses and changes nothing',async()=>{
  const source=service('source');
  const path=(await source.agentAction({action:'prepare'}) as {path:string}).path;
  await write(path,'apps/control/src/a.ts','export const a=2;\n');
  const proposal=await source.agentAction({action:'propose',summary:'a를 2로'}) as UpgradeProposal,dir=upgradeDirectory(privateDir,proposal.id);
  await writeProposal(dir,{...proposal,state:'approved'});
  process.env.AGENTOS_EDITION='container';resetEditionCache();
  const runtime={backup:async()=>{throw new Error('must not run');},stop:async()=>{throw new Error('must not run');},verify:async()=>{},build:async()=>{},start:async()=>{},health:async()=>{}};
  const outcome=await runUpgrade({privateDir,home:join(base,'home')} as AppConfig,proposal.id,'run',runtime,live);
  expect(outcome).toMatchObject({state:'failed',message:expect.stringContaining('docker pull')});
  expect(await readFile(join(live,'apps/control/src/a.ts'),'utf8')).toBe('export const a=1;\n');
 });
 it('agentos update and agentos setup refuse in the image',async()=>{
  const lines:string[]=[];const io={out:(text:string)=>{lines.push(text);},err:(text:string)=>{lines.push(text);},tty:false};
  const deps={home:join(base,'home'),root:live,io,env:{AGENTOS_EDITION:'container'}};
  expect(await packageCommand(['update','--check'],deps)).toBe(1);
  expect(lines.join('\n')).toContain('docker pull');
  lines.length=0;
  expect(await packageCommand(['setup'],deps)).toBe(1);
  expect(lines.join('\n')).toContain('agentos owner bootstrap');
 });
});

describe('agentos owner bootstrap',()=>{
 const config={home:'/data',privateDir:'/data/private',controlPort:4310,origin:'http://localhost:14340'} as AppConfig;
 function harness(over:Partial<OwnerDeps>&{owner?:boolean;answer?:OwnerResponse;tty?:boolean;asks?:string[]}={}){
  const sent:{method:string;path:string;headers:Record<string,string>;body?:unknown}[]=[],out:string[]=[],err:string[]=[];
  const asks=[...over.asks??[]];
  const deps:OwnerDeps={home:'/data',io:{out:text=>{out.push(text);},err:text=>{err.push(text);},tty:over.tty??false,...over.tty?{ask:async()=>asks.shift()??''}:{}},
   config:async()=>config,secret:async()=>'bootstrap-proof\n',controlRunning:async()=>true,
   send:async(_config,method,path,headers,body)=>{sent.push({method,path,headers,...body?{body:JSON.parse(body)}:{}});return path==='/api/owner/status'?{status:200,body:JSON.stringify({ownerConfigured:over.owner??false})}:over.answer??{status:201,body:'{"ownerConfigured":true}'};},
   stdinLine:async()=>'a-long-test-passphrase',...over};
  return {deps,sent,out,err};
 }
 it('reads the password from stdin, posts the local proof over loopback with the exact Host/Origin auth.ts demands',async()=>{
  const {deps,sent,out}=harness();
  expect(await ownerCommand(['bootstrap','--username','tester','--name','Test','--password-stdin'],deps)).toBe(0);
  expect(sent[0]).toEqual({method:'GET',path:'/api/owner/status',headers:{host:'localhost:14340'}});
  expect(sent[1]).toEqual({method:'POST',path:'/api/owner/bootstrap',headers:{host:'127.0.0.1:4310',origin:'http://127.0.0.1:4310'},body:{username:'tester',name:'Test',password:'a-long-test-passphrase',secret:'bootstrap-proof'}});
  expect(out.join('\n')).toContain('http://localhost:14340/sign-in');
  expect(out.join('\n')).not.toContain('a-long-test-passphrase');
 });
 it('interactive: asks the name and the hidden password twice; a mismatch changes nothing',async()=>{
  const hidden=['a-long-test-passphrase','a-long-test-passphrase'];
  const ok=harness({tty:true,asks:['tester',''],hidden:async()=>hidden.shift()!});
  expect(await ownerCommand(['bootstrap'],ok.deps)).toBe(0);
  expect(ok.sent[1]?.body).toEqual({username:'tester',password:'a-long-test-passphrase',secret:'bootstrap-proof'});
  const other=['a-long-test-passphrase','something-else-entirely'];
  const bad=harness({tty:true,asks:['tester',''],hidden:async()=>other.shift()!});
  await expect(ownerCommand(['bootstrap'],bad.deps)).rejects.toThrow(/비밀번호 확인이 다릅니다/);
  expect(bad.sent.map(item=>item.path)).toEqual(['/api/owner/status']);
 });
 it('refuses without a running Control, without a secret, when an owner exists, without a terminal, and with bad input',async()=>{
  await expect(ownerCommand(['bootstrap','--username','tester','--password-stdin'],harness({controlRunning:async()=>false}).deps)).rejects.toThrow(/실행 중이 아닙니다/);
  await expect(ownerCommand(['bootstrap','--username','tester','--password-stdin'],harness({secret:async()=>undefined}).deps)).rejects.toThrow(/bootstrap-secret/);
  const owned=harness({owner:true});
  expect(await ownerCommand(['bootstrap','--username','tester','--password-stdin'],owned.deps)).toBe(1);
  expect(owned.sent.map(item=>item.path)).toEqual(['/api/owner/status']);
  await expect(ownerCommand(['bootstrap'],harness().deps)).rejects.toThrow(/터미널이 아닙니다/);
  await expect(ownerCommand(['bootstrap','--password-stdin'],harness().deps)).rejects.toThrow(/--username/);
  await expect(ownerCommand(['bootstrap','--username','x','--password-stdin'],harness().deps)).rejects.toThrow(/3–30자/);
  await expect(ownerCommand(['bootstrap','--username','tester','--password-stdin'],harness({stdinLine:async()=>'short'}).deps)).rejects.toThrow(/12–128자/);
  const refused=harness({answer:{status:403,body:JSON.stringify({error:{message:'Owner setup and recovery require a direct loopback connection'}})}});
  expect(await ownerCommand(['bootstrap','--username','tester','--password-stdin'],refused.deps)).toBe(1);
  expect(refused.err.join('\n')).toContain('direct loopback');
  expect(await ownerCommand([],harness().deps)).toBe(2);
 });
});

describe('doctor in the image',()=>{
 it('xdg-paths checks only the /data home there: root-owned / and no systemd user session are not errors; elsewhere they still are',async()=>{
  const probe=(env:NodeJS.ProcessEnv):Partial<LinuxProbe>=>({env,user:'agentos',uid:940,which:async()=>null,run:async()=>({code:1,stdout:'',stderr:''}),readText:async()=>{throw new Error('EACCES');},
   stat:async path=>path==='/'?{uid:0,mode:0o40755,isDirectory:true,isSymbolicLink:false}:path==='/data'?{uid:940,mode:0o40700,isDirectory:true,isSymbolicLink:false}:undefined});
  const image=new Map((await linuxHostChecks('/data',probe({HOME:'/data/home',AGENTOS_EDITION:'container'}))).map(check=>[check.name,check]));
  expect(image.get('xdg-paths')).toMatchObject({state:'ready',detail:expect.stringContaining('no systemd user session in the container')});
  const native=new Map((await linuxHostChecks('/data',probe({HOME:'/data/home'}))).map(check=>[check.name,check]));
  expect(native.get('xdg-paths')).toMatchObject({state:'error',detail:expect.stringMatching(/\/ is owned by uid 0.*XDG_RUNTIME_DIR/)});
 });
});

describe('npm package build for the image',()=>{
 it('--native-dir PLATFORM=DIR takes helpers built elsewhere',()=>{
  expect(parseNativeDirs(['linux-arm64=/natives'])).toEqual({'linux-arm64':'/natives'});
  expect(parseNativeDirs(['linux-x64=rel'])).toEqual({'linux-x64':resolve('rel')});
  expect(()=>parseNativeDirs(['linux-arm64'])).toThrow(/PLATFORM=DIR/);
  expect(()=>parseNativeDirs(['windows-x64=/n'])).toThrow(/알 수 없는 플랫폼/);
  expect(()=>parseNativeDirs(['linux-arm64=/a','linux-arm64=/b'])).toThrow(/두 번/);
 });
 it('the Docker image and workflow sources are not part of the npm package',async()=>{
  const files=await collectSourceFiles();
  expect(files.some(file=>file.startsWith('infra/docker/')||file.startsWith('infra/github/'))).toBe(false);
  expect(files).toContain('scripts/agentos-cli/owner-bootstrap.ts');
 });
});
