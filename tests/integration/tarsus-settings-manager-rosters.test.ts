import {describe,expect,it,vi} from 'vitest';
import {AgentOSSettings,type AgentOSSettingsDeps} from '../../apps/control/src/agentos-settings.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

// Testing: agent calls must not change the identity of a manager, even with confirm:true.
describe('tarsus settings manager roster boundary',()=>{
 for(const [platform,id] of [['discord','111111111'],['telegram','111111111'],['slack','U12345678']] as const){
  it(`${platform}: refuses agent runs but permits a direct owner change`,async()=>{
   let state={enabled:false,allowedUserIds:[id],managerUserIds:[] as string[],allowedChannels:[],allowedChats:[]};
   const channel={status:()=>state,isManager:()=>true,check:()=>null,idle:async()=>{},update:vi.fn(async(input:unknown)=>{state={...state,...input as object};return state;})};
   const values=new Map<string,string>();
   const store={get:async(key:string)=>values.get(key),set:async(key:string,value:string)=>{values.set(key,value);}};
   const settings=new AgentOSSettings({agent:{} as AgentOSSettingsDeps['agent'],[platform]:channel,store,audit:async()=>{}} as AgentOSSettingsDeps);
   const run={role:'main',runId:'run',sessionId:'session',authority:()=>({requester:{kind:'owner'},taintedBy:null})} as NativeRunContext;
   const input={key:platform+'.managerUserIds',value:[id],reason:'test',confirm:true};
   await expect(settings.set(run,input)).rejects.toMatchObject({code:'forbidden'});
   expect(channel.update).not.toHaveBeenCalled();
   await expect(settings.ownerSet(input,'test')).resolves.toMatchObject({changed:true,new:[id]});
   expect(channel.update).toHaveBeenCalledOnce();
  });
 }
});
