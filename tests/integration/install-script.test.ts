import {execFileSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {chmod,mkdir,mkdtemp,readFile,readlink,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {createServer,type IncomingMessage,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest';

/*
 * scripts/install.sh (README "바로 설치", docs/release.md C): against a fake GitHub (web + API), a fake nodejs.org and a
 * file:// folder, with fake release bundles whose agentos.mjs only records what it was asked. Every run gets its own HOME,
 * AGENT_OS_HOME and bin folder under a temporary directory, and a PATH without the developer's node, gh or agentos:
 * nothing of this machine's AgentOS, services or ~/.local/bin is touched.
 */

const script=resolve(import.meta.dirname,'../../scripts/install.sh');
const realNode=process.execPath;
const token='test-token-not-real-0123';
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const platforms=['darwin-arm64','linux-arm64','linux-x64'] as const;

let root:string,assets:string,server:Server,base:string;
const files=new Map<string,Buffer>();   // URL path → body
let requests:{method:string;url:string;authorization?:string;accept?:string}[]=[];
let badSum=false,badNodeSum=false;

/** The fake agentos.mjs of a bundle: records its arguments; `setup` makes <home>/current; `--version` prints the version. */
const fakeLauncher=(version:string)=>`#!/usr/bin/env node
import {appendFileSync,existsSync,symlinkSync,realpathSync} from 'node:fs';
import {dirname,join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
const args=process.argv.slice(2),root=dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const at=args.indexOf('--home'),home=at>=0?args[at+1]:process.env.AGENT_OS_HOME;
appendFileSync(join(home,'calls.log'),JSON.stringify({version:${JSON.stringify(version)},args,stdinTTY:Boolean(process.stdin.isTTY)})+'\\n');
if(args[0]==='setup'&&!existsSync(join(home,'current')))symlinkSync(relative(home,root),join(home,'current'));
if(args[0]==='--version')console.log('agentos ${version}');
`;

async function makeBundle(version:string,platform:string,into:string){
 const dir=join(root,'build',version+'-'+platform),top='agentos-'+version+'-'+platform,pkg=join(dir,top,'lib','node_modules','@agentos-ai','agentos');
 await mkdir(join(pkg,'bin'),{recursive:true});
 await writeFile(join(pkg,'bin','agentos.mjs'),fakeLauncher(version));await chmod(join(pkg,'bin','agentos.mjs'),0o755);
 await writeFile(join(pkg,'package.json'),JSON.stringify({name:'@agentos-ai/agentos',version}));
 await writeFile(join(dir,top,'bundle.json'),JSON.stringify({format:'agentos-bundle/1',name:'@agentos-ai/agentos',version,platform,node:'>=24.22.1 <25',nodeVersion:'24.22.1'}));
 execFileSync('tar',['-czf',join(into,top+'.tar.gz'),'-C',dir,top],{env:{...process.env,COPYFILE_DISABLE:'1'}});
}
const sums=(dir:string,names:string[])=>names.map(name=>sha(readFileSync(join(dir,name)))+'  '+name).join('\n')+'\n';

beforeAll(async()=>{
 root=await realpath(await mkdtemp(join(tmpdir(),'agentos-install-test-')));
 assets=join(root,'assets');await mkdir(assets,{recursive:true});
 for(const version of ['9.9.8','9.9.9'])for(const platform of platforms)await makeBundle(version,platform,assets);
 // A fake Node tarball: bin/node runs this test's Node (24.22.1+), so the installer can use what it "downloaded".
 for(const platform of ['darwin-arm64','linux-arm64']){
  const name='node-v24.22.1-'+platform,dir=join(root,'node-build',name,'bin');
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,'node'),'#!/bin/sh\nexec "'+realNode+'" "$@"\n');await chmod(join(dir,'node'),0o755);
  execFileSync('tar',['-czf',join(root,'node-build',name+'.tar.gz'),'-C',join(root,'node-build'),name],{env:{...process.env,COPYFILE_DISABLE:'1'}});
  files.set('/node/v24.22.1/'+name+'.tar.gz',readFileSync(join(root,'node-build',name+'.tar.gz')));
 }
 files.set('/node/v24.22.1/SHASUMS256.txt',Buffer.from(sums(join(root,'node-build'),['node-v24.22.1-darwin-arm64.tar.gz','node-v24.22.1-linux-arm64.tar.gz'])));
 for(const version of ['9.9.8','9.9.9']){
  const names=platforms.map(platform=>'agentos-'+version+'-'+platform+'.tar.gz');
  const list=sums(assets,names);
  for(const name of names)files.set('/gh/acme/agentos/releases/download/v'+version+'/'+name,readFileSync(join(assets,name)));
  files.set('/gh/acme/agentos/releases/download/v'+version+'/SHA256SUMS',Buffer.from(list));
 }
 await writeFile(join(assets,'SHA256SUMS'),sums(assets,platforms.map(platform=>'agentos-9.9.9-'+platform+'.tar.gz')));
 server=createServer((request,response)=>{
  const url=new URL(request.url!,'http://x');
  requests.push({method:request.method!,url:url.pathname,...request.headers.authorization?{authorization:request.headers.authorization}:{},...request.headers.accept?{accept:String(request.headers.accept)}:{}});
  const send=(status:number,body:Buffer|string='',headers:Record<string,string>={})=>{response.writeHead(status,headers);response.end(body);};
  if(url.pathname==='/gh/acme/agentos/releases/latest')return send(302,'',{location:'/gh/acme/agentos/releases/tag/v9.9.9'});
  if(url.pathname.startsWith('/gh/acme/agentos/releases/tag/'))return send(200,'release page');
  if(url.pathname.startsWith('/gh/acme/private/'))return send(404,'Not Found');
  // The API of the private repository: only with the token; assets only as application/octet-stream (a redirect to storage).
  if(url.pathname.startsWith('/api/repos/acme/private/')){
   if(request.headers.authorization!=='Bearer '+token)return send(404,'{"message":"Not Found"}');
   const rest=url.pathname.slice('/api/repos/acme/private/'.length);
   const release=(version:string)=>JSON.stringify({tag_name:'v'+version,assets:[...platforms.map((platform,index)=>({id:Number(version.replaceAll('.',''))*10+index,name:'agentos-'+version+'-'+platform+'.tar.gz'})),{id:Number(version.replaceAll('.',''))*10+9,name:'SHA256SUMS'}]});
   if(rest==='releases/latest')return send(200,release('9.9.9'),{'content-type':'application/json'});
   const tag=/^releases\/tags\/v(.+)$/.exec(rest);if(tag)return ['9.9.8','9.9.9'].includes(tag[1]!)?send(200,release(tag[1]!)):send(404,'{}');
   const asset=/^releases\/assets\/(\d+)$/.exec(rest);
   if(asset){
    if(request.headers.accept!=='application/octet-stream')return send(200,'{"json":"metadata, not the file"}');
    const id=Number(asset[1]),version=String(Math.floor(id/10)).split('').join('.'),index=id%10;
    const name=index===9?'SHA256SUMS':'agentos-'+version+'-'+platforms[index]+'.tar.gz';
    return send(302,'',{location:'/storage/v'+version+'/'+name});
   }
   return send(404,'{}');
  }
  const storage=/^\/storage\/(v[^/]+)\/(.+)$/.exec(url.pathname);
  const key=storage?'/gh/acme/agentos/releases/download/'+storage[1]+'/'+storage[2]:url.pathname;
  let body=files.get(key);
  if(body&&badSum&&key.endsWith('/SHA256SUMS'))body=Buffer.from(body.toString().replace(/^[0-9a-f]{64}/gm,'0'.repeat(64)));
  if(body&&badNodeSum&&key.endsWith('/SHASUMS256.txt'))body=Buffer.from(body.toString().replace(/^[0-9a-f]{64}/gm,'f'.repeat(64)));
  return body?send(200,body):send(404,'Not Found');
 });
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
 base='http://127.0.0.1:'+(server.address() as {port:number}).port;
},120_000);
afterAll(async()=>{await new Promise(done=>server.close(done));await rm(root,{recursive:true,force:true});});

interface Run {code:number;stdout:string;stderr:string;home:string;user:string;bin:string}
let counter=0;
/** One install.sh run with uname/id shims and its own HOME. `node` false: no node on PATH (the installer must fetch one). */
async function install(options:{args?:string[];env?:Record<string,string>;os?:string;arch?:string;node?:boolean;uid?:string;scratch?:string}={}):Promise<Run>{
 const scratch=options.scratch??join(root,'run-'+(++counter));
 const user=join(scratch,'user'),home=join(scratch,'home'),bin=join(scratch,'bin'),shims=join(scratch,'shims');
 await mkdir(user,{recursive:true});await mkdir(shims,{recursive:true});
 await writeFile(join(shims,'uname'),'#!/bin/sh\ncase "$1" in -s) echo '+(options.os??'Darwin')+' ;; -m) echo '+(options.arch??'arm64')+' ;; *) /usr/bin/uname "$@" ;; esac\n');
 await writeFile(join(shims,'id'),'#!/bin/sh\nif [ "$1" = -u ]; then echo '+(options.uid??'501')+'; else /usr/bin/id "$@"; fi\n');
 // sysctl: never "translated" (the shimmed uname decides).
 await writeFile(join(shims,'sysctl'),'#!/bin/sh\necho 0\n');
 // Never use a developer's installed gh; the explicit fake tokens below cover authenticated requests.
 await writeFile(join(shims,'gh'),'#!/bin/sh\nexit 1\n');
 for(const shim of ['uname','id','sysctl','gh'])await chmod(join(shims,shim),0o755);
 if(options.node!==false){await mkdir(join(shims,'nodebin'),{recursive:true});await writeFile(join(shims,'nodebin','node'),'#!/bin/sh\nexec "'+realNode+'" "$@"\n');await chmod(join(shims,'nodebin','node'),0o755);}
 const env={HOME:user,PATH:shims+(options.node===false?'':':'+join(shims,'nodebin'))+':/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:scratch,AGENT_OS_HOME:home,AGENTOS_BIN_DIR:bin,
  AGENTOS_GITHUB_URL:base+'/gh',AGENTOS_GITHUB_API:base+'/api',AGENTOS_NODE_MIRROR:base+'/node',AGENTOS_RELEASE_REPO:'acme/agentos',...options.env};
 return await new Promise(done=>{
  const child=spawn('/bin/sh',[script,...options.args??[]],{env,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
  child.stdin.end();   // like `curl … | sh`: stdin is a pipe, not a terminal
  child.on('close',code=>done({code:code??1,stdout,stderr,home,user,bin}));
 });
}
const calls=async(home:string)=>(await readFile(join(home,'calls.log'),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as {version:string;args:string[];stdinTTY:boolean});
const assetRequests=()=>requests.filter(item=>/agentos-[^/]+\.tar\.gz$/.test(item.url)||/\/releases\/assets\//.test(item.url));

describe('scripts/install.sh',()=>{
 beforeEach(()=>{requests=[];badSum=false;badNodeSum=false;});

 it('is POSIX sh and passes shellcheck when it is installed',()=>{
  execFileSync('/bin/sh',['-n',script]);
  let shellcheck:string|null=null;
  for(const candidate of ['/opt/homebrew/bin/shellcheck','/usr/local/bin/shellcheck','/usr/bin/shellcheck','/tmp/tools/shellcheck'])if(existsSync(candidate)){shellcheck=candidate;break;}
  if(shellcheck)execFileSync(shellcheck,['-s','sh',script]);
 });

 it('installs the latest public release for this Mac (darwin-arm64): checksum, releases/<version>, current, launcher, no token sent',async()=>{
  const run=await install();
  expect(run.code,run.stderr+run.stdout).toBe(0);
  expect(assetRequests().map(item=>item.url)).toEqual(['/gh/acme/agentos/releases/download/v9.9.9/agentos-9.9.9-darwin-arm64.tar.gz']);
  expect(requests.some(item=>item.authorization)).toBe(false);
  expect(run.stdout).toContain('체크섬 확인: agentos-9.9.9-darwin-arm64.tar.gz');
  expect(existsSync(join(run.home,'releases','9.9.9','bundle.json'))).toBe(true);
  expect(await readlink(join(run.home,'current'))).toBe('releases/9.9.9/lib/node_modules/@agentos-ai/agentos');
  const [setup]=await calls(run.home);
  expect(setup!.args).toEqual(['setup','--home',run.home,'--no-configure']);
  expect(setup!.stdinTTY).toBe(false);
  expect(run.stdout).toContain('agentos setup --vault');
  expect(run.stdout).toContain('agentos up');
  // The launcher runs <home>/current (custom home: AGENT_OS_HOME is kept in it).
  const launcher=await readFile(join(run.bin,'agentos'),'utf8');
  expect(launcher).toContain('agentos-install-launcher');
  const version=execFileSync(join(run.bin,'agentos'),['--version'],{env:{HOME:run.user,PATH:dirname(realNode)+':/usr/bin:/bin'}}).toString();
  expect(version.trim()).toBe('agentos 9.9.9');
 },60_000);

 it.each([['Linux','aarch64','linux-arm64'],['Linux','x86_64','linux-x64']])('detects %s %s as %s',async(os,arch,platform)=>{
  const run=await install({os,arch});
  expect(run.code,run.stderr).toBe(0);
  expect(assetRequests().map(item=>item.url)).toEqual(['/gh/acme/agentos/releases/download/v9.9.9/agentos-9.9.9-'+platform+'.tar.gz']);
  expect(JSON.parse(await readFile(join(run.home,'releases','9.9.9','bundle.json'),'utf8')).platform).toBe(platform);
 },60_000);

 it('refuses unsupported platforms and root',async()=>{
  const intel=await install({os:'Darwin',arch:'x86_64'});
  expect(intel.code).not.toBe(0);expect(intel.stderr).toContain('Intel Mac');
  const riscv=await install({os:'Linux',arch:'riscv64'});
  expect(riscv.code).not.toBe(0);expect(riscv.stderr).toContain('아키텍처');
  const rootRun=await install({uid:'0'});
  expect(rootRun.code).not.toBe(0);expect(rootRun.stderr).toContain('sudo');
  expect(assetRequests()).toEqual([]);
 },60_000);

 it('refuses a bundle whose checksum does not match SHA256SUMS and leaves nothing installed',async()=>{
  badSum=true;
  const run=await install();
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain('체크섬이 다릅니다');
  expect(existsSync(join(run.home,'releases','9.9.9'))).toBe(false);
  expect(existsSync(join(run.home,'current'))).toBe(false);
  expect(existsSync(join(run.bin,'agentos'))).toBe(false);
 },60_000);

 it('private repository: the token goes only to the API (as a header, never in output), assets via asset id + octet-stream',async()=>{
  const denied=await install({env:{AGENTOS_RELEASE_REPO:'acme/private'}});
  expect(denied.code).not.toBe(0);
  expect(denied.stderr).toContain('GH_TOKEN');
  requests=[];
  const run=await install({env:{AGENTOS_RELEASE_REPO:'acme/private',GH_TOKEN:token}});
  expect(run.code,run.stderr+run.stdout).toBe(0);
  const api=requests.filter(item=>item.url.startsWith('/api/'));
  expect(api.map(item=>item.url)).toEqual(['/api/repos/acme/private/releases/latest','/api/repos/acme/private/releases/assets/9999','/api/repos/acme/private/releases/assets/9990']);
  expect(api.every(item=>item.authorization==='Bearer '+token)).toBe(true);
  expect(api.slice(1).every(item=>item.accept==='application/octet-stream')).toBe(true);
  expect(requests.filter(item=>item.url.startsWith('/gh/'))).toEqual([]);
  expect(run.stdout+run.stderr).not.toContain(token);
  expect(existsSync(join(run.home,'releases','9.9.9','bundle.json'))).toBe(true);
  // GITHUB_TOKEN works too, with --version.
  requests=[];
  const pinned=await install({env:{AGENTOS_RELEASE_REPO:'acme/private',GITHUB_TOKEN:token},args:['--version','v9.9.8']});
  expect(pinned.code,pinned.stderr).toBe(0);
  expect(requests[0]!.url).toBe('/api/repos/acme/private/releases/tags/v9.9.8');
 },60_000);

 it('a release already there is not downloaded again; a newer one is added beside the current one',async()=>{
  const scratch=join(root,'twice');
  const first=await install({scratch,args:['--version','9.9.8']});
  expect(first.code,first.stderr).toBe(0);
  expect(assetRequests()).toHaveLength(1);
  requests=[];
  const again=await install({scratch,args:['--version','9.9.8']});
  expect(again.code,again.stderr).toBe(0);
  expect(again.stdout).toContain('이미 받아 두었습니다');
  expect(assetRequests()).toEqual([]);
  requests=[];
  const newer=await install({scratch});
  expect(newer.code,newer.stderr).toBe(0);
  expect(existsSync(join(newer.home,'releases','9.9.9','bundle.json'))).toBe(true);
  expect(await readlink(join(newer.home,'current'))).toBe('releases/9.9.8/lib/node_modules/@agentos-ai/agentos');
  expect(newer.stdout).toContain('agentos update --version 9.9.9');
  // --update hands the switch to the current release's `agentos update`.
  const updated=await install({scratch,args:['--update']});
  expect(updated.code,updated.stderr).toBe(0);
  expect((await calls(updated.home)).at(-1)).toMatchObject({version:'9.9.8',args:['update','--home',updated.home,'--version','9.9.9','--yes']});
 },90_000);

 it('redownloads an older, non-local bundle and delegates the downgrade to the current release',async()=>{
  const scratch=join(root,'older');
  const first=await install({scratch,args:['--version','9.9.9']});
  expect(first.code,first.stderr).toBe(0);
  expect(existsSync(join(first.home,'releases','9.9.8'))).toBe(false);
  requests=[];
  const older=await install({scratch,args:['--version','9.9.8','--update']});
  expect(older.code,older.stderr).toBe(0);
  expect(assetRequests().map(request=>request.url)).toEqual([expect.stringContaining('/v9.9.8/agentos-9.9.8-')]);
  expect((await calls(older.home)).at(-1)).toMatchObject({version:'9.9.9',args:['update','--home',older.home,'--version','9.9.8','--yes']});
 },90_000);

 it('fetches Node 24.22.1 (checksum checked) into <home>/runtime/node when none is on PATH, and refuses a bad Node checksum',async()=>{
  badNodeSum=true;
  const bad=await install({node:false});
  expect(bad.code).not.toBe(0);
  expect(bad.stderr).toContain('체크섬이 다릅니다: node-v24.22.1-darwin-arm64.tar.gz');
  expect(existsSync(join(bad.home,'runtime','node','node-v24.22.1-darwin-arm64'))).toBe(false);
  badNodeSum=false;requests=[];
  const run=await install({node:false});
  expect(run.code,run.stderr+run.stdout).toBe(0);
  expect(requests.map(item=>item.url).filter(url=>url.startsWith('/node/'))).toEqual(['/node/v24.22.1/SHASUMS256.txt','/node/v24.22.1/node-v24.22.1-darwin-arm64.tar.gz']);
  expect(existsSync(join(run.home,'runtime','node','node-v24.22.1-darwin-arm64','bin','node'))).toBe(true);
  // The launcher finds that pinned Node without any node on PATH.
  const version=execFileSync(join(run.bin,'agentos'),['--version'],{env:{HOME:run.user,PATH:'/usr/bin:/bin'}}).toString();
  expect(version.trim()).toBe('agentos 9.9.9');
 },60_000);

 it('installs from a plain folder (AGENTOS_RELEASE_BASE_URL file://) with the version taken from SHA256SUMS; --vault runs the full setup',async()=>{
  const vault=join(root,'vault-a');
  const run=await install({env:{AGENTOS_RELEASE_BASE_URL:'file://'+assets},args:['--vault',vault]});
  expect(run.code,run.stderr+run.stdout).toBe(0);
  expect(requests).toEqual([]);
  expect(existsSync(join(run.home,'releases','9.9.9','bundle.json'))).toBe(true);
  expect((await calls(run.home))[0]!.args).toEqual(['setup','--home',run.home,'--vault',vault]);
  expect(run.stdout).not.toContain('agentos setup --vault');
 },60_000);

 it('never replaces an agentos command it did not write',async()=>{
  const scratch=join(root,'foreign');
  await mkdir(join(scratch,'bin'),{recursive:true});
  await writeFile(join(scratch,'bin','agentos'),'#!/bin/sh\necho mine\n');
  const run=await install({scratch});
  expect(run.code,run.stderr).toBe(0);
  expect(await readFile(join(scratch,'bin','agentos'),'utf8')).toBe('#!/bin/sh\necho mine\n');
  expect(run.stdout).toContain('바꾸지 않았습니다');
 },60_000);

 it('replaces a link to a source install\'s launcher, records where it pointed and prints how to put it back; other links stay',async()=>{
  const scratch=join(root,'source-link'),source=join(scratch,'code','agent-os');
  await mkdir(join(source,'scripts','bin'),{recursive:true});await mkdir(join(scratch,'bin'),{recursive:true});
  await writeFile(join(source,'scripts','bin','agentos'),'#!/bin/sh\necho source\n');await chmod(join(source,'scripts','bin','agentos'),0o755);
  await symlink(join(source,'scripts','bin','agentos'),join(scratch,'bin','agentos'));
  const run=await install({scratch});
  expect(run.code,run.stderr).toBe(0);
  expect(await readFile(join(scratch,'bin','agentos'),'utf8')).toContain('agentos-install-launcher');
  expect((await readFile(join(run.home,'update','cli-previous'),'utf8')).trim()).toBe(join(source,'scripts','bin','agentos'));
  expect(run.stdout).toContain("되돌리기: ln -sfn '"+join(source,'scripts','bin','agentos')+"' '"+join(scratch,'bin','agentos')+"'");
  // A link to something that is not an AgentOS launcher is left alone.
  const other=join(root,'other-link');
  await mkdir(join(other,'bin'),{recursive:true});await symlink('/usr/bin/true',join(other,'bin','agentos'));
  const kept=await install({scratch:other});
  expect(kept.code,kept.stderr).toBe(0);
  expect(await readlink(join(other,'bin','agentos'))).toBe('/usr/bin/true');
  expect(kept.stdout).toContain('바꾸지 않았습니다');
 },60_000);

 it('a home already run by a source install: points to agentos switch-install instead of agentos up (records or the LaunchAgent)',async()=>{
  // A live service record of another install (this test's own pid stands in for its Control).
  const scratch=join(root,'owned'),home=join(scratch,'home'),source='/opt/code/agent-os';
  await mkdir(join(home,'private'),{recursive:true});
  await writeFile(join(home,'private','control-process.json'),JSON.stringify({pid:process.pid,started:'x',command:'node',executable:'node',entry:source+'/apps/control/src/main.ts',home}));
  const run=await install({scratch});
  expect(run.code,run.stderr).toBe(0);
  expect(run.stdout).toContain('이 홈은 지금 '+source+' 의 소스 설치가 돌리고 있습니다');
  expect(run.stdout).toContain('agentos switch-install --dry-run');
  expect(run.stdout).not.toContain('# 시작 (웹 콘솔');
  // Only a LaunchAgent of this home (no live record): the same.
  const viaUnit=join(root,'owned-unit'),unitHome=join(viaUnit,'home'),user=join(viaUnit,'user');
  await mkdir(join(user,'Library','LaunchAgents'),{recursive:true});
  await writeFile(join(user,'Library','LaunchAgents','ai.agent-os.control.plist'),'<plist><dict><key>ProgramArguments</key><array><string>/node</string><string>/srv/agent-os-dev/scripts/agent-os.ts</string><string>up</string><string>--home</string><string>'+unitHome+'</string></array></dict></plist>');
  const second=await install({scratch:viaUnit});
  expect(second.code,second.stderr).toBe(0);
  expect(second.stdout).toContain('이 홈은 지금 /srv/agent-os-dev 의 소스 설치가 돌리고 있습니다');
  // A dead record of another install, and a unit of another home: the usual next steps.
  const free=join(root,'not-owned'),freeHome=join(free,'home');
  await mkdir(join(freeHome,'private'),{recursive:true});
  await writeFile(join(freeHome,'private','control-process.json'),JSON.stringify({pid:999999,started:'x',command:'node',executable:'node',entry:source+'/apps/control/src/main.ts',home:freeHome}));
  const third=await install({scratch:free});
  expect(third.code,third.stderr).toBe(0);
  expect(third.stdout).not.toContain('switch-install');
  expect(third.stdout).toContain('agentos up');
 },90_000);
});
