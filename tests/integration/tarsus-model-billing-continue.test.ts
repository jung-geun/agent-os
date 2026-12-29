import {describe,expect,it} from 'vitest';
import {groupProviders,selectorModelOptions} from '@agent-os/contracts/model-catalog';
import {isSideCommand,parseNativeCommand} from '@agent-os/contracts/native-agent';
import {NativeFailover,type FailoverRun} from '../../apps/control/src/native-failover.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';

const model='gpt-6.3-astra';
const signIn:RouterConnection={id:'login',status:'configured',providerId:'openai-codex',methodId:'oauth',models:[{id:model}]};
const paid:RouterConnection={id:'key',status:'configured',providerId:'openai',methodId:'api-key',models:[{id:model}]};
const login={connectionId:signIn.id,model},key={connectionId:paid.id,model};

describe('current-session continue and automatic billing',()=>{
 it('reserves /continue as a side command with a note, not a session switch',()=>{
  const command=parseNativeCommand('/continue ab12cd34');
  expect(command).toEqual({name:'continue',args:'ab12cd34'});
  expect(isSideCommand(command!)).toBe(true);
 });
 it('combines exact Astra routes in the picker but keeps the owner approval control',()=>{
  const group=groupProviders([paid,signIn])[0]!;
  expect(selectorModelOptions(group,paid.id).map(option=>option.connectionId)).toEqual([signIn.id]);
  expect(selectorModelOptions(group,paid.id,{explicitBilling:true}).map(option=>option.connectionId)).toEqual([paid.id,signIn.id]);
 });
 it('uses the API only with explicit approval and confirmed exhaustion, then starts on sign-in again after reset',async()=>{
  let spent=false,healthy=true,approved=false;
  const lines:string[]=[];
  const failover=new NativeFailover({
   connections:async()=>[signIn,paid],binding:async()=>key,defaultBinding:()=>key,fallbacks:()=>approved?[key]:[],
   emit:async(_run,_type,payload)=>{if(typeof payload.text==='string')lines.push(payload.text);},
   cooling:new Map(),coolingMs:0,compact:()=>false,
   accounts:{cool:()=>0,quotaConfirmed:()=>spent,other:async()=>null,exhaustedNote:async()=>'',servable:async(_list,choice)=>choice.connectionId===paid.id||!spent&&healthy},
  });
  const start=async(requested?:typeof login)=>{
   const run:FailoverRun={id:'run',sessionId:'session',parentId:null,role:'main',controller:new AbortController(),closing:false,cancelled:false,shuttingDown:false,...requested?{requested}:{}};
   await failover.prepare(run);return run.requested;
  };
  expect(await start()).toEqual(login); // A saved API binding is not sticky.
  spent=true;
  expect(await start(login)).toEqual(login); // No owner approval.
  approved=true;spent=false;healthy=false;
  expect(await start(login)).toEqual(login); // A broken/cooling connection is not evidence of quota exhaustion.
  spent=true;
  expect(await start()).toEqual(key);
  expect(lines).toEqual([expect.stringContaining('API 사용 (별도 과금)')]);
  spent=false;healthy=true;
  expect(await start()).toEqual(login);
 });
});
