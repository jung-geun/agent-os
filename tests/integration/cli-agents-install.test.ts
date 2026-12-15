import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {CliAgentJobResponse,CliAgentSettings,CliAgentStatus,cliAgentDefinitions} from '@agent-os/contracts/cli-agents';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {assertPinned,compareVersions,fetchLatestVersion,parseVersion} from '../../apps/control/src/cli-agents-install.ts';
import {CliAgentService,registerCliAgentRoutes} from '../../apps/control/src/cli-agents.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';

/*
 * Install / update / auto-update of the CLI agents against a LOCAL fake origin (never the real internet, never the real installers):
 * the test-only `override` option points the pinned download and the release-metadata lookup at 127.0.0.1.
 */

const fakeAgy=`#!/bin/sh
d="\${0%/*}"
case "$1" in
 --version) echo "agy $(/bin/cat "$d/ver")"; exit 0;;
 update) echo "agy: updating"; /usr/bin/env > "$d/update-env.txt"; echo 2.0.0 > "$d/ver"; exit 0;;
 usage) echo '{"plan":"fake"}'; exit 0;;
 -p) /usr/bin/env > "$d/run-env.txt"; : > "$d/run-started"; /bin/sleep 30; exit 0;;
esac
`;
const fakeMuse=`#!/bin/sh
d="\${0%/*}"
case "$1" in
 --version) echo "muse $(/bin/cat "$d/ver")"; exit 0;;
 *) echo "usage: muse exec" >&2; exit 2;;
esac
`;
const agyInstaller=`#!/bin/bash
set -eu
echo "installing agy"
echo "warning: this goes to stderr" >&2
/usr/bin/env > "$HOME/install-env.txt"
pwd > "$HOME/install-cwd.txt"
/bin/mkdir -p "$HOME/.local/bin"
/bin/cat > "$HOME/.local/bin/agy" <<'EOS'
${fakeAgy}EOS
/bin/chmod +x "$HOME/.local/bin/agy"
echo 1.0.0 > "$HOME/.local/bin/ver"
echo "done"
`;
const museInstaller=`#!/usr/bin/env bash
set -eu
/bin/mkdir -p "$HOME/.local/bin"
n=$(/bin/cat "$HOME/.local/bin/count" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$HOME/.local/bin/count"
/bin/cat > "$HOME/.local/bin/muse" <<'EOS'
${fakeMuse}EOS
/bin/chmod +x "$HOME/.local/bin/muse"
echo "1.4.$((27+n))-R1.1" > "$HOME/.local/bin/ver"
echo "Installed muse (run $n)"
`;
const sleepInstaller=`#!/bin/bash
echo "starting"
/bin/sleep 30 &
echo $! > "$HOME/gc.pid"
echo "waiting"
wait
`;
const slowInstaller=`#!/bin/bash
echo "first line"
/bin/sleep 1.5
echo "second line"
`;

interface Origin {url:string;port:number;scripts:Map<string,string>;hits:Map<string,number>;latest:Map<string,string>;latestStatus:{value:number};close():Promise<void>}
async function startOrigin():Promise<Origin>{
 const scripts=new Map<string,string>([['/agy-install.sh',agyInstaller],['/muse-install.sh',museInstaller],['/sleep.sh',sleepInstaller],['/slow.sh',slowInstaller]]);
 const hits=new Map<string,number>(),latest=new Map<string,string>([['antigravity','2.0.0'],['muse-code','1.4.29-R1.1']]),latestStatus={value:200};
 let port=0;
 const server:Server=createServer((request,response)=>{
  const path=(request.url??'').split('?')[0]!;
  hits.set(path,(hits.get(path)??0)+1);
  if(path==='/redirect-other'){response.writeHead(302,{location:`http://localhost:${port}/agy-install.sh`}).end();return;}
  if(path==='/redirect-same'){response.writeHead(302,{location:'/agy-install.sh'}).end();return;}
  if(path==='/redirect-https'){response.writeHead(302,{location:'https://example.com/install.sh'}).end();return;}
  if(path==='/html'){response.writeHead(200,{'content-type':'text/html'}).end('<html>error</html>');return;}
  if(path==='/huge'){response.writeHead(200,{'content-type':'text/plain'}).end('#!/bin/bash\n'+'#'.repeat(600*1024));return;}
  const match=/^\/latest\/(.+)$/.exec(path);
  if(match){if(latestStatus.value!==200){response.writeHead(latestStatus.value).end('nope');return;}response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({version:latest.get(match[1]!),channel:'x'}));return;}
  const script=scripts.get(path);
  if(script===undefined){response.writeHead(404).end();return;}
  response.writeHead(200,{'content-type':'application/x-sh'}).end(script);
 });
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
 port=(server.address() as AddressInfo).port;
 return {url:`http://127.0.0.1:${port}`,port,scripts,hits,latest,latestStatus,close:()=>new Promise<void>(done=>{server.closeAllConnections();server.close(()=>done());})};
}

