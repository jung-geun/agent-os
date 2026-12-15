import {spawnSync} from 'node:child_process';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {AGENTOS_SERVICE_LOG,logNames,logsScript,planSteps} from '../../apps/control/src/remote-agents-kinds.ts';

/*
 * The AgentOS install's preflight on a fresh cloud image (Ubuntu 24.04 has no make/cc): with password-less sudo it installs the
 * packages with apt-get and goes on; without sudo it stops with exit 3 and the exact command. Seen on OpenStack 2026-12-13
 * ("사전 점검 실패 · 종료 코드 3"). Runs the real step script against stub commands.
 */
let root='';
afterEach(()=>{if(root)rmSync(root,{recursive:true,force:true});});
const preflightScript=()=>planSteps('agentos','install',{purge:false},'/src').find(item=>item.id==='preflight')!.script;
/**
 * cargo: 'present' puts a cargo 1.85 at ~/.cargo/bin (rustup's place); 'absent' leaves none, and then apt-get install cargo-1.NN or the
 * rustup script (curl) "installs" one there unless the option says it fails. aptCargo: the versioned packages apt-cache lists.
 */
function sandbox({sudo,cargo='present',aptCargo=[],rustup=true}:{sudo:boolean;cargo?:'present'|'absent';aptCargo?:string[];rustup?:boolean}){
 root=mkdtempSync(join(tmpdir(),'aos-preflight-'));
 const bin=join(root,'bin');mkdirSync(bin);
 // Real tools the script itself uses; everything the preflight asks for except make and cc.
 for(const name of ['sh','bash','id','df','awk','env','cat','echo','chmod','sed','sort','tail','mkdir','printf'])for(const dir of ['/bin','/usr/bin']){const path=join(dir,name);if(existsSync(path)){try{symlinkSync(path,join(bin,name));}catch{}break;}}
 const log=join(root,'apt.log'),cargoBin=join(root,'.cargo','bin');
 const write=(name:string,body:string)=>{writeFileSync(join(bin,name),'#!/bin/sh\n'+body+'\n');chmodSync(join(bin,name),0o755);};
 const makeCargo=`mkdir -p ${cargoBin}; printf '#!/bin/sh\\necho "cargo 1.85.1 (d73d2caf9 2024-12-31)"\\n' > ${cargoBin}/cargo; chmod +x ${cargoBin}/cargo`;
 if(cargo==='present'){mkdirSync(cargoBin,{recursive:true});writeFileSync(join(cargoBin,'cargo'),'#!/bin/sh\necho "cargo 1.85.1 (d73d2caf9 2024-12-31)"\n');chmodSync(join(cargoBin,'cargo'),0o755);}
 for(const name of ['tar','xz','git','python3'])write(name,'exit 0');
 // curl: the rustup installer piped into sh (a script that "installs" cargo, or nothing when it should fail).
 write('curl',`echo "curl $*" >> ${log}; ${rustup?`echo "${makeCargo.replaceAll('"','\\"')}"`:'exit 0'}`);
 write('uname','case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) echo Linux ;; esac');
 write('sudo',sudo?'[ "$1" = -n ] && shift; [ "$1" = true ] && exit 0; exec "$@"':'exit 1');
 write('apt-cache',aptCargo.map(name=>`echo "${name} - Rust package manager"`).join('\n')||'exit 0');
 // apt-get install: record the packages and "install" make and cc, or cargo for a cargo-1.NN package.
 write('apt-get',`echo "$@" >> ${log}; case " $* " in *" cargo-1."*) ${makeCargo} ;; *" install "*) printf '#!/bin/sh\\n' > ${bin}/make; printf '#!/bin/sh\\n' > ${bin}/cc; chmod +x ${bin}/make ${bin}/cc ;; esac`);
 return {bin,log};
}
const run=(bin:string)=>{const result=spawnSync(join(bin,'sh'),['-c',preflightScript()],{encoding:'utf8',env:{PATH:bin,HOME:root}});return {...result,stdout:result.stdout+result.stderr};};
/** The Rust check also looks at the system's /usr/bin/cargo and cargo-1.NN: on a host that has one, "no cargo" cannot be staged. */
const systemCargo=existsSync('/usr/bin')&&readdirSync('/usr/bin').some(name=>name==='cargo'||/^cargo-1\.\d+$/.test(name));

