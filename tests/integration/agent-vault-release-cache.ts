import {execFile} from 'node:child_process';
import {access,cp,mkdir,mkdtemp,readFile,rename,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {agentVaultRepository} from '../../apps/control/src/agent-vault-updater.ts';

/*
 * Real Agent Vault release archives for the update tests, fetched once and cached outside the repository
 * (`$AGENTOS_TEST_CACHE` or `<tmp>/agentos-test-cache`). `AGENTOS_VAULT_ARCHIVE_<VERSION>` (e.g. AGENTOS_VAULT_ARCHIVE_1_5_0) names a
 * local archive instead. Without the network and without a cached copy the callers skip.
 */
const run=promisify(execFile);
const cacheDir=process.env.AGENTOS_TEST_CACHE??join(tmpdir(),'agentos-test-cache');
const exists=(path:string)=>access(path).then(()=>true,()=>false);

export async function releaseArchive(version:string):Promise<string|null>{
 const named=process.env['AGENTOS_VAULT_ARCHIVE_'+version.replace(/\./g,'_')];
 if(named&&await exists(named))return named;
 const file=join(cacheDir,'agent-vault-v'+version+'.tar.gz');
 if(await exists(file))return file;
 try{
  const response=await fetch('https://codeload.github.com/'+agentVaultRepository+'/tar.gz/refs/tags/v'+version,{signal:AbortSignal.timeout(60_000)});
  if(!response.ok)return null;
  const bytes=Buffer.from(await response.arrayBuffer());
  await mkdir(cacheDir,{recursive:true});
  const part=file+'.'+process.pid+'.part';
  await writeFile(part,bytes);await rename(part,file);
  return file;
 }catch{return null;}
}

/** An extracted bundle folder of `archive` under `parent` (a fresh copy every call). */
export async function extractRelease(archive:string,parent:string):Promise<string>{
 const dir=await mkdtemp(join(parent,'bundle-'));
 await run('tar',['-xzf',archive,'-C',dir,'--strip-components=1']);
 return dir;
}

/**
 * An older bundle to update from, as a copy in `target`: the bundle installed on this machine when it is older than `newer` (the
 * production copy is only read), else the release archive of `fallback`.
 */
export async function olderBundle(target:string,newer:string,fallback='1.3.1'):Promise<string|null>{
 const installed=join(homedir(),'Library','Application Support','AgentOS','tools','agent-vault');
 try{
  const pkg=JSON.parse(await readFile(join(installed,'package.json'),'utf8')) as {name?:string;version?:string};
  const [a,b]=[pkg.version??'',newer].map(value=>value.split('.').map(Number));
  const older=a!.length===3&&(a![0]!<b![0]!||a![0]===b![0]&&(a![1]!<b![1]!||a![1]===b![1]&&a![2]!<b![2]!));
  if(pkg.name==='agent-vault-skill'&&older&&await exists(join(installed,'bin','vault-mcp.mjs'))){
   await cp(installed,target,{recursive:true,filter:path=>!/(^|\/)(\.DS_Store|node_modules|\.git)(\/|$)/.test(path)});
   return pkg.version!;
  }
 }catch{/* not installed here */}
 const archive=await releaseArchive(fallback);
 if(!archive)return null;
 await mkdir(target,{recursive:true});
 await run('tar',['-xzf',archive,'-C',target,'--strip-components=1']);
 return fallback;
}