const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const until=async(check:()=>boolean|Promise<boolean>,ms=10_000)=>{for(const end=Date.now()+ms;Date.now()<end;await new Promise(done=>setTimeout(done,40)))if(await check())return true;return check();};
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');

let root='',home='',origin:Origin,store:PrivateStore;
const secret='AGENTOS_TEST_SECRET';
beforeEach(async()=>{
 root=await realpath(await mkdtemp(join(tmpdir(),'cli-install-')));home=join(root,'home');
 await Promise.all([mkdir(home),mkdir(join(root,'empty'))]);
 store=new PrivateStore(join(root,'private'));await store.initialize();
 origin=await startOrigin();process.env[secret]='s3cret-value';process.env.GEMINI_API_KEY='gemini-key-from-env';
});
afterEach(async()=>{delete process.env[secret];delete process.env.GEMINI_API_KEY;await origin.close();await rm(root,{recursive:true,force:true});});

const make=(extra:Record<string,unknown>={})=>new CliAgentService(store,{pathEnv:join(root,'empty'),home,override:{allowInsecureHttp:true,installerUrl:id=>origin.url+(id==='antigravity'?'/agy-install.sh':'/muse-install.sh'),latestUrl:id=>origin.url+'/latest/'+id},...extra});

describe('download pinning',()=>{
 it('accepts only https (or the test http origin) on a pinned host without credentials or odd ports',()=>{
  const real={hosts:['antigravity.google'],allowHttp:false};
  expect(assertPinned('https://antigravity.google/cli/install.sh',real).hostname).toBe('antigravity.google');
  for(const bad of ['http://antigravity.google/cli/install.sh','https://evil.example/cli/install.sh','https://antigravity.google.evil.example/x','https://user:pw@antigravity.google/x','https://antigravity.google:8443/x','file:///etc/passwd','not a url'])expect(()=>assertPinned(bad,real),bad).toThrow();
  expect(assertPinned('http://127.0.0.1:9/x',{hosts:['127.0.0.1'],allowHttp:true}).port).toBe('9');
  // The shipped definitions pin the vendors' hosts and nothing else.
  expect(cliAgentDefinitions.antigravity.installer).toMatchObject({url:'https://antigravity.google/cli/install.sh',hosts:['antigravity.google']});
  expect(cliAgentDefinitions['muse-code'].installer).toMatchObject({url:'https://dev.meta.ai/install.sh',hosts:['dev.meta.ai']});
 });

 it('follows a redirect on the same host but refuses one to another host, to https elsewhere, an HTML page and an oversized file — and runs nothing',async()=>{
  const service=make({override:{allowInsecureHttp:true,installerUrl:()=>origin.url+'/redirect-same'}});
  await service.startJob('antigravity','install');
  const ok=await service.jobDone('antigravity');
  expect(ok).toMatchObject({state:'succeeded',sha256:sha(agyInstaller)});
  await rm(join(home,'.local'),{recursive:true,force:true});await rm(join(home,'install-env.txt'),{force:true});
  const cases:[string,RegExp][]=[['/redirect-other',/공식 호스트가 아닌 주소/],['/redirect-https',/공식 호스트가 아닌 주소/],['/html',/셸 스크립트가 아닙니다/],['/huge',/한도를 넘었|너무 큽니다/],['/missing',/404/]];
  for(const [path,message] of cases){
   const blocked=make({override:{allowInsecureHttp:true,installerUrl:()=>origin.url+path}});
   await blocked.startJob('antigravity','install');
   const job=await blocked.jobDone('antigravity');
   expect(job?.state,path).toBe('failed');expect(job?.message,path).toMatch(message);expect(job?.sha256).toBeNull();
  }
  expect(existsSync(join(home,'install-env.txt'))).toBe(false);
  // Only the allowed redirect reached the script; the refused hops never fetched it.
  expect(origin.hits.get('/agy-install.sh')).toBe(1);
 });

 it('reads the latest version from the release metadata, validates its shape and says "확인 불가" instead of guessing',async()=>{
  const override={allowInsecureHttp:true,latestUrl:(id:string)=>origin.url+'/latest/'+id};
  expect(await fetchLatestVersion(cliAgentDefinitions.antigravity,{override})).toBe('2.0.0');
  expect(await fetchLatestVersion(cliAgentDefinitions['muse-code'],{override})).toBe('1.4.29-R1.1');
  origin.latest.set('antigravity','<script>');
  await expect(fetchLatestVersion(cliAgentDefinitions.antigravity,{override})).rejects.toThrow(/버전을 읽지 못했습니다/);
  origin.latestStatus.value=500;
  const service=make();
  await service.status('antigravity');
  const status=await service.checkLatest('antigravity',true);
  expect(status.versions).toMatchObject({latest:null,updateAvailable:null});
  expect(status.versions.latestDetail).toMatch(/최신 버전 확인 불가/);
 });

 it('compares versions on the parts both carry',()=>{
  expect(parseVersion('agy 1.5.29 (build 3)')).toBe('1.5.29');expect(parseVersion('muse 1.4.28-R10562.1')).toBe('1.4.28-R10562.1');expect(parseVersion('weird')).toBeNull();
  expect(compareVersions('1.5.30','1.5.29')).toBeGreaterThan(0);expect(compareVersions('1.5.29','1.5.29')).toBe(0);expect(compareVersions('1.4.9','1.4.28')).toBeLessThan(0);
  expect(compareVersions('1.4.28-R10562.1','1.4.28')).toBe(0);expect(compareVersions('1.4.29-R1','1.4.28-R99999')).toBeGreaterThan(0);
 });
});

