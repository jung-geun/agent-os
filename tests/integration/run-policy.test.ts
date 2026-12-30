import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {pluginRisks,type PluginRisk} from '@agent-os/contracts/plugin';
import {defaultRolePolicies,mergeRolePolicy,resolveRolePolicies,runRoles,RolePolicy,SafetyOutputGuard,SafetyTaintConfirm,type RunRole} from '@agent-os/contracts/run-policy';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {allowTool,builtinToolRisk,effectiveRole,lowestRole,roleOf,rolePromptLine,setPluginToolRisks,toolRisk,visibleTools,type ChannelRosters} from '../../apps/control/src/run-policy.ts';
import {PluginHost} from '../../apps/control/src/plugin-host.ts';

const allowed=new Set(['m1','u1']),managers=new Set(['m1']);
const roster={isAllowed:(id:string)=>allowed.has(id),isManager:(id:string)=>managers.has(id)};
const channels:ChannelRosters={discord:roster,telegram:roster,slack:roster};
const dc=(userId:string,manager=false):NativeRequester=>({kind:'discord',userId,manager});
const policies=resolveRolePolicies();
const sample:Record<PluginRisk,string>={read:'read_file','write-own':'memory_remember',write:'write_file',exec:'exec',network:'browser',admin:'agentos_upgrade'};
const full={execIsolated:true,pathInWorkspace:true,guestChatOnly:false};

