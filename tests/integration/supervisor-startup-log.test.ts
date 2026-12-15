import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {PrivateStore,type AppConfig} from '../../apps/control/src/config.ts';
import {appendServiceLog,bridgeMissingMessage,lastSupervisorError,repoRoot,startService,supervisorReporter} from '../../scripts/services.ts';
import {cargoMinor,findCargo,pickSystemCargo} from '../../scripts/build-cargo.ts';

/*
 * Ubuntu 24.04 remote install (2026-12-13): the systemd unit was active, `agentos status` showed only the supervisor, and private/ had
 * no supervisor.log or control.log. The cause: no cargo on the cloud image, so the host bridge was never built and every supervisor
 * round failed at "Host bridge executable is missing" — written only to the journal. These pin the pieces that make it visible
 * (supervisor.log, the last error for `up`/`status`) and the cargo choice that lets Ubuntu's versioned toolchain build the bridge.
 */
let dir:string;
beforeEach(async()=>{dir=await realpath(await mkdtemp(join(tmpdir(),'aos-supervisor-log-')));await mkdir(join(dir,'private'),{mode:0o700});});
afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
const configFor=(home:string)=>({home,privateDir:join(home,'private'),controlPort:4310} as unknown as AppConfig);

describe('supervisor log',()=>{
 it('appends timestamped single lines to an owner-only private/supervisor.log',async()=>{
  const config=configFor(dir);
  await appendServiceLog(config,'supervisor','supervisor starting: pid 1');
  await appendServiceLog(config,'supervisor','two\nlines');
  const path=join(dir,'private','supervisor.log'),text=await readFile(path,'utf8');
  expect(text.split('\n').filter(Boolean)).toHaveLength(2);
  expect(text).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z supervisor starting: pid 1\n\S+ two lines\n$/);
  expect((await lstat(path)).mode&0o777).toBe(0o600);
 });
 it('reports to the journal and the file, writes a repeating failure once a minute with its count and keeps the latest one',async()=>{
  let clock=Date.parse('2026-12-13T18:00:00Z');const lines:string[]=[],journal:string[]=[];
  const report=supervisorReporter(configFor(dir),{standalone:false,now:()=>clock,write:async line=>{lines.push(line);},console:{log:line=>journal.push('out '+line),error:line=>journal.push('err '+line)}});
  await report.info('supervisor starting');
  for(let round=0;round<20;round++){await report.failure('Host bridge executable is missing');clock+=2000;}
  expect(lines).toEqual(['supervisor starting','Host bridge executable is missing']);
  expect(report.lastError()).toMatchObject({message:'Host bridge executable is missing',count:20});
  clock+=30000;await report.failure('Host bridge executable is missing');
  expect(lines[2]).toBe('Host bridge executable is missing (repeated 21×)');
  await report.failure('Control exited; inspect private/control.log');
  expect(lines[3]).toBe('Control exited; inspect private/control.log');
  expect(journal[0]).toBe('out supervisor starting');expect(journal[1]).toBe('err Host bridge executable is missing');
  // While failing, retries ("restarting host-bridge" every 2 s) add no lines; recovery is said once.
  const before=lines.length;await report.attempt('restarting host-bridge');expect(lines).toHaveLength(before);
  await report.recovered();expect(report.lastError()).toBeUndefined();
  expect(lines.at(-1)).toBe('recovered after 1 failed round(s); last error: Control exited; inspect private/control.log');
  await report.recovered();expect(lines.at(-1)).toMatch(/^recovered/);expect(lines).toHaveLength(before+1);
  await report.attempt('restarting control');expect(lines.at(-1)).toBe('restarting control');
 });
 it('does not print to stdout when standalone (stdout already is supervisor.log); the file gets the line once',async()=>{
  const journal:string[]=[];
  const report=supervisorReporter(configFor(dir),{standalone:true,console:{log:line=>journal.push(line),error:line=>journal.push(line)}});
  await report.info('supervisor starting');await report.failure('boom');
  expect(journal).toEqual([]);
  expect(await readFile(join(dir,'private','supervisor.log'),'utf8')).toMatch(/supervisor starting\n.*boom\n$/);
 });
 it('lastSupervisorError reads supervisor-state.json and ignores a state without one or a broken file',async()=>{
  const store=new PrivateStore(join(dir,'private'));
  expect(await lastSupervisorError(store)).toBeUndefined();
  await store.set('supervisor-state.json',JSON.stringify({pid:1,started:'boot+1',paused:false}));
  expect(await lastSupervisorError(store)).toBeUndefined();
  await store.set('supervisor-state.json',JSON.stringify({pid:1,started:'boot+1',paused:false,lastError:{message:'Host bridge executable is missing',at:'2026-12-13T18:00:00.000Z',count:3}}));
  expect(await lastSupervisorError(store)).toEqual({message:'Host bridge executable is missing',at:'2026-12-13T18:00:00.000Z',count:3});
  await store.set('supervisor-state.json','{');
  expect(await lastSupervisorError(store)).toBeUndefined();
 });
});