describe('remote AgentOS install preflight',()=>{
 it('installs missing build tools with apt-get when sudo needs no password',()=>{
  const {bin,log}=sandbox({sudo:true});
  const result=run(bin);
  expect(result.stdout).toContain('필수 명령이 없어 설치합니다 (apt-get): build-essential build-essential');
  expect(readFileSync(log,'utf8')).toMatch(/install -y -qq build-essential/);
  expect(result.status).toBe(0);
 });
 it('stops with exit 3 and the command when sudo asks for a password',()=>{
  const {bin}=sandbox({sudo:false});
  const result=run(bin);
  expect(result.status).toBe(3);
  expect(result.stdout).toContain('필수 명령이 없습니다: make cc');
  expect(result.stdout).toContain('build-essential');
 });
});

/*
 * Rust for the host bridge (Ubuntu 24.04 remote install, 2026-12-13): the cloud image had no cargo, install-linux.sh skipped the
 * "optional" helpers, and the registered service stayed active without ever starting Control (no host bridge). The preflight now
 * makes sure a cargo 1.78+ exists before anything is built.
 */
describe.skipIf(systemCargo)('remote AgentOS install preflight: Rust toolchain',()=>{
 it('keeps an existing cargo 1.78+ and installs nothing',()=>{
  const {bin,log}=sandbox({sudo:true,aptCargo:['cargo-1.97']});
  const result=run(bin);
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/cargo: .*\.cargo\/bin\/cargo \(cargo 1\.85\.1/);
  expect(readFileSync(log,'utf8')).not.toContain('cargo-1.');
 });
 it('installs the newest versioned apt cargo (1.78+) when sudo needs no password',()=>{
  const {bin,log}=sandbox({sudo:true,cargo:'absent',aptCargo:['cargo-1.74','cargo-1.77','cargo-1.85','cargo-1.97','cargo-1.80']});
  const result=run(bin);
  expect(result.stdout).toContain('Rust(cargo 1.78+)가 없습니다');
  expect(result.stdout).toContain('설치합니다 (apt-get): cargo-1.97');
  expect(readFileSync(log,'utf8')).toMatch(/install -y -qq cargo-1\.97/);
  expect(readFileSync(log,'utf8')).not.toContain('curl');
  expect(result.status).toBe(0);
 });
 it('falls back to rustup in ~/.cargo without sudo, and stops with exit 3 when that fails too',()=>{
  let sandboxed=sandbox({sudo:false,cargo:'absent'});
  // make/cc missing without sudo stops earlier; give them so the Rust part is reached.
  for(const name of ['make','cc']){writeFileSync(join(sandboxed.bin,name),'#!/bin/sh\n');chmodSync(join(sandboxed.bin,name),0o755);}
  let result=run(sandboxed.bin);
  expect(result.stdout).toContain('rustup 공식 설치 스크립트');
  expect(readFileSync(sandboxed.log,'utf8')).toContain('https://sh.rustup.rs');
  expect(result.stdout).toMatch(/cargo: .*\.cargo\/bin\/cargo/);
  expect(result.status).toBe(0);
  rmSync(root,{recursive:true,force:true});
  sandboxed=sandbox({sudo:false,cargo:'absent',rustup:false});
  for(const name of ['make','cc']){writeFileSync(join(sandboxed.bin,name),'#!/bin/sh\n');chmodSync(join(sandboxed.bin,name),0o755);}
  result=run(sandboxed.bin);
  expect(result.status).toBe(3);
  expect(result.stdout).toContain('Rust 1.78+를 설치하지 못했습니다');
 });
});

