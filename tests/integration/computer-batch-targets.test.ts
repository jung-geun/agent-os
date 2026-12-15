import {randomUUID} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {AppError} from '@agent-os/contracts';
import type {AgentBrowserAction} from '@agent-os/contracts/browser';
import {VzAgentAction,type VzInputRequest} from '../../packages/contracts/src/vz-sandbox.ts';
import {ScreenAction} from '../../packages/contracts/src/shell-screen.ts';
import {browserTool,type NativeToolContext} from '../../apps/control/src/native-agent-tools.ts';
import {guestInputAction,rememberGuestScreen,type GuestDisplay} from '../../apps/control/src/computer-guest.ts';
import {modeCall} from '../../apps/control/src/native-permission-mode.ts';
import {taintRiskOf} from '../../apps/control/src/native-safety.ts';
import {userStopMessage} from '../../apps/control/src/computer-batch.ts';
import {macosVmResult,parseMacosVmInput} from '../../packages/openclaw-agentos-control/macos-vm.ts';
import {createComputerMcpServer} from '../../scripts/agentos-computer-mcp.ts';
import {makePng} from './png-fixture.ts';

/** A page whose look changes with every state change; screenshots are real PNGs of that look. */
function fakeBrowser(options:{fail?:(input:AgentBrowserAction)=>Error|undefined}={}){
 let version=0;const calls:AgentBrowserAction[]=[];
 const browser:NonNullable<NativeToolContext['browser']>=async input=>{
  calls.push(input);
  const error=options.fail?.(input);if(error)throw error;
  if(input.action==='screenshot')return {action:'screenshot',image:{mimeType:'image/png',data:makePng(64,40,()=>[version*20%256,0,0,255]).toString('base64'),width:64,height:40}};
  if(input.action!=='wait')version++;
  return {action:input.action,outcome:'dispatched'};
 };
 return {browser,calls,steps:()=>calls.filter(call=>call.action!=='screenshot')};
}
const context=(browser:NativeToolContext['browser']):NativeToolContext=>({scope:'host',root:'/tmp',protectedRoots:[],audit:async()=>{},browser});

describe('native browser batch (action batch)',()=>{
 it('runs the steps in one call and returns one settled screenshot, and none when nothing changed',async()=>{
  const page=fakeBrowser(),tool=browserTool(context(page.browser));
  const result=await tool.execute('c1',{action:'batch',actions:[{action:'fill',ref:'e3',text:'Kim'},{action:'fill',ref:'e4',text:'kim@example.com'},{action:'check',ref:'e5'},{action:'click',ref:'e9'}]});
  expect(page.steps().map(step=>step.action)).toEqual(['fill','fill','check','click']);
  expect(result.content.map(block=>block.type)).toEqual(['text','image']);
  expect((result.content[0] as {text:string}).text).toMatch(/^Done: 4\/4 steps in [\d.]+s\. Screen changed; image attached\.$/);
  expect(result.details).toMatchObject({action:'batch',completed:4,total:4,stopped:null,screen:{changed:true,stable:true}});
  expect(JSON.stringify(result.details)).not.toContain('iVBOR');
  const idle=await tool.execute('c2',{action:'batch',actions:[{action:'wait',ms:30}]});
  expect(idle.content).toHaveLength(1);
  expect((idle.content[0] as {text:string}).text).toContain('No visible change');
  // A timed wait is the batch's own and never reaches the browser.
  expect(page.steps().map(step=>step.action)).not.toContain('wait');
 });
 it('stops at the first failing step, says which and why, and still shows the screen at that point',async()=>{
  const page=fakeBrowser({fail:input=>input.action==='click'&&input.ref==='e404'?new AppError('browser_command_failed','Unknown ref e404',422):undefined}),tool=browserTool(context(page.browser));
  const result=await tool.execute('c1',{action:'batch',actions:[{action:'fill',ref:'e3',text:'x'},{action:'click',ref:'e404'},{action:'click',ref:'e2'}]});
  expect(page.steps().map(step=>step.action+(('ref' in step)?' '+String(step.ref):''))).toEqual(['fill e3','click e404']);
  expect((result.content[0] as {text:string}).text).toMatch(/^Stopped at step 2\/3 \(click e404\): Unknown ref e404 Steps 1-1 ran; later steps did not\. Screen changed; image attached\.$/);
  expect(result.content[1]?.type).toBe('image');
  expect(result.details).toMatchObject({completed:1,stopped:{index:2,reason:'failed',code:'browser_command_failed'}});
 });
 it('pauses when the owner holds the browser (사용자 우선)',async()=>{
  const page=fakeBrowser({fail:input=>input.action==='type'?new AppError('browser_owner_control','owner',409):undefined}),tool=browserTool(context(page.browser));
  const result=await tool.execute('c1',{action:'batch',actions:[{action:'click',ref:'e1'},{action:'type',ref:'e2',text:'x'}]});
  expect(result.details).toMatchObject({completed:1,stopped:{index:2,reason:'user',message:userStopMessage}});
 });
 it('accepts only page steps, at most 20, and leaves single calls as they were',async()=>{
  const page=fakeBrowser(),tool=browserTool(context(page.browser));
  for(const actions of [[],[{action:'open',url:'https://example.com'}],[{action:'screenshot'}],Array.from({length:21},()=>({action:'click',ref:'e1'}))])await expect(tool.execute('c',{action:'batch',actions})).rejects.toThrow();
  await expect(tool.execute('c',{action:'batch',actions:[{action:'click',ref:'e1'}],extra:1})).rejects.toThrow();
  expect(page.calls).toHaveLength(0);
  const single=await tool.execute('c',{action:'click',ref:'e1'});
  expect(single.content).toEqual([{type:'text',text:JSON.stringify({action:'click',outcome:'dispatched'})}]);
  expect(page.calls).toHaveLength(1);
 });
 it('shows every step of a batch on the permission-mode and safety confirmation, and hides it in plan mode',()=>{
  const args={action:'batch',actions:[{action:'goto',url:'https://shop.example/checkout'},{action:'fill',ref:'e3',text:'Kim'},{action:'click',ref:'e9'}]};
  const manual=modeCall('manual','browser',args,{root:'/tmp'});
  expect(manual.decision).toBe('confirm');
  expect(manual.summary).toBe('batch(3): goto https://shop.example/checkout, fill e3 "Kim", click e9');
  expect(modeCall('plan','browser',args,{root:'/tmp'}).decision).toBe('hide');
  expect(taintRiskOf('browser',args,{root:'/tmp',readSecret:true})).toEqual({risk:'network',summary:manual.summary});
  expect(taintRiskOf('browser',args,{root:'/tmp',readSecret:false}).risk).toBe('none');
 });
});

