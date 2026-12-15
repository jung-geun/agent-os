import {createServer,type Server} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {BrowserEngineStore,RealChromeBrowser} from '../../apps/control/src/browser-chrome.ts';

/**
 * Opt-in: AGENTOS_REAL_CHROME=1 launches the installed Google Chrome (headless, temporary profile) and drives it with the
 * installed agent-browser (AGENTOS_AGENT_BROWSER, else beside node, else PATH). AGENTOS_REAL_CHROME_ARGS adds Chrome flags,
 * comma separated (e.g. --no-sandbox when the test itself runs inside an OS sandbox that blocks Chrome's own sandbox).
 * AGENTOS_REAL_CHROME_HEADED=1 opens a visible window instead of headless.
 */
const enabled=process.env.AGENTOS_REAL_CHROME==='1',headless=process.env.AGENTOS_REAL_CHROME_HEADED!=='1';
const page=`<!doctype html><title>AgentOS real Chrome test</title><h1>Hello from AgentOS</h1>
<a href="https://example.com/docs">External docs</a>
<input aria-label="Name" id="name"><button onclick="document.title='clicked '+document.getElementById('name').value">Go</button>`;

describe.skipIf(!enabled)('real Google Chrome driven by agent-browser (opt-in)',()=>{
 let server:Server,url='',home='',browser:RealChromeBrowser;
 beforeAll(async()=>{
  server=createServer((_request,response)=>{response.setHeader('content-type','text/html; charset=utf-8');response.end(page);});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/';
  home=await mkdtemp(join(tmpdir(),'aos-real-chrome-'));
  await new BrowserEngineStore(join(home,'browser','settings.json')).write({engine:'chrome',headless});
  browser=new RealChromeBrowser({home,chromeArgs:(process.env.AGENTOS_REAL_CHROME_ARGS??'').split(',').filter(Boolean),launchTimeoutMs:30_000});
 });
 afterAll(async()=>{await browser?.close();server?.close();if(home)await rm(home,{recursive:true,force:true}).catch(()=>undefined);});
 it('opens a local page, snapshots, fills, clicks, reads and screenshots',async()=>{
  expect(await browser.agentAction({action:'status'})).toMatchObject({state:'stopped'});
  await browser.agentAction({action:'open',url});
  const status=await browser.agentAction({action:'status'}) as {chrome:{port:number;owned:boolean;headless:boolean}};
  expect(status.chrome).toMatchObject({owned:true,headless});
  const snapshot=(await browser.agentAction({action:'snapshot'}) as {snapshot:string}).snapshot;
  expect(snapshot).toContain('title: AgentOS real Chrome test');
  const ref=(name:string)=>new RegExp(name+'"? \\[[^\\]]*ref=(e\\d+)').exec(snapshot)?.[1];
  const input=ref('textbox "Name'),button=ref('button "Go');
  expect(input,snapshot).toBeTruthy();expect(button,snapshot).toBeTruthy();
  await browser.agentAction({action:'fill',ref:input!,text:'Kim'});
  await browser.agentAction({action:'click',ref:'@'+button!});
  expect(await browser.agentAction({action:'get',what:'title'})).toMatchObject({text:'clicked Kim'});
  expect(await browser.agentAction({action:'read'})).toMatchObject({text:expect.stringContaining('Hello from AgentOS')});
  const shot=await browser.agentAction({action:'screenshot'}) as {image:{width:number;height:number;data:string}};
  expect(shot.image.width).toBeGreaterThan(100);expect(shot.image.data.length).toBeGreaterThan(100);
  await browser.close();
  const answers=await fetch('http://127.0.0.1:'+status.chrome.port+'/json/version',{signal:AbortSignal.timeout(1000)}).then(()=>true,()=>false);
  expect(answers).toBe(false);
 },120_000);
});
