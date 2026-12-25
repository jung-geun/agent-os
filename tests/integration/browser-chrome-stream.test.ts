import {afterEach,expect,it} from 'vitest';
import type {BrowserStreamEvent,LiveBrowserEngine} from '@agent-os/contracts/browser';
import {ChromeStream} from '../../apps/control/src/browser-chrome-stream.ts';
import {BrowserStreamHub,type BrowserViewer} from '../../apps/control/src/browser-stream.ts';
import {BrowserLiveConnection,type BrowserLiveSource} from '../../apps/control/src/browser-live.ts';
import {fakeCdp,first,second} from './browser-chrome-cdp-fixture.ts';

const cleanups:(()=>void|Promise<void>)[]=[];
afterEach(async()=>{while(cleanups.length)await cleanups.pop()!();});
const control={mode:'agent',epoch:1} as const;
function receiver(){
 const events:BrowserStreamEvent[]=[],frames:Buffer[]=[];
 let bytes=0;
 const viewer:BrowserViewer={sendEvent:event=>events.push(event),sendFrame:frame=>frames.push(frame),buffered:()=>bytes,close:()=>{}};
 return {viewer,events,frames,block:()=>{bytes=2**22;},unblock:()=>{bytes=0;}};
}
const frameTab=(frame:Buffer)=>JSON.parse(frame.subarray(3,3+frame.readUInt16BE(1)).toString()).tab;
const jpeg=(frame:Buffer)=>frame.subarray(3+frame.readUInt16BE(1)).toString();
function hub(port:()=>number|null,preferred=()=>'' as string){
 const value=new BrowserStreamHub({discover:true,running:async()=>false,control:()=>control,activity:()=>{},spawn:async()=>new ChromeStream({port:async()=>port(),preferred,allowed:url=>!url.startsWith('https://blocked.example'),intervalMs:40})});
 cleanups.push(()=>value.dispose());return value;
}
async function server(){const cdp=await fakeCdp();cleanups.push(cdp.close);return cdp;}

it('waits without attaching or launching, then follows the agent tab and disconnects with the last viewer',async()=>{
 const cdp=await server();let port:number|null=null,target=first;
 const stream=hub(()=>port,()=>target),view=receiver();
 expect(cdp.calls).toEqual([]);
 const leave=await stream.join(view.viewer);
 expect(view.events[0]).toEqual({type:'hello',running:false,control});
 port=cdp.port;
 await expect.poll(()=>view.frames.map(frameTab)).toContain(first);
 await expect.poll(()=>cdp.calls).toContainEqual({tab:first,method:'Page.screencastFrameAck',params:{sessionId:7}});
 expect(view.events).toContainEqual({type:'started'});
 target=second;
 await expect.poll(()=>view.frames.map(frameTab)).toContain(second);
 expect(view.events.findLast(event=>event.type==='tabs')).toMatchObject({active:second,tabs:[{id:first,title:'First'},{id:second,title:'Second'}]});
 await expect.poll(()=>[...cdp.sockets.keys()]).toEqual([second]);
 leave();expect(stream.relaying).toBe(false);
 await expect.poll(()=>cdp.sockets.size).toBe(0);
});

it('drops slow-viewer frames independently, clears old pixels on navigation, and reconnects to the replacement endpoint',async()=>{
 const cdp=await server(),replacement=await server();let port=cdp.port;
 const stream=hub(()=>port),fast=receiver(),slow=receiver();slow.block();
 await stream.join(fast.viewer);await stream.join(slow.viewer);
 await expect.poll(()=>fast.frames.length).toBeGreaterThan(0);
 cdp.frame(first,'older');cdp.frame(first,'newest');
 await expect.poll(()=>jpeg(fast.frames.at(-1)!)).toBe('newest');
 expect(slow.frames).toHaveLength(0);slow.unblock();
 await expect.poll(()=>slow.frames.map(jpeg)).toEqual(['newest']);
 cdp.navigate(first,'https://blocked.example/login');cdp.frame(first,'must not be emitted');
 await expect.poll(()=>fast.events.findLast(event=>event.type==='tabs')).toMatchObject({active:second,tabs:[{id:second}]});
 expect(fast.frames.map(jpeg)).not.toContain('must not be emitted');
 port=replacement.port;
 await expect.poll(()=>replacement.calls.some(call=>call.method==='Page.screencastFrameAck')).toBe(true);
 expect(fast.events).toContainEqual({type:'ended',reason:'stopped'});
 expect(fast.events.filter(event=>event.type==='started')).toHaveLength(2);
});

