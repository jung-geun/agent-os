import {describe,expect,it,vi} from 'vitest';
import {checkMcpConnection,mcpConnectionUrl,mcpConnectExamples,mcpEnvNameOk,mcpTokenPrefix} from './mcp-agent.ts';

const endpoint=new URL('https://agentos.example.invalid/mcp/agent');
const fakeFetch=(response:Response)=>vi.fn<typeof fetch>().mockResolvedValue(response);

describe('external MCP setup and connection checks',()=>{
 it('uses the exact endpoint and accepts a variable name, not an assignment or bearer',()=>{
  expect(mcpConnectionUrl(endpoint.origin,true).href).toBe(endpoint.href);
  expect(mcpConnectionUrl(endpoint.origin+'/mcp',true).pathname).toBe('/mcp');
  expect(()=>mcpConnectionUrl('http://agentos.example.invalid/mcp/agent')).toThrow();
  expect(()=>mcpConnectionUrl(endpoint.href+'?token=fake')).toThrow();
  for(const bad of ['NAME=fake','$NAME','name-with-dash','Bearer fake',mcpTokenPrefix+'fixture'])expect(mcpEnvNameOk(bad)).toBe(false);
  const examples=mcpConnectExamples(endpoint.href,'CLIENT_TOKEN');
  expect(examples.codex).toContain('bearer_token_env_var = "CLIENT_TOKEN"');
  expect(examples.claudeCode).toContain('Bearer ${CLIENT_TOKEN}');
  expect(examples.json).toContain('Bearer <AOS_MCP_TOKEN>');
 });
 it('does not contact /mcp or follow redirects',async()=>{
  const fetcher=fakeFetch(new Response(null,{status:307,headers:{location:'https://other.example.invalid/'}}));
  expect(await checkMcpConnection(new URL('/mcp',endpoint),'fake',fetcher)).toMatchObject({code:'wrong_path'});
  expect(fetcher).not.toHaveBeenCalled();
  expect(await checkMcpConnection(endpoint,'fake',fetcher)).toMatchObject({code:'redirect',status:307});
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({redirect:'manual',method:'POST'});
 });
 it('separates synthetic proxy 403s from AgentOS network and token refusals, even over Cloudflare',async()=>{
  const blocked=fakeFetch(new Response('1010 browser signature fake-secret-text',{status:403,headers:{'cf-ray':'fixture','content-type':'text/html'}}));
  const proxy=await checkMcpConnection(endpoint,'fake',blocked);
  expect(proxy).toMatchObject({code:'possible_cloudflare_block',status:403});
  expect(proxy.hint).not.toContain('fake-secret-text');
  expect(await checkMcpConnection(endpoint,undefined,fakeFetch(new Response('blocked',{status:403})))).toMatchObject({code:'unidentified_403'});
  for(const [code,status] of [['network_not_allowed',403],['invalid_token',401]] as const){
   const fetcher=fakeFetch(Response.json({error:{code,message:'do not echo this',network:'external'}},{status,headers:{'x-agentos-mcp':'agent','cf-ray':'fixture'}}));
   const result=await checkMcpConnection(endpoint,'fake',fetcher);
   expect(result).toMatchObject({code,status});
   expect(result.hint).not.toContain('do not echo this');
  }
 });
});
