import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,realpath,stat} from 'node:fs/promises';
import {homedir,hostname,networkInterfaces,platform} from 'node:os';
import {basename,dirname,isAbsolute,join,parse,resolve} from 'node:path';

/*
 * Which machine, which folder (workspace project spine, docs/workspace-projects.md §2). Used by Control and by the terminal client
 * (scripts/agentos-cli/workspace-project.ts): both compute the same host id on the same machine, so Control knows when a client's
 * path is a path of its own file system. No git is run: the repository root is read from the `.git` entry.
 */

const digest=(text:string)=>'h-'+createHash('sha256').update('agentos-host\n'+text).digest('hex').slice(0,32);
const run=(file:string,args:string[])=>new Promise<string>(done=>{execFile(file,args,{timeout:3000,windowsHide:true},(error,stdout)=>done(error?'':String(stdout)));});

/** The machine id the operating system keeps (survives renames and reboots); '' when there is none to read. */
async function machineId():Promise<string>{
 const os=platform();
 if(os==='darwin')return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(await run('/usr/sbin/ioreg',['-rd1','-c','IOPlatformExpertDevice']))?.[1]??'';
 if(os==='linux'){
  for(const file of ['/etc/machine-id','/var/lib/dbus/machine-id']){const text=(await readFile(file,'utf8').catch(()=>'')).trim();if(text)return text;}
  return '';
 }
 if(os==='win32')return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(await run('reg',['query','HKLM\\SOFTWARE\\Microsoft\\Cryptography','/v','MachineGuid']))?.[1]??'';
 return '';
}
/** Without a machine id: the lowest hardware address of a real interface and the host name (weaker: a renamed host is a new one). */
function fallbackId():string{
 const macs=Object.values(networkInterfaces()).flatMap(list=>list??[]).filter(item=>!item.internal&&item.mac&&item.mac!=='00:00:00:00:00:00').map(item=>item.mac).sort();
 return 'fallback\n'+(macs[0]??'')+'\n'+hostname();
}
let cached:Promise<string>|null=null;
/**
 * This machine's stable id ('h-' + 32 hex). `AGENTOS_HOST_ID` (a value of that form) overrides it: for a container whose machine id
 * is its image's, and for tests.
 */
export function localHostId(env:NodeJS.ProcessEnv=process.env):Promise<string>{
 const given=env.AGENTOS_HOST_ID?.trim();
 if(given&&/^h-[0-9a-f]{32}$/.test(given))return Promise.resolve(given);
 return cached??=machineId().then(id=>digest(id?platform()+'\n'+id:fallbackId()));
}
export const localHostLabel=()=>hostname().slice(0,200);

export interface CanonicalRoot {
 /** The folder asked about, symlinks resolved. */
 cwd:string;
 /** The workspace root: the main repository's root when cwd is inside a git checkout (a linked worktree resolves to its main repository), else cwd. */
 root:string;
 kind:'git'|'dir';
}
const exists=(path:string)=>stat(path).then(()=>true,()=>false);
/** The main repository root that owns the `.git` entry at `top` (a directory, or a file `gitdir: …` of a linked worktree or submodule). */
async function repositoryRoot(top:string):Promise<string>{
 const entry=join(top,'.git'),info=await stat(entry).catch(()=>null);
 if(!info||info.isDirectory())return top;
 const pointer=/^gitdir:\s*(.+)\s*$/m.exec(await readFile(entry,'utf8').catch(()=>''))?.[1];
 if(!pointer)return top;
 const gitDir=isAbsolute(pointer)?pointer:resolve(top,pointer);
 // A linked worktree's git dir has `commondir` (→ the main repository's .git); a submodule's has none and is a repository of its own.
 const common=(await readFile(join(gitDir,'commondir'),'utf8').catch(()=>'')).trim();
 if(!common)return top;
 const commonDir=await realpath(isAbsolute(common)?common:resolve(gitDir,common)).catch(()=>'');
 return commonDir&&basename(commonDir)==='.git'?dirname(commonDir):top;
}
/**
 * The canonical workspace root of a folder of THIS machine; null when it is not an existing directory. Symlinks are resolved, so two
 * spellings of one folder are one workspace; nothing is matched by name.
 */
export async function canonicalRoot(path:string):Promise<CanonicalRoot|null>{
 const cwd=await realpath(resolve(path)).catch(()=>null);
 if(!cwd||!await stat(cwd).then(info=>info.isDirectory(),()=>false))return null;
 for(let dir=cwd;;dir=dirname(dir)){
  if(await exists(join(dir,'.git')))return {cwd,root:await repositoryRoot(dir),kind:'git'};
  if(dir===dirname(dir))break;
 }
 return {cwd,root:cwd,kind:'dir'};
}
/** Whether a canonical folder is a place that is no project: the home directory or a file system root. */
export function neutralPlace(cwd:string,home:string|undefined):'home'|'root'|null{
 if(parse(cwd).root===cwd)return 'root';
 if(home&&resolve(home)===cwd)return 'home';
 return null;
}
/** This machine's home directory, symlinks resolved. */
export const canonicalHome=()=>realpath(homedir()).catch(()=>homedir());
