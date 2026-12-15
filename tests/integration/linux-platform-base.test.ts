import {execFile} from 'node:child_process';
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {defaultHome,defaultHomeFor,defaultHomeLabel,platformDataHome,type AppConfig} from '../../apps/control/src/config.ts';
import {imagePlatform,linuxHostCheck,linuxHostChecks,type Check,type LinuxProbe} from '../../scripts/doctor.ts';
import {installService,lingerState,processIdentity,renderSystemdUnit,repoRoot,systemdExecArg,systemdUnitPath,uninstallService,type ServiceHost} from '../../scripts/services.ts';
import {usage} from '../../scripts/agentos-cli/args.ts';

/*
 * The Linux base of AgentOS (roadmap 3a): the XDG default home, the systemd user unit that replaces the macOS LaunchAgent, the
 * Linux doctor items and scripts/install-linux.sh. Everything here runs on macOS too: the platform is injected and systemctl,
 * the linger flags and the host probes are fakes. macOS defaults are asserted unchanged.
 */

const root=resolve(import.meta.dirname,'../..');
const run=promisify(execFile);

describe('default AgentOS home',()=>{
 it('is ~/Library/Application Support/AgentOS on macOS, exactly as before',()=>{
  expect(defaultHomeFor({platform:'darwin',env:{},userHome:'/Users/me'})).toBe('/Users/me/Library/Application Support/AgentOS');
  expect(defaultHomeFor({platform:'darwin',env:{XDG_DATA_HOME:'/x'},userHome:'/Users/me'})).toBe('/Users/me/Library/Application Support/AgentOS');
  expect(defaultHomeFor({platform:'darwin',env:{AGENT_OS_HOME:'/srv/aos'},userHome:'/Users/me'})).toBe('/srv/aos');
  expect(defaultHomeLabel({platform:'darwin',env:{}})).toBe('~/Library/Application Support/AgentOS');
  // This process: the same expression the old defaultHome() evaluated.
  if(process.platform==='darwin')expect(defaultHome()).toBe(resolve(process.env.AGENT_OS_HOME??join(homedir(),'Library/Application Support/AgentOS')));
  expect(usage).toContain('기본 AGENT_OS_HOME 또는 '+defaultHomeLabel()+')');
 });
 it('follows XDG on Linux: AGENT_OS_HOME, else $XDG_DATA_HOME/agentos, else ~/.local/share/agentos',()=>{
  expect(defaultHomeFor({platform:'linux',env:{},userHome:'/home/me'})).toBe('/home/me/.local/share/agentos');
  expect(defaultHomeFor({platform:'linux',env:{XDG_DATA_HOME:'/data/me'},userHome:'/home/me'})).toBe('/data/me/agentos');
  // A relative or empty XDG_DATA_HOME is ignored (XDG Base Directory spec).
  expect(defaultHomeFor({platform:'linux',env:{XDG_DATA_HOME:'rel/dir'},userHome:'/home/me'})).toBe('/home/me/.local/share/agentos');
  expect(defaultHomeFor({platform:'linux',env:{XDG_DATA_HOME:''},userHome:'/home/me'})).toBe('/home/me/.local/share/agentos');
  expect(defaultHomeFor({platform:'linux',env:{AGENT_OS_HOME:'/srv/aos',XDG_DATA_HOME:'/data/me'},userHome:'/home/me'})).toBe('/srv/aos');
  expect(platformDataHome({platform:'linux',env:{},userHome:'/var/home/me'})).toBe('/var/home/me/.local/share/agentos');
  expect(defaultHomeLabel({platform:'linux',env:{}})).toBe('~/.local/share/agentos');
  expect(defaultHomeLabel({platform:'linux',env:{XDG_DATA_HOME:'/data/me'}})).toBe('$XDG_DATA_HOME/agentos');
 });
 it('is the folder the Linux session scripts use (infra/os/session/agentos-env)',async()=>{
  const env=await readFile(join(root,'infra/os/session/agentos-env'),'utf8');
  expect(env).toContain('local data="${XDG_DATA_HOME:-$HOME/.local/share}"');
  expect(env).toContain('export AGENT_OS_HOME="${AGENT_OS_HOME:-$data/agentos}"');
 });
});

/** key=value directives of a unit file, in order (comments and section headers dropped). */
const directives=(text:string)=>text.split('\n').filter(line=>/^[A-Za-z]+=/.test(line)).map(line=>[line.slice(0,line.indexOf('=')),line.slice(line.indexOf('=')+1)] as const);

