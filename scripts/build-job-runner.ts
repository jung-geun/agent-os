import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,copyFile,mkdir,readFile,rename,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {findCargo} from './build-cargo.ts';

// Developer-machine build, run in infra/host-tools so .cargo/config.toml pins the macOS 14 floor. The production Mac has no Rust toolchain: it receives this exact binary,
// checked against the release manifest hash, and Control only needs the owner-only executable.
// macOS: Apple Silicon only (the release host). Linux (aarch64 or x86_64, glibc or musl): the same crate with its Linux cfg branch.
if(!(process.platform==='darwin'&&process.arch==='arm64')&&process.platform!=='linux')throw new Error('The native command runner requires Apple Silicon macOS or Linux');
const manifest=fileURLToPath(new URL('../infra/host-tools/Cargo.toml',import.meta.url)),target=fileURLToPath(new URL('../infra/host-tools/target/',import.meta.url));
const directory=new URL('../.build/job-runner/',import.meta.url),binary=new URL('job-runner',directory),temporary=new URL(`job-runner.${randomUUID()}`,directory);
await mkdir(directory,{recursive:true,mode:0o700});
try{
 // The toolchain is resolved from rustup's fixed location (or, on Linux, the distribution's /usr/bin/cargo or cargo-1.NN; build-cargo.ts), never from an inherited PATH.
 await promisify(execFile)(await findCargo(),['build','--release','-j','4','--locked','--offline','--manifest-path',manifest,'--target-dir',target,'-p','job-runner'],{cwd:fileURLToPath(new URL('../infra/host-tools/',import.meta.url)),timeout:240000,maxBuffer:1<<20});
 await copyFile(`${target}release/job-runner`,fileURLToPath(temporary));await chmod(temporary,0o700);await rename(temporary,binary);
 const sha=createHash('sha256').update(await readFile(binary)).digest('hex');
 console.log(`Built ${fileURLToPath(binary)} sha256=${sha}; uses the durable-job stdin protocol; no service installed`);
}finally{await rm(temporary,{force:true});}