describe('install and update jobs',()=>{
 it('downloads the script, logs its SHA-256 and size, runs it with a minimal environment, then re-detects version and path',async()=>{
  const service=make();
  expect((await service.status('antigravity',true)).installed).toBe(false);
  const started=await service.startJob('antigravity','install');
  expect(started).toMatchObject({kind:'install',state:'running',trigger:'owner'});
  const job=(await service.jobDone('antigravity'))!;
  expect(job).toMatchObject({state:'succeeded',exitCode:0,sha256:sha(agyInstaller),scriptBytes:Buffer.byteLength(agyInstaller)});
  const log=job.lines.join('\n');
  expect(log).toContain('SHA-256 '+sha(agyInstaller));expect(log).toContain('installing agy');expect(log).toContain('warning: this goes to stderr');
  expect(job.status).toMatchObject({installed:true,binaryPath:join(home,'.local','bin','agy'),version:'agy 1.0.0',versions:{installed:'1.0.0'}});
  expect(job.message).toContain('설치됨');
  // The status is re-detected, also without the job.
  expect(await service.status('antigravity')).toMatchObject({installed:true,versions:{installed:'1.0.0'}});
  // Minimal environment: no Control secrets, HOME set, no TTY hints, runs in a scratch directory.
  const env=await readFile(join(home,'install-env.txt'),'utf8');
  expect(env).not.toContain('s3cret-value');expect(env).not.toContain('GEMINI_API_KEY');expect(env).not.toContain(secret);
  expect(env).toContain('HOME='+home);expect(env).toContain('TERM=dumb');expect(env).toContain('CI=1');expect(env).toMatch(/^PATH=.*\/usr\/bin/m);
  expect((await readFile(join(home,'install-cwd.txt'),'utf8')).trim()).not.toBe(home);
  expect(job.status).toBeTruthy();CliAgentStatus.parse(job.status);
  // Installed already / nothing to update are refused clearly.
  await expect(service.startJob('antigravity','install')).rejects.toMatchObject({status:409});
  await expect(service.startJob('muse-code','update')).rejects.toMatchObject({status:409});
 });

 it('streams progress while the script runs: a poll in the middle sees the first line and not the second',async()=>{
  origin.scripts.set('/agy-install.sh',slowInstaller);
  const service=make();
  await service.startJob('antigravity','install');
  let seen:{lines:string[];next:number}|undefined;
  await until(()=>{const job=service.job('antigravity',0)!;if(job.lines.some(line=>line==='first line')){seen=job;return true;}return false;});
  expect(seen).toBeTruthy();
  const mid=service.job('antigravity',0)!;
  expect(mid.state).toBe('running');expect(mid.lines).not.toContain('second line');
  // Incremental read: only what came after `next`.
  await service.jobDone('antigravity');
  const rest=service.job('antigravity',seen!.next)!;
  expect(rest.lines).toContain('second line');expect(rest.lines).not.toContain('first line');expect(rest.from).toBe(seen!.next);
 },20_000);

 it('stops at the time limit and kills everything the script started',async()=>{
  origin.scripts.set('/agy-install.sh',sleepInstaller);
  const service=make({installTimeoutMs:1000});
  const started=Date.now();
  await service.startJob('antigravity','install');
  const job=(await service.jobDone('antigravity'))!;
  expect(job.state).toBe('timeout');expect(job.message).toMatch(/시간 한도/);
  expect(Date.now()-started).toBeLessThan(12_000);
  const grandchild=Number((await readFile(join(home,'gc.pid'),'utf8')).trim());
  expect(await until(()=>!alive(grandchild))).toBe(true);
 },20_000);

 it('cancels a running install: process group killed, job cancelled, nothing installed',async()=>{
  origin.scripts.set('/agy-install.sh',sleepInstaller);
  const service=make();
  await service.startJob('antigravity','install');
  expect(await until(()=>existsSync(join(home,'gc.pid')))).toBe(true);
  await until(()=>service.job('antigravity')!.lines.includes('waiting'));
  const grandchild=Number((await readFile(join(home,'gc.pid'),'utf8')).trim());
  expect(alive(grandchild)).toBe(true);
  service.cancelJob('antigravity');
  const job=(await service.jobDone('antigravity'))!;
  expect(job.state).toBe('cancelled');
  expect(await until(()=>!alive(grandchild))).toBe(true);
  expect((await service.status('antigravity',true)).installed).toBe(false);
  // A second install can start after the cancelled one.
  origin.scripts.set('/agy-install.sh',agyInstaller);
  await service.startJob('antigravity','install');
  expect((await service.jobDone('antigravity'))?.state).toBe('succeeded');
 },25_000);

 it('refuses a second job while one runs and any job for a workspace-restricted agent',async()=>{
  origin.scripts.set('/agy-install.sh',slowInstaller);
  const service=make();
  await service.startJob('antigravity','install');
  await expect(service.startJob('antigravity','install')).rejects.toMatchObject({status:409});
  service.cancelJob('antigravity');await service.jobDone('antigravity');
  const restricted=make({scope:async()=>'workspace' as const});
  await expect(restricted.startJob('muse-code','install')).rejects.toMatchObject({status:403});
 });

 it('updates with the documented command (agy update) and with the official installer where no command exists (muse)',async()=>{
  const service=make();
  await service.startJob('antigravity','install');await service.jobDone('antigravity');
  let status=await service.checkLatest('antigravity',true);
  expect(status.versions).toMatchObject({installed:'1.0.0',latest:'2.0.0',updateAvailable:true});
  expect(status.official).toMatchObject({updateMethod:'command',updateCommand:'agy update'});
  await service.startJob('antigravity','update');
  const job=(await service.jobDone('antigravity'))!;
  expect(job).toMatchObject({kind:'update',state:'succeeded',message:'업데이트 완료: 1.0.0 → 2.0.0'});
  expect(job.lines).toContain('agy: updating');
  expect(job.sha256).toBeNull();// no installer download for the command path
  expect(job.status?.versions).toMatchObject({installed:'2.0.0',updateAvailable:false});
  const updateEnv=await readFile(join(home,'.local','bin','update-env.txt'),'utf8');
  expect(updateEnv).not.toContain('s3cret-value');expect(updateEnv).toContain('HOME='+home);
  // Muse: update re-runs the downloaded official installer (a new SHA-256 line, a new run).
  await service.startJob('muse-code','install');
  expect((await service.jobDone('muse-code'))?.status?.versions.installed).toBe('1.4.28-R1.1');
  status=await service.checkLatest('muse-code',true);
  expect(status.versions).toMatchObject({latest:'1.4.29-R1.1',updateAvailable:true});
  expect(status.official.updateMethod).toBe('installer');
  await service.startJob('muse-code','update');
  const museJob=(await service.jobDone('muse-code'))!;
  expect(museJob).toMatchObject({state:'succeeded',sha256:sha(museInstaller),message:'업데이트 완료: 1.4.28-R1.1 → 1.4.29-R1.1'});
  expect(museJob.lines.join('\n')).toContain('Installed muse (run 2)');
 },30_000);
});

