import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {open,rename,unlink} from 'node:fs/promises';
import {z} from 'zod';
import {channelDistTag,type UpdateChannel} from '@agent-os/contracts/npm-package';

/*
 * The npm registry, read only: the packument (dist-tags, versions with their tarball and integrity) and verified tarball downloads.
 * Used by `agentos update` (scripts/agentos-cli/update.ts) and Control's daily check (package-update.ts). Nothing here publishes.
 */

export const defaultRegistry='https://registry.npmjs.org/';
const VersionEntry=z.object({version:z.string(),dist:z.object({tarball:z.string(),integrity:z.string().optional(),shasum:z.string().optional()}).loose(),deprecated:z.unknown().optional()}).loose();
export const Packument=z.object({name:z.string(),'dist-tags':z.record(z.string(),z.string()).default({}),versions:z.record(z.string(),VersionEntry).default({})}).loose();
export type Packument=z.infer<typeof Packument>;
export type PackageVersionEntry=z.infer<typeof VersionEntry>;
export interface FetchReply {ok:boolean;status:number;json():Promise<unknown>;arrayBuffer():Promise<ArrayBuffer>;
 /** What a real Response also has; needed only to follow a download (readBytes). */
 headers?:{get(name:string):string|null};body?:ReadableStream<Uint8Array>|null}
export type FetchLike=(url:string,init?:{headers?:Record<string,string>;signal?:AbortSignal})=>Promise<FetchReply>;
/** Bytes received so far and how many there are, null when the server did not say (never guessed). */
export type DownloadProgress=(received:number,total:number|null)=>void;
/** Told where a download is: its bytes, then that all of it is there and is being checked. */
export interface DownloadHooks {onProgress?:DownloadProgress|undefined;onVerify?:(()=>void)|undefined}

/** The whole body, telling `onProgress` as it arrives. `size`: what the source lists for the file, when the response has no length. */
export async function readBytes(response:FetchReply,onProgress?:DownloadProgress,size:number|null=null):Promise<Buffer>{
 if(!onProgress||!response.body)return Buffer.from(await response.arrayBuffer());
 // A compressed transfer's length is not that of the bytes read here.
 const encoding=response.headers?.get('content-encoding'),length=Number(response.headers?.get('content-length')??0);
 const total=Number.isInteger(length)&&length>0&&(!encoding||encoding==='identity')?length:size&&size>0?size:null;
 const chunks:Uint8Array[]=[];let received=0;
 onProgress(0,total);
 for await(const chunk of response.body as unknown as AsyncIterable<Uint8Array>){chunks.push(chunk);received+=chunk.length;onProgress(received,total!==null&&received<=total?total:null);}
 return Buffer.concat(chunks,received);
}

