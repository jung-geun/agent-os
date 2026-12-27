import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,symlink,utimes,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {CliOverview} from '@agent-os/contracts/local-cli';
import {ControlClient} from '../../scripts/agentos-cli/client.ts';
import {runDoctor,type DoctorReport} from '../../scripts/agentos-cli/doctor.ts';
import {applyFix,autoFix,FixRefused} from '../../scripts/agentos-cli/doctor-fix.ts';
import {cliLinkState,installCli,uninstallCli} from '../../scripts/agentos-cli/install-cli.ts';
import {main} from '../../scripts/agentos.ts';
import {renderSystemdUnit,systemdUnitPath} from '../../scripts/services.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';

/*
 * agentos doctor against a temporary AgentOS home and a fake Control on loopback: every check reads only, and every fix refuses
 * what is not safe (a live pid, another install's services, a missing confirmation word, a runner still at work).
 */

const root=resolve(import.meta.dirname,'../..');
const run=promisify(execFile);
const token='aos_cli_'+'t'.repeat(43);
const overview:CliOverview={diskScan:{configured:'rust',warning:true,summary:'Rust → TS: 응답 시간 초과'},agent:{enabled:true,connectionId:randomUUID(),model:'gpt-test',blocker:null,memory:{state:'ready',detail:''}},
 discord:{enabled:true,tokenSet:false,state:'error',botName:null,error:'토큰 없음',warning:null},
 models:[{id:randomUUID(),label:'OpenAI',providerId:'openai',status:'configured',models:4}],
 upgrade:{busy:false,items:[],releases:null}};

async function freePort(){const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();await new Promise<void>(done=>server.close(()=>done()));if(!address||typeof address==='string')throw new Error('no port');return address.port;}
async function writePrivate(dir:string,name:string,value:string){await writeFile(join(dir,name),value,{mode:0o600});await chmod(join(dir,name),0o600);}
const proposal=(id:string,state:string)=>({id,proposer:'agent',summary:'테스트 업그레이드',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+3600_000).toISOString(),decidedAt:null,files:[],totalBytes:0,migrations:[],manifestHash:'a'.repeat(64),confirm:'b'.repeat(12),state,steps:[],result:null});
const check=(report:DoctorReport,id:string)=>report.checks.find(item=>item.id===id);

