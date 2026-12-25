import {spawn,type ChildProcess} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium,type Browser} from 'playwright';
import {expect,it} from 'vitest';
import {RealChromeBrowser} from '../../apps/control/src/browser-chrome.ts';
import type {BrowserStreamEvent} from '@agent-os/contracts/browser';

it.skipIf(process.env.AGENTOS_REAL_CHROME_LIVE!=='1')('streams real headless Chrome and accepts private owner control on local pages',async()=>{
 const home=await mkdtemp(join(tmpdir(),'aos-real-chrome-live-'));
 const browser=new RealChromeBrowser({home});
 const web=createServer((request,response)=>{
  response.setHeader('content-type','text/html; charset=utf-8');
  response.end(`<!doctype html><title>${request.url==='/two'?'Two':'One'}</title><h1>Local live stream fixture</h1><input aria-label="Code">`);
 });
 let chrome:ChildProcess|undefined,exited:Promise<void>|undefined,driver:Browser|undefined,leave:(()=>void)|undefined;
 const events:BrowserStreamEvent[]=[],frames:Buffer[]=[];
 try{
  const profile=browser.defaultProfileDir();await mkdir(profile,{recursive:true});
  await new Promise<void>(resolve=>web.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(web.address() as {port:number}).port;
  const viewer={sendEvent:(event:BrowserStreamEvent)=>events.push(event),sendFrame:(frame:Buffer)=>frames.push(frame),buffered:()=>0,close:()=>{}};
  leave=await browser.joinViewer(viewer);
  expect(events[0]).toMatchObject({type:'hello',running:false});
  chrome=spawn('/usr/bin/google-chrome',['--headless=new','--no-sandbox','--disable-background-networking','--no-first-run','--no-default-browser-check','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
  exited=new Promise(resolve=>{chrome!.once('exit',()=>resolve());chrome!.once('error',()=>resolve());});
  let port='';
  await expect.poll(async()=>{port=(await readFile(join(profile,'DevToolsActivePort'),'utf8').catch(()=>'' )).split('\n')[0]!;return port;},{timeout:15_000}).toMatch(/^\d+$/);
  driver=await chromium.connectOverCDP('http://127.0.0.1:'+port);
  const page=driver.contexts()[0]!.pages()[0]!;
  await page.goto(base+'/one');
  const tabs=()=>events.findLast(event=>event.type==='tabs');
  await expect.poll(tabs,{timeout:10_000}).toMatchObject({tabs:[{url:base+'/one',title:'One'}]});
  await expect.poll(()=>frames.length,{timeout:10_000}).toBeGreaterThan(0);
  const after=frames.length;
  await page.goto(base+'/two');
  await expect.poll(tabs).toMatchObject({tabs:[{url:base+'/two',title:'Two'}]});
  await expect.poll(()=>frames.length).toBeGreaterThan(after);
  const frame=frames.at(-1)!;
  expect(frame[0]).toBe(1);expect(frame.readUInt16BE(3+frame.readUInt16BE(1))).toBe(0xffd8);
  const hello=events[0],tab=tabs()?.active;
  if(hello?.type!=='hello'||!tab)throw new Error('missing live tab');
  const owner=await browser.ownerControl({action:'takeover',expectedEpoch:hello.control.epoch});
  await expect(browser.agentAction({action:'screenshot'})).rejects.toMatchObject({code:'browser_owner_control'});
  await page.getByRole('textbox',{name:'Code'}).focus();
  browser.viewerInput(viewer,{type:'input',tab,epoch:owner.control.epoch,input:{t:'x',text:'fixture text'}});
  await expect.poll(()=>page.getByRole('textbox',{name:'Code'}).inputValue()).toBe('fixture text');
  await browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'back'}});
  await expect.poll(()=>page.title()).toBe('One');
  await browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'forward'}});
  await expect.poll(()=>page.title()).toBe('Two');
  await browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'reload'}});
  await browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'new',url:base+'/one'}});
  await expect.poll(()=>tabs()?.tabs.length).toBe(2);
  const newTab=tabs()?.tabs.find(target=>target.url===base+'/one')?.id;
  expect(newTab).toBeTruthy();
  await browser.ownerInput({expectedEpoch:owner.control.epoch,input:{kind:'close',tab:newTab!}});
  await expect.poll(()=>tabs()?.tabs.length).toBe(1);
  await browser.ownerControl({action:'release',expectedEpoch:owner.control.epoch});
  leave();leave=undefined;
  expect(await page.title()).toBe('Two');
 }finally{
  leave?.();await browser.close();
  chrome?.kill('SIGTERM');await exited;await driver?.close().catch(()=>undefined);
  await new Promise<void>(resolve=>web.close(()=>resolve()));await rm(home,{recursive:true,force:true});
 }
},45_000);