describe('remote AgentOS log "service" (systemd user unit journal)',()=>{
 const runLog=(bin:string)=>{const item=logsScript('agentos',40,'service');const result=spawnSync(join(bin,'sh'),['-c',item.script,'agentos-remote',...item.args],{encoding:'utf8',env:{PATH:bin,HOME:root}});return {...result,stdout:result.stdout+result.stderr,args:item.args};};
 function logSandbox(){
  root=mkdtempSync(join(tmpdir(),'aos-servicelog-'));const bin=join(root,'bin');mkdirSync(bin);
  for(const name of ['sh','sed','cat','printf'])for(const dir of ['/bin','/usr/bin']){const path=join(dir,name);if(existsSync(path)){try{symlinkSync(path,join(bin,name));}catch{}break;}}
  const write=(name:string,body:string)=>{writeFileSync(join(bin,name),'#!/bin/sh\n'+body+'\n');chmodSync(join(bin,name),0o755);};
  return {bin,write,calls:join(root,'calls.log')};
 }
 it('is offered for AgentOS and runs journalctl --user -u agentos.service with the line count as a positional argument',()=>{
  expect(logNames.agentos).toEqual(['control','supervisor','host-bridge','service']);
  expect(AGENTOS_SERVICE_LOG).toContain('journalctl --user -u agentos.service -n "$1" --no-pager');
  const {bin,write,calls}=logSandbox();
  write('systemctl',`echo "systemctl $*" >> ${calls}; case "$2" in is-active) echo active ;; esac; exit 0`);
  write('journalctl',`echo "journalctl $*" >> ${calls}; echo "agentos[42]: Host bridge executable is missing"`);
  const result=runLog(bin);
  expect(result.args).toEqual(['40','service']);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('agentos.service: active');
  expect(result.stdout).toContain('Host bridge executable is missing');
  expect(readFileSync(calls,'utf8')).toContain('journalctl --user -u agentos.service -n 40 --no-pager');
 });
 it('falls back to systemctl --user status when the journal is not readable, and explains a missing unit or systemd',()=>{
  let sandboxed=logSandbox();
  sandboxed.write('systemctl',`echo "systemctl $*" >> ${sandboxed.calls}; case "$2" in is-active) echo active ;; status) echo "● agentos.service - AgentOS supervisor" ;; esac; exit 0`);
  sandboxed.write('journalctl','echo "No journal files were opened due to insufficient permissions."');
  let result=runLog(sandboxed.bin);
  expect(result.stdout).toContain('저널을 읽지 못했습니다');
  expect(result.stdout).toContain('● agentos.service');
  rmSync(root,{recursive:true,force:true});
  sandboxed=logSandbox();
  sandboxed.write('systemctl','[ "$2" = cat ] && exit 1; exit 0');sandboxed.write('journalctl','exit 0');
  result=runLog(sandboxed.bin);
  expect(result.stdout).toContain('agentos.service가 등록되어 있지 않습니다');
  rmSync(root,{recursive:true,force:true});
  sandboxed=logSandbox();
  result=runLog(sandboxed.bin);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('systemd(journalctl)가 없는 서버입니다');
 });
 it('rejects other names as before',()=>{
  expect(()=>logsScript('agentos',10,'journal')).toThrow(/unknown log/);
  expect(logsScript('agentos',10,'control').script).toContain('aos logs "$2" --lines "$1"');
 });
 it('the verify step asks the CLI for its version with --version (there is no `version` command: it printed the usage and exit 2)',async()=>{
  const {parseCli}=await import('../../scripts/agentos-cli/args.ts');
  const verify=planSteps('agentos','update',{purge:false},'/src').find(item=>item.id==='verify')!.script;
  expect(verify).toContain('aos --version');
  expect(verify).not.toMatch(/aos version\b/);
  expect(parseCli(['--version']).command).toEqual({kind:'version'});
  expect(()=>parseCli(['version'])).toThrow();
 });
});
