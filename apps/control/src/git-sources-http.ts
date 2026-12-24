import {readFile} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';

/*
 * The one way Git 소스 talks to a host's API and sign-in pages (git-sources.ts, git-sources-login.ts). Callers build the address from the
 * registered origin only; a redirect is an answer like any other and is never followed, so a token or a code goes to that host and
 * nowhere else. An answer that is not JSON, or larger than a megabyte, has a null body.
 */
export interface GitHttpRequest {method?:'GET'|'POST';headers?:Record<string,string>;body?:string;caBundle?:string|null;signal?:AbortSignal}
export interface GitHttpReply {status:number;headers:Record<string,string>;body:unknown}
export type GitHttp=(url:string,request?:GitHttpRequest)=>Promise<GitHttpReply>;
const maxBody=1024*1024;

export const gitHttp:GitHttp=async(url,{method='GET',headers={},body,caBundle,signal}={})=>{
 const ca=caBundle?await readFile(caBundle).catch(()=>{throw new Error('CA 파일을 읽지 못했습니다');}):undefined;
 const target=new URL(url),send=target.protocol==='https:'?httpsRequest:httpRequest;
 return new Promise((resolve,reject)=>{
  const request=send(target,{method,headers:{accept:'application/json','user-agent':'AgentOS-git-sources',...body===undefined?{}:{'content-length':String(Buffer.byteLength(body))},...headers},timeout:15_000,...ca?{ca}:{},...signal?{signal}:{}},reply=>{
   const chunks:Buffer[]=[];let size=0;
   reply.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size<=maxBody)chunks.push(chunk);});
   reply.on('error',reject);
   reply.on('end',()=>{let parsed:unknown=null;if(size<=maxBody)try{parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{/* not JSON */}
    resolve({status:reply.statusCode??0,headers:Object.fromEntries(Object.entries(reply.headers).map(([name,value])=>[name,String(value)])),body:parsed});});
  });
  request.on('timeout',()=>request.destroy(new Error('시간 초과')));request.on('error',reject);request.end(body);
 });
};
/** An object answer's fields; {} for anything else. */
export const replyFields=(body:unknown):Record<string,unknown>=>body!==null&&typeof body==='object'&&!Array.isArray(body)?body as Record<string,unknown>:{};
