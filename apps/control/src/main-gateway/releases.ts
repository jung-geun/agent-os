import {z} from 'zod';
import {AppError} from '@agent-os/contracts';

// Historical immutable package receipt schema and lock validation only.
const Stable=z.string().regex(/^\d{4}\.\d{1,2}\.\d{1,2}$/);
const Integrity=z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/);
export const OpenClawReleaseCatalog=z.object({id:z.uuid(),version:Stable,integrity:Integrity,tarball:z.string().url(),engines:z.string().max(500),checkedAt:z.string(),currentVersion:z.string(),upToDate:z.boolean(),supported:z.boolean(),unsupportedReason:z.string().optional()}).strict();
export type OpenClawReleaseCatalog=z.infer<typeof OpenClawReleaseCatalog>;
export function assertRegistryUrl(value:string):string{
 const url=new URL(value);if(url.protocol!=='https:'||url.hostname!=='registry.npmjs.org'||url.port||url.username||url.password||url.hash||url.search)throw new AppError('release_metadata_invalid','Release download must use the public npm registry',422);return url.href;
}
export function validateReleaseLock(value:unknown,release:OpenClawReleaseCatalog):void{
 const lock=z.object({lockfileVersion:z.literal(3),packages:z.record(z.string(),z.object({version:z.string().optional(),resolved:z.string().optional(),integrity:z.string().optional(),link:z.boolean().optional(),inBundle:z.boolean().optional()}).passthrough())}).parse(value);
 if(Object.keys(lock.packages).length>10000)throw new AppError('release_metadata_invalid','Candidate dependency graph exceeds its bound',422);
 for(const [name,pkg]of Object.entries(lock.packages)){
  if(!name)continue;
  if(name.split('/').some(part=>part==='..'||part==='.')||pkg.link)throw new AppError('release_metadata_invalid','Candidate graph contains an unsafe package path or link',422);
  if(pkg.inBundle&&!pkg.resolved&&!pkg.integrity){
   let parent=name,verified=false;
   while(parent.includes('/node_modules/')){parent=parent.slice(0,parent.lastIndexOf('/node_modules/'));const archive=lock.packages[parent];if(archive?.resolved&&archive.integrity){assertRegistryUrl(archive.resolved);verified=true;break;}}
   if(verified)continue;
  }
  if(!pkg.resolved||!pkg.integrity||!/^sha(?:512|256|1)-[A-Za-z0-9+/]+=*$/.test(pkg.integrity))throw new AppError('release_metadata_invalid','Candidate dependency lacks registry integrity: '+name,422);
  assertRegistryUrl(pkg.resolved);
 }
 const core=lock.packages['node_modules/openclaw'];if(core?.version!==release.version||core.resolved!==release.tarball||core.integrity!==release.integrity)throw new AppError('release_integrity_mismatch','Resolved core differs from the captured approved release',422);
}
