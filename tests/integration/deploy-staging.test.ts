import {execFile} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/*
 * scripts/deploy-staging.sh against a fake staging machine: DEPLOY_STAGING_LOCAL=1 runs the remote half with a local bash, the
 * staging directory is a temporary folder, pnpm is a fake that records its calls, the service stop/start are recorded commands
 * and the health URL is a server in this test that answers 503 while the deployed tree carries a BROKEN marker.
 * Nothing here reaches ssh, launchctl, the real AgentOS service or port 4310.
 */
const script=fileURLToPath(new URL('../../scripts/deploy-staging.sh',import.meta.url));
const exists=(path:string)=>stat(path).then(()=>true,()=>false);
interface Result {ok:boolean;remote:string;sourceHash:string;previousHash:string;filledFromBase:string[];install:string;helpers:{rust:string;vz:string};health:string;healthCode:number|null;tests:string;failedStage:string|null;error:string|null;rolledBack:boolean;rollbackHealth:string|null;stages:Record<string,number>;durationSec:number}

let root:string,server:Server,healthUrl:string,stagingDir:string,callLog:string,fakePnpm:string;

async function source(name:string,files:Record<string,string>){
 const dir=join(root,'src-'+name);
 const tree:Record<string,string>={'package.json':'{"name":"agent-os"}\n','pnpm-lock.yaml':'lockfileVersion: 1\n','apps/web/src/main.tsx':'web\n','infra/host-tools/Cargo.toml':'[workspace]\n','infra/vz/runner.swift':'swift\n','scripts/agent-os.ts':'// fake\n',...files};
 for(const [path,content] of Object.entries(tree)){await mkdir(join(dir,path,'..'),{recursive:true});await writeFile(join(dir,path),content);}
 // Never sent: build output and dependencies of the source machine.
 await mkdir(join(dir,'node_modules/leak'),{recursive:true});await writeFile(join(dir,'node_modules/leak/index.js'),'');
 await mkdir(join(dir,'.build/host-bridge'),{recursive:true});await writeFile(join(dir,'.build/host-bridge/host-bridge'),'local');
 return dir;
}
function deploy(src:string,args:string[]=[],env:Record<string,string>={}):Promise<{code:number;result:Result;stderr:string}>{
 return new Promise(resolve=>{
  execFile('/bin/bash',[script,'ignored-alias',src,'--remote-dir',stagingDir,'--base','none','--health-timeout','4','--min-free-gb','0',...args],{
   env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:root,DEPLOY_STAGING_LOCAL:'1',STAGING_PNPM:fakePnpm,STAGING_HEALTH_URL:healthUrl,
    STAGING_SERVICE_STOP:'echo "stop $(cat .staging-deploy.json 2>/dev/null | cut -c1-40)" >> '+JSON.stringify(callLog),
    STAGING_SERVICE_START:'echo start >> '+JSON.stringify(callLog),STAGING_NODE_BIN:'/nonexistent',...env},
   timeout:60_000,
  },(error,stdout,stderr)=>{
   const last=stdout.trim().split('\n').at(-1)??'';
   resolve({code:error?(typeof error.code==='number'?error.code:1):0,result:JSON.parse(last) as Result,stderr});
  });
 });
}
const calls=async()=>(await readFile(callLog,'utf8').catch(()=>'')).trim().split('\n').filter(Boolean);

