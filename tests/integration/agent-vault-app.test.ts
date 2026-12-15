import {describe,expect,it} from 'vitest';
import {SharedDesktopApp,SharedDesktopDocument,applySharedOperations,defaultSharedDesktopDocument,normalizeSharedPresentation,safeSharedPath,sharedDocumentFromSeed} from '@agent-os/contracts/shared-desktop';
import {application,applicationForPath,webApplications} from '../../apps/web/src/web-desktop-apps.ts';
import {restoreDesktop} from '../../apps/web/src/web-desktop-persistence.ts';
import {notificationFromEvent} from '../../apps/web/src/notification-center.ts';
import {shownVaultTab,vaultTab} from '../../apps/web/src/agent-vault.tsx';

/*
 * Agent Vault merged the 지식 (/knowledge) and 메모리 (/memory) windows into one app, and the 승인 요청 window was retired
 * (approvals are decided in the notification center). Old routes, saved windows, Dock pins and notification targets must
 * land on the vault tab that matches, never on a dead app.
 */
const citation='00000000-0000-4000-8000-000000000001';
const rectangle={x:120,y:60,width:900,height:640};

describe('Agent Vault app',()=>{
 it('is one launcher app in 자료 and the old knowledge/memory routes resolve to it',()=>{
  expect(application('agent-vault')).toMatchObject({title:'Agent Vault',path:'/vault',group:'자료',launcher:true});
  expect(application('agent-vault').summary).toMatch(/기억과 지식/);
  for(const path of ['/vault','/vault?tab=knowledge','/knowledge','/knowledge?id='+citation,'/memory'])expect(applicationForPath(path),path).toBe('agent-vault');
  const ids=webApplications.map(app=>app.id) as string[];
  for(const retired of ['knowledge','memory','approvals'])expect(ids,retired).not.toContain(retired);
  expect(webApplications.filter(app=>app.launcher&&app.group==='자료').map(app=>app.id)).toContain('agent-vault');
  expect(SharedDesktopApp.options).toEqual(expect.arrayContaining(webApplications.map(app=>app.id)));
  expect(SharedDesktopApp.options).toHaveLength(webApplications.length);
 });

 it('drops the approvals app and its route from the launcher and the desktop',()=>{
  expect(webApplications.some(app=>(app.id as string)==='approvals'||app.title==='승인 요청'||app.path==='/approvals')).toBe(false);
  expect(applicationForPath('/approvals')).toBeNull();
  expect(SharedDesktopApp.safeParse('approvals').success).toBe(false);
 });

 it('canonicalizes the legacy routes onto the matching vault tab and keeps only a valid cited record',()=>{
  expect(safeSharedPath('/knowledge','agent-vault')).toBe('/vault?tab=knowledge');
  expect(safeSharedPath('/knowledge?id='+citation+'&token=SECRET','agent-vault')).toBe('/vault?tab=knowledge&id='+citation);
  expect(safeSharedPath('/memory','agent-vault')).toBe('/vault?tab=memory');
  expect(safeSharedPath('/memory?id='+citation,'agent-vault')).toBe('/vault?tab=memory');
  expect(safeSharedPath('/vault','agent-vault')).toBe('/vault');
  expect(safeSharedPath('/vault?tab=bogus&token=SECRET','agent-vault')).toBe('/vault');
  expect(safeSharedPath('/vault?id='+citation,'agent-vault')).toBe('/vault?tab=knowledge&id='+citation);
  expect(safeSharedPath('/vault?tab=knowledge&id=../../etc','agent-vault')).toBe('/vault?tab=knowledge');
  expect(safeSharedPath('/approvals','agent-vault')).toBeNull();
  // The vault browser opens on its notes; the retired 메모리/지식 routes keep their own tab values and open 이전 저장소.
  expect([vaultTab(null),vaultTab('knowledge'),vaultTab('memory'),vaultTab('nope'),vaultTab('journal'),vaultTab('status')]).toEqual(['notes','knowledge','memory','notes','journal','status']);
  expect([shownVaultTab('memory'),shownVaultTab('knowledge'),shownVaultTab('legacy'),shownVaultTab('search')]).toEqual(['legacy','legacy','legacy','search']);
  for(const tab of ['notes','journal','search','links','status','legacy'])expect(safeSharedPath('/vault?tab='+tab,'agent-vault')).toBe('/vault?tab='+tab);
  // An explicit open with a legacy route stores the canonical vault route.
  const opened=applySharedOperations(defaultSharedDesktopDocument(),[{op:'open',app:'agent-vault',path:'/knowledge?id='+citation}],false);
  expect(opened.windows[0]).toMatchObject({app:'agent-vault',path:'/vault?tab=knowledge&id='+citation});
 });

 it('migrates stored shared documents: knowledge/memory windows and pins become one vault window, approvals disappear',()=>{
  const stored={version:1,canvas:{width:1600,height:900},theme:'harbor',showingDesktop:false,activeApp:'approvals',
   windows:[
    {app:'memory',path:'/memory',rectangle,maximized:false,minimized:false},
    {app:'knowledge',path:'/knowledge?id='+citation,rectangle,maximized:false,minimized:false,scroll:{path:'/knowledge?id='+citation,left:0,top:40}},
    {app:'approvals',path:'/approvals',rectangle,maximized:false,minimized:false},
    {app:'library',path:'/library',rectangle,maximized:false,minimized:false},
   ],
   order:['memory','knowledge','library','approvals'],pins:['knowledge','approvals','memory','library']};
  const document=SharedDesktopDocument.parse(normalizeSharedPresentation(stored));
  expect(document.windows.map(window=>[window.app,window.path])).toEqual([['agent-vault','/vault?tab=memory'],['library','/library']]);
  expect(document.order).toEqual(['agent-vault','library']);
  expect(document.activeApp).toBe('library');
  expect(document.pins).toEqual(['agent-vault','library']);
  // A legacy per-browser layout seeds the same way.
  const seeded=sharedDocumentFromSeed({snapshot:JSON.stringify({version:1,windows:[{app:'knowledge',path:'/knowledge?id='+citation,rectangle,maximized:false,minimized:false,scroll:{path:'/knowledge?id='+citation,left:0,top:40}}],order:['knowledge'],activeApp:'knowledge',showingDesktop:false}),pins:['approvals','memory']})!;
  expect(seeded.windows).toEqual([{app:'agent-vault',path:'/vault?tab=knowledge&id='+citation,rectangle,maximized:false,minimized:false,scroll:{path:'/vault?tab=knowledge&id='+citation,left:0,top:40}}]);
  expect(seeded.pins).toEqual(['agent-vault']);
  // And the web client restores an old local snapshot onto the vault.
  const restored=restoreDesktop(JSON.stringify({version:1,windows:[{app:'memory',path:'/memory',rectangle,maximized:false,minimized:false}],order:['memory'],activeApp:'memory',showingDesktop:false}))!;
  expect(restored.state.windows[0]).toMatchObject({app:'agent-vault',path:'/vault?tab=memory',title:'Agent Vault'});
 });

 it('points host operation failure notifications at the host tools settings instead of the retired approvals app',()=>{
  const notification=notificationFromEvent({seq:'1',type:'host.result',runId:null,at:new Date(0).toISOString(),payload:{operation_id:'00000000-0000-4000-8000-000000000009',state:'failed'}});
  expect(notification?.target).toEqual({app:'control-panel',path:'/agent-settings/host-tools'});
  expect(applicationForPath(notification!.target!.path!)).toBe('control-panel');
 });
});
