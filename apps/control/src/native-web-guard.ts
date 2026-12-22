import {lookup as dnsLookup} from 'node:dns';
import {request as httpRequest,type IncomingMessage} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {isIP} from 'node:net';
import {AppError} from '@agent-os/contracts';

/*
 * SSRF-safe HTTP client for the agent's web tools. Only http/https; every hostname is resolved here, every address checked
 * (private, loopback, link-local, CGNAT, metadata, multicast and mapped forms are refused) and the connection is pinned to the
 * address that was checked, so DNS cannot change between the check and the connect. Redirects are followed by hand (at most 5) and
 * every hop is checked again. Body size and total time are bounded.
 */
export const webLimits={maxRedirects:5,maxBytes:10*1024*1024,timeoutMs:20_000} as const;

const v4=(text:string)=>{const parts=text.split('.').map(Number);return parts.length===4&&parts.every(part=>Number.isInteger(part)&&part>=0&&part<=255)?parts as [number,number,number,number]:null;};
function blockedV4([a,b,c]:[number,number,number,number]):boolean{
 return a===0||a===10||a===127||a>=224||a===100&&b>=64&&b<=127||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===0&&c===0||a===192&&b===168||a===198&&(b===18||b===19)||a===192&&b===0&&c===2||a===198&&b===51&&c===100||a===203&&b===0&&c===113;
}
/** Whether an IP literal may not be contacted by the agent. Unparseable input counts as blocked. */
export function isBlockedAddress(address:string):boolean{
 const text=address.replace(/^\[|\]$/g,'').split('%')[0]!.toLowerCase();
 const kind=isIP(text);
 if(kind===4)return blockedV4(v4(text)!);
 if(kind!==6)return true;
 // Expand to eight 16-bit groups: a trailing dotted IPv4 becomes two groups, then "::" is filled with zeros.
 let body=text;
 const dotted=/:(\d+\.\d+\.\d+\.\d+)$/.exec(body);
 if(dotted){const ip=v4(dotted[1]!);if(!ip)return true;body=body.slice(0,dotted.index)+':'+((ip[0]<<8)|ip[1]).toString(16)+':'+((ip[2]<<8)|ip[3]).toString(16);}
 const split=body.split('::');
 if(split.length>2)return true;
 const groups=(part:string)=>part===''?[]:part.split(':');
 const front=groups(split[0]!),back=split.length===2?groups(split[1]!):[];
 const all=[...front,...Array(split.length===2?Math.max(0,8-front.length-back.length):0).fill('0'),...back].map(part=>/^[0-9a-f]{1,4}$/.test(part)?parseInt(part,16):Number.NaN);
 if(all.length!==8||all.some(Number.isNaN))return true;
 const [g0,g1,g2,g3,g4,g5,g6,g7]=all as [number,number,number,number,number,number,number,number];
 const mappedV4=():[number,number,number,number]=>[g6>>8,g6&255,g7>>8,g7&255];
 if(all.every(group=>group===0)||all.slice(0,7).every(group=>group===0)&&g7===1)return true;
 // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96) carry an IPv4 address.
 if(g0===0&&g1===0&&g2===0&&g3===0&&g4===0&&(g5===0xffff||g5===0)||g0===0x64&&g1===0xff9b&&g2===0&&g3===0&&g4===0&&g5===0)return blockedV4(mappedV4());
 if((g0&0xfe00)===0xfc00||(g0&0xffc0)===0xfe80||(g0&0xffc0)===0xfec0||(g0&0xff00)===0xff00)return true;
 // 6to4 (2002::/16) embeds an IPv4 address in the next 32 bits; documentation range 2001:db8::/32.
 if(g0===0x2002)return blockedV4([g1>>8,g1&255,g2>>8,g2&255]);
 if(g0===0x2001&&g1===0xdb8)return true;
 return false;
}

export interface GuardOptions {
 /** An address that is allowed although it is private: tests (a local fixture server) and the owner's Ollama connections (ollama-connections.ts: loopback and LAN, never link-local or metadata). */
 allowAddress?:(address:string)=>boolean;
 /** Exact address policy for callers with their own trust boundary. Applied to every DNS result before pinning. */
 validateAddress?:(address:string)=>boolean;
 signal?:AbortSignal|undefined;
 maxBytes?:number;
 timeoutMs?:number;
 maxRedirects?:number;
 headers?:Record<string,string>;
 method?:'GET'|'POST';
 body?:string;
 /** Tests only: the address a fixture hostname resolves to (it is still checked, see allowAddress). */
 resolveHost?:(hostname:string)=>string|undefined;
 /** Tests only: an extra CA certificate (PEM) for an https fixture server. */
 ca?:string;
}
export interface GuardedResponse {
 url:string;
 status:number;
 headers:IncomingMessage['headers'];
 body:Buffer;
 /** The body was cut at maxBytes. */
 truncated:boolean;
 redirects:number;
 /** Every URL requested, the first one through each redirect to the final one (`url`). */
 chain:string[];
}
const denied=(message:string)=>new AppError('forbidden',message,403);

