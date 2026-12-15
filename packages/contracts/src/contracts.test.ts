import { describe,it,expect } from 'vitest';
import { KnowledgeRevise,KnowledgeName,InternalTools,MemoryLocalWrite,AgentCreate,RunSubmit,SubagentControl } from './index.ts';
import { canReadPath,canonical,normalizeVaultPath,payloadHash } from './security.ts';
import {AgentControlCapability,AgentControlInput} from './agent-control.ts';
import {VzAgentAction} from './vz-sandbox.ts';

describe('principal path isolation',()=>{
 const principal={id:'oauth:test',kind:'oauth' as const,permissions:['knowledge:read'],prefixes:['AgentOS/']};
 it('does not grant a prefix sibling or path escape',()=>{expect(canReadPath(principal,'AgentOS/records/a.md')).toBe(true);expect(canReadPath(principal,'AgentOS-private/a.md')).toBe(false);expect(()=>normalizeVaultPath('AgentOS/../private.md')).toThrow();expect(()=>normalizeVaultPath('/private.md')).toThrow();});
 it('gives an agent nothing without a granted prefix and exactly its granted paths with one',()=>{const agent={id:'agent:test',kind:'agent' as const,agentId:'test',permissions:['knowledge:read'],prefixes:[] as string[]};expect(canReadPath(agent,'Private/owner.md')).toBe(false);expect(canReadPath(agent,'AgentOS/records/a.md')).toBe(false);const linked={...agent,prefixes:['Projects/shared/','AgentOS/records/a.md']};expect(canReadPath(linked,'Projects/shared/plan.md')).toBe(true);expect(canReadPath(linked,'AgentOS/records/a.md')).toBe(true);expect(canReadPath(linked,'AgentOS/records/b.md')).toBe(false);expect(canReadPath(linked,'Projects/shared-other/plan.md')).toBe(false);});
 it('preserves idempotent JSON semantics while detecting input changes',()=>{expect(payloadHash({b:2,a:1})).toBe(payloadHash({a:1,b:2}));expect(payloadHash({a:'one'})).not.toBe(payloadHash({a:'two'}));expect(canonical({b:undefined,a:1})).toBe('{"a":1}');});
});
describe('tool authority boundaries',()=>{
 it('rejects arbitrary spawn profile and caller permissions',()=>{expect(()=>InternalTools.agent_spawn.parse({template_id:crypto.randomUUID(),template_hash:'a'.repeat(64),task:'task',idempotency_key:'k',permissions:['host:*']})).toThrow();});
 it('pins every spawn to one template version and never lets callers choose retention',()=>{
  const base={template_id:crypto.randomUUID(),template_hash:'b'.repeat(64),task:'task',idempotency_key:'k'};
  expect(InternalTools.agent_spawn.parse(base)).toEqual(base);
  expect(()=>InternalTools.agent_spawn.parse({...base,template_hash:undefined})).toThrow();
  expect(()=>InternalTools.agent_spawn.parse({...base,template_hash:'latest'})).toThrow();
  expect(()=>InternalTools.agent_spawn.parse({...base,retention:'persistent'})).toThrow();
  expect(()=>AgentCreate.parse({name:'worker',templateId:base.template_id})).toThrow();
 });
 it('limits main-agent sub-agent control to pinned, creator-scoped operations',()=>{
  const spawn={action:'spawn',template_id:crypto.randomUUID(),template_hash:'c'.repeat(64),task:'task',idempotency_key:'k'};
  expect(SubagentControl.parse(spawn)).toEqual(spawn);
  for(const extra of [{retention:'persistent'},{permissions:['host:*']},{actor:{kind:'main',id:'forged'}},{profile:{}},{template_hash:undefined}])expect(()=>SubagentControl.parse({...spawn,...extra})).toThrow();
  expect(()=>SubagentControl.parse({action:'relaunch',bundle_id:crypto.randomUUID(),task:'task',idempotency_key:'k'})).toThrow();
  expect(()=>SubagentControl.parse({action:'bundle',agent_id:crypto.randomUUID(),name:'Bad Name',expected_hash:null})).toThrow();
  expect(()=>SubagentControl.parse({action:'bundle',agent_id:crypto.randomUUID(),name:'reusable-worker'})).toThrow();
  expect(SubagentControl.parse({action:'bundle',agent_id:crypto.randomUUID(),name:'reusable-worker',expected_hash:null})).toMatchObject({expected_hash:null});
  expect(()=>SubagentControl.parse({action:'wait',run_id:crypto.randomUUID(),timeout_ms:60001})).toThrow();
 });
 it('requires CAS when revising knowledge and private text memory',()=>{expect(()=>KnowledgeRevise.parse({record_id:crypto.randomUUID(),replacement:{kind:'knowledge',title:'title',type:'note',body:'body'},idempotency_key:'k'})).toThrow();expect(()=>MemoryLocalWrite.parse({path:'../other-agent.md',expected_revision:null,content:'x'})).toThrow();expect(MemoryLocalWrite.parse({path:'MEMORY.md',expected_revision:null,content:'x'}).content).toBe('x');});
 it('rejects unsafe type identifiers and empty submissions',()=>{expect(()=>KnowledgeName.parse('a/../../b')).toThrow();expect(()=>RunSubmit.parse({prompt:'',idempotencyKey:'k'})).toThrow();expect(()=>AgentCreate.parse({name:'name',templateId:crypto.randomUUID(),profile:{}})).toThrow();});
});

