import {execFile} from 'node:child_process';
import {access,constants,readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {promisify} from 'node:util';

/*
 * The cargo the native helper builds (build-host-bridge.ts, build-host-pty.ts, build-exec-sandbox.ts) use — the same choice as
 * scripts/install-linux.sh, never a PATH search:
 *  1. rustup's fixed location ~/.cargo/bin/cargo (macOS and Linux);
 *  2. Linux only: the distribution's toolchains, the newest of /usr/bin/cargo and Ubuntu/Debian's versioned /usr/bin/cargo-1.NN
 *     (apt install cargo-1.85 …; Ubuntu 24.04's plain `cargo` is 1.75, which cannot read the format-4 Cargo.lock).
 * Without the host bridge Control does not start (scripts/services.ts), so a server whose only cargo is versioned must still build it
 * (Ubuntu 24.04 remote install, 2026-12-13).
 */
export const minimumCargoMinor=78;
export interface CargoCandidate {path:string;minor:number|undefined}
/** `cargo 1.85.1 (d73d2caf9 2024-12-31)` → 85; anything else → undefined. */
export function cargoMinor(versionLine:string):number|undefined{const match=/^cargo 1\.(\d+)\./.exec(versionLine.trim());return match?Number(match[1]):undefined;}
/** Newest system cargo; one at least 1.78 wins over any older one, an older one is still returned (its build fails with its own message). */
export function pickSystemCargo(candidates:CargoCandidate[]):string|undefined{
 const known=candidates.filter(candidate=>candidate.minor!==undefined).sort((a,b)=>b.minor!-a.minor!);
 return known[0]?.path??candidates[0]?.path;
}
const executable=(path:string)=>access(path,constants.X_OK).then(()=>true,()=>false);
export async function findCargo(options:{platform?:NodeJS.Platform;home?:string;usrBin?:string;version?:(path:string)=>Promise<string>}={}):Promise<string>{
 const platform=options.platform??process.platform,rustup=(options.home??homedir())+'/.cargo/bin/cargo';
 if(await executable(rustup))return rustup;
 if(platform!=='linux')throw new Error('cargo not found at '+rustup+' (install Rust with rustup: https://rustup.rs)');
 const bin=options.usrBin??'/usr/bin',names=await readdir(bin).catch(()=>[] as string[]);
 const paths=names.filter(name=>name==='cargo'||/^cargo-1\.\d+$/.test(name)).map(name=>bin+'/'+name);
 const version=options.version??(async(path:string)=>(await promisify(execFile)(path,['--version'],{timeout:30000})).stdout);
 const candidates:CargoCandidate[]=[];
 for(const path of paths)if(await executable(path))candidates.push({path,minor:await version(path).then(cargoMinor,()=>undefined)});
 const picked=pickSystemCargo(candidates);
 if(!picked)throw new Error('cargo not found (~/.cargo/bin/cargo, '+bin+'/cargo or '+bin+'/cargo-1.NN); install Rust 1.'+minimumCargoMinor+'+ first (rustup, Fedora: dnf install cargo, Ubuntu: apt install cargo-1.85)');
 return picked;
}
