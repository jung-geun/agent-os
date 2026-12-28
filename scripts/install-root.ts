import {realpathSync} from 'node:fs';
import {join,sep} from 'node:path';

/*
 * The install root as the services should name it.
 *
 * A source checkout is its own root. An npm-installed release lives in <home>/releases/<version>/lib/node_modules/<name>/ and
 * <home>/current points at the active one (docs/install.md). Node gives modules their real path, so a release would otherwise name
 * itself by version: the LaunchAgent / systemd unit and the service records (private/*-process.json) would have to be rewritten
 * on every update, and a record written by the previous version would read as "a different installation". When this root is
 * exactly what <home>/current resolves to, the root is <home>/current instead: one stable path, switched by replacing the link.
 */
export function logicalInstallRoot(realRoot:string,resolve:(path:string)=>string=realpathSync):string{
 const trailing=realRoot.endsWith(sep),bare=trailing?realRoot.slice(0,-1):realRoot;
 const parts=bare.split(sep),index=parts.lastIndexOf('releases');
 // <home>/releases/<version>/lib/node_modules/<name> (a scoped name has one more part).
 if(index<1||parts[index+2]!=='lib'||parts[index+3]!=='node_modules')return realRoot;
 const current=join(parts.slice(0,index).join(sep)||sep,'current');
 try{if(resolve(current)===resolve(bare))return trailing?current+sep:current;}catch{/* no current link: not the active release */}
 return realRoot;
}

/**
 * Node flags for starting an entry file (scripts/agent-os.ts, apps/control/src/main.ts) by its path under `root`.
 * Under a logical root (<home>/current) Node would give the entry module its real path (releases/<version>/…), so the entries'
 * `import.meta.url===pathToFileURL(process.argv[1]).href` main-module checks never match and the service exits at once without a
 * word (found by the npm install test, 2026-12-13). --preserve-symlinks-main keeps the entry's own path; everything it imports still
 * resolves to real paths. A checkout's real root gets no flag, so its LaunchAgent / systemd unit stays byte-identical.
 */
export function entryNodeFlags(root:string,resolve:(path:string)=>string=realpathSync):string[]{
 const bare=root.endsWith(sep)&&root.length>1?root.slice(0,-1):root;
 try{return resolve(bare)===bare?[]:['--preserve-symlinks-main'];}catch{return [];}
}

/** Login definitions outlive the caller's release. A checkout or release of another home keeps its own path. */
export function serviceInstallRoot(root:string,home:string):string{
 const current=join(home,'current');
 const bare=join(root),releases=join(home,'releases')+sep;
 if(bare===current)return current;
 if(!bare.startsWith(releases))return root;
 const parts=bare.slice(releases.length).split(sep);
 return parts[1]==='lib'&&parts[2]==='node_modules'&&(parts.length===4||parts.length===5&&parts[3]?.startsWith('@'))?current:root;
}
