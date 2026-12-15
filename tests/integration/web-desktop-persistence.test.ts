import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {application,webApplications} from '../../apps/web/src/web-desktop-apps.ts';
import {restoreDesktop,serializeDesktop,type DesktopScrollPositions} from '../../apps/web/src/web-desktop-persistence.ts';
import {desktopReducer,emptyDesktop,type WebDesktopState} from '../../apps/web/src/web-desktop-state.ts';

interface TestSnapshot {version:number;windows:{app:string;path:string;rectangle:{x:number;y:number;width:number;height:number};maximized:boolean;minimized:boolean;scroll:{path:string;left:number;top:number}}[];order:string[];activeApp:string|null;showingDesktop:boolean}
const bounds={width:1920,height:1080};
const citationA='00000000-0000-4000-8000-000000000001',citationB='00000000-0000-4000-8000-000000000002';
function desktop():WebDesktopState{
 let state=desktopReducer(emptyDesktop,{type:'open',id:'old-settings',app:'control-panel',path:'/agent-settings/providers',bounds});
 state=desktopReducer(state,{type:'rectangle',id:'old-settings',rectangle:{x:154,y:72,width:990,height:720},bounds});
 state=desktopReducer(state,{type:'open',id:'old-monitor',app:'resource-monitor',path:'/system/metrics',bounds});
 return desktopReducer(state,{type:'rectangle',id:'old-monitor',rectangle:{x:480,y:120,width:920,height:780},bounds});
}
function snapshot():TestSnapshot{return {version:1,windows:[{app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',rectangle:{x:210,y:64,width:880,height:620},maximized:false,minimized:false,scroll:{path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',left:12.5,top:950}}],order:['agent-vault'],activeApp:'agent-vault',showingDesktop:false};}
function savedPath(app:WebDesktopState['windows'][number]['app'],path:string):string|undefined{
 const state=desktopReducer(emptyDesktop,{type:'open',id:'window',app,path,bounds});
 return restoreDesktop(serializeDesktop(state,{}))?.state.windows[0]?.path;
}

beforeEach(()=>{
 let counter=0;
 vi.spyOn(crypto,'randomUUID').mockImplementation(()=>`00000000-0000-4000-8000-${String(++counter).padStart(12,'0')}`);
});
afterEach(()=>vi.restoreAllMocks());