describe('agentos doctor',()=>{
 let home:string,user:string,privateDir:string,port:number,server:Server,requests:{url:string;auth:string|undefined}[];
 beforeEach(async()=>{
  home=await realpath(await mkdtemp(join(tmpdir(),'agentos-home-')));user=await realpath(await mkdtemp(join(tmpdir(),'agentos-user-')));privateDir=join(home,'private');
  await mkdir(privateDir,{mode:0o700});await mkdir(join(home,'vault'));
  port=await freePort();requests=[];
  await writePrivate(privateDir,'config.json',JSON.stringify({vault:join(home,'vault'),controlPort:port,mem0Port:port+1,gatewayPort:port+2}));
  await writePrivate(privateDir,'auth-secret','x'.repeat(32));
  await writePrivate(privateDir,'cli-owner-token',token);
  server=createServer((request,response)=>{
   requests.push({url:request.url??'',auth:request.headers.authorization});
   if(request.url==='/api/health'||request.url==='/health/ready'){response.writeHead(200,{'content-type':'application/json'}).end('{"ok":true}');return;}
   if(request.url==='/api/cli/overview'){
    if(request.headers.authorization!=='Bearer '+token){response.writeHead(401,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'unauthorized',message:'토큰'}}));return;}
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(overview));return;
   }
   response.writeHead(404).end();
  });
  await new Promise<void>(done=>server.listen(port,'127.0.0.1',done));
 });
 afterEach(async()=>{await new Promise<void>(done=>server.close(()=>done()));await rm(home,{recursive:true,force:true});await rm(user,{recursive:true,force:true});});
 const doctor=(processes:string[]=[])=>runDoctor({home,root,userHome:user,skipHostTools:true,env:{PATH:'/usr/bin:/bin'},processes:async()=>processes});
 const deps=(extra:Partial<Parameters<typeof applyFix>[1]>={})=>({home,root,userHome:user,env:{PATH:'/usr/bin:/bin'},processes:async()=>[] as string[],...extra});

 it('reports the native job runner and explains fallback when it cannot execute',async()=>{
  const installation=join(user,'install'),path=join(installation,'.build','job-runner','job-runner');
  const checkRunner=async()=>check(await runDoctor({home,root:installation,userHome:user,skipHostTools:true,env:{PATH:'/usr/bin:/bin'},processes:async()=>[]}),'job-runner');
  expect(await checkRunner()).toMatchObject({state:'warn',detail:expect.stringContaining('Node')});
  await mkdir(dirname(path),{recursive:true});await writeFile(path,'#!/bin/sh\nexit 0\n',{mode:0o600});
  expect(await checkRunner()).toMatchObject({state:'warn',detail:expect.stringContaining('Node')});
  await chmod(path,0o700);
  expect(await checkRunner()).toMatchObject({state:'ok',detail:expect.stringContaining('Rust')});
 });

 it('reports Control health, the API overview (no secrets) and the missing services with a start fix',async()=>{
  const report=await doctor();
  expect(check(report,'config')?.state).toBe('ok');
  expect(check(report,'control:health')).toMatchObject({state:'ok'});
  expect(check(report,'control:ready')).toMatchObject({state:'ok'});
  expect(check(report,'cli-token')).toMatchObject({state:'ok'});
  expect(check(report,'agent')).toMatchObject({state:'ok',detail:expect.stringContaining('gpt-test')});
  expect(check(report,'discord')).toMatchObject({state:'error',detail:expect.stringContaining('토큰 없음')});
  expect(check(report,'models')).toMatchObject({state:'ok'});
  expect(check(report,'service:control')).toMatchObject({state:'error',fix:{kind:'start-services',safe:true}});
  expect(check(report,'permissions')?.state).toBe('ok');
  expect(check(report,'database')?.state).toBe('info');
  expect(check(report,'disk')?.state).toMatch(/ok|warn|error/);
  expect(report.summary.error).toBeGreaterThan(0);
  // The token is sent to Control and never appears in the report.
  expect(report.checks.find(item=>item.id==='disk-scan')).toMatchObject({state:'warn',detail:'Rust → TS: 응답 시간 초과'});
  expect(requests.find(item=>item.url==='/api/cli/overview')?.auth).toBe('Bearer '+token);
  expect(JSON.stringify(report)).not.toContain(token);
 });
 it('on Linux checks the systemd user unit instead of the LaunchAgent; macOS keeps the LaunchAgent check',async()=>{
  const mac=await runDoctor({home,root,userHome:user,skipHostTools:true,env:{PATH:'/usr/bin:/bin'},processes:async()=>[],platform:'darwin'});
  expect(check(mac,'launchagent')).toMatchObject({state:'info',detail:'설치 안 됨 (선택: pnpm agent-os install-service)'});
  expect(check(mac,'systemd')).toBeUndefined();
  const calls:string[][]=[];
  const linux=(answer:string)=>runDoctor({home,root,userHome:user,skipHostTools:true,env:{PATH:'/usr/bin:/bin'},processes:async()=>[],platform:'linux',systemctl:async args=>{calls.push(args);return {code:0,stdout:answer,stderr:''};}});
  expect(check(await linux(''),'systemd')).toMatchObject({state:'info',detail:'설치 안 됨 (선택: pnpm agent-os install-service)'});
  const unitPath=systemdUnitPath({userHome:user,env:{}});
  await mkdir(dirname(unitPath),{recursive:true});
  await writeFile(unitPath,renderSystemdUnit({home,privateDir} as AppConfig,{userHome:user,env:{PATH:'/usr/bin:/bin'}}),{mode:0o600});
  let report=await linux('UnitFileState=enabled\nActiveState=active\nSubState=running\n');
  expect(check(report,'launchagent')).toBeUndefined();
  expect(check(report,'systemd')).toMatchObject({state:'ok',detail:'등록 enabled, 상태 active (running)'});
  expect(calls.at(-1)).toEqual(['show','--property=UnitFileState,ActiveState,SubState','agentos.service']);
  report=await linux('UnitFileState=disabled\nActiveState=inactive\nSubState=dead\n');
  expect(check(report,'systemd')).toMatchObject({state:'warn',detail:expect.stringContaining('systemctl --user enable agentos.service')});
  // A unit for another home is only information.
  await writeFile(unitPath,renderSystemdUnit({home:join(user,'other-home'),privateDir} as AppConfig,{userHome:user,env:{}}),{mode:0o600});
  expect(check(await linux(''),'systemd')).toMatchObject({state:'info',detail:expect.stringContaining('다른 홈의 유닛')});
 });
 it('finds world-readable private files and tightens them only on request',async()=>{
  await chmod(join(privateDir,'auth-secret'),0o644);
  const report=await doctor();
  expect(check(report,'permissions')).toMatchObject({state:'error',fix:{kind:'fix-permissions',safe:true}});
  expect(check(report,'permissions')?.detail).toContain('auth-secret (644)');
  expect((await lstat(join(privateDir,'auth-secret'))).mode&0o777).toBe(0o644);
  const result=await applyFix({kind:'fix-permissions'},deps());
  expect(result.applied).toBe(true);
  expect((await lstat(join(privateDir,'auth-secret'))).mode&0o777).toBe(0o600);
  expect(check(await doctor(),'permissions')?.state).toBe('ok');
 });
 it('removes a process record only when its pid is dead',async()=>{
  const child=spawn('/usr/bin/true');await new Promise(done=>child.once('exit',done));
  const record={pid:child.pid,started:'Thu Jan  1 00:00:00 2026',command:'node main',executable:process.execPath,entry:join(root,'apps/control/src/main.ts'),home};
  await writePrivate(privateDir,'control-process.json',JSON.stringify(record));
  const report=await doctor();
  expect(check(report,'service:control')).toMatchObject({state:'error',fix:{kind:'remove-stale-record',target:'control',safe:true}});
  await applyFix({kind:'remove-stale-record',target:'control'},deps());
  await expect(lstat(join(privateDir,'control-process.json'))).rejects.toMatchObject({code:'ENOENT'});
  // A live pid (this test process, whatever its recorded start time) is never removed.
  await writePrivate(privateDir,'control-process.json',JSON.stringify({...record,pid:process.pid}));
  await expect(applyFix({kind:'remove-stale-record',target:'control'},deps())).rejects.toBeInstanceOf(FixRefused);
  expect((await lstat(join(privateDir,'control-process.json'))).isFile()).toBe(true);
  await expect(applyFix({kind:'remove-stale-record',target:'../config.json' as never},deps())).rejects.toBeInstanceOf(FixRefused);
 });
 it('never starts or restarts services of another install, and restart needs the typed word',async()=>{
  const services={up:vi.fn(async()=>({})),down:vi.fn(async()=>({}))};
  await writePrivate(privateDir,'supervisor-process.json',JSON.stringify({pid:process.pid,started:'x',command:'x',executable:process.execPath,entry:'/Users/someone/other-install/scripts/agent-os.ts',home}));
  const report=await doctor();
  expect(report.ownInstall).toBe(false);
  expect(check(report,'install')?.state).toBe('warn');
  expect(check(report,'service:control')?.fix).toMatchObject({kind:'start-services',safe:false});
  await expect(applyFix({kind:'start-services'},deps({services}))).rejects.toThrow(/다른 설치/);
  await expect(applyFix({kind:'restart-services'},deps({services}),{word:'재시작'})).rejects.toThrow(/다른 설치/);
  await rm(join(privateDir,'supervisor-process.json'));
  await expect(applyFix({kind:'restart-services'},deps({services}))).rejects.toThrow(/재시작/);
  await expect(applyFix({kind:'restart-services'},deps({services}),{word:'재시작 '})).resolves.toMatchObject({applied:true});
  expect(services.down).toHaveBeenCalledWith(expect.objectContaining({home}),false);
  expect(services.up).toHaveBeenCalledTimes(1);
 });
 it('offers upgrade recovery for an interrupted upgrade, only with the word and no runner at work',async()=>{
  const id=randomUUID(),recover=vi.fn(async()=>({restored:true}));
  await mkdir(join(privateDir,'upgrades',id),{recursive:true,mode:0o700});
  await writeFile(join(privateDir,'upgrades',id,'proposal.json'),JSON.stringify(proposal(id,'uncertain')));
  await writeFile(join(privateDir,'upgrades',id,'journal.json'),JSON.stringify({phase:'applying',entries:[],createdDirs:[]}));
  const report=await doctor();
  expect(check(report,'upgrade:'+id)).toMatchObject({state:'error',fix:{kind:'recover-upgrade',target:id,confirmWord:'복구',safe:false}});
  expect(check(report,'upgrade:'+id)?.detail).toContain('applying');
  // --fix leaves it to the owner.
  const services={up:vi.fn(async()=>({})),down:vi.fn(async()=>({}))};
  const outcome=await autoFix({home,root,userHome:user,skipHostTools:true,env:{PATH:'/usr/bin:/bin'},processes:async()=>[],recover,services});
  expect(outcome.remaining.map(item=>item.fix.kind)).toContain('recover-upgrade');
  expect(recover).not.toHaveBeenCalled();
  expect(services.up).toHaveBeenCalledTimes(1);                                        // starting stopped services is a safe fix
  await expect(applyFix({kind:'recover-upgrade',target:id},deps({recover}))).rejects.toBeInstanceOf(FixRefused);
  await expect(applyFix({kind:'recover-upgrade',target:id},deps({recover,processes:async()=>['123 node scripts/agent-os.ts upgrade run '+id]}),{word:'복구'})).rejects.toThrow(/실행기/);
  await applyFix({kind:'recover-upgrade',target:id},deps({recover}),{word:'복구'});
  expect(recover).toHaveBeenCalledWith(expect.objectContaining({home}),id);
  // A finished upgrade is not recovered.
  const done=randomUUID();
  await mkdir(join(privateDir,'upgrades',done),{recursive:true});
  await writeFile(join(privateDir,'upgrades',done,'proposal.json'),JSON.stringify(proposal(done,'succeeded')));
  await expect(applyFix({kind:'recover-upgrade',target:done},deps({recover}),{word:'복구'})).rejects.toThrow(/복구 대상이 아닙니다/);
 });
 it('removes a leftover lock only when it is old, empty and nobody holds it',async()=>{
  const lock=join(privateDir,'upgrades.lock');
  await mkdir(lock);
  expect(check(await doctor(),'lock:upgrade')?.state).toBe('info');                      // fresh: in use
  await expect(applyFix({kind:'remove-stale-lock',target:'upgrades.lock'},deps())).rejects.toThrow(/최근에 갱신/);
  const old=new Date(Date.now()-10*60_000);await utimes(lock,old,old);
  expect(check(await doctor(['1 node scripts/agent-os.ts upgrade run x']),'lock:upgrade')?.fix).toBeUndefined();
  expect(check(await doctor(),'lock:upgrade')).toMatchObject({state:'warn',fix:{kind:'remove-stale-lock',safe:true}});
  await expect(applyFix({kind:'remove-stale-lock',target:'upgrades.lock'},deps({processes:async()=>['1 node scripts/agent-os.ts upgrade revert x']}))).rejects.toBeInstanceOf(FixRefused);
  await writeFile(join(lock,'inside'),'x');await utimes(lock,old,old);
  await expect(applyFix({kind:'remove-stale-lock',target:'upgrades.lock'},deps())).rejects.toBeInstanceOf(FixRefused); // not empty: not ours to delete
  await rm(join(lock,'inside'));await utimes(lock,old,old);
  await applyFix({kind:'remove-stale-lock',target:'upgrades.lock'},deps());
  await expect(lstat(lock)).rejects.toMatchObject({code:'ENOENT'});
  await expect(applyFix({kind:'remove-stale-lock',target:'../vault'},deps())).rejects.toBeInstanceOf(FixRefused);
 });
 it('checks the database read-only with quick_check and counts log errors without secrets',async()=>{
  const path=join(privateDir,'agent-os.db');
  const db=new DatabaseSync(path);db.exec('CREATE TABLE t(x); INSERT INTO t VALUES(1)');db.close();await chmod(path,0o600);
  const before=await readFile(path);
  expect(check(await doctor(),'database')).toMatchObject({state:'ok',detail:expect.stringContaining('quick_check ok')});
  expect(await readFile(path)).toEqual(before);
  await writeFile(path,Buffer.alloc(8192,7));
  expect(check(await doctor(),'database')?.state).toBe('error');
  await writePrivate(privateDir,'control.log',[JSON.stringify({level:50,msg:'Request failed',reason:'Bearer abcdefghijklmnopqrstuvwxyz'}),JSON.stringify({level:30,msg:'ok'})].join('\n')+'\n');
  const logs=check(await doctor(),'logs');
  expect(logs).toMatchObject({state:'warn',fix:{kind:'open-log',target:'control'}});
  expect(logs?.detail).toContain('오류 1');expect(logs?.detail).not.toContain('abcdefghijklmnop');
 });
 it('applies only safe fixes with --fix and lists the rest',async()=>{
  await chmod(join(privateDir,'auth-secret'),0o640);
  await writePrivate(privateDir,'operator-paused','down');                               // the owner stopped AgentOS: do not start it
  const services={up:vi.fn(async()=>({})),down:vi.fn(async()=>({}))};
  const outcome=await autoFix({home,root,userHome:user,skipHostTools:true,env:{PATH:'/usr/bin:/bin'},processes:async()=>[],services});
  expect(outcome.results.map(item=>item.kind)).toEqual(['fix-permissions']);
  expect(outcome.remaining.map(item=>item.fix.kind)).toEqual(expect.arrayContaining(['start-services','install-cli']));
  expect(services.up).not.toHaveBeenCalled();
  expect((await lstat(join(privateDir,'auth-secret'))).mode&0o777).toBe(0o600);
 });
 it('re-reads a rotated CLI token after a 401',async()=>{
  await writePrivate(privateDir,'cli-owner-token','aos_cli_'+'u'.repeat(43));
  const {client}=await ControlClient.forHome(home);
  await expect(client.overview()).rejects.toMatchObject({status:401,code:'unauthorized'});   // the file holds the same wrong token
  await writePrivate(privateDir,'cli-owner-token',token);                                   // Control restarted with a new token
  await expect(client.overview()).resolves.toMatchObject({agent:{model:'gpt-test'}});
  await expect(new ControlClient(port,null).overview()).rejects.toMatchObject({status:401,code:'no_token'});
 });
 it('prints doctor and status as plain text or JSON without a terminal',async()=>{
  const out:string[]=[],err:string[]=[];
  const io={out:(text:string)=>{out.push(text);},err:(text:string)=>{err.push(text);},tty:false,styled:false,colour:false,width:80};
  expect(await main(['doctor','--json','--home',home],io)).toBe(1);
  const report=JSON.parse(out.join('\n')) as DoctorReport;
  expect(report.home).toBe(home);expect(check(report,'control:health')?.state).toBe('ok');
  out.length=0;
  expect(await main(['status','--home',home],io)).toBe(0);
  expect(out.join('\n')).toContain('Control 응답: 정상');expect(out.join('\n')).not.toContain('\x1b[');
  out.length=0;
  expect(await main(['bogus'],io)).toBe(2);expect(err.join('\n')).toContain('알 수 없는 명령');
 });
});

