import {execFile} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {arch as osArch} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {BootcStatus,Edition,EditionInfo,InstallMethod,capabilitiesOf,containerEditionValue,installMethodEnv,editionEnv,editionLabel,editionMarkerPath,editionName,editionProfiles,imageVersionPath,ostreeBootedPath,osReleasePath,type BootcImageState,type UpdateMethod} from '@agent-os/contracts/edition';

/*
 * Which AgentOS edition this process runs as (packages/contracts/src/edition.ts, docs/editions.md). Detection order, shared with the
 * OS image build (infra/os): AGENTOS_EDITION → darwin is macos → /usr/lib/agentos/edition containing `os` → linux.
 * Everything reads small files synchronously once and is cached for the life of the process; tests inject a probe instead.
 */

export interface EditionProbe {
 platform:NodeJS.Platform;
 arch:string;
 env:NodeJS.ProcessEnv;
 /** A small text file, or null when it does not exist or cannot be read. */
 readText(path:string):string|null;
 exists(path:string):boolean;
 /** The install root whose manifest.json tells an npm install from a checkout (default: this file's install). */
 installRoot?:string;
}
const readSmall=(path:string):string|null=>{try{return readFileSync(path,'utf8').slice(0,64*1024);}catch{return null;}};
export function hostEditionProbe(env:NodeJS.ProcessEnv=process.env):EditionProbe{
 return {platform:process.platform,arch:osArch(),env,readText:readSmall,exists:path=>existsSync(path)};
}

/** The edition and where the answer came from. An AGENTOS_EDITION value that is not an edition is ignored. */
export function detectEdition(probe:EditionProbe=hostEditionProbe()):{edition:Edition;source:EditionInfo['source']}{
 const value=probe.env[editionEnv]?.trim().toLowerCase();
 // The Docker image (AGENTOS_EDITION=container) is the Linux native edition installed as an image (installMethod 'container').
 if(value===containerEditionValue&&probe.platform==='linux')return {edition:'linux',source:'env'};
 const override=Edition.safeParse(value);
 if(override.success)return {edition:override.data,source:'env'};
 if(probe.platform==='darwin')return {edition:'macos',source:'platform'};
 if(probe.readText(editionMarkerPath)?.trim()==='os')return {edition:'os',source:'marker'};
 return {edition:'linux',source:'default'};
}