describe('desktop presentation persistence',()=>{
 it('roundtrips Settings and Resource Monitor geometry, z-order, maximization, safe current route and scroll',()=>{
  let state=desktop();
  state=desktopReducer(state,{type:'maximize',id:'old-monitor'});
  state=desktopReducer(state,{type:'location',id:'old-settings',path:'/agent-settings/execution',navigation:'PUSH'});
  const scrolls:DesktopScrollPositions={'old-settings':{path:'/agent-settings/execution',left:0,top:440.5},'old-monitor':{path:'/system/metrics',left:25,top:1080}};
  const restored=restoreDesktop(serializeDesktop(state,scrolls))!;
  expect(restored.state.windows.map(window=>({app:window.app,path:window.path,rectangle:window.rectangle,maximized:window.maximized,minimized:window.minimized}))).toEqual(state.windows.map(window=>({app:window.app,path:window.path,rectangle:window.rectangle,maximized:window.maximized,minimized:window.minimized})));
  expect(restored.state.order).toEqual(restored.state.windows.map(window=>window.id));
  expect(restored.state.activeId).toBe(restored.state.windows[1]!.id);
  expect(restored.state.showingDesktop).toBe(false);
  expect(restored.scrolls[restored.state.windows[0]!.id]).toEqual(scrolls['old-settings']);
  expect(restored.scrolls[restored.state.windows[1]!.id]).toEqual(scrolls['old-monitor']);
  expect(restored.state.historyMode).toBe('replace');
  expect(restored.state.historyVersion).toBe(0);
  for(const window of restored.state.windows){
   expect(window.id).not.toMatch(/^old-/);
   expect(window).toMatchObject({title:application(window.app).title,initialPath:window.path,requestedPath:window.path,requestVersion:0,closed:false,closingToken:null,closeError:null});
  }
  const again=restoreDesktop(serializeDesktop(state,scrolls))!;
  expect(again.state.windows[0]!.id).not.toBe(restored.state.windows[0]!.id);
 });
 it('persists activation order independently of window storage order and accepts later navigation',()=>{
  const activated=desktopReducer(desktop(),{type:'activate',id:'old-settings'});
  const restored=restoreDesktop(serializeDesktop(activated,{}))!.state;
  const settings=restored.windows[0]!,monitor=restored.windows[1]!;
  expect(restored.order).toEqual([monitor.id,settings.id]);
  expect(restored.activeId).toBe(settings.id);
  const navigated=desktopReducer(restored,{type:'location',id:settings.id,path:'/appearance',navigation:'PUSH'});
  expect(navigated.historyMode).toBe('push');
  const next=restoreDesktop(serializeDesktop(navigated,{[settings.id]:{path:'/appearance',left:0,top:300}}))!;
  expect(next.state.windows[0]).toMatchObject({initialPath:'/appearance',path:'/appearance',requestedPath:'/appearance'});
  expect(next.scrolls[next.state.windows[0]!.id]).toEqual({path:'/appearance',left:0,top:300});
 });
 it('retains only a validated remote host tab, not connection or session identity',()=>{
  expect(savedPath('external-agents','/external-agents?tab=remote&connection=00000000-0000-4000-8000-000000000123&session=private&token=private')).toBe('/external-agents?tab=remote');
  expect(savedPath('external-agents','/external-agents?tab=host')).toBe('/external-agents');
  expect(savedPath('external-agents','/external-agents?tab=remote&tab=host')).toBe('/external-agents');
 });
 it('preserves minimized windows and their restore rectangles, then lets activation restore their z-order',()=>{
  let state=desktopReducer(desktop(),{type:'maximize',id:'old-monitor'});
  state=desktopReducer(state,{type:'minimize',id:'old-monitor'});
  const restored=restoreDesktop(serializeDesktop(state,{}))!.state;
  const monitor=restored.windows.find(window=>window.app==='resource-monitor')!;
  expect(monitor).toMatchObject({minimized:true,maximized:true,rectangle:{x:480,y:120,width:920,height:780}});
  expect(restored.activeId).toBe(restored.windows[0]!.id);
  const active=desktopReducer(restored,{type:'activate',id:monitor.id});
  expect(active.activeId).toBe(monitor.id);
  expect(active.order.at(-1)).toBe(monitor.id);
  expect(active.windows.find(window=>window.id===monitor.id)).toMatchObject({minimized:false,maximized:true});
  expect(desktopReducer(active,{type:'maximize',id:monitor.id}).windows.find(window=>window.id===monitor.id)?.rectangle).toEqual(monitor.rectangle);
 });
 it('retains show-desktop independently of visible windows and all-minimized desktops',()=>{
  const shown=desktopReducer(desktop(),{type:'desktop'});
  expect(restoreDesktop(serializeDesktop(shown,{}))!.state).toMatchObject({activeId:null,showingDesktop:true});
  let minimized=desktopReducer(desktop(),{type:'minimize',id:'old-settings'});
  minimized=desktopReducer(minimized,{type:'minimize',id:'old-monitor'});
  const restored=restoreDesktop(serializeDesktop(minimized,{}))!.state;
  expect(restored).toMatchObject({activeId:null,showingDesktop:true});
  expect(restored.windows.every(window=>window.minimized)).toBe(true);
  expect(restoreDesktop(serializeDesktop(emptyDesktop,{}))).toEqual({state:{...emptyDesktop,historyMode:'replace'},scrolls:{}});
 });
 it('does not clamp persisted desktop geometry to a temporary mobile viewport',()=>{
  const state=desktopReducer(desktop(),{type:'bounds',bounds:{width:390,height:736}});
  const restored=restoreDesktop(serializeDesktop(state,{}))!.state;
  expect(restored.windows.map(window=>window.rectangle)).toEqual(state.windows.map(window=>window.rectangle));
  expect(restored.windows[0]!.rectangle.width).toBe(990);
  expect(restored.windows[1]!.rectangle.x).toBe(480);
 });
 it('excludes closed Main windows and pending guarded closes without replaying their tokens',()=>{
  let state=desktopReducer(emptyDesktop,{type:'open',id:'main',app:'external-agents',bounds});
  state=desktopReducer(state,{type:'closing',id:'main',token:'main-close-token'});
  state=desktopReducer(state,{type:'closed',id:'main',token:'main-close-token'});
  state=desktopReducer(state,{type:'open',id:'settings',app:'control-panel',bounds});
  state=desktopReducer(state,{type:'open',id:'monitor',app:'resource-monitor',bounds});
  state=desktopReducer(state,{type:'closing',id:'monitor',token:'pending-authority-token'});
  const raw=serializeDesktop(state,{main:{path:'/workspace',left:0,top:400},monitor:{path:'/system/metrics',left:0,top:20}});
  const restored=restoreDesktop(raw)!;
  expect(restored.state.windows.map(window=>window.app)).toEqual(['control-panel']);
  expect(restored.state.activeId).toBe(restored.state.windows[0]!.id);
  expect(restored.scrolls).toEqual({});
  expect(raw).not.toContain('token');
  const rejected=desktopReducer(state,{type:'close-error',id:'monitor',token:'pending-authority-token',message:'Private close error'});
  expect(restoreDesktop(serializeDesktop(rejected,{}))!.state.windows.map(window=>window.app)).toEqual(['control-panel','resource-monitor']);
 });
 it('writes only allowlisted fields, never dynamic titles, drafts, credentials or live authority',()=>{
  const state=desktop();
  Object.assign(state,{password:'owner-password',draft:'private-draft',microphone:true,grant:'capture-grant'});
  Object.assign(state.windows[0]!,{title:'credential-title',closeError:'private-error',requestedPath:'/sign-in?password=secret-request',initialPath:'/oauth?code=secret-code',requestVersion:90,viewerToken:'viewer-secret',input:'private-input'});
  const raw=serializeDesktop(state,{});
  for(const secret of ['owner-password','private-draft','capture-grant','credential-title','private-error','secret-request','secret-code','viewer-secret','private-input','requestVersion','initialPath','requestedPath','old-settings'])expect(raw).not.toContain(secret);
  const input=snapshot();
  Object.assign(input,{password:'ignored-password',grant:{token:'ignored-grant'}});
  Object.assign(input.windows[0]!,{title:'ignored-title',id:'persisted-id',closingToken:'ignored-close',closed:true,requestedPath:'/oauth',requestVersion:90});
  const restored=restoreDesktop(JSON.stringify(input))!;
  expect(restored.state.windows[0]).toMatchObject({title:application('agent-vault').title,closed:false,closingToken:null,requestVersion:0});
  expect(JSON.stringify(restored)).not.toMatch(/ignored-|persisted-id/);
 });
 it('does not apply a pre-navigation scroll offset to a later route',()=>{
  const state=desktopReducer(desktop(),{type:'location',id:'old-settings',path:'/appearance',navigation:'REPLACE'});
  const restored=restoreDesktop(serializeDesktop(state,{'old-settings':{path:'/agent-settings/providers',left:0,top:500}}))!;
  expect(restored.state.windows[0]!.path).toBe('/appearance');
  expect(restored.scrolls).toEqual({});
 });
 it('retains only scroll belonging to the current safe route and drops invalid or orphan scrolls',()=>{
  const state=desktop();
  const restored=restoreDesktop(serializeDesktop(state,{'old-settings':{path:'/agent-settings/channels',left:0,top:99},'old-monitor':{path:'/system/metrics',left:0,top:Number.POSITIVE_INFINITY},orphan:{path:'/vault',left:0,top:50}}))!;
  expect(restored.scrolls).toEqual({});
 });
});

