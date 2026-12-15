import {afterEach,describe,expect,it,vi} from 'vitest';
import {ShellStateInput,type ShellCommand} from '@agent-os/contracts/shell';
import {applyShellCommand,shellWindows,type ShellCommandHost,type ShellInputFence} from '../../apps/web/src/web-shell-commands.ts';
import {desktopReducer,emptyDesktop,type WebDesktopState} from '../../apps/web/src/web-desktop-state.ts';
import type {WebAppId} from '../../apps/web/src/web-desktop-context.tsx';
import {serializeDesktop,restoreDesktop} from '../../apps/web/src/web-desktop-persistence.ts';
import {api,ApiError,setApiSession} from '../../apps/web/src/api.ts';
const bounds={width:1440,height:900},targetId=crypto.randomUUID(),now=Date.parse('2026-11-02T12:00:00Z');
function fixture(){
 let state:WebDesktopState=emptyDesktop,pins:WebAppId[]=[];
 let input:ShellInputFence={revision:0,lastInputAt:0,busy:false};
 const host:ShellCommandHost={state:()=>state,dispatch:action=>{state=desktopReducer(state,action);},openApp:(app,path)=>{state=desktopReducer(state,{type:'open',app,id:crypto.randomUUID(),bounds,...path?{path}:{}});},closeWindow:async(id,mayCommit)=>{const token=crypto.randomUUID();host.dispatch({type:'closing',id,token});if(!mayCommit())throw Error('owner input');host.dispatch({type:'closed',id,token});},pins:()=>pins,togglePin:app=>{pins=pins.includes(app)?pins.filter(id=>id!==app):[...pins,app];},rectangle:(id,rectangle)=>host.dispatch({type:'rectangle',id,rectangle,bounds})};
 const command=(kind:ShellCommand['kind'],args:ShellCommand['args']={}):ShellCommand=>({id:crypto.randomUUID(),kind,args,targetId,actor:{kind:'main',id:'main'},createdAt:new Date(now-100).toISOString(),expiresAt:new Date(now+5000).toISOString()});
 return {host,command,input:(next:ShellInputFence)=>{input=next;},apply:(value:ShellCommand)=>applyShellCommand(value,host,{targetId,now:()=>now,input:()=>input})};
}
describe('actual shell command applier and desktop reducer',()=>{
 it('opens real app state and navigates through the same singleton app path without disturbing another app',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'external-agents',path:'/external-agents?tab=remote'}));await f.apply(f.command('open-app',{app:'agent-vault'}));
  const files=f.host.state().windows.find(window=>window.app==='agent-vault')!;
  expect(await f.apply(f.command('navigate',{windowId:files.id,path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'}))).toMatchObject({status:'applied'});
  await f.apply(f.command('open-app',{app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000002'}));
  expect(f.host.state().windows).toHaveLength(2);expect(f.host.state().windows.find(window=>window.app==='external-agents')?.path).toBe('/external-agents?tab=remote');expect(f.host.state().windows.find(window=>window.app==='agent-vault')).toMatchObject({id:files.id,path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000002',requestVersion:2});
 });
 it('minimizes, focuses, maximizes idempotently and restores with reducer-backed state',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'agent-vault'}));const id=f.host.state().activeId!;
  await f.apply(f.command('minimize',{windowId:id}));expect(f.host.state().showingDesktop).toBe(true);
  await f.apply(f.command('focus',{windowId:id}));expect(f.host.state().activeId).toBe(id);
  await f.apply(f.command('maximize',{windowId:id}));await f.apply(f.command('maximize',{windowId:id}));expect(f.host.state().windows[0]?.maximized).toBe(true);
  await f.apply(f.command('restore',{windowId:id}));expect(f.host.state().windows[0]).toMatchObject({maximized:false,minimized:false});
  await f.apply(f.command('show-desktop'));expect(f.host.state()).toMatchObject({activeId:null,showingDesktop:true});
 });
 it('bounds move-resize through the real reducer and refuses invalid or maximized geometry',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'agent-vault'}));const id=f.host.state().activeId!;
  expect(await f.apply(f.command('move-resize',{windowId:id,rectangle:{x:9000,y:-40,width:800,height:600}}))).toMatchObject({status:'applied'});
  expect(f.host.state().windows[0]?.rectangle).toEqual({x:632,y:8,width:800,height:600});
  expect(await f.apply(f.command('move-resize',{windowId:id,rectangle:{x:0,y:0,width:-1,height:600}}))).toMatchObject({status:'rejected'});
  await f.apply(f.command('maximize',{windowId:id}));expect(await f.apply(f.command('move-resize',{windowId:id,rectangle:{x:20,y:20,width:800,height:600}}))).toMatchObject({status:'rejected'});
 });
 it('pins/unpins idempotently and refuses non-launcher apps',async()=>{
  const f=fixture();await f.apply(f.command('pin',{app:'agent-vault'}));await f.apply(f.command('pin',{app:'agent-vault'}));expect(f.host.pins()).toEqual(['agent-vault']);await f.apply(f.command('unpin',{app:'agent-vault'}));await f.apply(f.command('unpin',{app:'agent-vault'}));expect(f.host.pins()).toEqual([]);for(const app of ['tasks','macos-vm'])expect(await f.apply(f.command('pin',{app}))).toMatchObject({status:'rejected'});
 });
 it('rejects expired, misdirected, unknown and unsafe commands without changing presentation',async()=>{
  const f=fixture(),open=f.command('open-app',{app:'agent-vault'});
  for(const value of [{...open,targetId:crypto.randomUUID()},{...open,expiresAt:new Date(now).toISOString()},f.command('open-app',{app:'unknown'}),...['https://outside.invalid/files','//outside.invalid/files','/settings','/sign-in','/files#secret','/files\\bad'].map(path=>f.command('open-app',{app:'agent-vault',path}))])expect(await f.apply(value)).toMatchObject({status:'rejected'});
  expect(f.host.state()).toEqual(emptyDesktop);
 });
 it('lets recent owner input and a held pointer win even against newly created commands',async()=>{
  const f=fixture();f.input({revision:1,lastInputAt:now-10,busy:false});expect(await f.apply(f.command('open-app',{app:'agent-vault'}))).toMatchObject({status:'rejected',reason:'소유자 입력이 우선합니다.'});f.input({revision:2,lastInputAt:now-5000,busy:true});expect(await f.apply(f.command('show-desktop'))).toMatchObject({status:'rejected'});expect(f.host.state()).toEqual(emptyDesktop);
 });
 it('waits for the actual close guard and refuses settlement after owner input',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'macos-vm'}));const id=f.host.state().activeId!,guard=Promise.withResolvers<void>();
  f.host.closeWindow=async(windowId,mayCommit)=>{const token=crypto.randomUUID();f.host.dispatch({type:'closing',id:windowId,token});await guard.promise;if(!mayCommit()){f.host.dispatch({type:'close-error',id:windowId,token,message:'owner input'});throw Error('owner input');}f.host.dispatch({type:'closed',id:windowId,token});};
  const result=f.apply(f.command('close',{windowId:id}));expect(f.host.state().windows[0]?.closingToken).not.toBeNull();f.input({revision:1,lastInputAt:now,busy:false});guard.resolve();expect(await result).toMatchObject({status:'rejected'});expect(f.host.state().windows[0]).toMatchObject({closed:false,closingToken:null,closeError:'owner input'});
 });
 it('reports failed close guards as rejected and does not reopen a closing window',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'agent-vault'}));const id=f.host.state().activeId!;f.host.closeWindow=async()=>{throw Error('viewer revoke uncertain');};expect(await f.apply(f.command('close',{windowId:id}))).toMatchObject({status:'rejected',reason:'viewer revoke uncertain'});f.host.dispatch({type:'closing',id,token:'guard'});expect(await f.apply(f.command('open-app',{app:'agent-vault'}))).toMatchObject({status:'rejected'});expect(f.host.state().windows[0]?.closingToken).toBe('guard');
 });
 it('closes through custody-aware host path and publishes whitelisted current window state',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'external-agents'}));await f.apply(f.command('open-app',{app:'agent-vault'}));const id=f.host.state().activeId!;expect(await f.apply(f.command('close',{windowId:id}))).toMatchObject({status:'applied'});const snapshot={clientId:crypto.randomUUID(),focused:true,windows:shellWindows(f.host.state()),pins:[]};expect(ShellStateInput.parse(snapshot).windows).toHaveLength(1);expect(Object.keys(snapshot.windows[0]!)).toEqual(['id','app','path','title','rectangle','minimized','maximized','active','z']);
 });
 it('preserves computer-management presentation across saved desktop restoration',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'macos-vm'}));const restored=restoreDesktop(serializeDesktop(f.host.state(),{}));expect(restored?.state.windows[0]).toMatchObject({app:'macos-vm',path:'/macos-vm'});
 });
 it('fences queued commands by their receipt revision even after the input quiet period',async()=>{
  const f=fixture(),command=f.command('open-app',{app:'agent-vault'});
  const result=await applyShellCommand(command,f.host,{targetId,now:()=>now,input:()=>({revision:2,lastInputAt:now-5000,busy:false}),receivedRevision:1});
  expect(result).toMatchObject({status:'rejected',reason:'소유자 입력이 우선합니다.'});expect(f.host.state()).toEqual(emptyDesktop);
 });
 it('does not compare server command creation time to the owner local clock',async()=>{
  const f=fixture();f.input({revision:1,lastInputAt:now-5000,busy:false});
  expect(await f.apply({...f.command('open-app',{app:'agent-vault'}),createdAt:new Date(now-60000).toISOString()})).toMatchObject({status:'applied'});
 });
 it('acknowledges a committed close honestly when owner input arrives after commitment',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'agent-vault'}));const id=f.host.state().activeId!;
  f.host.closeWindow=async(windowId,mayCommit)=>{expect(mayCommit()).toBe(true);const token=crypto.randomUUID();f.host.dispatch({type:'closing',id:windowId,token});f.host.dispatch({type:'closed',id:windowId,token});f.input({revision:1,lastInputAt:now,busy:false});};
  expect(await f.apply(f.command('close',{windowId:id}))).toMatchObject({status:'applied'});expect(f.host.state().windows).toHaveLength(0);
 });
 it('publishes only whitelisted presentation queries, never arbitrary credential payloads',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001&token=secret&oauth_query=private'}));
  expect(shellWindows(f.host.state())[0]?.path).toBe('/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001');
  const id=f.host.state().activeId!;f.host.dispatch({type:'location',id,path:'/oauth/callback?token=secret',navigation:'PUSH'});
  expect(shellWindows(f.host.state())[0]?.path).toBe('/vault');
 });
 it('rejects a canceled queued command before mutation',async()=>{
  const f=fixture();expect(await applyShellCommand(f.command('open-app',{app:'agent-vault'}),f.host,{targetId,now:()=>now,input:()=>({revision:0,lastInputAt:0,busy:false}),cancelled:()=>true})).toMatchObject({status:'rejected'});expect(f.host.state()).toEqual(emptyDesktop);
 });
 it('does not commit asynchronous close when Main cancels during the close guard await',async()=>{
  const f=fixture();await f.apply(f.command('open-app',{app:'agent-vault'}));const id=f.host.state().activeId!;let cancelled=false;
  f.host.closeWindow=async(windowId,mayCommit)=>{expect(mayCommit()).toBe(true);await Promise.resolve();cancelled=true;if(!mayCommit())throw Error('Main 실행 취소');f.host.dispatch({type:'closing',id:windowId,token:'should-not-commit'});};
  expect(await applyShellCommand(f.command('close',{windowId:id}),f.host,{targetId,now:()=>now,input:()=>({revision:0,lastInputAt:0,busy:false}),cancelled:()=>cancelled})).toMatchObject({status:'rejected'});expect(f.host.state().windows).toHaveLength(1);expect(f.host.state().windows[0]?.closingToken).toBeNull();
 });
});
describe('shell bootstrap CSRF',()=>{
 afterEach(()=>{vi.unstubAllGlobals();setApiSession('reset');});
 it('uses an agent cookie without any owner auth/account request or invented CSRF header',async()=>{
  setApiSession(null);const fetcher=vi.fn<typeof fetch>(async()=>new Response('{}',{status:200}));vi.stubGlobal('fetch',fetcher);await api('/api/shell/state',{clientId:crypto.randomUUID(),focused:false,windows:[]});expect(fetcher).toHaveBeenCalledTimes(1);expect(fetcher.mock.calls[0]?.[0]).toBe('/api/shell/state');expect(fetcher.mock.calls[0]?.[1]).toMatchObject({method:'POST',headers:{'content-type':'application/json'}});expect((fetcher.mock.calls[0]?.[1] as RequestInit).headers).not.toHaveProperty('x-agent-os-csrf');
 });
 it('bootstraps shared-display writes from the shell session after a 401, never the owner account API',async()=>{
  setApiSession(null);const urls:string[]=[];
  const fetcher=vi.fn<typeof fetch>(async input=>{const url=String(input);urls.push(url);if(urls.length===1)return new Response('{}',{status:401});if(url==='/api/shell/session')return new Response(JSON.stringify({principal:{id:'owner:x'},csrfToken:null,agent:{actor:{kind:'main',id:'a'},purpose:'screen'}}),{status:200});return new Response('{}',{status:200});});
  vi.stubGlobal('fetch',fetcher);
  await expect(api('/api/shared-desktop')).rejects.toMatchObject({status:401});
  await api('/api/shared-desktop/operations',{clientId:crypto.randomUUID(),operationId:crypto.randomUUID(),operations:[{op:'show-desktop'}]});
  expect(urls).toEqual(['/api/shared-desktop','/api/shell/session','/api/shared-desktop/operations']);
  expect((fetcher.mock.calls[2]?.[1] as RequestInit).headers).not.toHaveProperty('x-agent-os-csrf');
 });
 it('keeps owner mutations protected by the issued owner token',async()=>{
  setApiSession('owner-token');const fetcher=vi.fn<typeof fetch>(async()=>new Response('{}',{status:200}));vi.stubGlobal('fetch',fetcher);await api('/api/shell/state',{focused:true});expect(fetcher.mock.calls[0]?.[1]).toMatchObject({headers:{'x-agent-os-csrf':'owner-token'}});
 });
 it('rejects queued owner approval as pending with its request ID, never a completed mutation or automatic retry',async()=>{
  setApiSession(null);const approvalId=crypto.randomUUID(),fetcher=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({error:{code:'agent_requires_owner_approval',message:'Owner approval required'},approvalId}),{status:202}));vi.stubGlobal('fetch',fetcher);
  const pending=await api('/api/host/resources',{name:'controlled pending request'}).catch(error=>error);expect(pending).toBeInstanceOf(ApiError);if(!(pending instanceof ApiError))throw new Error('Pending approval resolved as mutation success');expect(pending).toMatchObject({code:'agent_requires_owner_approval',status:202,approvalId});expect(pending.message).toContain('승인 대기');expect(pending.message).toContain('아직 실행되지 않았습니다');expect(pending.message).toContain(approvalId);expect(fetcher).toHaveBeenCalledTimes(1);
 });
 it('preserves actual successful owner mutation responses',async()=>{
  setApiSession('owner-token');const fetcher=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({saved:true,revision:2}),{status:200}));vi.stubGlobal('fetch',fetcher);await expect(api('/api/host/resources',{name:'controlled owner save'})).resolves.toEqual({saved:true,revision:2});expect(fetcher).toHaveBeenCalledTimes(1);expect(fetcher.mock.calls[0]?.[1]).toMatchObject({headers:{'x-agent-os-csrf':'owner-token'}});
 });
});
