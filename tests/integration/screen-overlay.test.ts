import {describe,expect,it} from 'vitest';
import {OverlayDrawInput,OverlayEvent,AgentSignal} from '@agent-os/contracts/screen-overlay';
import {ScreenOverlay,overlaySettingRows,readOverlaySettings,screenOverlayTools} from '../../apps/control/src/screen-overlay.ts';

function setup(initial:Record<string,string>={}){
 const files={...initial},sent:{event:string;data:any}[]=[];let sync:()=>Array<[string,unknown]>=()=>[];
 const store={get:async(name:string)=>files[name],set:async(name:string,value:string)=>{files[name]=value;}};
 let now=1_000_000;
 const overlay=new ScreenOverlay({emit:(event,data)=>sent.push({event,data}),addSyncSource:source=>{sync=source as never;}},store,()=>now);
 return {overlay,sent,store,files,sync:()=>sync(),advance:(ms:number)=>{now+=ms;}};
}

describe('screen overlay service',()=>{
 it('validates drawings: coordinates need the screenshot size, clear may stand alone',()=>{
  expect(OverlayDrawInput.safeParse({shapes:[{type:'circle',x:1,y:2}]}).success).toBe(false);
  expect(OverlayDrawInput.safeParse({width:100,height:100,shapes:[{type:'circle',x:1,y:2}]}).success).toBe(true);
  expect(OverlayDrawInput.safeParse({clear:true}).success).toBe(true);
  expect(OverlayDrawInput.safeParse({width:100,height:100,shapes:[{type:'text',x:1,y:2,text:''}]}).success).toBe(false);
  expect(OverlayDrawInput.safeParse({width:100,height:100,shapes:[{type:'circle',x:-1,y:2}]}).success).toBe(false);
  expect(OverlayDrawInput.safeParse({width:100,height:100,ttlSec:999,shapes:[{type:'point',x:1,y:2}]}).success).toBe(false);
 });
 it('publishes draws with the owner settings and a default life, pinned ones never expire, late joiners get the rest',async()=>{
  const t=setup({'computer-overlay.json':JSON.stringify({ttlSeconds:3,color:'#ff0000'})});
  await t.overlay.draw({width:1280,height:720,shapes:[{type:'circle',x:5,y:6}]},{kind:'native',id:'r1'});
  await t.overlay.draw({width:1280,height:720,pin:true,shapes:[{type:'text',x:5,y:6,text:'hi'}]});
  const [first,second]=t.sent.map(item=>OverlayEvent.parse(item.data)) as any[];
  expect(first.expiresAt-first.at).toBe(3000);expect(first.style).toEqual({color:'#ff0000',textBackground:'auto'});expect(first.run).toEqual({kind:'native',id:'r1'});
  expect(second.expiresAt).toBeNull();
  expect(t.sync()).toHaveLength(2);
  t.advance(3500);
  expect(t.sync().map(([,event]:any)=>event.shapes[0].type)).toEqual(['text']);
 });
 it('does nothing while disabled and clears per target',async()=>{
  const t=setup({'computer-overlay.json':JSON.stringify({enabled:false})});
  expect(await t.overlay.draw({width:10,height:10,shapes:[{type:'point',x:1,y:1}]})).toMatchObject({disabled:true,drawn:0});
  await t.overlay.act({target:'screen',action:'click',x:1,y:1});
  expect(t.sent).toEqual([]);
  t.files['computer-overlay.json']='{}';
  await t.overlay.draw({target:'computer',computerId:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a0c',width:10,height:10,pin:true,shapes:[{type:'point',x:1,y:1}]});
  await t.overlay.draw({target:'screen',width:10,height:10,pin:true,shapes:[{type:'point',x:1,y:1}]});
  await t.overlay.draw({target:'computer',clear:true});
  expect(t.sync().map(([,event]:any)=>event.target)).toEqual(['screen']);
 });
 it('marks guest computer input of agents only, and screen actions after they succeed',async()=>{
  const t=setup();const calls:string[]=[];
  const guest=t.overlay.observeComputerInput({input:async(_id:string,_body:unknown,_access:unknown)=>{calls.push('input');return {delivered:true};}});
  await guest.input('c1',{input:{kind:'click',x:10,y:20,clicks:2}},{kind:'owner'});
  expect(t.sent).toHaveLength(0);
  await guest.input('c1',{input:{kind:'click',x:10,y:20,clicks:2}},{kind:'agent',approvalBinding:'pi:run-7:3'});
  await new Promise(resolve=>setTimeout(resolve,5));
  expect(t.sent[0]!.data).toMatchObject({kind:'act',action:'double-click',x:10,y:20,target:'computer',computerId:'c1',run:{kind:'run',id:'run-7'}});
  const failing=t.overlay.observeScreen(()=>undefined,async(_a:unknown,_b:unknown)=>{throw new Error('stale');});
  await expect(failing({},{action:'click',x:1,y:1})).rejects.toThrow('stale');
  expect(t.sent).toHaveLength(1);
  const shot=t.overlay.observeScreen(()=>undefined,async(_a:unknown,_b:unknown)=>({receipt:{action:'screenshot'}}));
  await shot({},{action:'screenshot'});
  expect(t.sent).toHaveLength(1);
 });
 it('broadcasts the human-input pause signal and exposes it to in-process consumers',()=>{
  const t=setup();const seen:unknown[]=[];
  t.overlay.onHumanInput(signal=>seen.push(signal));
  const signal=t.overlay.humanInput({target:'computer',computerId:'c1'});
  expect(AgentSignal.parse(t.sent[0]!.data)).toEqual(signal);expect(t.sent[0]!.event).toBe('agent-signal');
  expect(seen).toEqual([signal]);
  expect(t.overlay.humanPaused('computer','c1')).toBe(true);
  t.advance(3100);
  expect(t.overlay.humanPaused('computer','c1')).toBe(false);
  expect(()=>t.overlay.humanInput({target:'bogus'})).toThrow();
 });
 it('settings rows read, validate and write',async()=>{
  const t=setup();const rows=Object.fromEntries(overlaySettingRows(t.store).map(row=>[row.key,row]));
  expect(Object.keys(rows)).toEqual(['computer.overlay.enabled','computer.overlay.ttlSeconds','computer.overlay.color','computer.overlay.textBackground']);
  expect(await rows['computer.overlay.ttlSeconds']!.read()).toBe(6);
  await rows['computer.overlay.ttlSeconds']!.write(rows['computer.overlay.ttlSeconds']!.parse('10'));
  await rows['computer.overlay.color']!.write(rows['computer.overlay.color']!.parse('#FF8800'));
  expect(await readOverlaySettings(t.store)).toEqual({enabled:true,ttlSeconds:10,color:'#ff8800',textBackground:'auto'});
  expect(()=>rows['computer.overlay.ttlSeconds']!.parse(0)).toThrow();
  expect(()=>rows['computer.overlay.color']!.parse('red')).toThrow();
  expect(()=>rows['computer.overlay.enabled']!.parse('yes')).toThrow();
 });
 it('the tool reports a validation failure instead of throwing',async()=>{
  const t=setup();
  const tool=screenOverlayTools(t.overlay,{runId:'r',sessionId:'s',role:'main',authority:()=>({requester:null,taintedBy:undefined}),afterRun:()=>undefined})[0]!;
  const bad=await tool.execute('c',{shapes:[{type:'circle',x:1,y:1}]} as never,undefined as never);
  expect((bad as any).isError).toBe(true);
  const good=await tool.execute('c',{width:100,height:100,shapes:[{type:'circle',x:1,y:1}]} as never,undefined as never);
  expect(JSON.stringify(good.content)).toContain('1개');
 });
});