describe('desktop route boundary',()=>{
 it('preserves only explicit safe app query keys and drops secrets, unknown parameters and fragments',()=>{
  expect(savedPath('external-agents','/workspace?session=private&token=SECRET#fragment')).toBe('/external-agents');
  expect(savedPath('agent-vault','/vault?tab=knowledge&id='+citationA+'&token=SECRET&view=list')).toBe('/vault?tab=knowledge&id='+citationA);
  const weak='weak:'+'a'.repeat(64);
  expect(savedPath('agent-vault','/vault?tab=knowledge&id='+encodeURIComponent(weak)+'&token=SECRET')).toBe('/vault?tab=knowledge&id='+encodeURIComponent(weak));
  expect(savedPath('agents','/agents?create=subscription&harness=claude&password=SECRET')).toBe('/agents');
  expect(savedPath('agents','/agents?create=subscription&harness=codex')).toBe('/agents');
  expect(savedPath('agents','/agents?create=delete&harness=pi&token=SECRET')).toBe('/agents');
  expect(savedPath('control-panel','/agent-settings/subscriptions?provider=claude&agent=synthetic-agent&token=SECRET')).toBe('/agent-settings/subscriptions');
  expect(savedPath('agents','/agents/synthetic-agent?tab=model&session=private-session')).toBe('/agents/synthetic-agent');
  expect(savedPath('external-agents','/?session=private')).toBeUndefined();
  expect(savedPath('external-agents','/openclaw?tab=remote&session=private')).toBe('/external-agents?tab=remote');
 });
 it('migrates a retained workspace window and its matching scroll without carrying session authority',()=>{
  const input=snapshot();input.windows[0]!.app='workspace';input.windows[0]!.path='/workspace?session=agent%3Amain%3Asynthetic-session';input.windows[0]!.scroll.path=input.windows[0]!.path;input.order=['workspace'];input.activeApp='workspace';
  const restored=restoreDesktop(JSON.stringify(input))!,window=restored.state.windows[0]!;
  expect(window).toMatchObject({app:'external-agents',path:'/external-agents',rectangle:input.windows[0]!.rectangle});
  expect(restored.state.activeId).toBe(window.id);
  expect(restored.scrolls[window.id]).toEqual({path:window.path,left:12.5,top:950});
 });
 it.each(['/settings','/appearance','/agent-settings','/agent-settings/providers','/agent-settings/model-connections','/agent-settings/subscriptions','/agent-settings/channels','/agent-settings/execution'])('preserves the registered Settings route %s',path=>{
  expect(savedPath('control-panel',path)).toBe(path);
 });
 it('retains safe agent and task detail routes without authority query strings',()=>{
  expect(savedPath('agents','/agents/synthetic-agent_1')).toBe('/agents/synthetic-agent_1');
  expect(savedPath('tasks','/tasks/synthetic-task_1?token=SECRET')).toBe('/tasks/synthetic-task_1');
 });
 it.each(['https://foreign.invalid/files','//foreign.invalid/files','/\\foreign.invalid/files','/sign-in?password=SECRET','/oauth/callback?code=SECRET','/files\n','/agents/oauth','/agents/sign-in','/agent-settings/oauth','/unregistered','/agents/id/unknown'])('rejects unsafe route %s',path=>{
  const input=snapshot();input.windows[0]!.path=path;
  expect(restoreDesktop(JSON.stringify(input))).toBeNull();
 });
 it('rejects the bare tasks launcher path without a renderable task detail',()=>{
  expect(savedPath('tasks','/tasks')).toBeUndefined();
 });
 it('does not restore routes belonging to a different app or unsafe whitelisted query values',()=>{
  expect(savedPath('agent-vault','/workspace?session=private')).toBeUndefined();
  expect(savedPath('external-agents','/workspace?tab=https%3A%2F%2Fevil.invalid')).toBe('/external-agents');
  expect(savedPath('external-agents','/workspace?tab=remote%0Apassword%3Dsecret')).toBe('/external-agents');
  expect(savedPath('agent-vault','/vault?tab=knowledge&id=../../credentials')).toBe('/vault?tab=knowledge');
  expect(savedPath('agent-vault','/vault?tab=knowledge&id='+citationA+'&id='+citationB)).toBe('/vault?tab=knowledge');
  const input=snapshot();input.windows[0]!.path='/vault?tab=knowledge&id='+citationA+'&password=SECRET';input.windows[0]!.scroll.path=input.windows[0]!.path;
  expect(restoreDesktop(JSON.stringify(input))!.state.windows[0]!.path).toBe('/vault?tab=knowledge&id='+citationA);
 });
});