/** A guest whose screen changes with every input but a pointer move. */
function fakeGuest(options:{fail?:(input:VzInputRequest['input'])=>Error|undefined;screenshot?:()=>Error|undefined}={}){
 let version=0,mode='agent';const inputs:VzInputRequest['input'][]=[];let shots=0;
 const display:GuestDisplay<{kind:'agent'}>={
  input:async(_id,body)=>{const error=options.fail?.(body.input);if(error)throw error;inputs.push(body.input);if(body.input.kind!=='move')version++;return {delivered:true};},
  screenshot:async()=>{shots++;const error=options.screenshot?.();if(error)throw error;return {mimeType:'image/png',data:makePng(2560,1600,()=>[version*30%256,10,10,255]).toString('base64')};},
  controlMode:async()=>mode,
 };
 return {display,inputs,shots:()=>shots,take:()=>{mode='owner';}};
}
const access={kind:'agent' as const};

describe('guest computer input with the screen attached (agent_os_macos_vm)',()=>{
 it('attaches the settled screen to a single input, scaled into 1280x800, and omits an unchanged one',async()=>{
  const guest=fakeGuest(),id=randomUUID(),leaseId=randomUUID();
  const clicked=await guestInputAction(guest.display,{id,leaseId,input:{kind:'click',x:10,y:10}},access);
  expect(clicked).toMatchObject({delivered:true,screen:{changed:true,stable:true,image:{width:1280,height:800,scaled:true}}});
  const moved=await guestInputAction(guest.display,{id,leaseId,input:{kind:'move',x:20,y:20}},access);
  expect(moved.screen).toMatchObject({changed:false});expect(moved.screen?.image).toBeUndefined();
  // The agent's own screenshot is the screen it has seen.
  const other=randomUUID(),shot=await guest.display.screenshot(other,leaseId,access);rememberGuestScreen(other,leaseId,shot.data);
  expect((await guestInputAction(guest.display,{id:other,leaseId,input:{kind:'move',x:1,y:1}},access)).screen?.changed).toBe(false);
 });
 it('runs a batch with waits, stops at a failure, and reads an owner takeover as a person using it',async()=>{
  const guest=fakeGuest({fail:input=>input.kind==='key'?new AppError('conflict','Guest control changed',409):undefined}),id=randomUUID(),leaseId=randomUUID();
  const done=await guestInputAction(guest.display,{id,leaseId,actions:[{kind:'click',x:100,y:100},{kind:'type',text:'hello'},{kind:'wait',ms:20},{kind:'key',key:'enter'},{kind:'click',x:5,y:5}]},access);
  expect(guest.inputs.map(input=>input.kind)).toEqual(['click','type']);
  expect(done).toMatchObject({delivered:true,completed:3,total:5,stopped:{index:4,action:'key',reason:'failed',code:'conflict'},screen:{changed:true}});
  guest.take();
  const taken=await guestInputAction(guest.display,{id,leaseId,actions:[{kind:'key',key:'enter'}]},access);
  expect(taken).toMatchObject({delivered:false,completed:0,stopped:{reason:'user',message:userStopMessage}});
 });
 it('keeps a single input error as before and reports a screen that cannot be captured',async()=>{
  const failing=fakeGuest({fail:()=>new AppError('conflict','refused',409)});
  await expect(guestInputAction(failing.display,{id:randomUUID(),leaseId:randomUUID(),input:{kind:'click',x:1,y:1}},access)).rejects.toMatchObject({code:'conflict'});
  expect(failing.shots()).toBe(0);
  const blind=fakeGuest({screenshot:()=>new AppError('runtime_unavailable','Native VM display is not running',503)});
  const result=await guestInputAction(blind.display,{id:randomUUID(),leaseId:randomUUID(),input:{kind:'click',x:1,y:1}},access);
  expect(result).toMatchObject({delivered:true,screen:null,screenNote:'The screen could not be captured: Native VM display is not running'});
 });
 it('parses actions the same in the dependency-free transport and in Control, and renders the image apart from the JSON',()=>{
  const base={action:'input',id:randomUUID(),leaseId:randomUUID()};
  const batch={...base,actions:[{kind:'click',x:1,y:2,clicks:2},{kind:'wait',ms:100},{kind:'type',text:'a'},{kind:'key',key:'enter'}]};
  expect(parseMacosVmInput(batch)).toEqual(VzAgentAction.parse(batch));
  for(const bad of [{...base},{...base,input:{kind:'click',x:1,y:1},actions:[{kind:'wait',ms:1}]},{...base,input:{kind:'wait',ms:5}},{...base,actions:[]},{...base,actions:Array.from({length:21},()=>({kind:'wait',ms:1}))},{...base,actions:[{kind:'wait',ms:0}]}]){
   expect(()=>parseMacosVmInput(bad),JSON.stringify(bad)).toThrow();expect(VzAgentAction.safeParse(bad).success,JSON.stringify(bad)).toBe(false);
  }
  const data=makePng(4,4).toString('base64');
  const rendered=macosVmResult('input',{delivered:true,screen:{changed:true,stable:true,waitedMs:120,image:{mimeType:'image/png',data,width:4,height:4,scaled:false}}});
  expect(rendered.content.map(block=>block.type)).toEqual(['text','image']);
  expect((rendered.content[0] as {text:string}).text).not.toContain(data);
  expect(macosVmResult('input',{delivered:true,screen:{changed:false,stable:true,waitedMs:100}}).content).toHaveLength(1);
  expect(()=>macosVmResult('input',{delivered:true,screen:{image:{mimeType:'image/png',data:'bad'}}})).toThrow();
 });
});