/** /etc/os-release as key/value pairs (quotes removed, escapes resolved). */
export function parseOsRelease(text:string):Record<string,string>{
 const values:Record<string,string>={};
 for(const line of text.split('\n')){
  const match=/^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if(!match)continue;
  let value=match[2]!.trim();
  if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);
  values[match[1]!]=value.replace(/\\(["'$`\\])/g,'$1');
 }
 return values;
}

/** This code's install root (apps/control/src/edition.ts → three levels up), real path. */
export const ownInstallRoot=fileURLToPath(new URL('../../../',import.meta.url));
/** <home>/releases/<version>/lib/node_modules/<name>: a release the npm installer (agentos setup / update) manages. */
const releaseLayout=(root:string)=>{const parts=root.replace(/\/+$/,'').split('/'),index=parts.lastIndexOf('releases');return index>=1&&parts[index+2]==='lib'&&parts[index+3]==='node_modules';};
/**
 * source (a checkout), npm (the npm package) or container (the Docker image): AGENTOS_INSTALL_METHOD → AGENTOS_EDITION=container
 * → the install root's manifest.json written by scripts/build-npm-package.ts (format agentos-package/1): npm, except a package run
 * in place inside a container (/.dockerenv, not an AgentOS releases tree), which is an image someone built from the package → source.
 * A checkout in a container (the Linux test containers) stays source and an npm install set up there with `agentos setup` stays npm.
 */
export function detectInstallMethod(probe:Pick<EditionProbe,'env'|'readText'|'installRoot'>&{exists?:EditionProbe['exists']}=hostEditionProbe()):InstallMethod{
 const override=InstallMethod.safeParse(probe.env[installMethodEnv]?.trim().toLowerCase());
 if(override.success)return override.data;
 if(probe.env[editionEnv]?.trim().toLowerCase()===containerEditionValue)return 'container';
 const root=probe.installRoot??ownInstallRoot;
 const text=probe.readText(join(root,'manifest.json'));
 // Only the start is read (probes cap file size): the build writes "format" as the manifest's first key.
 if(text&&/^\s*\{\s*"format"\s*:\s*"agentos-package\/1"/.test(text))return probe.exists?.('/.dockerenv')&&!releaseLayout(root)?'container':'npm';
 return 'source';
}
let cachedInstall:InstallMethod|undefined;
export function currentInstallMethod():InstallMethod{cachedInstall??=detectInstallMethod();return cachedInstall;}

export function editionInfo(probe:EditionProbe=hostEditionProbe()):EditionInfo{
 const {edition,source}=detectEdition(probe);
 const release=probe.platform==='darwin'?{}:parseOsRelease(probe.readText(osReleasePath)??'');
 const clean=(value:string|undefined|null)=>{const text=value?.replace(/[\u0000-\u001f]/g,'').trim().slice(0,120);return text?text:null;};
 const imageVersion=edition==='os'?clean(probe.readText(imageVersionPath)?.split('\n')[0]):null;
 return {edition,name:editionName(edition),source,platform:probe.platform,arch:probe.arch,bootc:probe.platform!=='darwin'&&probe.exists(ostreeBootedPath),
  osName:clean(release.NAME),osVersion:clean(release.VERSION_ID),osPrettyName:clean(release.PRETTY_NAME),variantId:clean(release.VARIANT_ID),
  imageVersion,updateMethod:capabilitiesOf(edition).selfUpgrade,installMethod:detectInstallMethod(probe)};
}

let cached:EditionInfo|undefined;
/** This process's edition (cached). */
export function currentEditionInfo():EditionInfo{cached??=editionInfo();return cached;}
export const currentEdition=():Edition=>currentEditionInfo().edition;
/** Tests: forget the cached answer. */
export function resetEditionCache(){cached=undefined;cachedInstall=undefined;}
/**
 * The edition for checks made "for" a platform (doctor's platform option): this machine's own answer when it is that platform,
 * otherwise the native edition of that platform (macOS checks on Linux are macos, Linux checks on a Mac are linux).
 */
export function editionInfoForPlatform(platform:NodeJS.Platform):EditionInfo{
 if(platform===process.platform)return currentEditionInfo();
 const edition:Edition=platform==='darwin'?'macos':'linux';
 return {edition,name:editionName(edition),source:'platform',platform,arch:osArch(),bootc:false,osName:null,osVersion:null,osPrettyName:null,variantId:null,imageVersion:null,updateMethod:capabilitiesOf(edition).selfUpgrade,installMethod:currentInstallMethod()};
}
export const describeEdition=(info:EditionInfo=currentEditionInfo())=>editionLabel(info);
export {editionProfiles};

/** The upgrade runner may rewrite the install only on editions updated from source. */
export const updateMethodOf=(edition:Edition):UpdateMethod=>capabilitiesOf(edition).selfUpgrade;
export const imageUpdateMessage='이 에디션(AgentOS OS)은 이미지로 업데이트합니다: sudo bootc upgrade (다음 부팅에 적용, 되돌리기는 sudo bootc rollback). /usr가 읽기 전용이라 설치본을 직접 바꾸는 소스 업그레이드는 하지 않습니다.';
/** Throws when this edition must not have its install rewritten in place (OS edition: read-only /usr, updated by bootc). */
export function assertSourceUpgrade(edition:Edition,what='업그레이드 적용'){
 if(updateMethodOf(edition)==='image')throw new AppError('edition_image_update',what+'을(를) 할 수 없습니다. '+imageUpdateMessage,409);
}

export const packageUpdateMessage='이 AgentOS는 npm 패키지로 설치되었습니다. 설치본을 직접 고치는 소스 업그레이드 대신 agentos update 로 새 버전을 받으세요 (되돌리기: agentos update --rollback). docs/install.md 참고.';
export const containerUpdateMessage='이 AgentOS는 Docker 이미지로 실행 중입니다. 컨테이너 안의 설치본은 고치지 않습니다 — 이미지를 새 태그로 교체하세요: docker pull ghcr.io/jung-geun/agentos:<태그> 후 같은 /data 볼륨으로 컨테이너를 다시 만드세요 (되돌리기: 이전 태그로 다시 만들기). infra/docker/agentos/README.md 참고.';
/** Why an install that is not a source checkout is not upgraded in place (null for a checkout). */
export const installUpdateMessage=(method:InstallMethod):string|null=>method==='npm'?packageUpdateMessage:method==='container'?containerUpdateMessage:null;
/** Throws on an npm install or the Docker image: their code is read as a package (manifest-checked) or an image layer, never rewritten in place. */
export function assertSourceInstall(method:InstallMethod,what='업그레이드 적용'){
 if(method==='npm')throw new AppError('package_install_update',what+'을(를) 할 수 없습니다. '+packageUpdateMessage,409);
 if(method==='container')throw new AppError('container_image_update',what+'을(를) 할 수 없습니다. '+containerUpdateMessage,409);
}

// ---- bootc status (read-only) ----
export type CommandRunner=(program:string,args:string[],options:{timeoutMs:number})=>Promise<{code:number;stdout:string;stderr:string}>;
const execRunner:CommandRunner=(program,args,{timeoutMs})=>new Promise((resolve,reject)=>{
 execFile(program,args,{timeout:timeoutMs,maxBuffer:4*1024*1024,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C'}},(error,stdout,stderr)=>{
  if(error&&(error as NodeJS.ErrnoException).code==='ENOENT'){reject(error);return;}
  resolve({code:error?(typeof error.code==='number'?error.code:1):0,stdout:String(stdout),stderr:String(stderr)});
 });
});
const ImageEntry=z.object({
 image:z.object({image:z.object({image:z.string()}).loose().optional(),version:z.string().nullish(),timestamp:z.string().nullish(),imageDigest:z.string().nullish()}).loose().nullish(),
}).loose().nullish();
const BootcJson=z.object({status:z.object({booted:ImageEntry,staged:ImageEntry,rollback:ImageEntry}).loose()}).loose();
const imageState=(entry:z.infer<typeof ImageEntry>):BootcImageState|null=>entry?.image?{image:entry.image.image?.image??null,version:entry.image.version??null,timestamp:entry.image.timestamp??null,digest:entry.image.imageDigest??null}:entry?{image:null,version:null,timestamp:null,digest:null}:null;
/** Parses `bootc status --format json` output into the booted, staged and rollback images. */
export function parseBootcStatus(text:string):BootcStatus{
 const parsed=BootcJson.safeParse(JSON.parse(text));
 if(!parsed.success)return {available:false,booted:null,staged:null,rollback:null,error:'bootc status의 형식을 알 수 없습니다'};
 const {booted,staged,rollback}=parsed.data.status;
 return {available:true,booted:imageState(booted),staged:imageState(staged),rollback:imageState(rollback),error:null};
}
let bootcCache:{at:number;value:Promise<BootcStatus>}|undefined;
/**
 * `bootc status --format json`, only read: never upgrades, switches or rolls back. Without bootc (macOS, ordinary Linux) the result
 * says so; when bootc needs root it reports that instead of asking for it. Cached for a minute (status pages poll).
 */
export function bootcStatus(options:{run?:CommandRunner;now?:()=>number;fresh?:boolean}={}):Promise<BootcStatus>{
 const now=(options.now??Date.now)();
 if(!options.run&&!options.fresh&&bootcCache&&now-bootcCache.at<60_000)return bootcCache.value;
 const value=(async():Promise<BootcStatus>=>{
  const none=(error:string):BootcStatus=>({available:false,booted:null,staged:null,rollback:null,error});
  let result;
  try{result=await (options.run??execRunner)('bootc',['status','--format','json'],{timeoutMs:15_000});}
  catch{return none('bootc가 설치되어 있지 않습니다');}
  if(result.code!==0){
   const reason=(result.stderr||result.stdout).replace(/\s+/g,' ').trim().slice(0,200);
   return none(/root|permission|privilege/i.test(reason)?'bootc status는 root 권한이 필요합니다 (sudo bootc status로 확인하세요)':'bootc status 실패: '+(reason||'exit '+result.code));
  }
  try{return parseBootcStatus(result.stdout);}catch{return none('bootc status 출력을 읽지 못했습니다');}
 })();
 if(!options.run)bootcCache={at:now,value};
 return value;
}
/** One line for reports: "booted quay.io/…:45 (45.20261201), 다음 부팅: …". */
export function bootcSummary(status:BootcStatus):string{
 if(!status.available)return status.error??'bootc 상태 없음';
 const image=(entry:BootcImageState)=>(entry.image??'(이미지 이름 없음)')+(entry.version?' ('+entry.version+')':'');
 return [status.booted?'실행 중 '+image(status.booted):'실행 중 이미지 알 수 없음',status.staged?'다음 부팅에 적용 대기: '+image(status.staged):null,status.rollback?'되돌리기 가능: '+image(status.rollback):null].filter(Boolean).join(' · ');
}