describe('missing host bridge',()=>{
 it('names how to get Rust on Linux and keeps the macOS release hint',()=>{
  const linux=bridgeMissingMessage('linux','/x/.build/host-bridge/host-bridge');
  expect(linux).toContain('/x/.build/host-bridge/host-bridge');
  expect(linux).toContain('Control is started only after it');
  expect(linux).toMatch(/Rust 1\.78\+.*cargo-1\.85.*install-linux\.sh/);
  expect(bridgeMissingMessage('darwin','/x')).toContain('Build it on a developer machine');
 });
 it.skipIf(existsSync(join(repoRoot,'.build/host-bridge/host-bridge')))('fails before opening host-bridge.log, so no empty log is left behind',async()=>{
  await expect(startService(configFor(dir),'host-bridge')).rejects.toThrow(/Host bridge executable is missing/);
  expect(existsSync(join(dir,'private','host-bridge.log'))).toBe(false);
 });
});

describe('cargo for the native helpers (scripts/build-cargo.ts, same choice as install-linux.sh)',()=>{
 it('parses cargo versions and picks the newest system toolchain',()=>{
  expect(cargoMinor('cargo 1.85.1 (d73d2caf9 2024-12-31)')).toBe(85);
  expect(cargoMinor('cargo 1.97.1 (c980f4866 2026-06-30) (built from a source tarball)')).toBe(97);
  expect(cargoMinor('rustc 1.85.1')).toBeUndefined();
  expect(pickSystemCargo([{path:'/usr/bin/cargo',minor:75},{path:'/usr/bin/cargo-1.85',minor:85},{path:'/usr/bin/cargo-1.80',minor:80}])).toBe('/usr/bin/cargo-1.85');
  expect(pickSystemCargo([{path:'/usr/bin/cargo',minor:undefined}])).toBe('/usr/bin/cargo');
  expect(pickSystemCargo([])).toBeUndefined();
 });
 it('prefers rustup, uses Ubuntu cargo-1.NN on Linux when /usr/bin/cargo is too old, and never looks at /usr/bin on macOS',async()=>{
  const home=join(dir,'home'),usrBin=join(dir,'usr-bin');await mkdir(usrBin,{recursive:true});
  const exe=async(path:string)=>{await writeFile(path,'#!/bin/sh\n');await chmod(path,0o755);};
  const versions:Record<string,string>={[join(usrBin,'cargo')]:'cargo 1.75.0',[join(usrBin,'cargo-1.85')]:'cargo 1.85.1 (x)',[join(usrBin,'cargo-1.97')]:'cargo 1.97.1 (y)'};
  for(const path of Object.keys(versions))await exe(path);
  await exe(join(usrBin,'cargo-wrapper'));
  const version=async(path:string)=>{if(!versions[path])throw new Error('not a candidate: '+path);return versions[path];};
  expect(await findCargo({platform:'linux',home,usrBin,version})).toBe(join(usrBin,'cargo-1.97'));
  await expect(findCargo({platform:'darwin',home,usrBin,version})).rejects.toThrow(/rustup/);
  await mkdir(join(home,'.cargo','bin'),{recursive:true});await exe(join(home,'.cargo','bin','cargo'));
  expect(await findCargo({platform:'linux',home,usrBin,version})).toBe(join(home,'.cargo','bin','cargo'));
  expect(await findCargo({platform:'darwin',home,usrBin,version})).toBe(join(home,'.cargo','bin','cargo'));
  await expect(findCargo({platform:'linux',home:join(dir,'nobody'),usrBin:join(dir,'empty'),version})).rejects.toThrow(/cargo not found/);
 });
});
