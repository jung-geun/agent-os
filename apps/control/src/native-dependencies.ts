import {lstat,mkdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';

export const dependencyRoot=(home:string)=>join(home,'deps');

/** One host-wide content/download cache per manager; never expose it to workspace, container or SSH commands. */
export async function dependencyEnvironment(home:string):Promise<Record<string,string>>{
 const root=dependencyRoot(await realpath(home));
 await mkdir(root,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
 const info=await lstat(root);
 if(!info.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0||await realpath(root)!==root)throw new Error('Unsafe dependency cache directory');
 return {
  PNPM_CONFIG_STORE_DIR:join(root,'pnpm'),PNPM_CONFIG_PACKAGE_IMPORT_METHOD:'auto',
  npm_config_cache:join(root,'npm'),
  UV_CACHE_DIR:join(root,'uv'),UV_LINK_MODE:process.platform==='darwin'?'clone':'hardlink',
 };
}
