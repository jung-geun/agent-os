import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {accountKind,accountKinds,autoRoutingAllowed,capabilityOrder,defaultOption,kindCapabilities,localEndpointPresets,providerAccountOptions,providerListed} from '../../apps/web/src/provider-account-kinds.ts';

interface Entry {id:string;label?:string;auth:{id:string;label:string;kind:string}[]}
// The server lists `auth` of the bundled provider metadata as `authMethods`, after adding the explicit local no-auth method
// (packages/providers/src/catalog.ts); the account kinds must resolve against that real catalog.
const entries=JSON.parse(readFileSync(new URL('../../packages/providers/src/provider-auth-metadata.json',import.meta.url),'utf8')) as Entry[];
const localIds=['ollama','lmstudio','vllm','sglang','litellm','copilot-proxy','llama-cpp'];
const catalog=entries.map(entry=>({id:entry.id,label:entry.label??entry.id,authMethods:[...(localIds.includes(entry.id)?[{id:'no-auth',label:'Explicit local endpoint',kind:'custom'}]:[]),...entry.auth]}));
const options=(id:string)=>providerAccountOptions(catalog.find(entry=>entry.id===id)!);
const byKind=(id:string)=>Object.fromEntries(options(id).map(option=>[option.kind,option]));

describe('account kinds (OmniRoute model)',()=>{
 it('lists the six kinds with a full capability row each, and only subscription, API key and local are live',()=>{
  expect(accountKinds.map(kind=>kind.id)).toEqual(['subscription','api_key','cli','local','free','web_cookie']);
  for(const kind of accountKinds)expect(Object.keys(kind.capabilities).sort()).toEqual([...capabilityOrder].sort());
  expect(accountKinds.filter(kind=>kind.availability==='live').map(kind=>kind.id)).toEqual(['subscription','api_key','local']);
  expect(accountKind('cli').availability).toBe('placeholder');
  expect(accountKind('web_cookie')).toMatchObject({availability:'unsupported',reason:expect.stringContaining('지원 안 함: 약관 위험')});
 });
 it('describes a CLI run the way OmniRoute describes its CLI transport: no caller tools, buffered output, a time limit',()=>{
  const cli=accountKind('cli');
  expect(cli.capabilities.tools.support).toBe('no');
  expect(cli.capabilities.streaming.note).toContain('버퍼링');
  expect(cli.limits).toContain('시간 제한');
 });
 it('reads remaining quota only for Claude and ChatGPT subscriptions',()=>{
  expect(kindCapabilities('subscription','anthropic').quota.support).toBe('yes');
  expect(kindCapabilities('subscription','openai').quota.support).toBe('yes');
  expect(kindCapabilities('subscription','github-copilot').quota.support).toBe('no');
  expect(kindCapabilities('api_key','anthropic').quota.support).toBe('no');
 });
});

describe('account kinds per provider in the real catalog',()=>{
 it('offers Claude and ChatGPT as subscription login or API key, with web cookies listed as a terms risk',()=>{
  for(const id of ['anthropic','openai']){
   const kinds=byKind(id);
   expect(Object.keys(kinds),id).toEqual(['subscription','api_key','web_cookie']);
   expect(kinds.subscription).toMatchObject({state:'available',tos:'ok'});
   expect(kinds.api_key).toMatchObject({state:'available'});
   expect(kinds.web_cookie).toMatchObject({state:'unsupported',tos:'avoid'});
   expect(defaultOption(options(id))?.kind).toBe('subscription');
  }
 });
 it('blocks Gemini and Meta Muse subscription tokens for their terms, keeps the API key and leaves a CLI slot',()=>{
  const gemini=byKind('google'),muse=byKind('meta');
  expect(Object.keys(gemini)).toEqual(['subscription','api_key','cli','web_cookie']);
  expect(gemini.subscription).toMatchObject({state:'tos_blocked',tos:'avoid',reason:expect.stringContaining('Antigravity OAuth 토큰 직접 사용')});
  expect(gemini.cli).toMatchObject({state:'placeholder',cliEngine:'antigravity'});
  expect(muse.subscription).toMatchObject({state:'tos_blocked',tos:'avoid',reason:expect.stringContaining('Muse Code 키 직접 사용')});
  expect(muse.cli).toMatchObject({state:'placeholder',cliEngine:'muse-code'});
  expect(gemini.api_key!.state).toBe('available');
  // The tab that opens first is the one that can be used.
  expect(defaultOption(options('google'))?.kind).toBe('api_key');
  expect(defaultOption(options('meta'))?.kind).toBe('api_key');
 });
 it('connects every local server preset through the catalog no-auth method',()=>{
  for(const id of Object.keys(localEndpointPresets)){
   const local=byKind(id).local;
   expect(local,id).toMatchObject({state:'available',methods:[{id:'no-auth'}]});
  }
  // Ollama's tool calls break on its /v1 address, so the preset is the native one.
  expect(localEndpointPresets.ollama!.baseUrl).toBe('http://127.0.0.1:11434');
 });
 it('maps other catalog sign-ins to subscription login, and lists only providers with a usable kind',()=>{
  expect(byKind('github-copilot').subscription).toMatchObject({state:'available',methods:[{id:'device'},{id:'device-enterprise'}]});
  expect(byKind('openrouter').subscription!.methods.map(method=>method.id)).toEqual(['oauth']);
  expect(providerListed(catalog.find(entry=>entry.id==='amazon-bedrock')!)).toBe(false);
  expect(providerListed(catalog.find(entry=>entry.id==='deepseek')!)).toBe(true);
 });
 it('never lets automatic routing pick a kind flagged as a terms risk',()=>{
  const all=catalog.flatMap(entry=>providerAccountOptions(entry));
  expect(all.filter(option=>option.tos==='avoid').length).toBeGreaterThan(0);
  for(const option of all)if(option.tos==='avoid')expect(autoRoutingAllowed(option)).toBe(false);
  expect(autoRoutingAllowed(byKind('anthropic').subscription!)).toBe(true);
  expect(autoRoutingAllowed(byKind('google').cli!)).toBe(false);
 });
});
