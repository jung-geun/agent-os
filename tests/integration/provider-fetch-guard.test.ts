import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {installProviderFetchGuard} from '../../packages/providers/src/network.ts';

let server:Server,origin='',restore:(()=>Promise<void>)|undefined,authorized=0;
const nativeFetch=globalThis.fetch;
beforeEach(async()=>{
 authorized=0;
 server=createServer((request,response)=>{
  if(request.url==='/redirect-away'){response.writeHead(302,{location:'https://example.invalid/'}).end();return;}
  if(request.url==='/redirect-same'){response.writeHead(302,{location:'/echo'}).end();return;}
  const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk));
  request.on('end',()=>response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({method:request.method,body:Buffer.concat(chunks).toString(),header:request.headers['x-probe']})));
 }).listen(0,'127.0.0.1');
 await once(server,'listening');
 origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 restore=installProviderFetchGuard({signal:new AbortController().signal,authorize:async()=>{authorized++;},privateOrigins:[origin]});
});
afterEach(async()=>{await restore?.();restore=undefined;server.close();expect(globalThis.fetch).toBe(nativeFetch);});

// Provider traffic in the worker (token refresh, discovery, inference) all goes through this guard.
describe('provider fetch guard',()=>{
 it('completes GET and POST requests with headers, a body and a streamed response',async()=>{
  const get=await fetch(origin+'/echo',{headers:{'x-probe':'1'}});
  expect(await get.json()).toEqual({method:'GET',body:'',header:'1'});
  const post=await fetch(origin+'/echo',{method:'POST',body:JSON.stringify({grant_type:'refresh_token'}),headers:{'content-type':'application/json'}});
  expect(await post.json()).toMatchObject({method:'POST',body:'{"grant_type":"refresh_token"}'});
  expect(authorized).toBe(2);
 });
 it('asks the parent for authority before each hop and follows a same-origin redirect',async()=>{
  const response=await fetch(origin+'/redirect-same');
  expect(await response.json()).toMatchObject({method:'GET'});
  expect(authorized).toBe(2);
 });
 it('refuses to follow a redirect to another origin',async()=>{
  await expect(fetch(origin+'/redirect-away')).rejects.toThrow();
 });
 it('does not reach a private origin that was not approved',async()=>{
  await expect(fetch(origin.replace('127.0.0.1','127.0.0.2')+'/echo')).rejects.toThrow();
 });
});
