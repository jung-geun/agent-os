import {describe,expect,it} from 'vitest';
import {BrowserSandboxService,agentArguments,ownerArguments} from '../../apps/control/src/browser-sandbox.ts';
import {authority,containerId,engine,fail,hash,home,imageId,ok,png,service} from './browser-sandbox-fixtures.ts';

describe('AgentOS browser sandbox (controlled Docker seam; no native Chromium proof)',()=>{
 it('creates a hardened, resource-limited container on a dedicated network with no host access',async()=>{
  const docker=engine(),browser=service(docker);
  await browser.agentAction(authority,{action:'open',url:'https://example.com'});
  const create=docker.calls.find(call=>call[0]==='create')!;
  const value=(flag:string)=>create[create.indexOf(flag)+1];
  expect(create).toContain('--read-only');expect(create).toContain('--init');
  expect(value('--cap-drop')).toBe('ALL');expect(value('--user')).toBe('1000:1000');expect(value('--ipc')).toBe('private');
  expect(create.filter((entry,index)=>entry==='--security-opt'&&/^(no-new-privileges|seccomp=.*chromium-seccomp\.json)$/.test(create[index+1]!))).toHaveLength(2);
  expect(value('--memory')).toBe(String(1024**3));expect(value('--memory-swap')).toBe(String(1024**3));expect(value('--pids-limit')).toBe('256');
  expect(value('--network')).toBe('aos-browser-net-'+hash);expect(value('--entrypoint')).toBe('/usr/bin/chromium');expect(create).toContain(imageId);
  for(const forbidden of ['--privileged','--publish','-p','--volume','-v','--device','--mount','--network=host','--pid','host'])expect(create).not.toContain(forbidden);
  expect(create.filter(entry=>entry.startsWith('/tmp:')||entry.startsWith('/home/agent:'))).toHaveLength(2);
  const networkCreate=docker.calls.find(call=>call[0]==='network'&&call[1]==='create')!;expect(networkCreate).toContain('com.docker.network.bridge.enable_icc=false');
  const order=(name:string)=>docker.calls.findIndex(call=>call[0]===name||call[0]==='container'&&call[1]===name);
  expect(docker.calls.findIndex(call=>call[0]==='run')).toBeLessThan(order('create'));expect(order('create')).toBeLessThan(order('start'));
  const exec=docker.calls.find(call=>call[0]==='exec')!;expect(exec).toContain('AOS_BROWSER_NO_LAUNCH=1');expect(docker.inputs.every(input=>input?.startsWith('#!/usr/bin/env node'))).toBe(true);
 });
 it('refuses to start below the memory admission threshold and creates nothing',async()=>{
  const low=engine({freeMemory:2*1024**3-1});
  await expect(service(low).agentAction(authority,{action:'open',url:'https://example.com'})).rejects.toMatchObject({code:'capacity_exceeded',status:503});
  expect(low.calls.some(call=>call[0]==='create'||call[0]==='network'&&call[1]==='create')).toBe(false);
  const exact=engine({freeMemory:2*1024**3});
  await expect(service(exact).agentAction(authority,{action:'open',url:'https://example.com'})).resolves.toMatchObject({outcome:'dispatched'});
 });
 it('does not start the browser for status or monitoring while stopped',async()=>{
  const docker=engine(),browser=service(docker);
  expect(await browser.agentAction(authority,{action:'status'})).toMatchObject({state:'stopped',tabs:[]});
  expect(await browser.monitor()).toMatchObject({state:'stopped',image:null});
  expect(docker.calls.some(call=>['create','run','exec'].includes(call[0]!))).toBe(false);
 });
 it('a host without the docker CLI (Linux without Docker): maintenance and shutdown are not blocked, start says why',async()=>{
  // The real runner with a binary that does not exist: spawn fails with ENOENT.
  const browser=new BrowserSandboxService({home,idleMs:0,dockerBinary:'/nonexistent/agentos-test/docker'});
  await expect(browser.pause()).resolves.toBeUndefined();
  await browser.resume();
  expect(await browser.monitor()).toMatchObject({state:'stopped'});
  await expect(browser.agentAction(authority,{action:'open',url:'https://example.com'})).rejects.toThrow(/Docker가 없어/);
  await expect(browser.close()).resolves.toBeUndefined();
 });
 it('lets the owner take control: agent changes are refused without replay, observation stays, stale epochs are refused',async()=>{
  const docker=engine(),browser=service(docker);
  await browser.agentAction(authority,{action:'open',url:'https://example.com'});
  const before=(await browser.monitor()).control;
  await expect(browser.ownerControl({action:'takeover',expectedEpoch:before.epoch-1})).rejects.toMatchObject({code:'revision_conflict'});
  const taken=(await browser.ownerControl({action:'takeover',expectedEpoch:before.epoch})).control;
  expect(taken).toEqual({mode:'owner',epoch:before.epoch+1});
  const execBefore=docker.exec().length;
  await expect(browser.agentAction(authority,{action:'goto',url:'https://example.org'})).rejects.toMatchObject({code:'browser_owner_control',status:409});
  expect(docker.exec().length).toBe(execBefore);
  expect(await browser.agentAction(authority,{action:'status'})).toMatchObject({control:{mode:'owner'}});
  await expect(browser.agentAction(authority,{action:'snapshot'})).resolves.toMatchObject({outcome:'observed'});
  await expect(browser.ownerInput({expectedEpoch:taken.epoch-1,input:{kind:'navigate',url:'https://example.org'}})).rejects.toMatchObject({code:'revision_conflict'});
  await expect(browser.ownerInput({expectedEpoch:taken.epoch,input:{kind:'click',x:10,y:20}})).resolves.toMatchObject({dispatched:true});
  expect(docker.exec().at(-1)).toEqual(['clickxy','10','20']);
  await expect(browser.ownerControl({action:'release',expectedEpoch:taken.epoch-1})).rejects.toMatchObject({code:'revision_conflict'});
  const released=(await browser.ownerControl({action:'release',expectedEpoch:taken.epoch})).control;
  expect(released).toEqual({mode:'agent',epoch:taken.epoch+1});
  await expect(browser.ownerInput({expectedEpoch:released.epoch,input:{kind:'click',x:1,y:1}})).rejects.toMatchObject({code:'revision_conflict'});
  await expect(browser.agentAction(authority,{action:'reload'})).resolves.toMatchObject({outcome:'dispatched'});
 });
 it('passes typed text after -- and never lets agent or owner input become a flag or an unsafe URL',async()=>{
  expect(agentArguments({action:'type',ref:3,text:'--tab x --submit',submit:true,tab:'ABCDEF12'})).toEqual(['--tab','ABCDEF12','type','3','--submit','--','--tab x --submit']);
  expect(ownerArguments({kind:'type',text:'--tab x'})).toEqual(['typetext','--','--tab x']);
  for(const url of ['file:///etc/passwd','javascript:alert(1)','data:text/html,x','-x','chrome://settings','ftp://host/x'])
   expect(()=>agentArguments({action:'goto',url})).toThrow(expect.objectContaining({code:'invalid_input'}));
  expect(()=>ownerArguments({kind:'navigate',url:'file:///etc/passwd'})).toThrow(expect.objectContaining({code:'invalid_input'}));
  expect(agentArguments({action:'open',url:'about:blank'})).toEqual(['open','about:blank']);
  const docker=engine(),browser=service(docker);
  await expect(browser.agentAction(authority,{action:'open',url:'file:///etc/passwd'})).rejects.toMatchObject({code:'invalid_input'});
  expect(docker.calls.some(call=>call[0]==='create'||call[0]==='exec')).toBe(false);
 });
 it('maps controller failures: fixable ones are 422 for the agent, everything else is a generic 502',async()=>{
  const docker=engine({script:cli=>cli.at(-1)==='tabs'?ok('[]'):cli[0]==='click'?fail('aos-browser: element_not_found: element 99 cannot be used; take a new snapshot'):fail('aos-browser: cdp_error: internal detail that must not leak?')}),browser=service(docker);
  await expect(browser.agentAction(authority,{action:'click',ref:99})).rejects.toMatchObject({code:'browser_element_not_found',status:422});
  await expect(browser.agentAction(authority,{action:'reload'})).rejects.toMatchObject({code:'browser_failed',status:502,message:expect.not.stringContaining('internal detail')});
 });
 it('stops the container and refuses new work during maintenance until resume; close always removes it',async()=>{
  const docker=engine(),browser=service(docker);
  await browser.agentAction(authority,{action:'open',url:'https://example.com'});expect(docker.state.running).toBe(true);
  await browser.pause();expect(docker.state.created).toBe(false);
  await expect(browser.agentAction(authority,{action:'open',url:'https://example.com'})).rejects.toMatchObject({code:'runtime_unavailable'});
  await browser.resume();await browser.agentAction(authority,{action:'open',url:'https://example.com'});expect(docker.state.running).toBe(true);
  await browser.close();expect(docker.state.created).toBe(false);
  await expect(browser.agentAction(authority,{action:'open',url:'https://example.com'})).rejects.toMatchObject({code:'runtime_unavailable'});
 });
 it('never adopts a container this process did not create',async()=>{
  const docker=engine();docker.state.created=true;docker.state.running=true;
  const browser=service(docker);
  expect(await browser.monitor()).toMatchObject({state:'stopped'});
  await browser.agentAction(authority,{action:'open',url:'https://example.com'});
  expect(docker.calls.some(call=>call[0]==='container'&&call[1]==='rm')).toBe(true);
  expect(docker.calls.some(call=>call[0]==='create')).toBe(true);
 });
});
