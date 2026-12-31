import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {describe,expect,it,vi} from 'vitest';
import {remoteTuiPrefix} from '@agent-os/contracts/remote-tui';
import {parseCli} from '../../scripts/agentos-cli/args.ts';
import {RemoteTuiClient,remoteTuiOrigin} from '../../scripts/agentos-cli/tui-remote-client.ts';
import {remoteTuiText} from '../../scripts/agentos-cli/tui-remote.ts';

const token=remoteTuiPrefix+randomBytes(32).toString('base64url');
const origin='https://control.example.invalid';

describe('tarsus remote TUI',()=>{
 it('parses the separate read-only entry point and rejects insecure/public or ambiguous origins',()=>{
  expect(parseCli(['tui','--remote',origin+'/']).command).toEqual({kind:'tui',screen:'chat',remote:origin});
  for(const url of ['http://control.example.invalid','https://user@control.example.invalid','https://control.example.invalid/api','https://control.example.invalid/?x=1','https://control.example.invalid/#x','file:///','']){
   expect(()=>parseCli(['tui','--remote',url])).toThrow();
  }
  expect(()=>parseCli(['tui','settings','--remote',origin])).toThrow();
  expect(()=>parseCli(['tui','--remote',origin],false)).toThrow();
  expect(remoteTuiOrigin('http://localhost:4310')).toBe('http://localhost:4310');
  expect(remoteTuiOrigin('http://[::1]:4310/')).toBe('http://[::1]:4310');
 });
 it('sends only explicit GETs, omits browser credentials, and validates target IDs',async()=>{
  const projectId=randomUUID(),sessionId=randomUUID();
  const fetcher=vi.fn<typeof fetch>()
   .mockResolvedValueOnce(Response.json({projects:[{id:projectId,name:'project',conversations:[{id:sessionId,title:'conversation'}]}]}))
   .mockResolvedValueOnce(Response.json({title:'conversation',messages:[{role:'user',text:'visible'}]}));
  const client=new RemoteTuiClient(origin,token,fetcher);
  expect(await client.projects()).toMatchObject({projects:[{id:projectId}]});
  expect(await client.history(projectId,sessionId)).toEqual({title:'conversation',messages:[{role:'user',text:'visible'}]});
  expect(()=>client.history('../elsewhere',sessionId)).toThrow();
  expect(fetcher.mock.calls.map(([url])=>String(url))).toEqual([origin+'/api/remote-tui/projects',origin+'/api/remote-tui/projects/'+projectId+'/shared/'+sessionId]);
  for(const [,options] of fetcher.mock.calls)expect(options).toMatchObject({method:'GET',redirect:'error',credentials:'omit',cache:'no-store',headers:{authorization:'Bearer '+token}});
 });
 it('does not forward device credentials after a real HTTP redirect',async()=>{
  const hits:string[]=[];
  const server=createServer((request,response)=>{hits.push(request.url??'');response.writeHead(302,{location:'/redirected'}).end();});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
   const client=new RemoteTuiClient('http://127.0.0.1:'+(server.address() as AddressInfo).port,token);
   await expect(client.projects()).rejects.toMatchObject({status:0});
   expect(hits).toEqual(['/api/remote-tui/projects']);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
 });
 it('refuses disabled TLS verification and neutralizes remote terminal controls',()=>{
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED','0');
  try{expect(()=>new RemoteTuiClient(origin,token)).toThrow(/TLS/);}finally{vi.unstubAllEnvs();}
  expect(remoteTuiText('one\x1b[2J\x1b]52;c;ZXhhbXBsZQ==\x07\r\u009b\u202e\ntwo')).toBe('one\ntwo');
 });
});
