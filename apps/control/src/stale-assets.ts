import {readdir,stat} from 'node:fs/promises';
import {join,resolve,sep} from 'node:path';
/*
 * Web chunks of the previous releases. A tab opened before a zero-downtime update still asks for the old hashed files
 * (/assets/feeds-IHBPRvXX.js); the current dist no longer has them. A bundled install keeps the earlier releases under
 * <home>/releases/<version>/lib/node_modules/<name>/apps/web/dist, so the exact file is served from there. Source installs: nothing.
 */
export const hashedAssetName=/^[A-Za-z0-9_][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{6,}\.(?:js|css|mjs|woff2?|svg|png|jpe?g|webp|gif|ico|wasm|map)$/;
export const assetContentTypes:Record<string,string>={js:'text/javascript; charset=utf-8',mjs:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',woff:'font/woff',woff2:'font/woff2',svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',ico:'image/x-icon',wasm:'application/wasm',map:'application/json'};
export interface ReleaseLayout{releases:string;version:string;suffix:string[]}
/** webDir = <home>/releases/<version>/lib/node_modules/<name...>/apps/web/dist → the pieces, or null when it is not a release tree. */
export function releaseLayoutOf(webDir:string):ReleaseLayout|null{
 const parts=resolve(webDir).split(sep);const index=parts.lastIndexOf('releases');
 if(index<1||parts[index+2]!=='lib'||parts[index+3]!=='node_modules'||!parts[index+1])return null;
 const rest=parts.slice(index+4);if(rest.length<4)return null;
 return {releases:parts.slice(0,index+1).join(sep)||sep,version:parts[index+1]!,suffix:rest};
}
const versionParts=(v:string)=>v.split(/[.+-]/).map(p=>/^\d+$/.test(p)?Number(p):-1);
export function compareVersionsDesc(a:string,b:string):number{
 const x=versionParts(a),y=versionParts(b);
 for(let i=0;i<Math.max(x.length,y.length);i++){const d=(y[i]??-1)-(x[i]??-1);if(d)return d;}
 return b.localeCompare(a);
}
export interface StaleAssetFinder{find(name:string):Promise<string|null>}
export function staleAssetFinder(webDir:string,options:{limit?:number;ttlMs?:number;now?:()=>number}={}):StaleAssetFinder{
 const layout=releaseLayoutOf(webDir);const limit=options.limit??4,ttl=options.ttlMs??60_000,now=options.now??Date.now;
 if(!layout)return {find:async()=>null};
 const found=new Map<string,string>();const missing=new Map<string,number>();
 return {async find(name){
  if(!hashedAssetName.test(name)||name.includes('..'))return null;
  const hit=found.get(name);if(hit){if(await stat(hit).then(s=>s.isFile(),()=>false))return hit;found.delete(name);}
  const missedAt=missing.get(name);if(missedAt!==undefined&&now()-missedAt<ttl)return null;
  const versions=(await readdir(layout.releases).catch(()=>[] as string[])).filter(v=>v!==layout.version&&!v.includes('.staging-')&&!v.startsWith('.')).sort(compareVersionsDesc).slice(0,limit);
  for(const version of versions){
   const file=join(layout.releases,version,'lib','node_modules',...layout.suffix,'assets',name);
   if(await stat(file).then(s=>s.isFile(),()=>false)){found.set(name,file);return file;}
  }
  if(missing.size>500)missing.clear();
  missing.set(name,now());return null;
 }};
}
