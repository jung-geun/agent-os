import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {SharedDesktopDocument,applySharedOperations,defaultSharedDesktopDocument,fitSharedRectangle,redactSharedDesktopForScreen,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {ApiError} from '../../apps/web/src/api.ts';
import {SharedDesktopClient,type SharedDesktopEventSource,type SharedDesktopTransport} from '../../apps/web/src/use-shared-desktop.ts';
import {desktopReducer,emptyDesktop,projectPoint,projectRectangle,screenLayoutOperation,windowFrame,type WebDesktopState} from '../../apps/web/src/web-desktop-state.ts';
import {settleRemoteClose,type RemoteCloseHost} from '../../apps/web/src/shared-desktop-close.ts';

class FakeSource implements SharedDesktopEventSource {
 listeners=new Map<string,((event:MessageEvent<string>)=>void)[]>();onerror:((event:Event)=>void)|null=null;closed=false;
 addEventListener(type:string,listener:(event:MessageEvent<string>)=>void){this.listeners.set(type,[...this.listeners.get(type)??[],listener]);}
 close(){this.closed=true;}
 emit(type:string,data:unknown){for(const listener of this.listeners.get(type)??[])listener({data:JSON.stringify(data)} as MessageEvent<string>);}
}
interface Submitted {clientId:string;operationId:string;operations:SharedDesktopOperation[]}
function transport(){
 const sources:FakeSource[]=[],submitted:Submitted[]=[],presence:unknown[]=[],responses:(()=>Promise<unknown>)[]=[];let loads:(()=>Promise<unknown>)[]=[];
 let server={revision:0,document:defaultSharedDesktopDocument()};
 const api:SharedDesktopTransport={
  load:()=>(loads.shift()??(async()=>server))(),
  submit:async body=>{submitted.push(structuredClone(body));const respond=responses.shift();if(respond)return respond();server={revision:server.revision+1,document:applySharedOperations(server.document,body.operations,server.revision===0)};return server;},
  presence:async body=>{presence.push(body);return {peers:[]};},
  events:()=>{const source=new FakeSource();sources.push(source);return source;},
  online:()=>true,
 };
 return {api,sources,submitted,presence,responses,set server(value:{revision:number;document:SharedDesktopDocument}){server=value;},get server(){return server;},queueLoad(load:()=>Promise<unknown>){loads=[...loads,load];}};
}
const flush=()=>vi.advanceTimersByTimeAsync(0);

describe('shared desktop client',()=>{
 beforeEach(()=>{vi.useFakeTimers();});
 afterEach(()=>{vi.useRealTimers();});

 it('seeds only an absent document, then rebases pending edits over newer snapshots and ignores older ones',async()=>{
  const t=transport(),settled=vi.fn();
  const client=new SharedDesktopClient(randomUUID(),t.api,{seed:()=>({op:'seed-once-if-absent',theme:'slate'}),onSeedSettled:settled});
  client.start();
  t.sources[0]!.emit('snapshot',t.server);await flush();
  expect(t.submitted.map(body=>body.operations[0]!.op)).toEqual(['seed-once-if-absent']);
  expect(settled).toHaveBeenCalledTimes(1);
  expect(client.view()).toMatchObject({status:'connected',revision:1,pending:0});
  expect(client.view().document!.theme).toBe('slate');
  // Hold the next acknowledgement so the edit stays pending.
  const held=Promise.withResolvers<unknown>();t.responses.push(()=>held.promise);
  client.submit([{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'}]);
  expect(client.view().document!.windows.map(window=>window.app)).toEqual(['agent-vault']);
  // Another client's newer edit arrives first: both are shown, nothing is reverted.
  const other=applySharedOperations(t.server.document,[{op:'pin',app:'docker'}],false);
  t.sources[0]!.emit('snapshot',{revision:2,document:other});
  expect(client.view()).toMatchObject({revision:2,pending:1});
  expect(client.view().document!.pins).toContain('docker');
  expect(client.view().document!.windows.map(window=>window.app)).toEqual(['agent-vault']);
  // A delayed older snapshot never rolls the display back.
  t.sources[0]!.emit('snapshot',{revision:1,document:defaultSharedDesktopDocument()});
  expect(client.view().revision).toBe(2);
  const acknowledged=applySharedOperations(other,[{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'}],false);
  held.resolve({revision:3,document:acknowledged});await flush();
  expect(client.view()).toMatchObject({revision:3,pending:0,error:''});
  client.stop();
 });

 it('does not offer the legacy seed once the server has a document',async()=>{
  const t=transport(),seed=vi.fn(()=>({op:'seed-once-if-absent' as const,theme:'mist' as const})),settled=vi.fn();
  t.server={revision:4,document:defaultSharedDesktopDocument()};
  const client=new SharedDesktopClient(randomUUID(),t.api,{seed,onSeedSettled:settled});client.start();
  t.sources[0]!.emit('snapshot',t.server);await flush();
  expect(seed).not.toHaveBeenCalled();expect(settled).toHaveBeenCalledTimes(1);expect(t.submitted).toEqual([]);
  client.stop();
 });

 it('retries retryable failures with the same operation id and drops refused edits back to server state',async()=>{
  const t=transport(),client=new SharedDesktopClient(randomUUID(),t.api);client.start();
  t.server={revision:1,document:defaultSharedDesktopDocument()};t.sources[0]!.emit('snapshot',t.server);await flush();
  t.responses.push(async()=>{throw new ApiError('service_unavailable','paused',503);},async()=>{throw new TypeError('network');});
  client.submit([{op:'theme',theme:'mist'}]);await flush();
  expect(client.view()).toMatchObject({pending:1});expect(client.view().document!.theme).toBe('mist');expect(client.view().error).toMatch(/다시 시도/);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(t.submitted).toHaveLength(3);expect(new Set(t.submitted.map(body=>body.operationId)).size).toBe(1);
  expect(client.view()).toMatchObject({pending:0,error:''});expect(client.view().document!.theme).toBe('mist');
  t.responses.push(async()=>{throw new ApiError('forbidden','owner only',403);});
  client.submit([{op:'theme',theme:'slate'}]);await flush();
  expect(client.view()).toMatchObject({pending:0});expect(client.view().document!.theme).toBe('mist');expect(client.view().error).toMatch(/거부/);
  client.stop();
 });

 it('coalesces queued edits into bounded batches sent one at a time',async()=>{
  const t=transport(),client=new SharedDesktopClient(randomUUID(),t.api);client.start();
  t.sources[0]!.emit('snapshot',t.server);await flush();
  const held=Promise.withResolvers<unknown>();t.responses.push(()=>held.promise);
  client.submit([{op:'show-desktop'}]);
  for(let index=0;index<40;index++)client.submit([{op:'theme',theme:index%2?'mist':'slate'}]);
  expect(t.submitted).toHaveLength(1);
  held.resolve(t.server);await flush();
  expect(t.submitted.map(body=>body.operations.length)).toEqual([1,32,8]);
  client.stop();
 });

 it('reconnects through an authenticated probe, redirects on 401 and throttles cursor presence to 10 Hz',async()=>{
  const t=transport(),unauthorized=vi.fn(),client=new SharedDesktopClient(randomUUID(),t.api,{onUnauthorized:unauthorized});client.start();
  t.sources[0]!.emit('snapshot',t.server);await flush();
  for(let index=0;index<30;index++){client.cursor({x:index,y:index});await vi.advanceTimersByTimeAsync(10);}
  await vi.advanceTimersByTimeAsync(200);
  expect(t.presence.length).toBeGreaterThanOrEqual(3);expect(t.presence.length).toBeLessThanOrEqual(5);
  expect(t.presence.at(-1)).toMatchObject({cursor:{x:29,y:29}});
  t.sources[0]!.onerror?.(new Event('error'));
  expect(client.view().status).toBe('reconnecting');expect(t.sources[0]!.closed).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(t.sources).toHaveLength(2);
  t.sources[1]!.emit('snapshot',{revision:0,document:defaultSharedDesktopDocument()});
  expect(client.view().status).toBe('connected');
  t.queueLoad(async()=>{throw new ApiError('unauthorized','signed out',401);});
  t.sources[1]!.onerror?.(new Event('error'));
  await vi.advanceTimersByTimeAsync(2000);
  expect(unauthorized).toHaveBeenCalledTimes(1);expect(t.sources).toHaveLength(2);
 });
});

describe('shared document reconciliation',()=>{
 const fresh={'agent-vault':'files-window',agents:'agents-window'} as const;
 const document=(operations:SharedDesktopOperation[])=>applySharedOperations(defaultSharedDesktopDocument(),operations,false);
 it('keeps mounted window identities, follows shared navigation once and never reverts unshareable local routes',()=>{
  let state:WebDesktopState=desktopReducer(emptyDesktop,{type:'shared',document:document([{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'},{op:'open',app:'agents'}]),fresh,retain:new Set(),historyMode:'replace'});
  expect(state.windows.map(window=>window.id)).toEqual(['files-window','agents-window']);
  expect(state.activeId).toBe('agents-window');
  // Local navigation already shown by the window does not request another router navigation.
  state=desktopReducer(state,{type:'location',id:'agents-window',path:'/agents/abc',navigation:'PUSH'});
  state=desktopReducer(state,{type:'shared',document:document([{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'},{op:'open',app:'agents',path:'/agents/abc'}]),fresh:{'agent-vault':'unused',agents:'unused'},retain:new Set(),historyMode:'push'});
  expect(state.windows.find(window=>window.app==='agents')).toMatchObject({id:'agents-window',path:'/agents/abc',requestVersion:0});
  // A route the protocol cannot represent stays local and is not reverted by unrelated snapshots.
  state=desktopReducer(state,{type:'location',id:'files-window',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001&draft=1',navigation:'PUSH'});
  const unrelated=document([{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'},{op:'open',app:'agents',path:'/agents/abc'},{op:'patch',app:'agent-vault',rectangle:{x:10,y:10,width:500,height:400}}]);
  state=desktopReducer(state,{type:'shared',document:unrelated,fresh,retain:new Set(),historyMode:'replace'});
  expect(state.windows.find(window=>window.app==='agent-vault')).toMatchObject({id:'files-window',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001&draft=1',requestVersion:0,rectangle:{x:10,y:10,width:500,height:400}});
  // Another client's navigation is followed exactly once.
  const remote=document([{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000002'},{op:'open',app:'agents',path:'/agents/abc'}]);
  state=desktopReducer(state,{type:'shared',document:remote,fresh,retain:new Set(),historyMode:'replace'});
  state=desktopReducer(state,{type:'shared',document:remote,fresh,retain:new Set(),historyMode:'replace'});
  expect(state.windows.find(window=>window.app==='agent-vault')).toMatchObject({id:'files-window',requestedPath:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000002',requestVersion:1});
 });
 it('keeps remotely closed windows mounted while their close guard settles',()=>{
  let state=desktopReducer(emptyDesktop,{type:'shared',document:document([{op:'open',app:'agent-vault'},{op:'open',app:'agents'}]),fresh,retain:new Set(),historyMode:'replace'});
  state=desktopReducer(state,{type:'closing',id:'files-window',token:'guard'});
  const closed=document([{op:'open',app:'agents'}]);
  state=desktopReducer(state,{type:'shared',document:closed,fresh,retain:new Set(),historyMode:'replace'});
  expect(state.windows.map(window=>window.id)).toEqual(['agents-window','files-window']);
  state=desktopReducer(state,{type:'closed',id:'files-window',token:'guard'});
  state=desktopReducer(state,{type:'shared',document:closed,fresh,retain:new Set(),historyMode:'replace'});
  expect(state.windows.map(window=>window.id)).toEqual(['agents-window']);
  // An explicitly retained window (failed guard, being restored) also survives.
  state=desktopReducer(state,{type:'shared',document:document([]),fresh,retain:new Set(['agents-window']),historyMode:'replace'});
  expect(state.windows.map(window=>window.id)).toEqual(['agents-window']);expect(state.showingDesktop).toBe(true);
 });
});

describe('screen-local navigation with redacted shared layouts',()=>{
 const fresh={agents:'agents-screen','agent-vault':'files-screen'},retain=new Set<string>(),bounds={width:1600,height:900};
 it('projects only permitted layout fields and never publishes route or scroll paths',()=>{
  const rectangle={x:200,y:80,width:800,height:600};
  expect(screenLayoutOperation({op:'open',app:'agents',path:'/agents/screen-agent',rectangle})).toEqual({op:'open',app:'agents',rectangle});
  expect(screenLayoutOperation({op:'patch',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',scroll:{path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',left:0,top:300},rectangle,maximized:false})).toEqual({op:'patch',app:'agent-vault',rectangle,maximized:false});
  expect(screenLayoutOperation({op:'patch',app:'agents',path:'/agents/screen-agent'})).toBeNull();
  expect(screenLayoutOperation({op:'patch',app:'agent-vault',scroll:{path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',left:0,top:300}})).toBeNull();
  for(const app of ['external-agents','agent-screen','docker','macos-vm','tasks'] as const)expect(()=>screenLayoutOperation({op:'open',app})).toThrow();
  expect(()=>screenLayoutOperation({op:'theme',theme:'mist'})).toThrow();
 });
 it('keeps an already navigated screen route through optimistic paths, redacted acknowledgements and later geometry edits',()=>{
  const optimistic=applySharedOperations(defaultSharedDesktopDocument(),[{op:'open',app:'agents',path:'/agents/screen-agent'}],false);
  let state=desktopReducer(emptyDesktop,{type:'shared',document:optimistic,fresh,retain,historyMode:'replace',localRoutes:true});
  const acknowledged=redactSharedDesktopForScreen(optimistic);
  expect(acknowledged.windows[0]!.path).toBe('/agents');
  state=desktopReducer(state,{type:'shared',document:acknowledged,fresh,retain,historyMode:'replace',localRoutes:true});
  expect(state.windows[0]).toMatchObject({path:'/agents/screen-agent',requestedPath:'/agents/screen-agent',requestVersion:0,sharedPath:'/agents'});
  state=desktopReducer(state,{type:'location',id:'agents-screen',path:'/agents/second-agent',navigation:'PUSH'});
  const moved=applySharedOperations(acknowledged,[{op:'patch',app:'agents',rectangle:{x:90,y:60,width:900,height:650},maximized:true}],false);
  for(let index=0;index<3;index++)state=desktopReducer(state,{type:'shared',document:moved,fresh,retain,historyMode:'replace',localRoutes:true});
  expect(state.windows[0]).toMatchObject({id:'agents-screen',path:'/agents/second-agent',requestVersion:0,maximized:true,rectangle:{x:90,y:60,width:900,height:650}});
 });
 it('preserves explicit local opens while layout operations retain the owner route and server redaction',()=>{
  const owner=applySharedOperations(defaultSharedDesktopDocument(),[{op:'open',app:'agents',path:'/agents/owner-agent'},{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000002'}],false);
  let state=desktopReducer(emptyDesktop,{type:'shared',document:redactSharedDesktopForScreen(owner),fresh,retain,historyMode:'replace',localRoutes:true});
  state=desktopReducer(state,{type:'open',app:'agents',id:'unused',path:'/agents/screen-agent',bounds});
  const operation=screenLayoutOperation({op:'open',app:'agents',path:'/agents/screen-agent'})!;
  const server=applySharedOperations(owner,[operation],false),redacted=redactSharedDesktopForScreen(server);
  expect(server.windows.find(window=>window.app==='agents')!.path).toBe('/agents/owner-agent');
  expect(redacted.windows.map(window=>window.path)).toEqual(['/agents','/vault']);
  state=desktopReducer(state,{type:'shared',document:redacted,fresh,retain,historyMode:'replace',localRoutes:true});
  expect(state.windows.find(window=>window.app==='agents')).toMatchObject({id:'agents-screen',path:'/agents/screen-agent',requestedPath:'/agents/screen-agent',requestVersion:1});
  // New screen-local windows likewise retain their explicit route on the first acknowledgement.
  let freshState=desktopReducer(emptyDesktop,{type:'open',app:'agent-vault',id:'new-files',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',bounds});
  freshState=desktopReducer(freshState,{type:'shared',document:redacted,fresh,retain,historyMode:'replace',localRoutes:true});
  expect(freshState.windows.find(window=>window.app==='agent-vault')).toMatchObject({id:'new-files',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',requestVersion:0});
  // Route locality does not opt out of authoritative remote close.
  state=desktopReducer(state,{type:'shared',document:defaultSharedDesktopDocument(),fresh,retain,historyMode:'replace',localRoutes:true});
  expect(state.windows).toEqual([]);
 });
});

describe('remote close settlement',()=>{
 const fresh={'agent-vault':'files-window',agents:'agents-window'} as const;
 const document=(operations:SharedDesktopOperation[])=>applySharedOperations(defaultSharedDesktopDocument(),operations,false);
 function host(guard:()=>Promise<void>){
  const open=document([{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',rectangle:{x:100,y:80,width:900,height:600}},{op:'patch',app:'agent-vault',maximized:true},{op:'open',app:'agents'}]);
  const closed=document([{op:'open',app:'agents'}]);
  const retain=new Set<string>();
  let state:WebDesktopState=desktopReducer(emptyDesktop,{type:'shared',document:open,fresh,retain,historyMode:'replace'});
  const reconcile=()=>{state=desktopReducer(state,{type:'shared',document:closed,fresh,retain:new Set(retain),historyMode:'replace'});};
  const restored:SharedDesktopOperation[][]=[],notices:string[]=[];
  const api:RemoteCloseHost={dispatch:action=>{state=desktopReducer(state,action);},guards:id=>id==='files-window'?[guard]:[],release:id=>{retain.delete(id);reconcile();},restore:operations=>{restored.push(operations);},notice:message=>{notices.push(message);}};
  const model=state.windows.find(window=>window.app==='agent-vault')!;
  // The remote snapshot without Files arrives: the window is retained while its guard runs.
  retain.add(model.id);
  return {api,model,restored,notices,state:()=>state,receiveClose:reconcile};
 }
 it('keeps the window mounted in its closing state until the physical guard settles, then unmounts it',async()=>{
  const upload=Promise.withResolvers<void>(),h=host(()=>upload.promise);
  const settling=settleRemoteClose(h.model,h.api,'guard-token');h.receiveClose();
  expect(h.state().windows.find(window=>window.id==='files-window')).toMatchObject({closingToken:'guard-token',closeError:null});
  upload.resolve();
  await expect(settling).resolves.toBe('closed');
  expect(h.state().windows.map(window=>window.id)).toEqual(['agents-window']);
  expect(h.restored).toEqual([]);expect(h.notices).toEqual([]);
 });
 it('retains the window with an explicit notice and restores its shared open state when the guard fails',async()=>{
  const h=host(async()=>{throw new Error('업로드 중단을 확인하지 못했습니다.');});
  const settling=settleRemoteClose(h.model,h.api,'guard-token');h.receiveClose();
  await expect(settling).resolves.toBe('retained');
  expect(h.state().windows.find(window=>window.id==='files-window')).toMatchObject({closingToken:null,closeError:expect.stringContaining('업로드 중단을 확인하지 못했습니다.')});
  expect(h.notices).toHaveLength(1);
  expect(h.restored).toEqual([[{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',rectangle:{x:100,y:80,width:900,height:600}},{op:'patch',app:'agent-vault',rectangle:{x:100,y:80,width:900,height:600},maximized:true,minimized:false}]]);
  // Still retained (not yet back in the document): another snapshot does not unmount it.
  h.receiveClose();expect(h.state().windows.some(window=>window.id==='files-window')).toBe(true);
 });
});

describe('whole-page shared workspace at real pixels',()=>{
 const inside=(rectangle:{x:number;y:number;width:number;height:number},bounds:{width:number;height:number})=>{
  expect(rectangle.x).toBeGreaterThanOrEqual(0);expect(rectangle.y).toBeGreaterThanOrEqual(0);
  expect(rectangle.x+rectangle.width).toBeLessThanOrEqual(bounds.width);expect(rectangle.y+rectangle.height).toBeLessThanOrEqual(bounds.height);
 };
 it('keeps every stored 1600×900-era document valid and accepts geometry beyond the retired canvas',()=>{
  const legacy={...defaultSharedDesktopDocument(),canvas:{width:1600,height:900},windows:[{app:'docker',path:'/docker',rectangle:{x:300,y:80,width:1080,height:720},maximized:false,minimized:false}],order:['docker'],activeApp:'docker',showingDesktop:false};
  const stored=SharedDesktopDocument.parse(legacy);expect(stored).toEqual(legacy);
  const wide=applySharedOperations(stored,[{op:'patch',app:'docker',rectangle:{x:2400,y:1200,width:1200,height:700}}],false);
  expect(SharedDesktopDocument.parse(wide).windows[0]!.rectangle).toEqual({x:2400,y:1200,width:1200,height:700});
  expect(wide.canvas).toEqual({width:1600,height:900});
 });
 it('never leaves a window off-screen or larger than a small workspace, without changing the shared document',()=>{
  const document=applySharedOperations(defaultSharedDesktopDocument(),[{op:'open',app:'docker',rectangle:{x:2400,y:1300,width:1500,height:900}}],false),before=structuredClone(document);
  for(const bounds of [{width:390,height:450},{width:320,height:260},{width:1280,height:700},{width:1440,height:800}]){
   const projected=projectRectangle(document.windows[0]!.rectangle,bounds);
   inside(projected,bounds);
   if(bounds.width>=356&&bounds.height>=276){expect(projected.width).toBeGreaterThanOrEqual(340);expect(projected.height).toBeGreaterThanOrEqual(260);}
  }
  expect(document).toEqual(before);
 });
 it('uses a large workspace 1:1 instead of scaling or clamping to the retired canvas',()=>{
  const rectangle={x:2400,y:1200,width:1200,height:700},bounds={width:3840,height:2000};
  expect(projectRectangle(rectangle,bounds)).toEqual(rectangle);
  expect(fitSharedRectangle(rectangle)).toEqual(rectangle);
  // A local move on this workspace publishes exactly what the owner sees.
  const moved=projectRectangle({...rectangle,x:rectangle.x+700,y:rectangle.y+400},bounds);
  expect(fitSharedRectangle(moved)).toEqual(moved);inside(moved,bounds);
 });
 it('fills the measured workspace when maximized and projects the restore rectangle otherwise',()=>{
  const rectangle={x:100,y:60,width:900,height:600};
  for(const bounds of [{width:390,height:450},{width:2560,height:1300}]){
   expect(windowFrame({rectangle,maximized:true},bounds)).toEqual({x:0,y:0,width:bounds.width,height:bounds.height});
   expect(windowFrame({rectangle,maximized:false},bounds)).toEqual(projectRectangle(rectangle,bounds));
  }
 });
 it('draws peer cursors at the same workspace pixel, clamped inside a smaller workspace',()=>{
  expect(projectPoint({x:640,y:300},{width:1280,height:700})).toEqual({x:640,y:300});
  expect(projectPoint({x:2400,y:1300},{width:1280,height:700})).toEqual({x:1280,y:700});
  expect(projectPoint({x:5,y:5},{width:0,height:0})).toEqual({x:0,y:0});
 });
});