describe('macOS VM external authority contracts',()=>{
 it('requires the explicit VM capability and bounds external grants',()=>{
  expect(AgentControlCapability.parse('vm:use')).toBe('vm:use');
  expect(AgentControlInput.parse({capabilities:['shell:read','shell:command','resources:read','screen:use','vm:use']}).capabilities).toHaveLength(5);
  expect(()=>AgentControlInput.parse({capabilities:['vm:admin']})).toThrow();
  expect(()=>AgentControlInput.parse({capabilities:[...AgentControlCapability.options,'vm:use']})).toThrow();
  expect(AgentControlCapability.parse('agent:spawn')).toBe('agent:spawn');
  expect(AgentControlInput.parse({capabilities:AgentControlCapability.options}).capabilities).toHaveLength(AgentControlCapability.options.length);
 });
 it('rejects guest provisioning, assignment and caller-selected actors',()=>{
  const id=crypto.randomUUID(),leaseId=crypto.randomUUID();
  for(const action of ['create','delete','approve','renew','takeover','release'])expect(()=>VzAgentAction.parse({action,id,leaseId})).toThrow();
  for(const input of [{action:'list'},{action:'status',id},{action:'restart',id,leaseId},{action:'exec',id,leaseId,command:'whoami'},{action:'screenshot',id,leaseId},{action:'input',id,leaseId,input:{kind:'key',key:'escape'}}])expect(()=>VzAgentAction.parse({...input,actor:{kind:'main',id:'external:'+crypto.randomUUID()}})).toThrow();
 });
 it('requires matching instance and lease selectors for every guest operation',()=>{
  const id=crypto.randomUUID(),leaseId=crypto.randomUUID();
  for(const input of [{action:'start'},{action:'stop'},{action:'restart'},{action:'exec',command:'whoami'},{action:'screenshot'},{action:'input',input:{kind:'click',x:1,y:2}}]){
   expect(()=>VzAgentAction.parse({...input,id})).toThrow();
   expect(()=>VzAgentAction.parse({...input,leaseId})).toThrow();
   const parsed=VzAgentAction.parse({...input,id,leaseId});expect('leaseId' in parsed?parsed.leaseId:undefined).toBe(leaseId);
  }
  expect(()=>VzAgentAction.parse({action:'input',id,leaseId,input:{kind:'exec',command:'whoami'}})).toThrow();
 });
});