describe('auto-update',()=>{
 let clock=0;
 const fakeAgyHome=async(version:string)=>{
  const bin=join(home,'.local','bin');await mkdir(bin,{recursive:true});
  await writeFile(join(bin,'agy'),fakeAgy);await chmod(join(bin,'agy'),0o755);await writeFile(join(bin,'ver'),version+'\n');
 };
 beforeEach(()=>{clock=Date.parse('2026-12-11T00:00:00Z');});
 const makeClocked=()=>make({now:()=>clock});

 it('is off by default: no lookup, no state, nothing started',async()=>{
  await fakeAgyHome('1.0.0');
  const service=makeClocked();
  expect(CliAgentSettings.parse({}).autoUpdate).toBe(false);
  expect((await service.status('antigravity',true)).autoUpdate).toEqual({enabled:false,lastCheckAt:null,lastResult:null,lastUpdateAt:null});
  await service.autoUpdateTick();
  expect(origin.hits.get('/latest/antigravity')).toBeUndefined();
  expect(service.job('antigravity')).toBeNull();
  expect(await readFile(join(home,'.local','bin','ver'),'utf8')).toBe('1.0.0\n');
 });

 it('waits while a CLI run is active (idle only), then checks once per 24 h and updates when newer',async()=>{
  await fakeAgyHome('1.0.0');
  const service=makeClocked();
  const saved=await service.updateSettings('antigravity',{autoUpdate:true});
  expect(saved.settings.autoUpdate).toBe(true);
  // A CLI child is running: the pass records nothing and does not look anything up.
  const controller=new AbortController();
  const work=join(root,'work');await mkdir(work);
  const running=service.runChild('antigravity',{prompt:'x',cwd:work,scope:'host',signal:controller.signal});
  expect(await until(()=>existsSync(join(home,'.local','bin','run-started')))).toBe(true);
  expect(service.isIdle()).toBe(false);
  await service.autoUpdateTick();
  expect(origin.hits.get('/latest/antigravity')).toBeUndefined();
  expect((await service.status('antigravity')).autoUpdate.lastCheckAt).toBeNull();
  expect(await readFile(join(home,'.local','bin','ver'),'utf8')).toBe('1.0.0\n');
  controller.abort();await running;
  expect(service.isIdle()).toBe(true);
  // Idle now: one lookup, newer version → `agy update` runs as an automatic job.
  await service.autoUpdateTick();
  expect(origin.hits.get('/latest/antigravity')).toBe(1);
  let status=await service.status('antigravity');
  expect(status.autoUpdate).toMatchObject({enabled:true,lastCheckAt:new Date(clock).toISOString(),lastUpdateAt:new Date(clock).toISOString()});
  expect(status.autoUpdate.lastResult).toContain('1.0.0 → 2.0.0');
  expect(service.job('antigravity')).toMatchObject({trigger:'auto',kind:'update',state:'succeeded'});
  // Within 24 h: no new lookup.
  clock+=23*3600_000;
  await service.autoUpdateTick();
  expect(origin.hits.get('/latest/antigravity')).toBe(1);
  // After 24 h: checks again, already current.
  clock+=2*3600_000;
  await service.autoUpdateTick();
  expect(origin.hits.get('/latest/antigravity')).toBe(2);
  status=await service.status('antigravity');
  expect(status.autoUpdate.lastResult).toBe('최신 버전입니다 (2.0.0)');
  // The record survives a new service instance (persisted next to the settings).
  expect((await makeClocked().status('antigravity')).autoUpdate.lastResult).toBe('최신 버전입니다 (2.0.0)');
 },30_000);

 it('records "확인 불가" when the vendor lookup fails and does not update',async()=>{
  await fakeAgyHome('1.0.0');
  origin.latestStatus.value=503;
  const service=makeClocked();
  await service.updateSettings('antigravity',{autoUpdate:true});
  await service.autoUpdateTick();
  expect((await service.status('antigravity')).autoUpdate.lastResult).toMatch(/최신 버전 확인 불가/);
  expect(await readFile(join(home,'.local','bin','ver'),'utf8')).toBe('1.0.0\n');
 });
});

