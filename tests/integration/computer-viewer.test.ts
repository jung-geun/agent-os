import {describe,it,expect} from 'vitest';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {AgentScreenMonitor,agentosScreenPresenceKey} from '../../apps/web/src/agent-screen-monitor.tsx';
import {GuestComputerViewer} from '../../apps/web/src/guest-computer-viewer.tsx';
import {BaseSetupPanel} from '../../apps/web/src/computer-base-setup.tsx';
import type {ScreenMonitor} from '@agent-os/contracts/shell-screen';
import type {VzBaseStatus,VzSandboxList,VzSandboxStatus} from '@agent-os/contracts';

const computer:VzSandboxStatus={id:'f882cd78-d602-45c3-9ce3-eeb8bed143bf',name:'실제 상태 fixture',baseImage:'19ac3eae-2449-486c-8240-24173e0ee5ec',state:'stopped',platform:'macos',runtimeKind:'vz',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:40*1024**3,ipAddress:null,sshPort:null,startedAt:null,error:null};
const absent:VzBaseStatus={state:'absent',image:null,setup:null,setupSupported:true,blocker:null};
const ready:VzBaseStatus={state:'ready',image:{id:computer.baseImage,name:'macOS 26B123',platform:'macos',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:40*1024**3,createdAt:new Date().toISOString()},setup:null,setupSupported:true,blocker:null};
const listing=(base:VzBaseStatus,items:VzSandboxStatus[]=[]):VzSandboxList=>({platform:'macos',runtimeKind:'vz',items,base,capacity:{hostSupported:true,runtimeAvailable:true,pressureLevel:1,freeMemoryBytes:16*1024**3,freeDiskBytes:100*1024**3,requestedMemoryBytes:4*1024**3,requiredMemoryBytes:5*1024**3,activeSlots:0,maxSlots:2,admitted:true}});
function render(value:VzSandboxList,mode?:ScreenMonitor['mode']){const client=new QueryClient({defaultOptions:{queries:{retry:false}}});client.setQueryData(['vm-sandboxes'],value);if(mode)client.setQueryData(agentosScreenPresenceKey,mode);return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(AgentScreenMonitor)));}
function renderBaseSetup(base:VzBaseStatus){const client=new QueryClient({defaultOptions:{queries:{retry:false}}});return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(BaseSetupPanel,{base})));}
// The browser tab is always offered now, so "tabs present" no longer says whether the internal screen exists: assert on that tab itself.
const surfaces=(markup:string)=>markup.includes('AgentOS 내부 화면');

describe('Computer area initial rendering (no browser/runtime proof)',()=>{
 it('never offers the AgentOS internal screen while it does not exist or its state is unknown',()=>{
  for(const mode of [undefined,'idle'] as const){const markup=render(listing(ready,[computer]),mode);expect(surfaces(markup)).toBe(false);expect(markup).not.toContain('AgentOS 내부 화면');}
 });
 it('keeps an active, blocked, stopping or uncertain internal screen reachable for revocation',()=>{
  for(const mode of ['agent','blocked','stopping','uncertain'] as const){const markup=render(listing(ready,[computer]),mode);expect(surfaces(markup)).toBe(true);expect(markup).toContain('AgentOS 내부 화면');}
 });
 it('keeps the internal screen reachable after a failing probe without presenting the stale idle sample as current',()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}}),at=Date.now();client.setQueryData(['vm-sandboxes'],listing(ready,[computer]));
  client.getQueryCache().build(client,{queryKey:agentosScreenPresenceKey}).setState({data:'idle',dataUpdatedAt:at,status:'error',error:new Error('Screen monitor unavailable'),errorUpdatedAt:at,fetchStatus:'idle'});
  const markup=renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(AgentScreenMonitor)));
  expect(surfaces(markup)).toBe(true);expect(markup).toContain('AgentOS 내부 화면 · 상태 확인 필요');expect(markup).not.toContain('실행 중인 화면 없음');
 });
 it('shows one empty state with the base preparation action and no tabs or fake computer when nothing exists',()=>{
  const markup=render(listing(absent),'idle');expect(surfaces(markup)).toBe(false);expect(markup).toContain('기본 컴퓨터 준비 시작');expect(markup).not.toContain('컴퓨터 시작');expect(markup).not.toContain('컴퓨터 만들기');
 });
 it('blocks base preparation with the exact capacity reason instead of an enabled start',()=>{
  const markup=render(listing({...absent,blocker:'Insufficient disk space on the VM destination filesystem.'}));
  expect(markup).toContain('Insufficient disk space on the VM destination filesystem.');expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>기본 컴퓨터 준비 시작/);
 });
 it('shows SSH attestation as progress without requiring manual guest input',()=>{
  const now=new Date().toISOString(),setup={id:'5f9f1c64-3b5f-4ac1-9c1d-0f7c2d6f3a10',phase:'attesting' as const,requestedBy:'agent' as const,progress:null,buildVersion:'27A1',screen:false,error:null,startedAt:now,updatedAt:now};
  const markup=renderBaseSetup({...absent,state:'preparing',setup});
  expect(markup).toContain('role="status"');
  expect(markup).not.toMatch(/<form\b|<input\b|<textarea\b/);
 });
 it('offers creation from a ready base, and start directly for a stopped computer',()=>{
  expect(render(listing(ready))).toContain('컴퓨터 만들기');
  const markup=renderToStaticMarkup(createElement(GuestComputerViewer,{computer}));expect(markup).toContain('컴퓨터 시작');expect(markup).toContain('이 자리에서 실제 화면이 연결됩니다');expect(markup).not.toContain('data:image/png');
 });
});
