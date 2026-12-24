import {lookup} from 'node:dns/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {isIP} from 'node:net';
import {assertPublicEndpointAddresses} from '@agent-os/contracts/public-network';
import {hookLimits,type HookHandler,type HookPolicy} from './hook-config.ts';

/*
 * HTTP hooks (lifecycle-hooks.ts, docs/hooks.md §4): the event as a POST, the answer as a command's stdout. Redirects are not followed.
 * Only https and public addresses, checked where the connection really goes (the resolved address is the one used), unless the owner lists
 * the URL in `allowedHttpHookUrls` of the global file without wildcards. Header variables come from the global file's `env` alone,
 * never from the environment of AgentOS, and only those the hook names in `allowedEnvVars`.
 */

const escaped=(text:string)=>text.replace(/[.+?^${}()|[\]\\]/g,'\\$&');
const matches=(pattern:string,url:string)=>new RegExp('^'+pattern.split('*').map(escaped).join('.*')+'$').test(url);
/** Whether a URL may be called, and whether the owner named the exact URL (private addresses and http). */
export function httpHookAllowed(url:string,urls:readonly string[]|null):{allowed:boolean;named:boolean}{
 const hits=(urls??[]).filter(pattern=>matches(pattern,url));
 // Wildcards may narrow the public allowlist; they never grant access to a private endpoint.
 const named=hits.some(pattern=>!pattern.includes('*')&&pattern===url);
 return {allowed:urls===null||hits.length>0,named};
}
/** Header values with `$NAME` and `${NAME}` filled in; a variable that is not allowed or not set is empty. */
export function hookHeaders(handler:Pick<HookHandler,'headers'|'allowedEnvVars'>,policy:Pick<HookPolicy,'env'|'httpEnvVars'>|null):Record<string,string>{
 const allowed=new Set((handler.allowedEnvVars??[]).filter(name=>!policy?.httpEnvVars||policy.httpEnvVars.includes(name))),out:Record<string,string>={};
 for(const [name,value] of Object.entries(handler.headers??{})){
  if(!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)||/^(?:host|content-length|content-type|transfer-encoding|connection|upgrade|expect|te|trailer)$/i.test(name))continue;
  out[name]=value.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,(_all,braced:string|undefined,bare:string|undefined)=>{const key=braced??bare!;return allowed.has(key)&&policy&&Object.hasOwn(policy.env,key)?policy.env[key]!:'';}).replace(/[^\t\x20-\x7e\x80-\xff]/g,'');
 }
 return out;
}

/** Posts the event; resolves to the body of a 2xx answer that is empty or one JSON object, throws for everything else. */
export async function postHook(handler:HookHandler,input:string,policy:HookPolicy|null,signal:AbortSignal):Promise<string>{
 const url=new URL(handler.url!),{allowed,named}=httpHookAllowed(url.href,policy?.httpUrls??null);
 if(!allowed)throw new Error('allowedHttpHookUrls에 없는 URL입니다.');
 if(url.protocol!=='https:'&&!named)throw new Error('http:// 주소는 전역 파일의 allowedHttpHookUrls에 적은 경우에만 부릅니다.');
 const host=url.hostname.replace(/^\[|\]$/g,''),addresses=isIP(host)?[{address:host,family:isIP(host)}]:await lookup(host,{all:true});
 if(!named)try{assertPublicEndpointAddresses(addresses.map(item=>item.address));}catch{throw new Error('사설·메타데이터 주소입니다. 쓰려면 전역 파일의 allowedHttpHookUrls에 이 URL을 적으세요.');}
 signal.throwIfAborted();
 const [target]=addresses;
 if(!target)throw new Error('주소를 찾지 못했습니다.');
 const body=await new Promise<string>((resolve,reject)=>{
  const send=url.protocol==='https:'?httpsRequest:httpRequest;
  const request=send(url,{
   method:'POST',agent:false,signal,headers:{...hookHeaders(handler,policy),'content-type':'application/json','content-length':Buffer.byteLength(input)},
   // The address that was checked is the one connected to: a second answer of the name server changes nothing.
   lookup:(_name,options,done)=>{if(options.all)(done as unknown as (error:null,all:{address:string;family:number}[])=>void)(null,[target]);else done(null,target.address,target.family);},
  },response=>{
   const status=response.statusCode??0,chunks:Buffer[]=[];let size=0;
   if(status<200||status>299){response.destroy();reject(new Error('HTTP '+status+(status>=300&&status<400?' (리디렉션은 따르지 않습니다)':'')));return;}
   response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>hookLimits.outputBytes){response.destroy();reject(new Error('응답이 너무 큽니다.'));}else chunks.push(chunk);});
   response.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
   response.on('error',reject);
  });
  request.on('error',reject);
  request.end(input);
 });
 const text=body.trim();
 if(text){let json:unknown;try{json=JSON.parse(text);}catch{json=null;}if(!json||typeof json!=='object'||Array.isArray(json))throw new Error('응답이 JSON 객체가 아닙니다.');}
 return text;
}

/** An mcp_tool hook's input: `${path.to.field}` in its strings is read from the event. */
export function mcpHookInput(template:Record<string,unknown>|undefined,event:unknown):Record<string,unknown>{
 const at=(path:string)=>path.split('.').reduce<unknown>((value,key)=>value&&typeof value==='object'&&Object.hasOwn(value,key)?(value as Record<string,unknown>)[key]:undefined,event);
 const fill=(value:unknown):unknown=>{
  if(typeof value==='string')return value.replace(/\$\{([\w.-]+)\}/g,(_all,path:string)=>{const found=at(path);return found===void 0||found===null?'':typeof found==='string'?found:JSON.stringify(found);});
  if(Array.isArray(value))return value.map(fill);
  return value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,fill(item)])):value;
 };
 return fill(template??{}) as Record<string,unknown>;
}
