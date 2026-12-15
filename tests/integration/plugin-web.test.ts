import {describe,expect,it} from 'vitest';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {PluginListResponse} from '../../packages/contracts/src/plugin.ts';
import {pluginAppAvailability,pluginAppForPath,pluginDesktopApps,pluginIconFor,PluginErrorBoundary} from '../../apps/web/src/plugin-apps.tsx';
import {appNameOf,buildLoaders,entryIdOfPath,loadPluginWebEntry} from '../../apps/web/src/plugin-registry.ts';
import {pluginKindLabel,pluginToggleAction} from '../../apps/web/src/plugins-panel.tsx';

const list=(items:unknown[]):PluginListResponse=>PluginListResponse.parse({items,devMode:{active:false,reasons:[]}});
const base={version:'1.0.0',source:'first-party',controlPanel:[],settingsKeys:[],capabilities:[]};
const notes={...base,id:'notes',name:'노트',enabled:true,state:'active',apps:[{id:'plugin.notes',title:'노트',path:'/notes',aliases:['/memo']},{id:'plugin.notes.board',title:'보드',path:'/notes/board',launcher:false}]};
const off={...base,id:'off-one',name:'꺼진',enabled:false,state:'inactive',apps:[{id:'plugin.off-one',title:'꺼진 앱',path:'/off'}]};
const failed={...base,id:'bad',name:'망가진',enabled:true,state:'failed',error:'activate 실패',apps:[{id:'plugin.bad',title:'망가진 앱',path:'/bad'}]};
const response=list([notes,off,failed]);

describe('plugin web shell',()=>{
 it('turns active plugin apps into desktop app definitions',()=>{
  const apps=pluginDesktopApps(response);
  expect(apps.map(a=>a.id)).toEqual(['plugin.notes','plugin.notes.board']);
  expect(apps[0]).toMatchObject({title:'노트',path:'/notes',group:'플러그인',width:900,height:640,launcher:true,pluginId:'notes',aliases:['/memo']});
  expect(apps[1]!.launcher).toBe(false);
  expect(pluginDesktopApps(undefined)).toEqual([]);
  expect(pluginAppForPath(apps,'/memo?x=1')?.id).toBe('plugin.notes');
  expect(pluginAppForPath(apps,'/notes/board')?.id).toBe('plugin.notes.board');
  expect(pluginAppForPath(apps,'/other')).toBeNull();
 });
 it('keeps the built-in look of migrated apps (docker, agent-vault): icon, path, window size',()=>{
  const docker={...base,id:'docker',name:'Docker',enabled:true,state:'active',apps:[{id:'docker',title:'Docker',path:'/docker',width:500,height:300}]};
  const vault={...base,id:'agent-vault',name:'Agent Vault',enabled:true,state:'active',apps:[{id:'agent-vault',title:'Agent Vault',path:'/vault',aliases:['/knowledge','/memory']}]};
  const [d,v]=pluginDesktopApps(list([docker,vault]));
  expect(d).toMatchObject({icon:'docker',path:'/docker',width:1080,height:720,tone:'blue',group:'시스템'});
  expect(v).toMatchObject({icon:'agent-vault',path:'/vault',width:1040,height:760,tone:'violet',group:'자료',aliases:['/knowledge','/memory']});
  expect(pluginIconFor('plugin.notes')).toBe('wrench');
  expect(pluginDesktopApps(response)[0]!.icon).toBe('wrench');
 });
 it('explains off, failed and unknown plugins',()=>{
  expect(pluginAppAvailability(undefined,'plugin.notes').kind).toBe('loading');
  expect(pluginAppAvailability(response,'plugin.notes').kind).toBe('ready');
  expect(pluginAppAvailability(response,'plugin.off-one')).toMatchObject({kind:'off',name:'꺼진'});
  expect(pluginAppAvailability(response,'plugin.bad')).toMatchObject({kind:'failed',error:'activate 실패'});
  expect(pluginAppAvailability(response,'plugin.gone').kind).toBe('missing');
 });
 it('finds entries by file name and rejects bad entry shapes',async()=>{
  expect(entryIdOfPath('./plugins/notes/index.tsx')).toBe('notes');
  expect(entryIdOfPath('./plugins/notes/sub/index.tsx')).toBeNull();
  expect(appNameOf('notes','plugin.notes')).toBe('default');
  expect(appNameOf('notes','plugin.notes.board')).toBe('board');
  const Dummy=()=>null;
  const table=buildLoaders({'./plugins/ok/index.tsx':async()=>({apps:{default:Dummy}}),'./plugins/bad/index.tsx':async()=>({}),'./plugins/boom/index.tsx':async()=>{throw new Error('chunk');}});
  expect((await loadPluginWebEntry('ok',table))?.apps.default).toBe(Dummy);
  expect(await loadPluginWebEntry('none',table)).toBeNull();
  await expect(loadPluginWebEntry('bad',table)).rejects.toThrow('apps');
  await expect(loadPluginWebEntry('boom',table)).rejects.toThrow('chunk');
 });
 it('isolates plugin render errors in the error boundary',()=>{
  const state=PluginErrorBoundary.getDerivedStateFromError(new Error('터짐'));
  expect(state.error?.message).toBe('터짐');
  expect(PluginErrorBoundary.getDerivedStateFromError('문자열').error?.message).toBe('문자열');
  const boundary=new PluginErrorBoundary({name:'노트',children:null});
  boundary.state=state;
  const html=renderToStaticMarkup(boundary.render() as never);
  expect(html).toContain('노트 앱에서 오류가 났습니다');
  expect(html).toContain('터짐');
  const ok=renderToStaticMarkup(createElement(PluginErrorBoundary,{name:'노트'},createElement('b',null,'정상')));
  expect(ok).toBe('<b>정상</b>');
 });
 it('labels plugins in the control panel',()=>{
  expect(pluginKindLabel({source:'first-party',dev:false})).toBe('1st-party');
  expect(pluginKindLabel({source:'first-party',dev:true})).toBe('dev');
  expect(pluginToggleAction({enabled:true})).toBe('disable');
  expect(pluginToggleAction({enabled:false})).toBe('enable');
 });
});
