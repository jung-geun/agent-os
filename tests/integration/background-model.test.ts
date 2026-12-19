import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AutomationService,type AutomationAgent} from '../../apps/control/src/automation.ts';
import {pinBackgroundModel,readBackgroundModelMode,backgroundModelSettingRows} from '../../apps/control/src/background-model.ts';
import type {AutomationBusEvent} from '../../apps/control/src/automation-events.ts';

/* Owner, 2026-12-20: background automation runs on the small model (Haiku, Luna …) unless the action names a model. */
const memoryStore=()=>{const map=new Map<string,string>();return {map,get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
const bus=(event:string,data:Record<string,unknown>={}):AutomationBusEvent=>({event,data,at:new Date().toISOString()});
const light={connectionId:'33333333-3333-4333-8333-333333333333',model:'claude-haiku-5-5'};
let dir='',services:AutomationService[]=[];
beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'background-model-'));services=[];});
afterEach(async()=>{for(const service of services)await service.close();await rm(dir,{recursive:true,force:true});});

function fakeAgent(lightModel:(()=>Promise<typeof light|null>)|undefined=async()=>light){
 const calls={models:[] as {id:string;model:string}[]};
 let n=0;
 const agent:AutomationAgent={
  createSession:async()=>({id:'00000000-0000-4000-8000-'+String(++n).padStart(12,'0')}),
  getSession:async()=>({}),
  submit:async()=>({runId:'run-'+n}),
  completion:async()=>({state:'succeeded',finalText:'done',errorMessage:null}),
  setSessionModel:async(id,{model})=>{calls.models.push({id,model});},
  ...lightModel?{lightSessionModel:lightModel}:{},
 };
 return {agent,calls};
}
async function run(agent:AutomationAgent,store:ReturnType<typeof memoryStore>,action:Record<string,unknown>){
 const service=new AutomationService({store,liveRoot:dir,timers:false,notify:async()=>undefined,agent});
 services.push(service);await service.start();
 for(const item of service.list().items.filter(entry=>entry.builtin))await service.remove(item.id);
 await service.create({name:'bg',trigger:{type:'event',event:'session.created'},action} as never);
 await service.handleEvent(bus('session.created',{title:'T'}));await service.idle();
}

describe('background model',()=>{
 it('an automation agent action without a model of its own starts on the light-tier model (default)',async()=>{
  const {agent,calls}=fakeAgent();
  await run(agent,memoryStore(),{type:'agent',prompt:'check disk',sessionMode:'new'});
  expect(calls.models.map(item=>item.model)).toEqual(['claude-haiku-5-5']);
 });
 it('an action that names its model keeps it',async()=>{
  const {agent,calls}=fakeAgent();
  await run(agent,memoryStore(),{type:'agent',prompt:'x',sessionMode:'new',connectionId:'22222222-2222-4222-8222-222222222222',model:'claude-opus-5-5'});
  expect(calls.models.map(item=>item.model)).toEqual(['claude-opus-5-5']);
 });
 it('agent.backgroundModel=default leaves the conversation on the default model',async()=>{
  const {agent,calls}=fakeAgent();
  const store=memoryStore();store.map.set('native-background-model.json',JSON.stringify({mode:'default'}));
  await run(agent,store,{type:'agent',prompt:'x',sessionMode:'new'});
  expect(calls.models).toEqual([]);
 });
 it('without a light model (none connected) or when it fails, nothing is pinned and nothing breaks',async()=>{
  const none=fakeAgent(async()=>null);await run(none.agent,memoryStore(),{type:'agent',prompt:'x',sessionMode:'new'});expect(none.calls.models).toEqual([]);
  const failing=fakeAgent(async()=>{throw new Error('boom');});await run(failing.agent,memoryStore(),{type:'agent',prompt:'x',sessionMode:'new'});expect(failing.calls.models).toEqual([]);
  expect(await pinBackgroundModel({},memoryStore(),'s')).toBeNull();
 });
 it('the setting reads light unless default is saved, parses the words and writes the file',async()=>{
  const store=memoryStore(),[row]=backgroundModelSettingRows(store);
  expect(await readBackgroundModelMode(store)).toBe('light');
  expect(row!.parse('기본')).toBe('default');expect(row!.parse('LIGHT')).toBe('light');expect(()=>row!.parse('opus')).toThrow();
  await row!.write('default');expect(await readBackgroundModelMode(store)).toBe('default');
  expect(await row!.read()).toBe('default');
  store.map.set('native-background-model.json','{broken');expect(await readBackgroundModelMode(store)).toBe('light');
 });
});