describe('install routes',()=>{
 const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
 const who=(headers:Headers)=>{
  const kind=headers.get('x-who')??'';
  if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
  if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
  if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
  throw new AppError('unauthorized','login required',401);
 };
 let app:FastifyInstance;
 const base='/api/native-agent/cli-agents/antigravity';
 beforeEach(async()=>{
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):error instanceof ZodError?reply.code(422).send({error:{code:'invalid_input'}}):reply.code(500).send({message:String(error)}));
  registerCliAgentRoutes(app,{service:make(),auth});await app.ready();
 });
 afterEach(async()=>{await app.close();});

 it('are all classified deny, and agents, delegated owners and anonymous callers are refused before anything runs',async()=>{
  const requests:[string,string][]=[['POST',base+'/install'],['POST',base+'/update'],['GET',base+'/job'],['POST',base+'/job/cancel'],['POST',base+'/latest']];
  for(const [method,url] of requests){
   expect(agentRoutePolicy(method,url.replace('/antigravity/',  '/:id/')),method+' '+url).toBe('deny');
   for(const whoIs of ['agent','delegated'])expect((await app.inject({method:method as 'GET',url,headers:{'x-who':whoIs},...method==='POST'?{payload:{}}:{}})).statusCode,whoIs+' '+url).toBe(403);
   expect((await app.inject({method:method as 'GET',url,...method==='POST'?{payload:{}}:{}})).statusCode,'anon '+url).toBe(401);
  }
  expect(existsSync(join(home,'.local'))).toBe(false);
  expect(origin.hits.size).toBe(0);
 });

 it('lets the owner install over the API and poll the log by sequence number',async()=>{
  const started=CliAgentJobResponse.parse((await app.inject({method:'POST',url:base+'/install',headers:{'x-who':'owner'},payload:{}})).json());
  expect(started.job).toMatchObject({kind:'install',engine:'antigravity'});
  expect(await until(async()=>CliAgentJobResponse.parse((await app.inject({method:'GET',url:base+'/job?from=0',headers:{'x-who':'owner'}})).json()).job?.state==='succeeded')).toBe(true);
  const done=CliAgentJobResponse.parse((await app.inject({method:'GET',url:base+'/job?from=0',headers:{'x-who':'owner'}})).json()).job!;
  const tail=CliAgentJobResponse.parse((await app.inject({method:'GET',url:base+'/job?from='+(done.next-1),headers:{'x-who':'owner'}})).json()).job!;
  expect(tail.lines).toHaveLength(1);expect(done.status?.installed).toBe(true);
  expect((await app.inject({method:'GET',url:base+'/job?from=abc',headers:{'x-who':'owner'}})).statusCode).toBe(422);
  expect((await app.inject({method:'POST',url:base+'/install',headers:{'x-who':'owner'},payload:{}})).statusCode).toBe(409);
  const latest=CliAgentStatus.parse((await app.inject({method:'POST',url:base+'/latest?refresh=1',headers:{'x-who':'owner'},payload:{}})).json());
  expect(latest.versions).toMatchObject({installed:'1.0.0',latest:'2.0.0',updateAvailable:true});
  expect((await app.inject({method:'POST',url:'/api/native-agent/cli-agents/other/install',headers:{'x-who':'owner'},payload:{}})).statusCode).toBe(422);
 },20_000);
});