beforeAll(async()=>{
 root=await mkdtemp(join(tmpdir(),'deploy-staging-'));stagingDir=join(root,'staging','agent-os-dev');callLog=join(root,'calls.log');
 await mkdir(join(root,'staging'),{recursive:true});
 fakePnpm=join(root,'fake-pnpm');
 await writeFile(fakePnpm,`#!/bin/bash
echo "pnpm $*" >> ${JSON.stringify(callLog)}
case "$1 $2" in
 "install --frozen-lockfile") mkdir -p node_modules && cp pnpm-lock.yaml node_modules/.lock-installed;;
 "run build:web") mkdir -p apps/web/dist && echo built > apps/web/dist/index.html;;
 "run host-bridge:build") mkdir -p .build/host-bridge && echo bridge > .build/host-bridge/host-bridge;;
 "run job-runner:build") mkdir -p .build/job-runner && echo job > .build/job-runner/job-runner;;
 "run disk-scan:build") mkdir -p .build/disk-scan && echo scan > .build/disk-scan/agentos-diskscan;;
 "run supervisor:build") mkdir -p .build/supervisor && echo supervisor > .build/supervisor/supervisor;;
 "run host-pty:build") mkdir -p .build/host-pty && echo pty > .build/host-pty/host-pty;;
 "run metrics:build") mkdir -p .build/metrics && echo m > .build/metrics/host-sensors;;
 "run vz:build") mkdir -p .build/vz && echo vz > .build/vz/vz-sandbox-runner;;
 "exec vitest") [ ! -e FAIL_TESTS ] || { echo "1 test failed"; exit 1; };;
 *) echo "unexpected pnpm $*"; exit 3;;
esac
`);
 await chmod(fakePnpm,0o755);
 server=createServer((_request,response)=>{void exists(join(stagingDir,'BROKEN')).then(broken=>{response.writeHead(broken?503:200,{'content-type':'application/json'});response.end(broken?'{"ready":false}':'{"ready":true}');});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();if(!address||typeof address==='string')throw new Error('no port');
 healthUrl='http://127.0.0.1:'+address.port+'/health/ready';
});
afterAll(async()=>{await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});

describe('scripts/deploy-staging.sh (DEPLOY_STAGING_LOCAL=1)',()=>{
 let firstHash='';
 it('refuses the local mode without fake services, so a test can never reach the real LaunchAgent',async()=>{
  const src=await source('refused',{});
  const result=await new Promise<{code:number;stderr:string}>(resolve=>execFile('/bin/bash',[script,'x',src,'--remote-dir',stagingDir],{env:{PATH:'/usr/bin:/bin',HOME:root,DEPLOY_STAGING_LOCAL:'1'}},(error,_stdout,stderr)=>resolve({code:error?Number(error.code):0,stderr})));
  expect(result.code).toBe(2);
  expect(result.stderr).toContain('needs STAGING_SERVICE_STOP');
  expect(await exists(stagingDir)).toBe(false);
 });
 it('first deploy: unpacks, installs, builds everything and starts it',async()=>{
  const src=await source('v1',{'apps/control/version.txt':'1\n'});
  const {code,result}=await deploy(src);
  expect(code).toBe(0);
  expect(result).toMatchObject({ok:true,remote:'local',previousHash:'unknown',install:'ran',helpers:{rust:'rebuilt',vz:'rebuilt'},health:'ready',healthCode:200,tests:'not_run',failedStage:null,rolledBack:false});
  expect(result.sourceHash).toMatch(/^[0-9a-f]{64}$/);firstHash=result.sourceHash;
  expect(Object.keys(result.stages)).toEqual(['disk','receive','install','build','stop','swap','start','health']);
  expect(await readFile(join(stagingDir,'apps/control/version.txt'),'utf8')).toBe('1\n');
  expect(await exists(join(stagingDir,'node_modules/leak'))).toBe(false);// the source machine's node_modules was not sent
  expect(await readFile(join(stagingDir,'.build/host-bridge/host-bridge'),'utf8')).toBe('bridge\n');// built there, not copied
  expect(JSON.parse(await readFile(join(stagingDir,'.staging-deploy.json'),'utf8'))).toMatchObject({sourceHash:firstHash});
  expect(await exists(stagingDir+'.prev')).toBe(false);
  expect(await calls()).toEqual(expect.arrayContaining(['pnpm install --frozen-lockfile','pnpm run build:web','pnpm run host-bridge:build','pnpm run vz:build','start']));
 });
 it('second deploy with the same lockfile and helper sources clones node_modules and helpers and keeps the previous version',async()=>{
  await rm(callLog,{force:true});
  const src=await source('v2',{'apps/control/version.txt':'2\n'});
  const {code,result}=await deploy(src,['--tests','tests/integration/x.test.ts']);
  expect(code).toBe(0);
  expect(result).toMatchObject({ok:true,previousHash:firstHash,install:'cloned',helpers:{rust:'cloned',vz:'cloned'},health:'ready',tests:'passed'});
  expect(result.sourceHash).not.toBe(firstHash);
  const log=await calls();
  expect(log).not.toContain('pnpm install --frozen-lockfile');
  expect(log).not.toContain('pnpm run host-bridge:build');
  expect(log).toContain('pnpm exec vitest run tests/integration/x.test.ts');
  // Stopped with the old tree in place, started after the swap.
  expect(log.findIndex(line=>line.startsWith('stop {"sourceHash":"'+firstHash.slice(0,20)))).toBeGreaterThanOrEqual(0);
  expect(await readFile(join(stagingDir,'apps/control/version.txt'),'utf8')).toBe('2\n');
  expect(await readFile(join(stagingDir+'.prev','apps/control/version.txt'),'utf8')).toBe('1\n');
  expect(await exists(join(stagingDir,'node_modules/.lock-installed'))).toBe(true);
 });
 it('a deploy that is not healthy is rolled back to the previous version',async()=>{
  const before=JSON.parse(await readFile(join(stagingDir,'.staging-deploy.json'),'utf8')) as {sourceHash:string};
  const src=await source('broken',{'apps/control/version.txt':'3\n',BROKEN:'1','pnpm-lock.yaml':'lockfileVersion: 2\n','infra/host-tools/Cargo.toml':'[workspace] # changed\n'});
  const {code,result}=await deploy(src);
  expect(code).toBe(1);
  expect(result).toMatchObject({ok:false,install:'ran',helpers:{rust:'rebuilt',vz:'cloned'},health:'failed',failedStage:'health',rolledBack:true,rollbackHealth:'ready'});
  expect(await readFile(join(stagingDir,'apps/control/version.txt'),'utf8')).toBe('2\n');
  expect(JSON.parse(await readFile(join(stagingDir,'.staging-deploy.json'),'utf8'))).toMatchObject({sourceHash:before.sourceHash});
  expect(await readFile(join(stagingDir+'.failed','apps/control/version.txt'),'utf8')).toBe('3\n');
 },15_000);
 it('failing --tests rolls back too',async()=>{
  const src=await source('failing-tests',{'apps/control/version.txt':'4\n',FAIL_TESTS:'1'});
  const {code,result}=await deploy(src,['--tests','tests/integration/x.test.ts']);
  expect(code).toBe(1);
  expect(result).toMatchObject({ok:false,health:'ready',tests:'failed',failedStage:'tests',rolledBack:true,rollbackHealth:'ready'});
  expect(result.error).toContain('1 test failed');
  expect(await readFile(join(stagingDir,'apps/control/version.txt'),'utf8')).toBe('2\n');
 });
 it('--no-rollback leaves the failed version in place',async()=>{
  const src=await source('broken-kept',{'apps/control/version.txt':'5\n',BROKEN:'1'});
  const {code,result}=await deploy(src,['--no-rollback']);
  expect(code).toBe(1);
  expect(result).toMatchObject({ok:false,failedStage:'health',rolledBack:false,rollbackHealth:null});
  expect(await readFile(join(stagingDir,'apps/control/version.txt'),'utf8')).toBe('5\n');
  expect(result.error).toContain('no 200 from '+healthUrl);
  await rm(join(stagingDir,'BROKEN'));
 },15_000);
 it('an unreachable health endpoint on a first deploy reports code 0 and cannot roll back',async()=>{
  const src=await source('unreachable',{});
  const {code,result}=await deploy(src,['--remote-dir',join(root,'staging','other')],{STAGING_HEALTH_URL:'http://127.0.0.1:9/health/ready'});
  expect(code).toBe(1);
  expect(result).toMatchObject({ok:false,failedStage:'health',healthCode:0,rolledBack:false});
 },15_000);
 it('too little free disk stops before anything is unpacked or stopped',async()=>{
  await rm(callLog,{force:true});
  const src=await source('v6',{'apps/control/version.txt':'6\n'});
  const {code,result}=await deploy(src,['--min-free-gb','999999']);
  expect(code).toBe(1);
  expect(result).toMatchObject({ok:false,failedStage:'disk',rolledBack:false,health:'not_checked'});
  expect(await calls()).toEqual([]);
  expect(await readFile(join(stagingDir,'apps/control/version.txt'),'utf8')).toBe('5\n');
 });
 it('fills vendor/ from --base when the source tree has none',async()=>{
  const base=join(root,'base');await mkdir(join(base,'vendor'),{recursive:true});await writeFile(join(base,'vendor/sdk.tgz'),'tgz');
  const src=await source('v7',{'apps/control/version.txt':'7\n'});
  const {code,result}=await deploy(src,['--base',base]);
  expect(code).toBe(0);
  expect(result.filledFromBase).toEqual(['vendor']);
  expect(await readFile(join(stagingDir,'vendor/sdk.tgz'),'utf8')).toBe('tgz');
 });
 it('--tests full runs the candidate suite of the deployed tree instead of a vitest file list, and its failure rolls back',async()=>{
  await rm(callLog,{force:true});
  const suite='echo "candidate-suite $*" >> '+JSON.stringify(callLog)+'\n[ ! -e FAIL_SUITE ]\n';
  const passed=await deploy(await source('full',{'scripts/candidate-suite.sh':suite}),['--tests','full']);
  expect(passed.result).toMatchObject({ok:true,tests:'passed'});
  expect(await calls()).toContain('candidate-suite full');
  expect((await calls()).some(line=>line.startsWith('pnpm exec vitest'))).toBe(false);
  const failed=await deploy(await source('full-fails',{'scripts/candidate-suite.sh':suite,FAIL_SUITE:'1'}),['--tests','full']);
  expect(failed.result).toMatchObject({ok:false,tests:'failed',failedStage:'tests',rolledBack:true});
 });
});
