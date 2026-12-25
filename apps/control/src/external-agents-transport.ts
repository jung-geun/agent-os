import type {RequestOptions} from 'node:https';
import {lookup} from 'node:dns/promises';
import {isIP,BlockList} from 'node:net';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import type {GatewayClient,DeviceIdentity} from '@openclaw/gateway-client';
// The OpenClaw gateway client (about 19 MiB of resident memory) is loaded on the first external connection, not when Control starts.
const gatewayModules=()=>Promise.all([import('@openclaw/gateway-client'),import('@openclaw/gateway-protocol/version')]);
import type {EventFrame} from '@openclaw/gateway-protocol';
import {AppError} from '@agent-os/contracts';
import {WebSocket} from 'ws';
import {publicKeyRaw,signPayload} from './main-gateway/private-state.ts';

export const EXTERNAL_TIMEOUT=15000,EXTERNAL_MAX_BYTES=2*1024*1024;
export type ExternalTarget={type:'openclaw'|'hermes';endpoint:string;token:string;allowInsecureLan:boolean;identity:DeviceIdentity};
const denied4=new BlockList(),denied6=new BlockList();
for(const [address,prefix] of [['0.0.0.0',8],['169.254.0.0',16],['224.0.0.0',4],['240.0.0.0',4],['100.100.100.200',32]] as const)denied4.addSubnet(address,prefix,'ipv4');
for(const [address,prefix] of [['::',128],['fe80::',10],['ff00::',8],['::ffff:0:0',96],['2001:db8::',32],['fd00:ec2::254',128]] as const)denied6.addSubnet(address,prefix,'ipv6');
const private4=new BlockList();for(const [a,p] of [['10.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16]] as const)private4.addSubnet(a,p,'ipv4');
export const externalLoopback=(address:string)=>address==='::1'||(isIP(address)===4&&address.startsWith('127.'));
const lan=(address:string)=>isIP(address)===4?private4.check(address,'ipv4'):/^f[cd]/i.test(address);
export function validateExternalEndpoint(input:string,type:ExternalTarget['type']):URL{
 let url:URL;try{url=new URL(input);}catch{throw new AppError('invalid_input','외부 시스템 주소가 올바르지 않습니다',422);}
 if(!(type==='openclaw'?['ws:','wss:']:['http:','https:']).includes(url.protocol)||url.username||url.password||url.search||url.hash||!url.hostname||url.pathname.includes('%')||url.pathname.includes('\\'))throw new AppError('invalid_input','지원되는 프로토콜과 자격증명 없는 기본 주소를 입력하세요',422);
 const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
 if(host==='metadata.google.internal'||host==='metadata'||host.endsWith('.metadata.google.internal'))throw new AppError('invalid_input','메타데이터 주소에는 연결할 수 없습니다',422);
 url.pathname=url.pathname.replace(/\/+$/,'')||'/';return url;
}
export async function resolveExternalTarget(target:Pick<ExternalTarget,'endpoint'|'type'|'allowInsecureLan'>,signal:AbortSignal){
 const url=validateExternalEndpoint(target.endpoint,target.type),hostname=url.hostname.replace(/^\[|\]$/g,'');
 const lookupResult=isIP(hostname)?Promise.resolve([{address:hostname,family:isIP(hostname)}]):lookup(hostname,{all:true,verbatim:true});
 const cancelled=Promise.withResolvers<never>();
 const abort=()=>cancelled.reject(new AppError('external_unavailable','외부 주소 조회 시간이 초과되었습니다',503));
 if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
 const records=await Promise.race([lookupResult,cancelled.promise]).finally(()=>signal.removeEventListener('abort',abort));
 if(!records.length||records.length>32)throw new AppError('invalid_input','외부 주소를 안전하게 확인할 수 없습니다',422);
 for(const row of records){const family=isIP(row.address);if(!family||(family===4?denied4.check(row.address,'ipv4'):denied6.check(row.address,'ipv6')))throw new AppError('invalid_input','링크 로컬·메타데이터·멀티캐스트 주소는 허용되지 않습니다',422);
  if(['http:','ws:'].includes(url.protocol)&&!externalLoopback(row.address)&&!(target.allowInsecureLan&&lan(row.address)))throw new AppError('invalid_input','평문 LAN 연결은 명시적 승인이 필요합니다. 공용 주소에는 TLS를 사용하세요',422);
 }
 signal.throwIfAborted();return {url,address:records[0]!.address,family:records[0]!.family,hostname};
}
export async function externalHttp(target:ExternalTarget,path:string,signal:AbortSignal,body?:unknown,idempotencyKey?:string):Promise<Record<string,unknown>>{
 const {url,address,family}=await resolveExternalTarget(target,signal);url.pathname=(url.pathname==='/'?'':url.pathname)+path.split('?')[0];url.search=path.includes('?')?path.slice(path.indexOf('?')):'';
 const payload=body===undefined?undefined:JSON.stringify(body);
 const {promise,resolve,reject}=Promise.withResolvers<Record<string,unknown>>();
  const req=(url.protocol==='https:'?httpsRequest:httpRequest)(url,{method:payload===undefined?'GET':'POST',signal,agent:false,autoSelectFamily:false,...(url.protocol==='https:'?{rejectUnauthorized:true}:{}),lookup:(_host:string,_options:unknown,done:(error:Error|null,address:string,family:number)=>void)=>done(null,address,family),headers:{authorization:'Bearer '+target.token,accept:'application/json',...(payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{}),...(idempotencyKey?{'Idempotency-Key':idempotencyKey}:{})}} as RequestOptions&{autoSelectFamily:boolean},res=>{
   if((res.statusCode??500)<200||(res.statusCode??500)>=300){res.destroy();const status=res.statusCode??500,sessionRefusal=status===400||status===404||status===409||status===422;reject(new AppError(sessionRefusal?'external_request_refused':'external_unavailable',status===401||status===403?'외부 시스템 인증 또는 권한이 거부되었습니다':status===404?'외부 시스템에서 이 세션 또는 기능을 찾을 수 없습니다':status===409?'외부 세션 소유권 또는 요청 상태가 충돌합니다':status===429?'외부 시스템의 요청 한도에 도달했습니다':'외부 시스템이 요청을 거부했습니다 (HTTP '+status+')',sessionRefusal?status:503));return;}
   const chunks:Buffer[]=[];let size=0;res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>EXTERNAL_MAX_BYTES){res.destroy();reject(new AppError('external_unavailable','외부 응답이 안전한 크기 한도를 초과했습니다',503));}else chunks.push(chunk);});res.on('error',reject);res.on('end',()=>{try{const parsed:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error();resolve(parsed as Record<string,unknown>);}catch{reject(new AppError('external_unavailable','외부 시스템의 JSON 응답을 읽을 수 없습니다',503));}});
  });req.on('error',reject);if(payload)req.write(payload);req.end();
 return promise;
}
/** Discovery sends no Gateway connect/auth request: only the public challenge is inspected. */
export async function probeLocalOpenClaw(endpoint:string,signal:AbortSignal):Promise<boolean>{
 const url=validateExternalEndpoint(endpoint,'openclaw');
 if(url.protocol!=='ws:'||!externalLoopback(url.hostname.replace(/^\[|\]$/g,'')))throw new AppError('invalid_input','로컬 검색은 이 호스트의 루프백 WS 주소만 허용합니다',422);
 signal.throwIfAborted();
 const {promise,resolve}=Promise.withResolvers<boolean>();
 const socket=new WebSocket(url,{handshakeTimeout:2500,maxPayload:16384,followRedirects:false});
 let settled=false;
 const finish=(found:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',abort);socket.terminate();resolve(found);};
 const abort=()=>finish(false),timer=setTimeout(()=>finish(false),3000);
 signal.addEventListener('abort',abort,{once:true});
 socket.on('error',()=>finish(false));socket.on('close',()=>finish(false));
 socket.once('message',bytes=>{try{const message=JSON.parse(bytes.toString()) as {type?:unknown;event?:unknown;payload?:{nonce?:unknown}};finish(message.type==='event'&&message.event==='connect.challenge'&&typeof message.payload?.nonce==='string');}catch{finish(false);}});
 return promise;
}
/** Persistent observers: read-only scope, Gateway event frames and post-authentication close. */
export interface ExternalGatewayObserver{scopes?:('operator.read'|'operator.write')[];onEvent?(event:EventFrame):void;onGap?():void;onClosed?():void}
export async function externalGateway<T>(target:ExternalTarget,signal:AbortSignal,work:(client:GatewayClient,methods:Set<string>)=>Promise<T>,observer:ExternalGatewayObserver={}):Promise<T>{
 const resolved=await resolveExternalTarget(target,signal),url=new URL(resolved.url);url.hostname=resolved.family===6?'['+resolved.address+']':resolved.address;
 if(url.protocol==='wss:'&&process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw new AppError('external_unavailable','TLS 검증이 비활성화된 프로세스에서는 외부 OpenClaw에 연결할 수 없습니다',503);
 const [{GatewayClient,startGatewayClientWhenEventLoopReady,isGatewayProtocolResponseError},{PROTOCOL_VERSION}]=await gatewayModules();
 const ready=Promise.withResolvers<Set<string>>();let authenticated=false;
 void ready.promise.catch(()=>{});
 const client=new GatewayClient({url:url.toString(),tlsServerName:resolved.hostname,...url.protocol==='wss:'?{edgeAuthHeaders:{Host:resolved.url.host}}:{},token:target.token,deviceIdentity:target.identity,maxProtocol:PROTOCOL_VERSION,clientName:'gateway-client',clientDisplayName:'AgentOS external connection',clientVersion:'1.0.0',platform:process.platform,mode:'backend',role:'operator',scopes:observer.scopes??['operator.read','operator.write'],requestTimeoutMs:EXTERNAL_TIMEOUT,connectChallengeTimeoutMs:5000,preauthHandshakeTimeoutMs:5000,env:{},hostDeps:{signDevicePayload:signPayload,publicKeyRawBase64UrlFromPem:publicKeyRaw,loadDeviceAuthToken:()=>null,storeDeviceAuthToken:()=>{},clearDeviceAuthToken:()=>{},logDebug:()=>{},logError:()=>{},redactForLog:()=> '[external gateway diagnostic redacted]'},...observer.onEvent?{onEvent:observer.onEvent}:{},...observer.onGap?{onGap:()=>observer.onGap!()}:{},onHelloOk:hello=>{
  authenticated=true;const methods=new Set(hello.features.methods),scopes=new Set(hello.auth.scopes);
  if((!scopes.has('operator.admin')&&!scopes.has('operator.write'))||(hello.auth.sessionCap!==undefined&&hello.auth.sessionCap!=='write')){methods.delete('chat.send');methods.delete('sessions.create');}
  if(!scopes.has('operator.admin')&&!scopes.has('operator.read')){methods.delete('sessions.list');methods.delete('chat.history');}
  ready.resolve(methods);
 },onConnectError:()=>ready.reject(new AppError('external_unavailable','OpenClaw 인증·기기 페어링·프로토콜을 확인하세요',503)),onClose:()=>{if(!authenticated)ready.reject(new AppError('external_unavailable','OpenClaw 연결이 종료되었습니다',503));else observer.onClosed?.();}});
 const abort=()=>{ready.reject(new AppError('external_unavailable','외부 연결 시간이 초과되었거나 연결이 해제되었습니다',503));client.stop();};signal.addEventListener('abort',abort,{once:true});
 try{signal.throwIfAborted();await startGatewayClientWhenEventLoopReady(client,{signal,timeoutMs:5000});return await work(client,await ready.promise);}catch(error){if(isGatewayProtocolResponseError(error))throw new AppError(error.gatewayCode==='UNAVAILABLE'?'external_unavailable':'external_request_refused',error.gatewayCode==='UNAVAILABLE'?'외부 OpenClaw가 현재 요청을 처리할 수 없습니다':'외부 OpenClaw가 세션·권한·요청 상태를 거부했습니다',error.gatewayCode==='UNAVAILABLE'?503:409);throw error;}finally{signal.removeEventListener('abort',abort);await client.stopAndWait({timeoutMs:1000});}
}
