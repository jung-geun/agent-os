import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir,open,readFile,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {PackageVersion,hostPackagePlatform} from '@agent-os/contracts/npm-package';
import {readBytes,type DownloadHooks,type FetchLike} from './package-registry.ts';

/*
 * GitHub release bundles as an update source (docs/release.md "C. GitHub 릴리스 번들"), read only.
 *
 * scripts/install.sh installs agentos-<version>-<platform>.tar.gz of a GitHub release into <home>/releases/<version>/ (with a
 * bundle.json beside lib/). Such an install is an npm-layout install (installMethod npm), but the package is not published on an npm
 * registry: its updates come from the same place it came from. `agentos update` (scripts/agentos-cli/update.ts) and Control's
 * update check (package-update.ts) use this module to read the latest release of AGENTOS_RELEASE_REPO (default jung-geun/agent-os),
 * pick this platform's bundle and download it checked against the release's SHA256SUMS. Applying stays `agentos update --bundle`.
 *
 * Endpoints: AGENTOS_GITHUB_API (default https://api.github.com) for the release metadata. A token (GH_TOKEN / GITHUB_TOKEN, for a
 * private repository) goes only to that API host, as a header; assets are then fetched through the API too (fetch drops the
 * header when the API redirects to the storage host). Without a token the public browser_download_url is used.
 */

export const defaultReleaseRepo='jung-geun/agent-os';
const Asset=z.object({name:z.string(),url:z.string(),browser_download_url:z.string(),size:z.number().optional()}).loose();
const Release=z.object({tag_name:z.string(),draft:z.boolean().optional(),prerelease:z.boolean().optional(),assets:z.array(Asset).default([]),name:z.string().nullable().optional(),body:z.string().nullable().optional(),published_at:z.string().nullable().optional()}).loose();

export interface BundleRelease {repo:string;tag:string;version:string;platform:string;asset:{name:string;url:string;size?:number|undefined};sums:{url:string};viaApi:boolean}

/** The bundle file name of a version for a platform (scripts/build-release-bundle.ts bundleAssetName). */
export const bundleAssetName=(version:string,platform:string)=>'agentos-'+version+'-'+platform+'.tar.gz';
/** Whether the release `version` of `home` was installed from a release bundle (install.sh or agentos update --bundle). */
export const isBundleRelease=(home:string,version:string|null|undefined)=>Boolean(version&&existsSync(join(home,'releases',version,'bundle.json')));