export const normalizeRegistry=(url:string)=>{const parsed=new URL(url);if(!['http:','https:'].includes(parsed.protocol))throw new Error('레지스트리 주소는 http(s)여야 합니다: '+url);return parsed.href.endsWith('/')?parsed.href:parsed.href+'/';};
/** `npm config get registry` (the owner's .npmrc), or null when npm cannot tell. */
export function npmConfiguredRegistry(env:NodeJS.ProcessEnv=process.env):Promise<string|null>{
 return new Promise(resolve=>{execFile('npm',['config','get','registry'],{timeout:15_000,env},(error,stdout)=>{const value=String(stdout??'').trim();resolve(!error&&/^https?:\/\//.test(value)?value:null);});});
}
/** Which registry to read: the explicit one, AGENTOS_NPM_REGISTRY, npm_config_registry, the one remembered at install, npm's own, npmjs. */
export async function pickRegistry(options:{explicit?:string|null|undefined;remembered?:string|null|undefined;env?:NodeJS.ProcessEnv;askNpm?:boolean}={}):Promise<string>{
 const env=options.env??process.env;
 const chosen=options.explicit||env.AGENTOS_NPM_REGISTRY||env.npm_config_registry||options.remembered||(options.askNpm===false?null:await npmConfiguredRegistry(env))||defaultRegistry;
 return normalizeRegistry(chosen);
}
const packumentUrl=(registry:string,name:string)=>normalizeRegistry(registry)+name.replace('/','%2f');

export async function fetchPackument(registry:string,name:string,fetcher:FetchLike=fetch as unknown as FetchLike):Promise<Packument>{
 const response=await fetcher(packumentUrl(registry,name),{headers:{accept:'application/json'},signal:AbortSignal.timeout(30_000)});
 if(response.status===404)throw new Error(name+' 패키지가 레지스트리('+registry+')에 없습니다.');
 if(!response.ok)throw new Error('레지스트리 응답 '+response.status+' ('+registry+')');
 return Packument.parse(await response.json());
}

// ---- semver (enough for npm release versions: MAJOR.MINOR.PATCH[-prerelease][+build]) ----
type Parsed={core:[number,number,number];pre:(string|number)[]};
export function parseSemver(version:string):Parsed|null{
 const match=/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
 if(!match)return null;
 return {core:[Number(match[1]),Number(match[2]),Number(match[3])],pre:match[4]?match[4].split('.').map(part=>/^\d+$/.test(part)?Number(part):part):[]};
}
/** <0 when a is older than b, 0 when equal (build metadata ignored), >0 when newer. Unparsable versions sort first. */
export function compareSemver(a:string,b:string):number{
 const x=parseSemver(a),y=parseSemver(b);
 if(!x||!y)return x?1:y?-1:0;
 for(let index=0;index<3;index++)if(x.core[index]!==y.core[index])return x.core[index]!-y.core[index]!;
 if(!x.pre.length||!y.pre.length)return x.pre.length?-1:y.pre.length?1:0;
 for(let index=0;index<Math.max(x.pre.length,y.pre.length);index++){
  const p=x.pre[index],q=y.pre[index];
  if(p===undefined)return -1;if(q===undefined)return 1;
  if(p===q)continue;
  if(typeof p==='number'&&typeof q==='number')return p-q;
  if(typeof p==='number')return -1;if(typeof q==='number')return 1;
  return p<q?-1:1;
 }
 return 0;
}

export interface UpdateTarget {version:string;entry:PackageVersionEntry;tag:string|null}
/** The version to install: an explicit one, else the channel's dist-tag. */
export function resolveTarget(packument:Packument,options:{channel:UpdateChannel;version?:string|null|undefined}):UpdateTarget{
 if(options.version){
  const entry=packument.versions[options.version];
  if(!entry)throw new Error(packument.name+'@'+options.version+' 버전이 레지스트리에 없습니다.');
  return {version:options.version,entry,tag:null};
 }
 const tag=channelDistTag[options.channel],version=packument['dist-tags'][tag];
 if(!version)throw new Error(packument.name+'에 '+tag+' 태그('+options.channel+' 채널)가 없습니다.');
 const entry=packument.versions[version];
 if(!entry)throw new Error(packument.name+'@'+version+'('+tag+')의 정보가 레지스트리에 없습니다.');
 return {version,entry,tag};
}

/** Checks bytes against an npm `integrity` (SRI, sha512/sha384/sha256; any listed hash may match) and/or a sha1 `shasum`. */
export function verifyIntegrity(bytes:Buffer,dist:{integrity?:string|undefined;shasum?:string|undefined}):{ok:boolean;checked:string[];reason?:string}{
 const checked:string[]=[];
 if(dist.integrity){
  const entries=dist.integrity.trim().split(/\s+/).map(item=>/^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)/.exec(item)).filter((item):item is RegExpExecArray=>Boolean(item));
  if(!entries.length)return {ok:false,checked,reason:'integrity 형식을 알 수 없습니다'};
  const match=entries.some(([,algorithm,digest])=>createHash(algorithm!).update(bytes).digest('base64')===digest);
  checked.push('integrity');
  if(!match)return {ok:false,checked,reason:'integrity(sha512) 불일치'};
 }
 if(dist.shasum){
  checked.push('shasum');
  if(createHash('sha1').update(bytes).digest('hex')!==dist.shasum.toLowerCase())return {ok:false,checked,reason:'shasum(sha1) 불일치'};
 }
 if(!checked.length)return {ok:false,checked,reason:'레지스트리가 integrity도 shasum도 주지 않았습니다'};
 return {ok:true,checked};
}

/** Downloads a tarball, verifies it before it is kept, writes it owner-only (0600) through a temporary name. */
export async function downloadTarball(entry:PackageVersionEntry,destination:string,fetcher:FetchLike=fetch as unknown as FetchLike,hooks:DownloadHooks={}):Promise<{path:string;bytes:number;checked:string[]}>{
 const response=await fetcher(entry.dist.tarball,{signal:AbortSignal.timeout(600_000)});
 if(!response.ok)throw new Error('tarball 내려받기 실패 ('+response.status+'): '+entry.dist.tarball);
 const bytes=await readBytes(response,hooks.onProgress);
 hooks.onVerify?.();
 const verdict=verifyIntegrity(bytes,entry.dist);
 if(!verdict.ok)throw new Error(entry.version+' tarball 검증 실패: '+verdict.reason+' — 받은 파일은 버렸습니다.');
 const temporary=destination+'.'+process.pid+'.part',file=await open(temporary,'w',0o600);
 try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}
 try{await rename(temporary,destination);}catch(error){await unlink(temporary).catch(()=>{});throw error;}
 return {path:destination,bytes:bytes.length,checked:verdict.checked};
}
