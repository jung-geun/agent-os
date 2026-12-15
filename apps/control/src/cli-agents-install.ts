import {createHash} from 'node:crypto';
import {homedir,tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {cliAgentLimits,type CliAgentDefinition,type CliAgentId} from '@agent-os/contracts/cli-agents';

/*
 * Install / update helpers of the CLI agents (contracts: packages/contracts/src/cli-agents.ts, official sources listed there).
 * AgentOS fetches the vendors' official install script (and their release metadata) over https from the pinned hosts only,
 * follows no redirect that leaves those hosts, and hands the script to bash with a minimal environment. Nothing here touches a CLI's
 * credential files.
 */

/** TEST-ONLY: a local origin standing in for the vendors' hosts (plain http allowed, host taken from the URL). Never set in production. */
export interface CliOfficialOverride {
 allowInsecureHttp:boolean;
 installerUrl?:((id:CliAgentId)=>string)|undefined;
 latestUrl?:((id:CliAgentId)=>string)|undefined;
 /** Overrides process.platform/arch for the `{platform}` placeholder. */
 platform?:string|undefined;
}

export interface Pinned {url:string;hosts:readonly string[];allowHttp:boolean}
const maxRedirects=3;

/** Throws unless `url` is an https URL (http only for the test override) without credentials, on a pinned host and the default port. */
export function assertPinned(raw:string,pinned:Pick<Pinned,'hosts'|'allowHttp'>):URL{
 let url:URL;
 try{url=new URL(raw);}catch{throw new AppError('invalid_input','잘못된 주소입니다: '+raw.slice(0,200),422);}
 const httpOk=pinned.allowHttp&&url.protocol==='http:';
 if(url.protocol!=='https:'&&!httpOk)throw new AppError('forbidden','https 주소만 허용됩니다: '+url.origin,403);
 if(url.username||url.password)throw new AppError('forbidden','주소에 계정 정보를 넣을 수 없습니다.',403);
 if(!pinned.hosts.includes(url.hostname.toLowerCase()))throw new AppError('forbidden','공식 호스트가 아닌 주소로는 가지 않습니다: '+url.hostname,403);
 if(url.port&&!pinned.allowHttp)throw new AppError('forbidden','기본 포트가 아닌 주소는 허용되지 않습니다: '+url.origin,403);
 return url;
}

/** GET with manual redirects; every hop is checked against the pinned hosts. The body is read up to `maxBytes`, else the download is refused. */
export async function fetchPinned(pinned:Pinned,options:{maxBytes:number;timeoutMs:number;signal?:AbortSignal|undefined}):Promise<{body:Buffer;url:string;contentType:string}>{
 const signal=options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(options.timeoutMs)]):AbortSignal.timeout(options.timeoutMs);
 let current=assertPinned(pinned.url,pinned);
 for(let hop=0;hop<=maxRedirects;hop++){
  const response=await fetch(current,{redirect:'manual',signal,headers:{accept:'text/plain, application/json, */*','user-agent':'AgentOS-cli-agents'}}).catch((error:unknown)=>{
   throw new AppError('upstream_unavailable','내려받지 못했습니다 ('+current.hostname+'): '+(error instanceof Error?error.message:String(error)).slice(0,200),502,true);
  });
  if(response.status>=300&&response.status<400){
   const location=response.headers.get('location');
   await response.body?.cancel().catch(()=>undefined);
   if(!location)throw new AppError('upstream_unavailable','리다이렉트에 위치가 없습니다.',502);
   // A redirect to another host (or to http) is refused, not followed.
   current=assertPinned(new URL(location,current).toString(),pinned);
   continue;
  }
  if(!response.ok){await response.body?.cancel().catch(()=>undefined);throw new AppError('upstream_unavailable','공식 서버가 '+response.status+' 로 응답했습니다 ('+current.hostname+').',502,true);}
  const length=Number(response.headers.get('content-length')??0);
  if(length>options.maxBytes){await response.body?.cancel().catch(()=>undefined);throw new AppError('invalid_input','내려받을 파일이 너무 큽니다 ('+length+' 바이트).',422);}
  const chunks:Buffer[]=[];let size=0;
  const reader=response.body?.getReader();
  if(reader)for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   size+=value.length;
   if(size>options.maxBytes){await reader.cancel().catch(()=>undefined);throw new AppError('invalid_input','내려받을 파일이 '+options.maxBytes+' 바이트 한도를 넘었습니다.',422);}
   chunks.push(Buffer.from(value));
  }
  return {body:Buffer.concat(chunks),url:current.toString(),contentType:response.headers.get('content-type')??''};
 }
 throw new AppError('forbidden','리다이렉트가 너무 많습니다 (최대 '+maxRedirects+'번).',403);
}