describe('agentos launcher and link',()=>{
 let dir:string;
 beforeEach(async()=>{dir=await realpath(await mkdtemp(join(tmpdir(),'agentos-link-')));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 it('resolves the install root through a chain of symlinks',async()=>{
  await mkdir(join(dir,'bin'));await mkdir(join(dir,'other'));
  await symlink(join(root,'scripts/bin/agentos'),join(dir,'other','agentos'));
  await symlink('../other/agentos',join(dir,'bin','agentos'));                          // relative link to a link
  const {stdout}=await run('/bin/bash',[join(dir,'bin','agentos'),'--version'],{env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',HOME:dir},timeout:60_000});
  expect(stdout.trim()).toBe('agentos '+(JSON.parse(await readFile(join(root,'package.json'),'utf8')) as {version:string}).version+' ('+root+')');
 },60_000);
 it('installs the link idempotently and never overwrites a foreign file',async()=>{
  const env={PATH:'/usr/bin:/bin'};
  const first=await installCli(root,{home:dir,env});
  expect(first).toMatchObject({result:'installed',onPath:false,warning:expect.stringContaining('PATH')});
  expect((await installCli(root,{home:dir,env:{PATH:join(dir,'.local','bin')}})).result).toBe('unchanged');
  expect((await cliLinkState(root,{home:dir,env})).state).toBe('installed');
  await uninstallCli(root,{home:dir,env});
  expect((await uninstallCli(root,{home:dir,env})).result).toBe('absent');
  await writeFile(join(dir,'.local','bin','agentos'),'#!/bin/sh\necho mine\n');
  await expect(installCli(root,{home:dir,env})).rejects.toThrow(/덮어쓰지 않았습니다/);
  await expect(uninstallCli(root,{home:dir,env})).rejects.toThrow(/지우지 않았습니다/);
  expect(await readFile(join(dir,'.local','bin','agentos'),'utf8')).toContain('mine');
 });
 it('smoke: scripts/bin/agentos doctor --json against a temporary home prints a parsable report',async()=>{
  const home=join(dir,'home');await mkdir(join(home,'private'),{recursive:true,mode:0o700});
  const result=await run('/bin/bash',[join(root,'scripts/bin/agentos'),'doctor','--json','--home',home],{env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',HOME:dir},timeout:120_000}).catch((error:{stdout:string;code:number})=>error);
  const report=JSON.parse(result.stdout) as DoctorReport;
  expect(report.home).toBe(home);
  expect(check(report,'config')).toMatchObject({state:'error',detail:expect.stringContaining('setup')});
  expect(check(report,'node')?.state).toBe('ok');
  expect(report.checks.every(item=>['ok','warn','error','info'].includes(item.state))).toBe(true);
 },120_000);
});
