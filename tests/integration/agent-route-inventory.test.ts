import {describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {SettingsService} from '../../apps/control/src/settings.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';

/**
 * Agent credentials project to a delegated owner principal, so any state-changing route marked `allow` reaches its handler as
 * "owner". Each entry below was reviewed: the handler authorises the concrete actor (lease, grant, session, delegation or
 * Main/sub-agent projection) instead of trusting the projected owner. A new `allow` row must be reviewed and added here.
 */
const reviewedAgentMutations=[
 'DELETE /api/memory/:id','POST /api/agents/:id/sessions','POST /api/knowledge/grants','POST /api/knowledge/grants/:id/revoke',
 'POST /api/knowledge/links','POST /api/knowledge/proposals/:id/promote','POST /api/knowledge/proposals/:id/reject','POST /api/knowledge/records',
 'POST /api/knowledge/records/:id/revise','POST /api/knowledge/reindex','POST /api/knowledge/register','POST /api/knowledge/relations','POST /api/knowledge/types',
 'POST /api/memory','POST /api/memory/search','POST /api/runs/:id/cancel','POST /api/sessions/:id/close','POST /api/sessions/:id/runs',
 'POST /api/shared-desktop/operations','POST /api/shell/commands','POST /api/shell/state','POST /api/vm/sandboxes/:id/actions',
 'POST /api/vm/sandboxes/:id/exec','POST /api/vm/sandboxes/:id/input','POST /api/vm/sandboxes/:id/screenshot','PUT /api/agents/:id/memory','PUT /api/memory/:id',
].sort();
const ownerOnlyPrefixes=['/api/native-agent','/api/settings','/api/providers','/api/models','/api/model-','/api/owner','/api/auth','/api/library','/api/docker','/api/ssh','/api/external-agents','/api/host/','/api/ontology','/api/agents/:id/grants','/api/agents/:id/bindings','/api/source-dev','/api/agent-vault'];

describe('agent route policy inventory',()=>{
 it('allows exactly the reviewed set of state-changing routes for agent credentials',()=>{
  const allowed=agentRoutePolicies.filter(([method,,policy])=>!['GET','HEAD','OPTIONS'].includes(method)&&policy==='allow').map(([method,url])=>method+' '+url).sort();
  expect(allowed).toEqual(reviewedAgentMutations);
 });
 it('never allows agent credentials to mutate owner-only surfaces',()=>{
  const leaked=agentRoutePolicies.filter(([method,url,policy])=>!['GET','HEAD','OPTIONS'].includes(method)&&policy==='allow'&&ownerOnlyPrefixes.some(prefix=>url.startsWith(prefix))).map(([method,url])=>method+' '+url);
  expect(leaked).toEqual([]);
 });
 it('keeps scheduler limits owner-session only even if a delegated principal reaches the service',async()=>{
  const delegated:Principal={id:'owner:test',kind:'owner',delegated:true,permissions:['*'],prefixes:['']};
  const service=new SettingsService({} as Database,{privateDir:'/tmp/agent-route-inventory-unused'} as AppConfig);
  await expect(service.updateLimits(delegated,{maxRuns:32,maxSandboxes:32,cpu:32,memoryMiB:65536,maxDepth:10,maxChildren:100})).rejects.toMatchObject({status:403,code:'forbidden'});
  expect(agentRoutePolicies.find(([method,url])=>method==='PUT'&&url==='/api/settings/limits')?.[2]).toBe('deny');
 });
 it('keeps the routes that once let an agent token rewrite agents, grants or the library closed',()=>{
  const policy=(method:string,url:string)=>agentRoutePolicies.find(([m,u])=>m===method&&u===url)?.[2];
  for(const [method,url] of [['PUT','/api/agents/:id/grants'],['POST','/api/agents/:id/bindings'],['POST','/api/agents/:id/network'],['PUT','/api/settings/limits']] as const)expect(policy(method,url),method+' '+url).toBe('deny');
  for(const [method,url] of [['POST','/api/agents'],['POST','/api/library']] as const)expect(policy(method,url),method+' '+url).not.toBe('allow');
 });
 it('denies agent credentials every AgentOS source-development route, including owner review views',()=>{
  const routes=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/source-dev/'));
  expect(routes.map(([method,url])=>method+' '+url).sort()).toEqual(['DELETE /api/source-dev/root','GET /api/source-dev/patches','GET /api/source-dev/patches/:id','GET /api/source-dev/root','POST /api/source-dev/patches/:id/decision','POST /api/source-dev/patches/:id/rollback','PUT /api/source-dev/root']);
  for(const [method,url,policy] of routes)expect(policy,method+' '+url).toBe('deny');
 });
});
