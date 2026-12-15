import {chmod,lstat,mkdir,readlink,stat,symlink,unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {delimiter,dirname,join,resolve} from 'node:path';

/*
 * `agent-os install-cli` / `uninstall-cli`: links scripts/bin/agentos of this install as ~/.local/bin/agentos. Idempotent. It never
 * overwrites a regular file, and replaces an existing link only when that link is broken or is another AgentOS install's launcher.
 */

export const launcherPath=(root:string)=>join(root,'scripts','bin','agentos');
export const linkPath=(home=homedir())=>join(home,'.local','bin','agentos');
const isAgentOSLauncher=(target:string)=>/(^|\/)scripts\/bin\/agentos$/.test(target);

export interface CliLinkState {path:string;target:string;state:'installed'|'missing'|'other'|'broken'|'foreign-file';points?:string;onPath:boolean}
const onPath=(dir:string,env:NodeJS.ProcessEnv)=>(env.PATH??'').split(delimiter).filter(Boolean).some(entry=>resolve(entry)===resolve(dir));

export async function cliLinkState(root:string,options:{home?:string;env?:NodeJS.ProcessEnv}={}):Promise<CliLinkState>{
 const path=linkPath(options.home),target=launcherPath(root),base={path,target,onPath:onPath(dirname(path),options.env??process.env)};
 const info=await lstat(path).catch(()=>undefined);
 if(!info)return {...base,state:'missing'};
 if(!info.isSymbolicLink())return {...base,state:'foreign-file'};
 const points=await readlink(path),absolute=resolve(dirname(path),points);
 if(absolute===target)return {...base,state:'installed',points:absolute};
 const exists=await stat(absolute).then(()=>true,()=>false);
 return {...base,state:exists?'other':'broken',points:absolute};
}

export async function installCli(root:string,options:{home?:string;env?:NodeJS.ProcessEnv}={}){
 const target=launcherPath(root);
 const launcher=await lstat(target).catch(()=>undefined);
 if(!launcher?.isFile())throw new Error('launcher가 없습니다: '+target);
 // The launcher must stay executable (an archive or a copy can drop the bit).
 if((launcher.mode&0o100)===0)await chmod(target,launcher.mode|0o755);
 const current=await cliLinkState(root,options);
 await mkdir(dirname(current.path),{recursive:true});
 let result:'installed'|'unchanged'|'replaced'='installed';
 if(current.state==='installed')result='unchanged';
 else if(current.state==='foreign-file')throw new Error(current.path+'에 다른 파일이 있습니다. 덮어쓰지 않았습니다. 직접 확인한 뒤 옮기거나 지우고 다시 실행하세요.');
 else if(current.state==='other'&&!isAgentOSLauncher(current.points??''))throw new Error(current.path+'는 AgentOS가 아닌 '+current.points+'를 가리킵니다. 덮어쓰지 않았습니다.');
 else if(current.state==='other'||current.state==='broken'){await unlink(current.path);result='replaced';}
 if(result!=='unchanged')await symlink(target,current.path);
 return {path:current.path,target,result,...current.state==='other'||current.state==='broken'?{previous:current.points}:{},onPath:current.onPath,
  ...current.onPath?{}:{warning:dirname(current.path)+'가 PATH에 없습니다. 셸 설정(~/.zshrc 등)에 export PATH="$HOME/.local/bin:$PATH" 를 추가하세요.'}};
}

export async function uninstallCli(root:string,options:{home?:string;env?:NodeJS.ProcessEnv}={}){
 const current=await cliLinkState(root,options);
 if(current.state==='missing')return {path:current.path,result:'absent' as const};
 if(current.state==='installed'||current.state==='broken'&&isAgentOSLauncher(current.points??'')){await unlink(current.path);return {path:current.path,result:'removed' as const};}
 throw new Error(current.path+'는 이 설치의 agentos 링크가 아닙니다('+(current.points??'일반 파일')+'). 지우지 않았습니다.');
}