export interface Installer {text:string;sha256:string;bytes:number;url:string}
/** The official install script: must be a shell script (shebang), within the size cap. */
export async function downloadInstaller(pinned:Pinned,signal?:AbortSignal):Promise<Installer>{
 const {body,url,contentType}=await fetchPinned(pinned,{maxBytes:cliAgentLimits.scriptMaxBytes,timeoutMs:30_000,signal});
 const text=body.toString('utf8');
 if(/text\/html/i.test(contentType)||!/^#!.*\b(ba)?sh\b/.test(text))throw new AppError('invalid_input','내려받은 파일이 셸 스크립트가 아닙니다 (HTML 오류 페이지일 수 있습니다). 실행하지 않았습니다.',422);
 if(text.includes('\0'))throw new AppError('invalid_input','내려받은 스크립트에 NUL 문자가 있어 실행하지 않았습니다.',422);
 return {text,sha256:createHash('sha256').update(body).digest('hex'),bytes:body.length,url};
}

/** Platform key of the Antigravity release manifest; null where the vendor lists none (e.g. musl Linux is not detected here). */
export function manifestPlatform(override?:string):string|null{
 if(override)return override;
 const os=process.platform==='darwin'?'darwin':process.platform==='linux'?'linux':null;
 const arch=process.arch==='arm64'?'arm64':process.arch==='x64'?'amd64':null;
 return os&&arch?os+'_'+arch:null;
}

const versionShape={'agy-manifest':/^\d+\.\d+\.\d+[0-9A-Za-z.+-]{0,40}$/,'muse-channel':/^\d+\.\d+\.\d+(-R\d+(\.\d+)?)?$/} as const;
/** The newest official version, from the vendor's release metadata; throws with a reason when it cannot be determined. */
export async function fetchLatestVersion(definition:CliAgentDefinition,options:{override?:CliOfficialOverride|undefined;signal?:AbortSignal|undefined}):Promise<string>{
 const override=options.override;
 let url=override?.latestUrl?override.latestUrl(definition.id):definition.latest.url;
 if(url.includes('{platform}')){
  const platform=manifestPlatform(override?.platform);
  if(!platform)throw new AppError('invalid_input','이 플랫폼의 최신 버전 정보를 알 수 없습니다.',422);
  url=url.replace('{platform}',platform);
 }
 const hosts=override?.latestUrl?[new URL(url).hostname]:definition.latest.hosts;
 const {body}=await fetchPinned({url,hosts,allowHttp:override?.allowInsecureHttp===true},{maxBytes:cliAgentLimits.latestMaxBytes,timeoutMs:cliAgentLimits.latestTimeoutMs,signal:options.signal});
 let json:unknown;
 try{json=JSON.parse(body.toString('utf8'));}catch{throw new AppError('invalid_input','릴리스 정보가 JSON이 아닙니다.',422);}
 const record=json!==null&&typeof json==='object'?json as Record<string,unknown>:{};
 const version=typeof record.version==='string'?record.version:'';
 if(!versionShape[definition.latest.kind].test(version))throw new AppError('invalid_input','릴리스 정보에서 버전을 읽지 못했습니다.',422);
 return version;
}

/** The first version number in a CLI's `--version` text (1.5.29, 1.4.28-R10562.1). */
export const parseVersion=(text:string|null)=>text?/\d+\.\d+\.\d+(?:-R\d+(?:\.\d+)?)?/.exec(text)?.[0]??null:null;
const parts=(version:string)=>(version.match(/\d+/g)??[]).map(Number);
/** >0 when `a` is newer than `b`. Only the components both versions carry are compared (an installed "1.4.28" is not older than "1.4.28-R10562.1"). */
export function compareVersions(a:string,b:string):number{
 const left=parts(a),right=parts(b);
 for(let index=0;index<Math.min(left.length,right.length);index++){const diff=left[index]!-right[index]!;if(diff)return diff;}
 return 0;
}

/** The installer's environment: no Control variables, a fixed PATH, no TTY hints. SHELL is passed (the vendor scripts pick the profile to extend from it). */
export function installEnvironment(home:string|undefined,extraPath:readonly string[]=[]):Record<string,string>{
 const base=home??homedir();
 const env:Record<string,string>={
  HOME:base,PATH:[...extraPath,join(base,'.local','bin'),'/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(delimiter),
  TERM:'dumb',NO_COLOR:'1',CI:'1',LANG:'en_US.UTF-8',TMPDIR:tmpdir(),
 };
 const shell=process.env.SHELL;
 if(shell&&/^\/[A-Za-z0-9_./-]{1,100}$/.test(shell))env.SHELL=shell;
 return env;
}

// eslint-disable-next-line no-control-regex
const control=/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|[\u0000-\u0008\u000b-\u001f\u007f]/g;
/** One log line: ANSI/control characters removed (a carriage-return redraw keeps its last part), bounded. */
export function cleanLogLine(raw:string):string{
 const last=raw.split('\r').filter(Boolean).pop()??'';
 const text=last.replace(control,'').trimEnd();
 return text.length>cliAgentLimits.jobLogLineChars?text.slice(0,cliAgentLimits.jobLogLineChars-1)+'…':text;
}

/** A bounded, sequence-numbered job log: old lines fall off the front, readers ask for "everything from sequence N". */
export class JobLog {
 private items:string[]=[];private base=0;
 push(raw:string){const line=cleanLogLine(raw);if(!line)return;this.items.push(line);if(this.items.length>cliAgentLimits.jobLogMaxLines){this.items.shift();this.base++;}}
 get next(){return this.base+this.items.length;}
 from(sequence:number):{lines:string[];from:number}{const start=Math.max(sequence,this.base);return {lines:this.items.slice(start-this.base),from:start};}
}