function resolveSafe(hostname:string,options:GuardOptions):Promise<{address:string;family:4|6}>{
 const host=options.resolveHost?.(hostname)??hostname.replace(/^\[|\]$/g,'');
 const permitted=(address:string)=>options.validateAddress?.(address)??(!isBlockedAddress(address)||options.allowAddress?.(address)===true);
 const literal=isIP(host);
 if(literal){
  if(!permitted(host))return Promise.reject(denied('차단된 주소입니다 (내부·사설·메타데이터 네트워크): '+host));
  return Promise.resolve({address:host,family:literal as 4|6});
 }
 return new Promise((resolve,reject)=>dnsLookup(host,{all:true,verbatim:true},(error,addresses)=>{
  if(error)return reject(new AppError('not_found','호스트를 찾지 못했습니다: '+host,404));
  const bad=addresses.find(item=>!permitted(item.address));
  if(bad||!addresses.length)return reject(denied('차단된 주소입니다: '+host+' → '+(bad?.address??'(없음)')+' (내부·사설·메타데이터 네트워크)'));
  const pick=addresses[0]!;
  resolve({address:pick.address,family:pick.family as 4|6});
 }));
}

function once(url:URL,options:GuardOptions,deadline:number):Promise<{status:number;headers:IncomingMessage['headers'];body:Buffer;truncated:boolean}>{
 return resolveSafe(url.hostname,options).then(target=>new Promise((resolve,reject)=>{
  const run=url.protocol==='https:'?httpsRequest:httpRequest,limit=options.maxBytes??webLimits.maxBytes;
  const request=run({
   protocol:url.protocol,hostname:url.hostname.replace(/^\[|\]$/g,''),port:url.port||undefined,path:url.pathname+url.search,method:options.method??'GET',
   headers:{'user-agent':'Mozilla/5.0 (compatible; AgentOS-Agent/1.0)',accept:'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5','accept-language':'ko,en;q=0.8','accept-encoding':'identity',...options.headers},
   // Pinned: the connection goes to the address that was just checked.
   // Node's autoSelectFamily asks with {all:true} and expects an array; answer both forms.
   lookup:(_host,lookupOptions,callback)=>{
    if((lookupOptions as {all?:boolean}|undefined)?.all)(callback as (error:null,addresses:{address:string;family:number}[])=>void)(null,[{address:target.address,family:target.family}]);
    else (callback as (error:null,address:string,family:number)=>void)(null,target.address,target.family);
   },
   ...url.protocol==='https:'?{servername:isIP(url.hostname.replace(/^\[|\]$/g,''))?undefined:url.hostname,...options.ca?{ca:options.ca}:{}}:{},
  },response=>{
   const chunks:Buffer[]=[];let size=0,truncated=false;
   response.on('data',(chunk:Buffer)=>{
    if(truncated)return;
    if(size+chunk.length>limit){chunks.push(chunk.subarray(0,limit-size));size=limit;truncated=true;response.destroy();finish();return;}
    chunks.push(chunk);size+=chunk.length;
   });
   const finish=()=>{cleanup();resolve({status:response.statusCode??0,headers:response.headers,body:Buffer.concat(chunks),truncated});};
   response.on('end',finish);response.on('close',finish);response.on('error',error=>{if(!truncated){cleanup();reject(error);}});
  });
  const cleanup=()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);};
  const abort=()=>{request.destroy();cleanup();reject(options.signal?.reason??new DOMException('Aborted','AbortError'));};
  const timer=setTimeout(()=>{request.destroy();reject(new AppError('timeout','요청 시간(20초)을 넘었습니다.',504));},Math.max(1,deadline-Date.now()));
  if(options.signal?.aborted)return abort();
  options.signal?.addEventListener('abort',abort,{once:true});
  request.on('error',error=>{cleanup();reject(error instanceof AppError?error:new AppError('service_unavailable','요청에 실패했습니다: '+error.message,502));});
  if(options.body!==undefined)request.write(options.body);
  request.end();
 }));
}

/** The address as a checked, credential-free web URL, or a refusal. */
export function parseWebUrl(raw:string):URL{
 let url:URL;
 try{url=new URL(raw);}catch{throw new AppError('invalid_input','올바른 URL이 아닙니다: '+raw.slice(0,200),422);}
 if(url.protocol!=='http:'&&url.protocol!=='https:')throw new AppError('invalid_input','http/https 주소만 가져올 수 있습니다: '+url.protocol,422);
 if(url.username||url.password)throw new AppError('invalid_input','주소에 사용자 정보(user:password@)를 넣을 수 없습니다.',422);
 return url;
}

/** GET (or POST) a public web address with SSRF protection, redirects followed by hand. */
export async function guardedFetch(raw:string,options:GuardOptions={}):Promise<GuardedResponse>{
 let url=parseWebUrl(raw);
 const chain=[url.href];
 const deadline=Date.now()+(options.timeoutMs??webLimits.timeoutMs),maxRedirects=options.maxRedirects??webLimits.maxRedirects;
 for(let hops=0;;hops++){
  const response=await once(url,options,deadline);
  const location=response.headers.location;
  if([301,302,303,307,308].includes(response.status)&&typeof location==='string'){
   if(hops>=maxRedirects)throw new AppError('invalid_input','리다이렉트가 너무 많습니다 (최대 '+maxRedirects+'번).',422);
   // The next hop is validated like the first one: scheme, credentials, then DNS and address in once().
   url=parseWebUrl(new URL(location,url).href);
   chain.push(url.href);
   if(response.status===303||(response.status===301||response.status===302)&&options.method==='POST'){options={...options,method:'GET'};delete options.body;}
   continue;
  }
  return {url:url.href,status:response.status,headers:response.headers,body:response.body,truncated:response.truncated,redirects:hops,chain};
 }
}