describe('desktop snapshot validation',()=>{
 it.each(['','{','null','[]','1','"desktop"','{"version":1}',' '.repeat(256*1024+1)])('fails closed for malformed or oversized JSON',raw=>{
  expect(restoreDesktop(raw)).toBeNull();
 });
 const mutations:[string,(value:TestSnapshot)=>void][]=[
  ['unknown version',value=>{value.version=2;}],
  ['unknown app',value=>{value.windows[0]!.app='unknown';}],
  ['duplicate app',value=>{value.windows.push({...value.windows[0]!});value.order.push('agent-vault');}],
  ['too many windows',value=>{value.windows=Array.from({length:webApplications.length+1},()=>({...value.windows[0]!}));}],
  ['missing order',value=>{value.order=[];}],
  ['unknown order app',value=>{value.order=['unknown'];}],
  ['duplicate order',value=>{value.order=['agent-vault','agent-vault'];}],
  ['unknown active app',value=>{value.activeApp='unknown';}],
  ['missing active app',value=>{value.activeApp=null;}],
  ['active minimized app',value=>{value.windows[0]!.minimized=true;}],
  ['active show-desktop',value=>{value.showingDesktop=true;}],
  ['invalid desktop flag',value=>{Object.assign(value,{showingDesktop:1});}],
  ['invalid minimized flag',value=>{Object.assign(value.windows[0]!,{minimized:'false'});}],
  ['invalid maximized flag',value=>{Object.assign(value.windows[0]!,{maximized:1});}],
  ['missing geometry',value=>{Object.assign(value.windows[0]!,{rectangle:null});}],
  ['negative x',value=>{value.windows[0]!.rectangle.x=-1;}],
  ['oversized y',value=>{value.windows[0]!.rectangle.y=32769;}],
  ['zero width',value=>{value.windows[0]!.rectangle.width=0;}],
  ['negative height',value=>{value.windows[0]!.rectangle.height=-1;}],
  ['oversized width',value=>{value.windows[0]!.rectangle.width=32769;}],
  ['nonfinite geometry',value=>{value.windows[0]!.rectangle.x=Number.POSITIVE_INFINITY;}],
  ['numeric string geometry',value=>{Object.assign(value.windows[0]!.rectangle,{x:'2'});}],
  ['negative scroll',value=>{value.windows[0]!.scroll.top=-1;}],
  ['oversized scroll',value=>{value.windows[0]!.scroll.left=10_000_001;}],
  ['nonfinite scroll',value=>{value.windows[0]!.scroll.top=Number.NaN;}],
  ['stale scroll route',value=>{value.windows[0]!.scroll.path='/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000002';}],
  ['foreign scroll route',value=>{value.windows[0]!.scroll.path='https://evil.invalid/files';}],
  ['oversized route',value=>{value.windows[0]!.path='/files?path='+ 'a'.repeat(8192);}],
 ];
 it.each(mutations)('fails closed for %s',(_name,mutate)=>{
  const input=snapshot();mutate(input);
  expect(restoreDesktop(JSON.stringify(input))).toBeNull();
 });
 it('requires active app to match the topmost nonminimized app, not merely an open app',()=>{
  const input=JSON.parse(serializeDesktop(desktop(),{}));
  input.activeApp='control-panel';
  expect(restoreDesktop(JSON.stringify(input))).toBeNull();
 });
 it('accepts exact finite geometry and scroll limits without viewport-dependent clamping',()=>{
  const input=snapshot();input.windows[0]!.rectangle={x:0,y:32768,width:1,height:32768};input.windows[0]!.scroll={path:input.windows[0]!.path,left:0,top:10_000_000};
  const restored=restoreDesktop(JSON.stringify(input))!;
  expect(restored.state.windows[0]!.rectangle).toEqual(input.windows[0]!.rectangle);
  expect(restored.scrolls[restored.state.windows[0]!.id]).toEqual(input.windows[0]!.scroll);
 });
 it('projects invalid runtime geometry and duplicate app entries out of serialization',()=>{
  const state=desktop();
  state.windows.push({...state.windows[0]!,id:'duplicate-settings'});
  state.windows[1]!.rectangle.width=Number.NaN;
  const restored=restoreDesktop(serializeDesktop(state,{}))!;
  expect(restored.state.windows.map(window=>window.app)).toEqual(['control-panel']);
  expect(restored.state.order).toEqual([restored.state.windows[0]!.id]);
 });
});