describe('systemd user unit (scripts/services.ts)',()=>{
 let dir:string,user:string,config:AppConfig,linger:string,calls:string[][],answers:Record<string,{code:number;stdout:string;stderr:string}>;
 beforeEach(async()=>{
  dir=await realpath(await mkdtemp(join(tmpdir(),'agentos-linux-')));user=join(dir,'user home');linger=join(dir,'linger');
  const home=join(user,'.local/share/agentos');
  await mkdir(join(home,'private'),{recursive:true,mode:0o700});await mkdir(linger);
  config={home,privateDir:join(home,'private')} as AppConfig;
  calls=[];answers={};
 });
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 const host=(extra:Partial<ServiceHost>={}):ServiceHost=>({platform:'linux',userHome:user,user:'me',lingerDir:linger,env:{PATH:'/usr/local/bin:/usr/bin',HOME:user},
  systemctl:async args=>{calls.push(args);return answers[args[0]!]??{code:0,stdout:'',stderr:''};},...extra});

 it('renders the LaunchAgent command with the directives of infra/os/session/agentos.service',async()=>{
  const unit=renderSystemdUnit(config,host()),template=await readFile(join(root,'infra/os/session/agentos.service'),'utf8');
  const rendered=new Map(directives(unit));
  // Every directive of the packaged unit, with the same value, except the command and its working directory.
  for(const [key,value] of directives(template))if(!['ExecStart','WorkingDirectory'].includes(key))expect([key,rendered.get(key)]).toEqual([key,value]);
  expect(rendered.get('ExecStart')).toBe([process.execPath,'--import',join(repoRoot,'node_modules/tsx/dist/loader.mjs'),join(repoRoot,'scripts/agent-os.ts'),'up','--foreground','--home',config.home].map(value=>'"'+value+'"').join(' '));
  expect(rendered.get('WorkingDirectory')).toBe(repoRoot);
  expect(rendered.get('Environment')).toBe('"PATH=/usr/local/bin:/usr/bin" "HOME='+user+'"');
  expect(unit).toMatch(/^\[Install\]\nWantedBy=default\.target\n$/m);
  expect(systemdUnitPath(host())).toBe(join(user,'.config/systemd/user/agentos.service'));
  expect(systemdUnitPath(host({env:{XDG_CONFIG_HOME:'/cfg'}}))).toBe('/cfg/systemd/user/agentos.service');
  expect(systemdUnitPath(host({env:{XDG_CONFIG_HOME:'relative'}}))).toBe(join(user,'.config/systemd/user/agentos.service'));
 });
 it('quotes arguments for systemd: spaces, quotes, backslashes, specifiers and variables stay literal',()=>{
  expect(systemdExecArg('/home/a b/x')).toBe('"/home/a b/x"');
  expect(systemdExecArg('/h/50%/$HOME/"q"\\')).toBe('"/h/50%%/$$HOME/\\"q\\"\\\\"');
  expect(()=>systemdExecArg('/h/new\nline')).toThrow(/control character/);
  const unit=renderSystemdUnit({...config,home:'/h/100%/$x'},host({env:{PATH:'/a%b:/c$d',HOME:user}}));
  expect(unit).toContain('"--home" "/h/100%%/$$x"');
  // Environment= does not expand $ (only specifiers): $ stays single there.
  expect(unit).toContain('"PATH=/a%%b:/c$d"');
 });
 it('installs, enables and starts the unit, is idempotent and tells about linger',async()=>{
  const first=await installService(config,host());
  const path=join(user,'.config/systemd/user/agentos.service');
  expect(first).toMatchObject({path,supervision:'systemd',state:'installed',linger:'disabled',hint:expect.stringContaining('sudo loginctl enable-linger me')});
  expect(calls).toEqual([['daemon-reload'],['enable','agentos.service'],['start','agentos.service']]);
  expect(await readFile(path,'utf8')).toBe(renderSystemdUnit(config,host()));
  expect((await lstat(path)).mode&0o777).toBe(0o600);
  await writeFile(join(linger,'me'),'');
  calls=[];
  expect(await installService(config,host())).toMatchObject({state:'unchanged',linger:'enabled'});
  expect(await installService(config,host())).not.toHaveProperty('hint');
  expect(calls.slice(0,3)).toEqual([['daemon-reload'],['enable','agentos.service'],['start','agentos.service']]);
  // No operator pause is left behind.
  await expect(lstat(join(config.privateDir,'operator-paused'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await lingerState({user:'me',lingerDir:linger})).toBe('enabled');
  expect(await lingerState({user:'nobody-here',lingerDir:linger})).toBe('disabled');
 });
 it('reports a systemctl failure and never replaces a unit of another installation',async()=>{
  answers.enable={code:1,stdout:'',stderr:'Failed to connect to bus: No medium found'};
  await expect(installService(config,host())).rejects.toThrow(/systemctl --user enable failed \(exit 1\): Failed to connect to bus.*systemd user manager/);
  const path=systemdUnitPath(host());
  await writeFile(path,'[Service]\nExecStart=/usr/bin/something-else\n');
  delete answers.enable;calls=[];
  await expect(installService(config,host())).rejects.toThrow(/belongs to a different AgentOS installation/);
  expect(await readFile(path,'utf8')).toBe('[Service]\nExecStart=/usr/bin/something-else\n');
  await expect(uninstallService(config,host())).rejects.toThrow(/different installation/);
  expect(calls).toEqual([]);
 });
 it('re-running under the systemd-started supervisor is a no-op; another foreground supervisor is refused',async context=>{
  // Process identity comes from /bin/ps; an OS sandbox that forbids running it cannot host this case.
  const identity=await processIdentity(process.pid).catch((error:NodeJS.ErrnoException)=>{if(error.code==='EPERM')return undefined;throw error;});
  if(!identity){context.skip();return;}
  await installService(config,host());
  // This test process plays the supervisor that systemd started (a foreground record, as `up --foreground` writes).
  await writeFile(join(config.privateDir,'supervisor-process.json'),JSON.stringify({...identity,pid:process.pid,executable:process.execPath,entry:join(repoRoot,'scripts/agent-os.ts'),home:config.home,supervision:'foreground'}),{mode:0o600});
  answers.show={code:0,stdout:process.pid+'\n',stderr:''};calls=[];
  expect(await installService(config,host())).toMatchObject({state:'unchanged'});
  expect(calls).toEqual([['show','--property=MainPID','--value','agentos.service'],['enable','agentos.service']]);
  // A changed unit (another PATH) is rewritten for the next start; the running supervisor is not restarted.
  calls=[];
  expect(await installService(config,host({env:{PATH:'/opt/node/bin:/usr/bin',HOME:user}}))).toMatchObject({state:'updated',restart:expect.stringContaining('systemctl --user restart agentos.service')});
  expect(calls.map(args=>args[0])).toEqual(['show','daemon-reload','enable']);
  answers.show={code:0,stdout:'4242\n',stderr:''};
  await expect(installService(config,host())).rejects.toThrow(/existing foreground\/systemd supervisor owns this home/);
 });
 it('uninstalls: disable --now (waits for the supervisor), removes the unit, reloads; data stays',async()=>{
  await installService(config,host());calls=[];
  expect(await uninstallService(config,host())).toEqual({state:'uninstalled',data:'retained'});
  expect(calls).toEqual([['disable','--now','agentos.service'],['daemon-reload']]);
  await expect(lstat(systemdUnitPath(host()))).rejects.toMatchObject({code:'ENOENT'});
  expect((await lstat(config.privateDir)).isDirectory()).toBe(true);
 });
});

describe('Linux doctor items (scripts/doctor.ts)',()=>{
 const probe=(over:Partial<LinuxProbe>={}):Partial<LinuxProbe>=>({
  env:{HOME:'/home/me',XDG_RUNTIME_DIR:'/run/user/1000'},user:'me',uid:1000,
  readText:async path=>{if(path==='/sys/kernel/security/lsm')return 'lockdown,capability,yama,selinux,bpf,landlock\n';throw Object.assign(new Error('no'),{code:'ENOENT'});},
  stat:async path=>({'/home/me/.local/share':{uid:1000,mode:0o40755,isDirectory:true,isSymbolicLink:false},'/home/me/.local/share/agentos':{uid:1000,mode:0o40700,isDirectory:true,isSymbolicLink:false},'/run/user/1000':{uid:1000,mode:0o40700,isDirectory:true,isSymbolicLink:false},'/var/lib/systemd/linger/me':{uid:0,mode:0o100644,isDirectory:false,isSymbolicLink:false}} as Record<string,{uid:number;mode:number;isDirectory:boolean;isSymbolicLink:boolean}>)[path],
  which:async name=>['chromium-browser','pdftotext','ffmpeg','espeak-ng'].includes(name)?'/usr/bin/'+name:null,
  run:async (program,args)=>program==='systemctl'&&args.join(' ')==='--user is-system-running'?{code:0,stdout:'running\n',stderr:''}:{code:1,stdout:'',stderr:''},
  ...over});
 const byName=(checks:Check[])=>new Map(checks.map(check=>[check.name,check]));

 it('a ready Fedora host: systemd user manager, linger, Landlock, optional tools, XDG paths; macOS-only items not applicable',async()=>{
  const checks=byName(await linuxHostChecks('/home/me/.local/share/agentos',probe()));
  for(const name of ['systemd-user','linger','landlock','chromium','poppler','ffmpeg','espeak-ng','xdg-paths'])expect([name,checks.get(name)?.state]).toEqual([name,'ready']);
  expect(checks.get('chromium')?.detail).toBe('/usr/bin/chromium-browser');
  expect(checks.get('poppler')?.detail).toBe('/usr/bin/pdftotext');
  for(const name of ['launchctl','vz','sandbox-exec','pdfkit','xcodebuild'])expect(checks.get(name)).toMatchObject({state:'not_applicable',detail:expect.stringMatching(/^macOS only — not applicable on Linux/)});
 });
 it('says what is missing and how to get it',async()=>{
  const checks=byName(await linuxHostChecks('/home/me/.local/share/agentos',probe({
   run:async()=>({code:1,stdout:'offline\n',stderr:''}),
   readText:async()=>'capability,selinux\n',
   which:async()=>null,
   stat:async path=>path==='/home/me/.local/share'?{uid:0,mode:0o40777,isDirectory:true,isSymbolicLink:false}:undefined,
  })));
  expect(checks.get('systemd-user')).toMatchObject({state:'missing',detail:expect.stringContaining('offline')});
  expect(checks.get('linger')).toMatchObject({state:'missing',detail:expect.stringContaining('sudo loginctl enable-linger me')});
  expect(checks.get('landlock')).toMatchObject({state:'missing',detail:expect.stringContaining('capability,selinux')});
  expect(checks.get('poppler')).toMatchObject({state:'missing',detail:expect.stringContaining('sudo dnf install poppler-utils')});
  expect(checks.get('xdg-paths')).toMatchObject({state:'error',detail:expect.stringMatching(/owned by uid 0.*XDG_RUNTIME_DIR \/run\/user\/1000 missing/)});
  // No systemctl at all, and an unreadable securityfs (a container).
  const bare=byName(await linuxHostChecks('/h',probe({run:async()=>{throw Object.assign(new Error('spawn systemctl ENOENT'),{code:'ENOENT'});},readText:async()=>{throw new Error('EACCES');}})));
  expect(bare.get('systemd-user')).toMatchObject({state:'missing',detail:expect.stringContaining('systemctl not found')});
  expect(bare.get('landlock')).toMatchObject({state:'missing',detail:expect.stringContaining('unreadable')});
 });
 it('accepts linux/arm64 and linux/x64 and inspects images for the host architecture',()=>{
  expect(linuxHostCheck('arm64')).toMatchObject({name:'host',state:'ready'});
  expect(linuxHostCheck('x64')).toMatchObject({name:'host',state:'ready'});
  expect(linuxHostCheck('riscv64')).toMatchObject({name:'host',state:'error'});
  expect(imagePlatform('x64')).toBe('linux/amd64');expect(imagePlatform('arm64')).toBe('linux/arm64');
 });
});

describe('scripts/install-linux.sh',()=>{
 const script=join(root,'scripts/install-linux.sh');
 let dir:string;
 beforeEach(async()=>{dir=await realpath(await mkdtemp(join(tmpdir(),'agentos-install-')));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 async function fake(name:string,body:string){await writeFile(join(dir,name),'#!/bin/sh\n'+body+'\n');await chmod(join(dir,name),0o755);}
 const runScript=async(env:Record<string,string>,args:string[]=[])=>{
  try{const {stdout,stderr}=await run('/bin/bash',[script,...args],{env:{PATH:dir+':/usr/bin:/bin',HOME:dir,...env},timeout:20_000});return {code:0,out:stdout+stderr};}
  catch(error){const failure=error as {code:number;stdout:string;stderr:string};return {code:failure.code,out:failure.stdout+failure.stderr};}
 };

 it('is strict bash, executable, and does the documented steps',async()=>{
  const text=await readFile(script,'utf8');
  expect(text.startsWith('#!/usr/bin/env bash\n')).toBe(true);
  expect(text).toMatch(/^set -euo pipefail$/m);
  for(const step of ['pnpm install --frozen-lockfile','pnpm build:web','install-service --home "$home"','scripts/agentos.ts" doctor --home "$home"','loginctl enable-linger','corepack'])expect(text).toContain(step);
  expect((await lstat(script)).mode&0o111).not.toBe(0);
  await run('/bin/bash',['-n',script]);
 });
 it('refuses root, other systems and an unsupported Node before touching anything',async()=>{
  await fake('uname','echo Linux');
  await fake('id','echo 0');
  let result=await runScript({});
  expect(result).toMatchObject({code:1});expect(result.out).toContain('do not run this as root');
  await fake('id','[ "$1" = -un ] && echo me || echo 1000');
  await fake('uname','echo Darwin');
  result=await runScript({});
  expect(result.code).toBe(1);expect(result.out).toContain('this installer is for Linux');
  await fake('uname','echo Linux');
  await fake('old-node','echo 22.12.0');
  result=await runScript({AGENTOS_NODE:join(dir,'old-node')});
  expect(result.code).toBe(1);expect(result.out).toContain('requires Node 24.22.1+ in the 24 line');
  result=await runScript({AGENTOS_NODE:join(dir,'old-node')},['--home','relative/home']);
  expect(result.code).toBe(1);expect(result.out).toContain('--home must be an absolute path');
  result=await runScript({},['--bogus']);
  expect(result.code).toBe(1);expect(result.out).toContain('unknown option: --bogus');
 });
 it('requires the host bridge and finds Ubuntu\'s versioned cargo-1.NN (no "optional" bridge that leaves Control unstarted)',async()=>{
  // Ubuntu 24.04 remote install, 2026-12-13: no cargo → helpers skipped → service active but Control never started.
  const text=await readFile(script,'utf8');
  expect(text).toContain('for candidate in /usr/bin/cargo /usr/bin/cargo-1.*; do');
  expect(text).toContain('die "the host bridge (.build/host-bridge/host-bridge) was not built, and AgentOS Control does not start without it.');
  // The check comes before setup and the systemd unit, so a failed bridge build never registers a service that cannot start.
  expect(text.indexOf('if [ ! -x "$root/.build/host-bridge/host-bridge" ]; then')).toBeLessThan(text.indexOf('agent_os setup --home'));
  expect(text.indexOf('if [ ! -x "$root/.build/host-bridge/host-bridge" ]; then')).toBeLessThan(text.indexOf('agent_os install-service --home'));
  // Its cargo choice: run the script's own find_cargo with a fake HOME holding rustup's cargo.
  await mkdir(join(dir,'.cargo','bin'),{recursive:true});await fake('.cargo/bin/cargo','echo "cargo 1.85.1 (x)"');
  const functions=text.slice(text.indexOf('cargo_minor_of() {'),text.indexOf('rust_install_hint() {'));
  const {stdout}=await run('/bin/bash',['-c',functions+'\nfind_cargo'],{env:{HOME:dir,PATH:'/usr/bin:/bin'}});
  expect(stdout.trim()).toBe(join(dir,'.cargo/bin/cargo'));
 });
 it('identifies a Linux process by its start ticks since boot, which a clock step does not move (comm may hold spaces and parentheses)',async()=>{
  const {linuxStartTicks}=await import('../../scripts/services.ts');
  const fields=(start:string)=>['S','1','1234','1234','0','-1','4194560','100','0','0','0','5','3','0','0','20','0','11','0',start,'1234567'].join(' ');
  expect(linuxStartTicks('4242 (node) '+fields('98765'))).toBe('boot+98765');
  expect(linuxStartTicks('4242 (agent os (x) ) '+fields('5'))).toBe('boot+5');
  expect(linuxStartTicks('garbage')).toBeUndefined();
  expect(linuxStartTicks('4242 (node) S 1 2')).toBeUndefined();
 });
});