describe('roleOf',()=>{
 it('maps requesters',()=>{
  expect(roleOf({kind:'owner'},channels)).toBe('owner');
  expect(roleOf(dc('m1',true),channels)).toBe('manager');
  expect(roleOf(dc('m1',false),channels)).toBe('member');
  expect(roleOf(dc('u1',true),channels)).toBe('member');
  expect(roleOf(dc('x9'),channels)).toBe('guest');
  expect(roleOf(null,channels)).toBe('guest');
  expect(roleOf({kind:'automation',id:'api-token:1'},channels)).toBe('system');
  expect(roleOf({kind:'slack',userId:'m1',manager:true},{})).toBe('guest');
 });
});
describe('effective role',()=>{
 it('is the lowest role of everyone in the run',()=>{
  expect(effectiveRole({started:{kind:'owner'},steered:[dc('x9')]},channels)).toBe('guest');
  expect(effectiveRole({started:{kind:'owner'},steered:[dc('m1',true)]},channels)).toBe('manager');
  expect(effectiveRole({started:dc('m1',true),steered:[null]},channels)).toBe('guest');
  expect(lowestRole(['owner','system','member'])).toBe('member');
  expect(lowestRole([])).toBe('guest');
 });
 it('children inherit the parent role',()=>{
  expect(effectiveRole({started:{kind:'owner'},parentRole:'member'},channels)).toBe('member');
  expect(effectiveRole({started:dc('m1',true),parentRole:'guest'},channels)).toBe('guest');
 });
 it('demotes at once when the manager is removed',()=>{
  const live=new Set(['m1']);
  const rosters:ChannelRosters={discord:{isAllowed:()=>true,isManager:id=>live.has(id)}};
  const run={started:dc('m1',true)};
  expect(effectiveRole(run,rosters)).toBe('manager');
  live.delete('m1');
  expect(effectiveRole(run,rosters)).toBe('member');
  expect(allowTool(policies.manager,'manager','agentos_upgrade').allow).toBe(true);
  expect(allowTool(policies.member,effectiveRole(run,rosters),'agentos_upgrade').allow).toBe(false);
 });
});
describe('allowTool role × risk',()=>{
 const expected:Record<RunRole,Record<PluginRisk,boolean>>={
  owner:{read:true,'write-own':true,write:true,exec:true,network:true,admin:true},
  manager:{read:true,'write-own':true,write:true,exec:true,network:true,admin:true},
  member:{read:true,'write-own':true,write:true,exec:true,network:true,admin:false},
  guest:{read:false,'write-own':false,write:false,exec:false,network:false,admin:false},
  system:{read:true,'write-own':true,write:true,exec:true,network:true,admin:false},
 };
 for(const role of runRoles)for(const risk of pluginRisks)it(role+' × '+risk,()=>{
  const plugin=new Map([['plug_x',risk]]);
  expect(allowTool(policies[role],role,'plug_x',{...full,guestChatOnly:true,pluginRisks:plugin}).allow).toBe(role==='guest'?false:expected[role][risk]);
  // guest with chatOnly off: read tools only (memory off by default, so a plain read tool)
  const open=allowTool(policies[role],role,'plug_x',{...full,pluginRisks:plugin}).allow;
  expect(open).toBe(role==='guest'?risk==='read':expected[role][risk]);
  expect(toolRisk(sample[risk])).toBe(risk);
 });
 it('guest chatOnly shows no tools and refuses in Korean',()=>{
  const names=Object.keys(builtinToolRisk);
  expect(visibleTools(policies.guest,'guest',names,{})).toEqual([]);
  const result=allowTool(policies.guest,'guest','web_search',{});
  expect(result.allow).toBe(false);
  if(!result.allow)expect(result.reason).toMatch(/대화만/);
 });
 it('guest without chatOnly sees read tools but no memory, settings or sub-agents',()=>{
  const shown=visibleTools(policies.guest,'guest',Object.keys(builtinToolRisk),{guestChatOnly:false});
  expect(shown).toContain('web_search');
  expect(shown).toContain('read_file');
  for(const hidden of ['exec','write_file','memory_search','agentos_settings','agentos_status','spawn_agent','skill_read','list_agents','session_search','chat_history'])expect(shown).not.toContain(hidden);
 });
 it('member exec needs a sandbox; writes stay in the workspace',()=>{
  expect(allowTool(policies.member,'member','exec',{execIsolated:false}).allow).toBe(false);
  expect(allowTool(policies.member,'member','exec',{}).allow).toBe(false);
  expect(allowTool(policies.member,'member','exec',{execIsolated:true}).allow).toBe(true);
  expect(visibleTools(policies.member,'member',['exec'],{}).length).toBe(1);
  expect(visibleTools(policies.member,'member',['exec'],{execIsolated:false}).length).toBe(0);
  expect(allowTool(policies.member,'member','write_file',{pathInWorkspace:false}).allow).toBe(false);
  expect(allowTool(policies.member,'member','write_file',{}).allow).toBe(false);
  expect(allowTool(policies.member,'member','write_file',{pathInWorkspace:true}).allow).toBe(true);
  expect(allowTool(policies.owner,'owner','write_file',{pathInWorkspace:false}).allow).toBe(true);
 });
 it('applies the capability flags',()=>{
  const m=policies.member;
  expect(allowTool(m,'member','spawn_agent',full).allow).toBe(true);
  expect(allowTool(m,'member','remote_vm',full).allow).toBe(false);
  expect(allowTool(m,'member','remote_agent',full).allow).toBe(false);
  expect(allowTool(m,'member','agentos_settings',{settingsAction:'list'}).allow).toBe(true);
  expect(allowTool(m,'member','agentos_settings',{settingsAction:'set'}).allow).toBe(false);
  expect(allowTool(policies.guest,'guest','agentos_settings',{guestChatOnly:false}).allow).toBe(false);
  expect(allowTool(policies.manager,'manager','agentos_settings',{settingsAction:'set'}).allow).toBe(true);
 });
 it('deny and extraAllow',()=>{
  const p=mergeRolePolicy(defaultRolePolicies.member,{tools:{deny:['browser']}});
  expect(allowTool(p,'member','browser').allow).toBe(false);
  const g=resolveRolePolicies({guest:{tools:{extraAllow:['browser']}}}).guest;
  expect(allowTool(g,'guest','browser',{guestChatOnly:false}).allow).toBe(true);
  expect(allowTool(g,'guest','exec',{guestChatOnly:false}).allow).toBe(false);
  // extraAllow never lifts a capability flag
  const sneaky=resolveRolePolicies({guest:{tools:{extraAllow:['remote_vm']}}}).guest;
  expect(allowTool(sneaky,'guest','remote_vm',{guestChatOnly:false}).allow).toBe(false);
 });
 it('unclassified tools: only owner and manager',()=>{
  expect(toolRisk('brand_new_tool')).toBeNull();
  expect(allowTool(policies.owner,'owner','brand_new_tool').allow).toBe(true);
  expect(allowTool(policies.member,'member','brand_new_tool').allow).toBe(false);
  expect(toolRisk('mcp__srv__x')).toBe('network');
 });
 it('prompt line per role',()=>{
  for(const role of runRoles)expect(rolePromptLine(role).length).toBeGreaterThan(5);
  expect(rolePromptLine('guest')).toContain('guest');
 });
});
describe('merge and settings schemas',()=>{
 it('merges partial overrides and validates',()=>{
  const p=resolveRolePolicies({member:{tools:{allow:['read']},output:{maxChars:500}},guest:{memory:'read'}});
  expect(p.member.tools.allow).toEqual(['read']);
  expect(p.member.output).toEqual({revealPaths:false,revealSystem:false,maxChars:500});
  expect(p.member.subAgents).toBe(true);
  expect(p.guest.memory).toBe('read');
  expect(p.guest.tools.allow).toEqual(['read']);
  expect(p.owner).toBe(defaultRolePolicies.owner);
  expect(()=>resolveRolePolicies({guest:{settings:'bogus'}} as never)).toThrow();
  expect(()=>resolveRolePolicies({owner:{}} as never)).toThrow();
  for(const role of runRoles)expect(RolePolicy.safeParse(defaultRolePolicies[role]).success).toBe(true);
 });
 it('has setting value schemas',()=>{
  expect(SafetyTaintConfirm.safeParse('always').success).toBe(true);
  expect(SafetyTaintConfirm.safeParse('x').success).toBe(false);
  expect(SafetyOutputGuard.safeParse('owner-off').success).toBe(true);
 });
});
describe('built-in tool guard',()=>{
 const src=(file:string)=>readFileSync(new URL('../../apps/control/src/'+file,import.meta.url),'utf8');
 const files=['project-conversations.ts','native-agent.ts','native-prompt.ts','native-agent-tools.ts','native-web-tools.ts','automation-tools.ts','chat-history.ts','activity-tool.ts','agentos-settings-tool.ts','agentos-status-tool.ts','kubernetes-tool.ts','studio-tools.ts','remote-agents-tool.ts','remote-vm-tool.ts','dev-hosts-tool.ts','git-sources-tool.ts','security-routes.ts','security-review.ts','security-fix.ts','housekeeping-routes.ts','native-title-tool.ts','native-worktree-tool.ts','agent-terminals-tool.ts','native-panes.ts','screen-overlay.ts','skill-workshop.ts','project-tools.ts','mcp-tools.ts','meet-tools.ts','native-tools-openclaw/fs-tools.ts','native-tools-openclaw/run-tools.ts','neon-plan-text.ts'];
 const found=new Set<string>();
 for(const file of files){
  const text=src(file);
  for(const m of text.matchAll(/\b(?:nativeTool|tool)\(\s*'([a-z][a-z_]*)'/g))found.add(m[1]!);
  for(const m of text.matchAll(/\bname:\s*'([a-z][a-z_]*)'\s*,\s*label:/g))found.add(m[1]!);
 }
 it('finds the known tools in the sources',()=>{
  for(const name of ['exec','read_file','browser','spawn_agent','agentos_settings','remote_vm','terminal','ask_user','todo_write','chat_history','rename_conversation','automation_save','web_search'])expect(found.has(name)).toBe(true);
 });
 it('classifies every built-in tool',()=>{
  expect([...found].filter(name=>toolRisk(name)===null).sort()).toEqual([]);
 });
 it('has no stale entries for tools that are gone',()=>{
  const extra=['context_compact','jobs','a2a_send']; // jobs: native-async.ts, a2a_send: a2a-outgoing.ts, by its constant (not scanned here)
  expect(Object.keys(builtinToolRisk).filter(name=>!found.has(name)&&!extra.includes(name)).sort()).toEqual([]);
 });
});

describe('plugin tool guard',()=>{
 it('classifies every tool the first-party plugins declare, with the built-in risk where the name is a built-in one',async()=>{
  const files=new Map<string,string>();
  const host=new PluginHost({privateStore:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},dataRoot:'/tmp/run-policy-plugin-data',environment:{agentosVersion:'0.1.0',installMethod:'source',edition:'macos',devEnvironment:true}});
  await host.load();
  const risks=host.toolRisks();
  expect([...risks.keys()].sort()).toEqual(expect.arrayContaining(['agentos_update','agentos_upgrade','memory_remember','memory_search','vault_read']));
  for(const [name,risk] of risks)if(Object.hasOwn(builtinToolRisk,name))expect(risk,name).toBe(builtinToolRisk[name]);
  expect(toolRisk('agentos_update')).toBeNull();
  setPluginToolRisks(risks);
  try{
   for(const [name,risk] of risks)expect(toolRisk(name),name).toBe(builtinToolRisk[name]??risk);
   // classified tools follow the role policy: a guest (read only) never gets the npm update tool (network), the owner does
   expect(allowTool(policies.guest,'guest','agentos_update',{guestChatOnly:false}).allow).toBe(false);
   expect(allowTool(policies.owner,'owner','agentos_update').allow).toBe(true);
  }finally{setPluginToolRisks(new Map());}
 });
});