export function releaseRepo(env:NodeJS.ProcessEnv=process.env):string{
 const repo=env.AGENTOS_RELEASE_REPO?.trim()||defaultReleaseRepo;
 if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))throw new Error('AGENTOS_RELEASE_REPO 는 OWNER/NAME 형식이어야 합니다: '+repo);
 return repo;
}
const apiBase=(env:NodeJS.ProcessEnv)=>{
 const base=(env.AGENTOS_GITHUB_API?.trim()||'https://api.github.com').replace(/\/+$/,'');
 if(!/^https?:\/\//.test(base))throw new Error('AGENTOS_GITHUB_API 는 http(s) 주소여야 합니다');
 return base;
};
const tokenOf=(env:NodeJS.ProcessEnv)=>{const token=(env.GH_TOKEN||env.GITHUB_TOKEN||'').trim();return /^[A-Za-z0-9_.-]{1,400}$/.test(token)?token:null;};
const headers=(env:NodeJS.ProcessEnv,accept:string,api:boolean):Record<string,string>=>{const token=api?tokenOf(env):null;return {accept,'x-github-api-version':'2022-11-28','user-agent':'agentos-update',...token?{authorization:'Bearer '+token}:{}};};

/**
 * The latest (or `version`'s) release of the repository with this platform's bundle and SHA256SUMS. Drafts, pre-releases and tags
 * that are not a plain version (vX.Y.Z[-pre]) are refused, as is a release without this platform's bundle.
 */
export async function fetchBundleRelease(options:{env?:NodeJS.ProcessEnv;fetch?:FetchLike;version?:string|null;platform?:string|null}={}):Promise<BundleRelease>{
 const env=options.env??process.env,fetcher=options.fetch??(fetch as unknown as FetchLike),repo=releaseRepo(env),base=apiBase(env);
 const platform=options.platform??hostPackagePlatform();
 if(!platform)throw new Error('이 기계('+process.platform+'-'+process.arch+')용 릴리스 번들은 없습니다');
 const url=base+'/repos/'+repo+'/releases/'+(options.version?'tags/v'+encodeURIComponent(options.version):'latest');
 const response=await fetcher(url,{headers:headers(env,'application/vnd.github+json',true),signal:AbortSignal.timeout(30_000)});
 if(response.status===404)throw new Error(options.version?'릴리스 v'+options.version+'이(가) '+repo+'에 없습니다':repo+'에 릴리스가 없습니다 (인증이 필요한 저장소·포크면 GH_TOKEN 을 주세요)');
 if(!response.ok)throw new Error('GitHub 릴리스 응답 '+response.status+' ('+repo+')');
 const release=Release.parse(await response.json());
 if(release.draft||release.prerelease&&!options.version)throw new Error('릴리스 '+release.tag_name+'은(는) '+(release.draft?'초안':'사전 릴리스')+'입니다');
 const version=release.tag_name.replace(/^v/,'');
 if(!release.tag_name.startsWith('v')||!PackageVersion.safeParse(version).success)throw new Error('릴리스 태그가 버전 형식이 아닙니다: '+release.tag_name);
 const name=bundleAssetName(version,platform);
 const asset=release.assets.find(item=>item.name===name),sums=release.assets.find(item=>item.name==='SHA256SUMS');
 if(!sums)throw new Error('릴리스 '+release.tag_name+'에 SHA256SUMS 가 없습니다');
 if(!asset)throw new Error('릴리스 '+release.tag_name+'에 '+name+' 이(가) 없습니다 (이 플랫폼용 번들이 아직 없을 수 있습니다)');
 const viaApi=Boolean(tokenOf(env));
 return {repo,tag:release.tag_name,version,platform,asset:{name,url:viaApi?asset.url:asset.browser_download_url,...asset.size?{size:asset.size}:{}},sums:{url:viaApi?sums.url:sums.browser_download_url},viaApi};
}

/** One release of the repository as the update screen and `agentos update list` show it (newest first). */
export interface BundleReleaseSummary {version:string;tag:string;title:string|null;publishedAt:string|null;prerelease:boolean;notes:string|null;hasBundle:boolean}
/**
 * The newest `limit` releases of the repository (drafts and tags that are not a plain version left out), each with its release notes
 * and whether it has this platform's bundle and SHA256SUMS (only those can be installed). Read only.
 */
export async function listBundleReleases(options:{env?:NodeJS.ProcessEnv;fetch?:FetchLike;limit?:number;platform?:string|null}={}):Promise<{repo:string;items:BundleReleaseSummary[]}>{
 const env=options.env??process.env,fetcher=options.fetch??(fetch as unknown as FetchLike),repo=releaseRepo(env),base=apiBase(env);
 const platform=options.platform??hostPackagePlatform(),limit=Math.min(30,Math.max(1,Math.trunc(options.limit??8)));
 // Drafts and odd tags are dropped after the fetch, so ask for a few more than shown.
 const response=await fetcher(base+'/repos/'+repo+'/releases?per_page='+Math.min(100,limit+10),{headers:headers(env,'application/vnd.github+json',true),signal:AbortSignal.timeout(30_000)});
 if(response.status===404)throw new Error(repo+'에 릴리스가 없습니다 (인증이 필요한 저장소·포크면 GH_TOKEN 을 주세요)');
 if(!response.ok)throw new Error('GitHub 릴리스 응답 '+response.status+' ('+repo+')');
 const items:BundleReleaseSummary[]=[];
 for(const release of z.array(Release).parse(await response.json())){
  const version=release.tag_name.replace(/^v/,'');
  if(release.draft||!release.tag_name.startsWith('v')||!PackageVersion.safeParse(version).success)continue;
  const hasBundle=Boolean(platform)&&release.assets.some(item=>item.name===bundleAssetName(version,platform!))&&release.assets.some(item=>item.name==='SHA256SUMS');
  items.push({version,tag:release.tag_name,title:release.name?.trim()||null,publishedAt:release.published_at??null,prerelease:Boolean(release.prerelease),notes:release.body?.trim()||null,hasBundle});
  if(items.length>=limit)break;
 }
 return {repo,items};
}

/** The sha256 SHA256SUMS lists for `name` (`<hex>  name` or `<hex> *name`), or null. */
export function sumFor(sums:string,name:string):string|null{
 for(const line of sums.split('\n')){
  const match=/^([a-f0-9]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
  if(match&&match[2]===name)return match[1]!.toLowerCase();
 }
 return null;
}

/**
 * Downloads the release's bundle into `dir` (kept under its release file name, which `agentos update --bundle` expects), checked
 * against SHA256SUMS before it is kept; written owner-only through a temporary name. A file already there with the right sum is reused.
 */
export async function downloadBundle(release:BundleRelease,dir:string,options:{env?:NodeJS.ProcessEnv;fetch?:FetchLike}&DownloadHooks={}):Promise<{path:string;sha256:string;bytes:number;reused:boolean}>{
 const env=options.env??process.env,fetcher=options.fetch??(fetch as unknown as FetchLike);
 const get=async(url:string,what:string,timeout:number,follow?:{onProgress?:DownloadHooks['onProgress'];size?:number|undefined})=>{
  const response=await fetcher(url,{headers:headers(env,'application/octet-stream',release.viaApi),signal:AbortSignal.timeout(timeout)});
  if(!response.ok)throw new Error(what+' 내려받기 실패 ('+response.status+')');
  return await readBytes(response,follow?.onProgress,follow?.size??null);
 };
 const expected=sumFor((await get(release.sums.url,'SHA256SUMS',60_000)).toString('utf8'),release.asset.name);
 if(!expected)throw new Error('SHA256SUMS에 '+release.asset.name+' 이(가) 없습니다');
 await mkdir(dir,{recursive:true,mode:0o700});
 const destination=join(dir,release.asset.name);
 const existing=await readFile(destination).catch(()=>null);
 if(existing&&createHash('sha256').update(existing).digest('hex')===expected)return {path:destination,sha256:expected,bytes:existing.length,reused:true};
 const bytes=await get(release.asset.url,release.asset.name,1_800_000,{onProgress:options.onProgress,size:release.asset.size});
 options.onVerify?.();
 const actual=createHash('sha256').update(bytes).digest('hex');
 if(actual!==expected)throw new Error(release.asset.name+' 체크섬이 다릅니다 (기대 '+expected.slice(0,12)+'…, 실제 '+actual.slice(0,12)+'…) — 받은 파일은 버렸습니다');
 const temporary=destination+'.'+process.pid+'.part',file=await open(temporary,'w',0o600);
 try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}
 try{await rename(temporary,destination);}catch(error){await unlink(temporary).catch(()=>{});throw error;}
 return {path:destination,sha256:expected,bytes:bytes.length,reused:false};
}
