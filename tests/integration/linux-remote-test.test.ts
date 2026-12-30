import {spawnSync} from 'node:child_process';
import {chmod,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach,describe,expect,it} from 'vitest';

// scripts/linux-remote-test.sh without a server: a fake `ssh` answers the probe from a canned file, so argument handling, OS and
// sudo detection and the package guidance are checked on any machine. The real run (VM dev, OpenStack) is described in the script header.
const script=fileURLToPath(new URL('../../scripts/linux-remote-test.sh',import.meta.url));
const temps:string[]=[];
afterEach(async()=>{for(const dir of temps.splice(0))await rm(dir,{recursive:true,force:true});});
async function fixture(probe:string|null){
 const dir=await mkdtemp(join(tmpdir(),'linux-remote-test-'));temps.push(dir);
 await writeFile(join(dir,'probe.txt'),probe??'');
 // Answers the probe script (it prints arch=...) from probe.txt; any other script fails; probe===null: ssh itself fails.
 await writeFile(join(dir,'ssh'),`#!/bin/bash\n${probe===null?'exit 255\n':'input=$(cat); case "$input" in *\'echo "arch=\'*) cat "'+join(dir,'probe.txt')+'" ;; *) echo "unexpected remote command" >&2; exit 9 ;; esac\n'}`);
 await chmod(join(dir,'ssh'),0o755);
 return dir;
}
const run=(dir:string|null,args:string[])=>{
 const result=spawnSync('bash',[script,...args],{encoding:'utf8',env:{...process.env,PATH:(dir?dir+':':'')+process.env.PATH,HOME:dir??process.env.HOME},timeout:60000});
 return {code:result.status,out:(result.stdout??'')+(result.stderr??'')};
};
const probe=(over:Record<string,string>={},missing:string[]=[])=>Object.entries({arch:'x86_64',kernel:'Linux',os_id:'ubuntu',os_like:'debian',os_name:'Ubuntu 24.04.1 LTS',user:'ubuntu',uid:'1000',sudo:'nopass',node:'',cargo:'no',systemd_user:'no',mem_mb:'3900',disk_free_mb:'20000',...over})
 .map(([key,value])=>`${key}=${value}`).concat(missing.map(name=>'missing='+name)).join('\n')+'\n';

describe('linux-remote-test.sh',()=>{
 it('documents itself and rejects bad arguments before touching the network',()=>{
  const help=run(null,['--help']);
  expect(help.code).toBe(0);
  expect(help.out).toMatch(/--host HOST/);expect(help.out).toMatch(/health\/ready/);expect(help.out).toMatch(/--check-only/);
  expect(run(null,[]).code).toBe(2);
  expect(run(null,['--host','x','--bogus']).code).toBe(2);
  expect(run(null,['--host','x','--key','/nonexistent/key']).out).toMatch(/key file not found/);
  expect(run(null,['--host','x','--home','relative/path']).out).toMatch(/remote paths must be absolute/);
 });
 it('stops with a clear failure when ssh cannot connect',async()=>{
  const dir=await fixture(null);
  const result=run(dir,['--host','nowhere','--out',join(dir,'out')]);
  expect(result.code).toBe(1);expect(result.out).toMatch(/FAIL: cannot run commands over ssh/);
 });
 it('refuses a server that is not Linux, is root or has an unsupported architecture',async()=>{
  expect(run(await fixture(probe({kernel:'Darwin'})),['--host','h']).out).toMatch(/not Linux/);
  expect(run(await fixture(probe({uid:'0',user:'root',sudo:'root'})),['--host','h']).out).toMatch(/connected as root/);
  expect(run(await fixture(probe({arch:'riscv64'})),['--host','h']).out).toMatch(/unsupported architecture riscv64/);
 });
 it('prints the apt command and stops (exit 3) when sudo needs a password',async()=>{
  const dir=await fixture(probe({sudo:'password'},['git','rsync','cc','make','xz']));
  const result=run(dir,['--host','h','--user','ubuntu']);
  expect(result.code).toBe(3);
  expect(result.out).toContain('sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y build-essential git rsync xz-utils');
  expect(result.out).toMatch(/STOP: missing/);
 });
 it('prints the dnf command for Fedora, and with --check-only and passwordless sudo only says what it would do',async()=>{
  const fedora=probe({os_id:'fedora',os_like:'',os_name:'Fedora Linux 45',user:'fedora',sudo:'password',arch:'aarch64'},['rsync','cc']);
  expect(run(await fixture(fedora),['--host','h']).out).toContain('sudo dnf install -y gcc gcc-c++ rsync');
  const check=run(await fixture(probe({},['git'])),['--host','h','--check-only']);
  expect(check.code).toBe(0);
  expect(check.out).toContain('would run: sudo apt-get update');
  expect(check.out).toMatch(/Ubuntu 24\.04\.1 LTS, x86_64/);
  expect(check.out).toMatch(/would unpack the official 24\.\d+\.\d+ tarball/);
  expect(check.out).toMatch(/RESULT: ok/);
 });
});
