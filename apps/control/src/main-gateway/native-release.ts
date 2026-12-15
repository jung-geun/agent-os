import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {join,relative,resolve,sep} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {PROTOCOL_VERSION} from '@openclaw/gateway-protocol/version';
import {OpenClawReleaseCatalog,validateReleaseLock} from './releases.ts';
import {readPrivate} from './private-state.ts';

const require=createRequire(import.meta.url);
const semver=createRequire(require.resolve('openclaw'))('semver') as {satisfies:(version:string,range:string)=>boolean;validRange:(range:string)=>string|null};
const LOCK_LIMIT=32*1024*1024;
const digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
export type Catalog=OpenClawReleaseCatalog;
export type NativeOpenClawRuntime={id:string;version:string;prefix:string;cli:string;buildId:string;integrity:string;lockSha256:string};
const RuntimeSummary=z.object({id:z.uuid(),version:OpenClawReleaseCatalog.shape.version,buildId:z.string().regex(/^[a-zA-Z0-9._:-]{1,161}$/),integrity:OpenClawReleaseCatalog.shape.integrity}).strict();
const Receipt=z.object({schema:z.literal(1),id:z.uuid(),release:OpenClawReleaseCatalog,buildId:RuntimeSummary.shape.buildId,lockSha256:z.string().regex(/^[a-f0-9]{64}$/),files:z.record(z.string(),z.string().regex(/^[a-f0-9]{64}$/)),dependencies:z.record(z.string(),z.string()),protocol:z.literal(PROTOCOL_VERSION),createdAt:z.string()}).strict();
export interface NativeReleaseHost {platform:string;arch:string;node:string}
const host=():NativeReleaseHost=>({platform:process.platform,arch:process.arch,node:process.versions.node});
function unsupported(release:Catalog,current=host()):{code:string;reason:string}|undefined {
 if(current.platform!=='darwin'||current.arch!=='arm64')return {code:'release_platform_unsupported',reason:'Native OpenClaw packages require an Apple Silicon macOS host'};
 if(!semver.satisfies(current.node,release.engines))return {code:'release_engine_unsupported',reason:`Selected release requires Node ${release.engines}; Control uses Node ${current.node}`};
}
async function ownedDirectory(path:string,privateMode=false){const st=await lstat(path);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid?.()||(privateMode&&(st.mode&0o077)!==0))throw new AppError('native_install_invalid','Native package directory is not owner-private or has an unsafe identity',422);}
async function ownedBytes(prefix:string,name:string,limit=4*1024*1024):Promise<Buffer>{
 if(name.startsWith('/')||name.includes('\\')||name.split('/').some(part=>!part||part==='.'||part==='..'))throw new AppError('native_install_invalid','Native receipt contains an unsafe artifact path',422);
 const path=join(prefix,name),canonical=await realpath(path),inside=relative(prefix,canonical);
 if(inside.startsWith('..'+sep)||inside==='..'||inside.startsWith(sep))throw new AppError('native_install_invalid','Native artifact escaped its owned package directory',422);
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const st=await file.stat();if(!st.isFile()||st.uid!==process.getuid?.()||st.size>limit)throw new AppError('native_install_invalid','Native artifact is not a bounded owner-owned file',422);return await file.readFile();}finally{await file.close();}
}
async function graph(prefix:string,release:Catalog,selected:Record<string,string>){
 const bytes=await ownedBytes(prefix,'package-lock.json',LOCK_LIMIT);let lock:any;
 try{lock=JSON.parse(bytes.toString());validateReleaseLock(lock,release);}catch(error){if(error instanceof AppError)throw error;throw new AppError('release_metadata_invalid','Native package dependency lock is invalid',422);}
 for(const name of Object.keys(lock.packages))if(name&&(name.startsWith('/')||name.includes('\\')||!name.startsWith('node_modules/')||name.split('/').some(part=>!part||part==='.'||part==='..')))throw new AppError('release_metadata_invalid','Native dependency lock contains an unsafe package path',422);
 for(const [name,version]of Object.entries(selected)){
  const entry=lock.packages['node_modules/'+name],tarball=`https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
  if(entry?.version!==version||entry.resolved!==tarball)throw new AppError('release_integrity_mismatch','Native dependency lock does not retain every same-release official package',422);
 }
 return digest(bytes);
}
async function identity(prefix:string,release:Catalog,selected:Record<string,string>){
 await ownedDirectory(join(prefix,'node_modules'));await ownedDirectory(join(prefix,'node_modules/openclaw'));
 const files:Record<string,string>={},read=async(name:string)=>{const bytes=await ownedBytes(prefix,name);files[name]=digest(bytes);return JSON.parse(bytes.toString());};
 const manifest=await read('package.json');if(manifest.name!=='agent-os-native-openclaw'||manifest.private!==true||Object.keys(manifest.dependencies??{}).length!==Object.keys(selected).length||Object.entries(selected).some(([name,version])=>manifest.dependencies?.[name]!==version))throw new AppError('native_install_invalid','Native prefix manifest differs from the selected official package set',422);
 const pkg=await read('node_modules/openclaw/package.json');if(pkg.name!=='openclaw'||pkg.version!==release.version||pkg.engines?.node!==release.engines||pkg.bin?.openclaw!=='openclaw.mjs')throw new AppError('release_integrity_mismatch','Installed native CLI package differs from the approved release',422);
 const failure=unsupported(release);if(failure)throw new AppError(failure.code,failure.reason,422);
 const build=await read('node_modules/openclaw/dist/build-info.json');if(build.version!==release.version||!RuntimeSummary.shape.buildId.safeParse(build.buildId).success)throw new AppError('runtime_qualification_failed','Native package build identity differs from the approved release',422);
 files['node_modules/openclaw/openclaw.mjs']=digest(await ownedBytes(prefix,'node_modules/openclaw/openclaw.mjs'));
 for(const [name,version]of Object.entries(selected)){
  if(name==='openclaw')continue;const plugin=await read('node_modules/'+name+'/package.json');if(plugin.name!==name||plugin.version!==version)throw new AppError('release_integrity_mismatch','Installed official packages are not from the same selected release',422);
  if(/-provider$/.test(name)||['@openclaw/codex','@openclaw/discord','@openclaw/slack'].includes(name)){
   const descriptor=await read('node_modules/'+name+'/openclaw.plugin.json');if(!Array.isArray(plugin.openclaw?.extensions)||!plugin.openclaw.extensions.length||typeof descriptor.id!=='string'||!descriptor.id)throw new AppError('runtime_qualification_failed','Selected official native plugin metadata is incomplete',422);
  }
 }
 for(const name of ['node_modules/openclaw/.openclaw-lifecycle-pending','node_modules/openclaw/dist/openclaw-install-guard']){try{await lstat(join(prefix,name));throw new AppError('runtime_qualification_failed','Selected native CLI package lifecycle did not complete',422);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
 return {buildId:build.buildId as string,files};
}
/** Fixed private installation lookup; no path, npm prefix, or global runtime is accepted from a caller. */
export async function resolveNativeOpenClawRuntime(privateDir:string,id:string):Promise<NativeOpenClawRuntime>{
 if(!z.uuid().safeParse(id).success)throw new AppError('native_install_invalid','Native runtime identity must be an installation UUID',422);
 try{
  const base=resolve(privateDir),native=join(base,'openclaw-native'),packages=join(native,'packages'),prefix=join(packages,id);
  for(const path of [base,native,packages,prefix])await ownedDirectory(path,true);
  const canonical=await realpath(prefix);if(canonical!==prefix)throw new AppError('native_install_invalid','Native installation directory has an unexpected canonical path',422);
  const raw=await readPrivate(join(prefix,'installation.json'));if(!raw)throw new AppError('native_install_invalid','Native installation has no immutable qualification receipt',422);
  const parsed=Receipt.safeParse(JSON.parse(raw));if(!parsed.success||parsed.data.id!==id)throw new AppError('native_install_invalid','Native installation receipt identity is invalid',422);const receipt=parsed.data;
  const lockSha256=await graph(prefix,receipt.release,receipt.dependencies);if(lockSha256!==receipt.lockSha256)throw new AppError('release_integrity_mismatch','Native installation dependency lock changed after qualification',422);
  const checked=await identity(prefix,receipt.release,receipt.dependencies);if(checked.buildId!==receipt.buildId||JSON.stringify(checked.files)!==JSON.stringify(receipt.files))throw new AppError('release_integrity_mismatch','Native installation entry artifacts changed after qualification',422);
  return {id,version:receipt.release.version,prefix,cli:join(prefix,'node_modules/openclaw/openclaw.mjs'),buildId:receipt.buildId,integrity:receipt.release.integrity,lockSha256};
 }catch(error){if(error instanceof AppError)throw error;throw new AppError('native_install_invalid','Native installation is missing, unsafe or has an invalid immutable receipt',422);}
}

