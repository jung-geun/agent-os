import {describe,expect,it} from 'vitest';
import {AgentOSSettings,type AgentOSSettingsDeps} from '../../apps/control/src/agentos-settings.ts';
import {settingTier} from '../../apps/control/src/agentos-setting-tiers.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {mayAnswer} from '../../apps/control/src/native-async.ts';

// Test only: register all conditional sources without contacting any service.
const fixture=()=>{
 const files=new Map<string,string>();
 const deps={agent:{options:{models:{}},getSession:async()=>({channel:'console'}),queueLimit:()=>1,setQueueLimit:async()=>{},autoMode:{},toolRules:{},balancer:{}},
  store:{get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}},audit:async()=>{},
  discord:{},telegram:{},slack:{},googlechat:{update:async()=>{}},automations:{list:()=>({items:[{id:'test',name:'tarsus-test',enabled:false,overlap:'skip',trigger:{type:'cron'},action:{type:'agent'}}]})},
  releases:{},browser:{},remote:{},everywhere:{limits:{},tools:{},hostPolicy:{},activity:{},cliAgents:{},env:()=>({}),hooks:{}},
  quotaControl:{},housekeeping:{},diskScanDiagnostics:{},sharedDesktop:{},
 } as unknown as AgentOSSettingsDeps;
 return new AgentOSSettings(deps);
};
const owner:NativeRunContext={role:'main',runId:'tarsus-test',sessionId:'tarsus-session',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{}};
const call={toolCallId:'tarsus-test'};

describe('tarsus settings classification and approval',()=>{
 it('requires every registered static and conditional row to be classified',async()=>{
  expect(await fixture().unclassifiedKeys()).toEqual([]);
  expect(settingTier('safety.newUnclassifiedSetting')).toBeUndefined();
  expect(settingTier('owner.sessions')?.tier).toBe('forbidden');
 });
 it('requires owner approval for a permission change, and reverts through the same approval',async()=>{
  const settings=fixture(),request={key:'agent.permissionMode',value:'full',reason:'tarsus-test',confirm:true};
  await expect(settings.set(owner,request)).rejects.toMatchObject({code:'confirmation_required'});
  const cards:{key:string;diff:string;ownerOnly:boolean}[]=[];
  const run={...owner,approveSetting:async(card:typeof cards[number])=>{cards.push(card);return true;}};
  await settings.set(run,request,call);
  expect(cards[0]).toMatchObject({key:request.key,ownerOnly:true,diff:expect.stringContaining('"이전 값": "auto"')});
  const [applied]=await settings.history();
  expect(applied).toMatchObject({status:'applied',old:'auto',new:'full',requester:{kind:'owner'}});
  await settings.revert(run,{changeId:applied!.id!,reason:'tarsus-test undo'},call);
  expect(cards[1]?.diff).toContain('"새 값": "auto"');
  await expect(settings.revert(run,{changeId:applied!.id!,reason:'tarsus-test stale'},call)).rejects.toMatchObject({code:'conflict'});
 });
 it('refuses stale approvals, tainted runs and non-owner answers',async()=>{
  const settings=fixture(),request={key:'agent.permissionMode',value:'full',reason:'tarsus-test'};
  const tainted={...owner,transferBlocked:()=>true};
  await expect(settings.set(tainted,request,call)).rejects.toMatchObject({status:403});
  const run={...owner,approveSetting:async()=>{await settings.ownerSet({...request,value:'manual'});return true;}};
  await expect(settings.set(run,request,call)).rejects.toMatchObject({code:'conflict'});
  expect(await settings.get(request.key)).toContain('"manual"');
  const manager={kind:'discord' as const,userId:'12345',manager:true};
  const card={ownerOnly:true,requester:manager,question:{kind:'single' as const,question:'tarsus-test'}};
  expect(mayAnswer(card,manager)).toBe(false);
  expect(mayAnswer(card,{kind:'owner'})).toBe(true);
 });
});
