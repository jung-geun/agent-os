import {describe,expect,it} from 'vitest';
import {desktopReducer,emptyDesktop,projectRectangle} from '../../apps/web/src/web-desktop-state.ts';
import {resizedRectangle} from '../../apps/web/src/web-desktop-geometry.ts';
import {application,applicationForPath} from '../../apps/web/src/web-desktop-apps.ts';
const bounds={width:1440,height:900};
describe('web desktop window transitions',()=>{
 it('does not hide a reopened host window when its older close acknowledgement arrives',()=>{
  const mainPath='/external-agents?tab=remote';
  let state=desktopReducer(emptyDesktop,{type:'open',id:'main-window',app:'external-agents',path:mainPath,bounds});
  state=desktopReducer(state,{type:'open',id:'file-window',app:'agent-vault',path:'/vault',bounds});
  state=desktopReducer(state,{type:'closing',id:'main-window',token:'old-close'});
  state=desktopReducer(state,{type:'open',id:'unused-new-id',app:'external-agents',bounds});
  state=desktopReducer(state,{type:'closed',id:'main-window',token:'old-close'});
  expect(state.windows.find(window=>window.app==='external-agents')).toMatchObject({id:'main-window',path:mainPath,closed:false,closingToken:null});
  expect(state.windows.find(window=>window.app==='agent-vault')?.path).toBe('/vault');
  expect(state.activeId).toBe('main-window');
 });
 it('keeps each app route and the host tab while minimizing and restoring another app',()=>{
  let state=desktopReducer(emptyDesktop,{type:'open',id:'main',app:'external-agents',path:'/external-agents?tab=remote',bounds});
  state=desktopReducer(state,{type:'open',id:'agent-vault',app:'agent-vault',path:'/vault',bounds});
  state=desktopReducer(state,{type:'location',id:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',navigation:'PUSH'});
  state=desktopReducer(state,{type:'minimize',id:'agent-vault'});
  expect(state.activeId).toBe('main');
  state=desktopReducer(state,{type:'minimize',id:'main'});
  expect(state.showingDesktop).toBe(true);
  state=desktopReducer(state,{type:'activate',id:'agent-vault'});
  expect(state.windows.find(window=>window.id==='agent-vault')).toMatchObject({path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',minimized:false});
  expect(state.windows.find(window=>window.id==='main')?.path).toBe('/external-agents?tab=remote');
 });
 it('keeps one canonical host app and a separate macOS VM app',()=>{
  expect(application('macos-vm')).toMatchObject({id:'macos-vm',path:'/macos-vm',icon:'macos-vm'});
  expect(application('external-agents')).toMatchObject({id:'external-agents',title:'에이전트',path:'/external-agents'});
  for(const path of ['/openclaw','/workspace','/external-agents'])expect(applicationForPath(path)).toBe('external-agents');
  expect(applicationForPath('/')).toBeNull();
  expect(applicationForPath('/linux-computer')).toBeNull();
  expect(applicationForPath('/files')).toBe('file-explorer');expect(applicationForPath('/disk')).toBe('disk-explorer');
  expect(applicationForPath('/agent-settings/openclaw')).toBe('control-panel');
 });
 it('unmounts a closed host window instead of leaving a hidden native UI connected',()=>{
  let state=desktopReducer(emptyDesktop,{type:'open',id:'main',app:'external-agents',bounds});
  state=desktopReducer(state,{type:'closing',id:'main',token:'close'});
  state=desktopReducer(state,{type:'closed',id:'main',token:'close'});
  expect(state.windows).toEqual([]);expect(state.activeId).toBeNull();expect(state.showingDesktop).toBe(true);
  state=desktopReducer(state,{type:'open',id:'reopened',app:'external-agents',bounds});
  expect(state.windows[0]).toMatchObject({id:'reopened',app:'external-agents',path:'/external-agents'});
 });
 it('keeps titlebars inside resized viewports and preserves the restore rectangle across maximization',()=>{
  const rectangle=projectRectangle({x:1300,y:800,width:1000,height:700},{width:800,height:600});
  expect(rectangle.x).toBeGreaterThanOrEqual(0);expect(rectangle.y).toBeGreaterThanOrEqual(0);
  expect(rectangle.x+rectangle.width).toBeLessThanOrEqual(800);expect(rectangle.y+rectangle.height).toBeLessThanOrEqual(600);
  let state=desktopReducer(emptyDesktop,{type:'open',id:'agent-vault',app:'agent-vault',bounds});
  state=desktopReducer(state,{type:'rectangle',id:'agent-vault',rectangle,bounds});
  state=desktopReducer(state,{type:'maximize',id:'agent-vault'});
  state=desktopReducer(state,{type:'maximize',id:'agent-vault'});
  expect(state.windows[0]?.rectangle).toEqual(rectangle);
 });
 it('restores the same desktop placement after a temporary mobile fullscreen viewport',()=>{
  let state=desktopReducer(emptyDesktop,{type:'open',id:'agent-vault',app:'agent-vault',bounds});
  state=desktopReducer(state,{type:'rectangle',id:'agent-vault',rectangle:{x:210,y:64,width:880,height:620},bounds});
  const before=state.windows[0]!.rectangle;
  state=desktopReducer(state,{type:'bounds',bounds:{width:390,height:736}});
  state=desktopReducer(state,{type:'bounds',bounds});
  expect(state.windows[0]!.rectangle).toEqual(before);
 });
 it('opens a usable desktop-size window after an app was first launched on mobile',()=>{
  let state=desktopReducer(emptyDesktop,{type:'open',id:'agent-vault',app:'agent-vault',bounds:{width:390,height:736}});
  state=desktopReducer(state,{type:'bounds',bounds});
  expect(state.windows[0]!.rectangle.width).toBeGreaterThan(390);
  expect(state.windows[0]!.rectangle.x+state.windows[0]!.rectangle.width).toBeLessThanOrEqual(bounds.width);
 });
 it('keeps the opposite edges fixed while dragging north-west and south-east resize handles to their limits',()=>{
  const rectangle={x:200,y:100,width:600,height:400};
  expect(resizedRectangle(rectangle,'nw',1000,1000,bounds)).toEqual({x:460,y:240,width:340,height:260});
  expect(resizedRectangle(rectangle,'nw',-1000,-1000,bounds)).toEqual({x:8,y:8,width:792,height:492});
  expect(resizedRectangle(rectangle,'se',1000,1000,bounds)).toEqual({x:200,y:100,width:1232,height:792});
  expect(resizedRectangle(rectangle,'e',-1000,500,bounds)).toEqual({x:200,y:100,width:340,height:400});
 });
});