it('labels each engine and ignores stale frames when a connection changes source',async()=>{
 const builds=(epoch:number)=>{
  const viewers=new Set<BrowserViewer>();let last:BrowserViewer|undefined;
  const source:BrowserLiveSource={joinViewer:async viewer=>{viewers.add(viewer);last=viewer;viewer.sendEvent({type:'hello',running:true,control:{...control,epoch}});return ()=>viewers.delete(viewer);},viewerInput:()=>{}};
  return {source,viewers,lateFrame:()=>last?.sendFrame(Buffer.alloc(8))};
 };
 const chrome=builds(2),sandbox=builds(3),view=receiver();let change:((engine:LiveBrowserEngine)=>void)|undefined;
 const connection=new BrowserLiveConnection(view.viewer,sandbox.source,{...chrome.source,liveEngine:async()=> 'chrome',onLiveEngine:fn=>{change=fn;return ()=>{change=undefined;};}});
 await connection.start();change?.('sandbox');chrome.lateFrame();sandbox.lateFrame();
 expect(view.events).toEqual([{type:'hello',engine:'chrome',running:true,control:{...control,epoch:2}},{type:'ended',reason:'stopped'},{type:'hello',engine:'sandbox',running:true,control:{...control,epoch:3}}]);
 expect(view.frames).toHaveLength(1);
 connection.close();await expect.poll(()=>sandbox.viewers.size).toBe(0);expect(chrome.viewers.size).toBe(0);
});

it('requires the owner epoch and visible tab, and refuses all agent actions until giveback',async()=>{
 const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {RealChromeBrowser}=await import('../../apps/control/src/browser-chrome.ts');
 const cdp=await server(),home=await mkdtemp(join(tmpdir(),'aos-chrome-control-'));
 cleanups.push(()=>rm(home,{recursive:true,force:true}));
 const browser=new RealChromeBrowser({home,blockedOrigins:['https://blocked.example']});cleanups.push(()=>browser.close());
 await mkdir(browser.defaultProfileDir(),{recursive:true});
 await writeFile(join(browser.defaultProfileDir(),'DevToolsActivePort'),String(cdp.port));
 const view=receiver();await browser.joinViewer(view.viewer);
 const hello=view.events[0];if(hello?.type!=='hello')throw new Error('missing hello');
 const epoch=hello.control.epoch;
 await expect.poll(()=>view.frames.length).toBeGreaterThan(0);
 await expect(browser.ownerControl({action:'takeover',expectedEpoch:epoch+1})).rejects.toMatchObject({code:'revision_conflict'});
 const owner=await browser.ownerControl({action:'takeover',expectedEpoch:epoch});
 expect(owner.control).toEqual({mode:'owner',epoch:epoch+1});
 for(const action of ['status','tabs','snapshot','screenshot','read','skills']){
  await expect(browser.agentAction({action})).rejects.toMatchObject({code:'browser_owner_control'});
 }
 const secret='fixture owner text';
 const gesture={type:'input',tab:first,epoch:owner.control.epoch,input:{t:'x',text:secret}};
 browser.viewerInput(view.viewer,{...gesture,epoch});
 browser.viewerInput(view.viewer,{...gesture,tab:second});
 browser.viewerInput(view.viewer,gesture);
 await expect.poll(()=>cdp.calls.filter(call=>call.method==='Input.insertText')).toEqual([{tab:first,method:'Input.insertText',params:{text:secret}}]);
 expect(JSON.stringify(view.events)).not.toContain(secret);
 await expect(browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'navigate',url:'https://blocked.example/private'}})).rejects.toMatchObject({code:'forbidden'});
 await expect(browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'type',text:secret}})).rejects.toMatchObject({code:'browser_command_failed'});
 await browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'activate',tab:second}});
 await expect.poll(()=>view.frames.map(frameTab)).toContain(second);
 const released=await browser.ownerControl({action:'release',expectedEpoch:owner.control.epoch});
 expect(released.control).toEqual({mode:'agent',epoch:epoch+2});
 browser.viewerInput(view.viewer,{...gesture,tab:second});
 expect(view.events.at(-1)).toEqual({type:'rejected',reason:'owner_control_required'});
 expect(cdp.calls.filter(call=>call.method==='Input.insertText')).toHaveLength(1);
});
