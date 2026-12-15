import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,copyFile,mkdir,readFile,rename,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {findCargo} from './build-cargo.ts';

// Linux only: the Landlock + seccomp helper agent `exec` runs inside (infra/native-exec-sandbox, no crates). Built for this host's
// target (glibc or musl, aarch64 or x86_64) into .build/native-exec-sandbox/, where apps/control/src/native-exec-sandbox.ts finds
// it when neither AGENT_OS_EXEC_SANDBOX nor /usr/local/libexec/agent-os/native-exec-sandbox is set up. --probe then tells whether
// this kernel applies it (Landlock ABI 3, Linux 6.2+).
if(process.platform!=='linux'){console.log(JSON.stringify({built:false,reason:'native-exec-sandbox is a Linux helper (Landlock); macOS exec uses sandbox-exec, nothing to build here'}));process.exit(0);}
const run=promisify(execFile);
const root=fileURLToPath(new URL('../infra/native-exec-sandbox/',import.meta.url)),manifest=root+'Cargo.toml',target=root+'target/';
// rustup's fixed location first, then the newest distribution cargo (/usr/bin/cargo, Ubuntu's cargo-1.NN; build-cargo.ts); never a PATH search.
const cargo=await findCargo();
const directory=new URL('../.build/native-exec-sandbox/',import.meta.url),binary=new URL('native-exec-sandbox',directory),temporary=new URL(`native-exec-sandbox.${randomUUID()}`,directory);
await mkdir(directory,{recursive:true,mode:0o700});
try{
 await run(cargo,['build','--release','--locked','--offline','--manifest-path',manifest,'--target-dir',target],{cwd:root,timeout:240000,maxBuffer:1<<20});
 await copyFile(`${target}release/native-exec-sandbox`,fileURLToPath(temporary));await chmod(temporary,0o700);await rename(temporary,binary);
 const sha=createHash('sha256').update(await readFile(binary)).digest('hex');
 const probe=await run(fileURLToPath(binary),['--probe'],{timeout:10000}).then(()=>'applies on this kernel',(error:{stderr?:string})=>'does not apply here: '+String(error.stderr??'').trim());
 console.log(`Built ${fileURLToPath(binary)} sha256=${sha}; Landlock+seccomp exec helper, probe ${probe}`);
}finally{await rm(temporary,{force:true});}