describe('agent_os_screen batch over MCP',()=>{
 it('validates batch steps strictly and sends no image for an unchanged screen',async()=>{
  const frameId=randomUUID();
  expect(ScreenAction.safeParse({action:'batch',frameId,actions:[{action:'double_click',x:1,y:1},{action:'wait',ms:50},{action:'key',keys:['Ctrl','a']}]}).success).toBe(true);
  for(const bad of [{action:'batch',frameId,actions:[]},{action:'batch',actions:[{action:'wait',ms:1}]},{action:'batch',frameId,actions:[{action:'click',x:1,y:1,frameId}]},{action:'batch',frameId,actions:[{action:'screenshot'}]},{action:'batch',frameId,actions:Array.from({length:21},()=>({action:'wait',ms:1}))}])expect(ScreenAction.safeParse(bad).success,JSON.stringify(bad)).toBe(false);
  const desktopId=randomUUID(),data=makePng(320,240).toString('base64');
  const response=(unchanged:boolean)=>{
   const frame={frameId:randomUUID(),width:320,height:240,desktopId,generation:1,controlEpoch:5};
   return {frame,image:{data,mimeType:'image/png'},receipt:{id:randomUUID(),action:'batch',sourceFrameId:frameId,frameId:frame.frameId,desktopId,generation:1,controlEpoch:5,completedAt:new Date().toISOString(),outcome:'dispatched'},batch:{completed:2,total:2,elapsedMs:300,stopped:null},...unchanged?{unchanged:true}:{}};
  };
  let unchanged=true;
  const server=createComputerMcpServer(async(tool,input)=>{expect(tool).toBe('agent_os_screen');expect(ScreenAction.parse(input).action).toBe('batch');return response(unchanged);});
  const client=new Client({name:'batch-consumer',version:'1.0.0'}),[clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  try{
   await server.connect(serverTransport);await client.connect(clientTransport);
   const args={action:'batch',frameId,actions:[{action:'click',x:5,y:5},{action:'type',text:'hi'}]};
   const same=await client.callTool({name:'agent_os_screen',arguments:args}) as {content:{type:string;text?:string}[]};
   expect(same.content.map(block=>block.type)).toEqual(['text']);expect(same.content[0]!.text).toContain('"unchanged":true');expect(same.content[0]!.text).toContain('"batch"');
   unchanged=false;
   const changed=await client.callTool({name:'agent_os_screen',arguments:args}) as {content:{type:string;text?:string}[]};
   expect(changed.content.map(block=>block.type)).toEqual(['text','image']);expect(changed.content[0]!.text).not.toContain(data);
  }finally{await client.close();await server.close();}
 });
});
