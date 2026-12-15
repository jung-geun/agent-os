import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,copyFile,mkdir,readFile,rename,rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

// Developer-machine build, run in infra/host-tools so .cargo/config.toml pins the macOS 14 floor. The production Mac has no Rust toolchain: it receives these exact binaries,
// checked against the release manifest hashes, and Control only needs the owner-only executables.
// Linux reads its sensors in-process from /proc and /sys (apps/control/src/host-sensors.ts) and has no npm cache cleanup helper
// (system-memory.ts offers cleanup on the macOS host only), so there is nothing to build: say so and succeed.
if(process.platform==='linux'){console.log(JSON.stringify({built:false,reason:'Linux: host sensors are read in-process from /proc and /sys; cache-cleanup is macOS-only'}));process.exit(0);}
if(process.platform!=='darwin'||process.arch!=='arm64')throw new Error('Host sensors require Apple Silicon macOS');
const manifest=fileURLToPath(new URL('../infra/host-tools/Cargo.toml',import.meta.url)),target=fileURLToPath(new URL('../infra/host-tools/target/',import.meta.url));
const directory=new URL('../.build/metrics/',import.meta.url);
await mkdir(directory,{recursive:true,mode:0o700});
// The toolchain is resolved from rustup's fixed location, never from an inherited PATH.
await promisify(execFile)(`${homedir()}/.cargo/bin/cargo`,['build','--release','--locked','--offline','--manifest-path',manifest,'--target-dir',target,'-p','host-sensors','-p','cache-cleanup'],{cwd:fileURLToPath(new URL('../infra/host-tools/',import.meta.url)),timeout:300000,maxBuffer:1<<20});
for(const [name,description] of [['host-sensors','read-only one-shot sensors, no service installed'],['cache-cleanup','owner-confirmed finite cache deletion, no privileged service installed']]as const){
 const binary=new URL(name,directory),temporary=new URL(`${name}.${randomUUID()}`,directory);
 try{
  await copyFile(`${target}release/${name}`,fileURLToPath(temporary));await chmod(temporary,0o700);await rename(temporary,binary);
  console.log(`Built ${fileURLToPath(binary)} sha256=${createHash('sha256').update(await readFile(binary)).digest('hex')}; ${description}`);
 }finally{await rm(temporary,{force:true});}
}
