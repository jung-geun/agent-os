import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,readFile,readdir,realpath} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {MAIN_OPENCLAW_VERSION} from './archive-constants.ts';
import type {NativeOpenClawRuntime} from './native-release.ts';

export const NativeDerivedSkill=z.object({path:z.string().regex(/^plugin-skills\/[a-z0-9-]+$/),package:z.enum(['openclaw','@openclaw/slack','@openclaw/discord']),version:z.string().regex(/^\d{4}\.\d{1,2}\.\d{1,2}$/),target:z.string(),files:z.record(z.string(),z.string())}).strict();
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const targets:Record<string,{package:'openclaw'|'@openclaw/slack'|'@openclaw/discord';target:string}>={canvas:{package:'openclaw',target:'dist/extensions/canvas/skills/canvas'},'browser-automation':{package:'openclaw',target:'dist/extensions/browser/skills/browser-automation'},discord:{package:'@openclaw/discord',target:'skills/discord'},slack:{package:'@openclaw/slack',target:'skills/slack'},'block-kit':{package:'@openclaw/slack',target:'skills/block-kit'}};
/** Generated exposure is trusted only at an exact known package/version/content boundary. */
export async function nativeSkillIdentity(name:string,runtime?:Pick<NativeOpenClawRuntime,'prefix'|'version'>):Promise<{target:string;identity:z.infer<typeof NativeDerivedSkill>}>{
 const definition=Object.hasOwn(targets,name)?targets[name]:undefined;if(!definition)throw new Error('Unrecognized generated native skill link: '+name);
 const packageRoot=join(runtime?.prefix??root,'node_modules',definition.package),expectedVersion=runtime?.version??MAIN_OPENCLAW_VERSION,manifest=JSON.parse(await readFile(join(packageRoot,'package.json'),'utf8')) as {version?:string};if(manifest.version!==expectedVersion)throw new Error('Native skill target does not match its selected package version');
 const canonicalPackage=await realpath(packageRoot),target=await realpath(join(packageRoot,definition.target)),info=await lstat(target);if(!info.isDirectory()||info.isSymbolicLink()||!target.startsWith(canonicalPackage+'/'))throw new Error('Native skill target escaped its selected package');
 const files:Record<string,string>={};
 async function walk(directory:string):Promise<void>{for(const entry of (await readdir(directory)).sort()){
  const path=join(directory,entry),stat=await lstat(path);if(stat.isSymbolicLink())throw new Error('Generated native skill content contains an unqualified link');
  if(stat.isDirectory()){await walk(path);continue;}if(!stat.isFile())throw new Error('Generated native skill content contains a special file');
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW),hash=createHash('sha256');try{const before=await file.stat();if(before.ino!==stat.ino||before.dev!==stat.dev)throw new Error('Native skill identity changed');for await(const bytes of file.createReadStream({autoClose:false}))hash.update(bytes);const after=await file.stat();if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw new Error('Native skill content changed during qualification');}finally{await file.close();}
  files[relative(target,path)]=hash.digest('hex');
 }}
 await walk(target);if(!files['SKILL.md'])throw new Error('Generated native skill lacks SKILL.md');return {target,identity:{path:'plugin-skills/'+name,package:definition.package,version:expectedVersion,target:definition.target,files}};
}
