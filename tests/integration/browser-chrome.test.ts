import {createServer} from 'node:net';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AgentBrowserAction,BrowserAction} from '@agent-os/contracts/browser';
import {RealChromeBrowser,agentBrowserCommands,browserRef,sandboxAction,type RealChromeOptions} from '../../apps/control/src/browser-chrome.ts';
import {browserTool,snapshotSources} from '../../apps/control/src/native-agent-tools.ts';
import {fakeTools,pngBase64,type FakeTools} from './browser-chrome-fixtures.ts';

const services:RealChromeBrowser[]=[],directories=new Set<string>();
// Linux without a screen (CI, containers, headless servers) forces Chrome headless; these tests are about the owner's headed default,
// so give Linux a display (the Chrome here is a fake). macOS is unaffected. Chrome running as root on Linux gets --no-sandbox.
beforeEach(()=>{if(process.platform==='linux')vi.stubEnv('DISPLAY',process.env.DISPLAY||':99');});
// The owner's own Chrome profile folder on this platform (browser-chrome.ts ownerChromeDirs).
const ownerChrome=process.platform==='linux'?join(process.env.XDG_CONFIG_HOME&&process.env.XDG_CONFIG_HOME.startsWith('/')?process.env.XDG_CONFIG_HOME:join(homedir(),'.config'),'google-chrome'):join(homedir(),'Library/Application Support/Google/Chrome');
const rootArgs=process.platform==='linux'&&process.getuid?.()===0?['--no-sandbox']:[];
afterEach(async()=>{
 vi.unstubAllEnvs();
 for(const service of services.splice(0))await service.close();
 for(const directory of directories)await rm(directory,{recursive:true,force:true});
 directories.clear();
});
async function setup(options:Partial<RealChromeOptions>&{tools?:FakeTools}={}){
 const tools=options.tools??await fakeTools();
 const home=options.home??await mkdtemp(join(tmpdir(),'aos-chrome-home-'));
 const fallbackCalls:BrowserAction[]=[];
 directories.add(tools.dir);directories.add(home);
 const service=new RealChromeBrowser({home,chromeCandidates:[tools.chrome],agentBrowserCandidates:[tools.agentBrowser],fallback:async input=>{fallbackCalls.push(input);return {action:input.action,outcome:'dispatched',result:{ok:true}};},...options});
 services.push(service);
 return {tools,home,service,fallbackCalls};
}
const port=async(home:string)=>Number((await readFile(join(home,'browser','chrome-profile','DevToolsActivePort'),'utf8')).split('\n')[0]);
const answers=async(value:number)=>fetch('http://127.0.0.1:'+value+'/json/version',{signal:AbortSignal.timeout(1000)}).then(response=>response.ok,()=>false);

describe('agent-browser command mapping',()=>{
 it('turns numbers and e/@e strings into @e refs and rejects anything else',()=>{
  expect([browserRef(12),browserRef('12'),browserRef('e12'),browserRef('@e12')]).toEqual(['@e12','@e12','@e12','@e12']);
  for(const ref of ['x12','@12x','e','--e1','e123456',0])expect(AgentBrowserAction.safeParse({action:'click',ref}).success,String(ref)).toBe(false);
  // Every action of the sandbox contract is still accepted.
  for(const input of [{action:'click',ref:3},{action:'type',ref:3,text:'x',submit:true,tab:'ABCDEFGH1'},{action:'key',key:'Enter'},{action:'scroll',direction:'down',pixels:10}])expect(AgentBrowserAction.parse(input)).toEqual(input);
 });
 it('maps actions to agent-browser commands with free text after --',()=>{
  const plan=(input:unknown,context={})=>agentBrowserCommands(AgentBrowserAction.parse(input),context);
  expect(plan({action:'type',ref:'e3',text:'--session evil',submit:true})).toEqual([['type','@e3','--','--session evil'],['press','Enter']]);
  expect(plan({action:'fill',ref:4,text:''})).toEqual([['fill','@e4','--','']]);
  expect(plan({action:'select',ref:'@e5',values:['Banana','-x']})).toEqual([['select','@e5','--','Banana','-x']]);
  expect(plan({action:'key',key:'Control+a'})).toEqual([['press','Control+a']]);
  expect(plan({action:'scroll',direction:'left'})).toEqual([['scroll','left','500']]);
  expect(plan({action:'snapshot',interactive:true,selector:'#main'})).toEqual([['tab','list'],['get','url'],['get','title'],['snapshot','-c','-u','-i','-s','#main']]);
  expect(plan({action:'open',url:'https://example.com'},{activeIsBlank:true})).toEqual([['open','https://example.com/']]);
  expect(plan({action:'open',url:'https://example.com'})).toEqual([['tab','new','https://example.com/']]);
  expect(plan({action:'wait',text:'Done'})).toEqual([['wait','--text','Done']]);
  expect(plan({action:'wait',url:'**/dash'})).toEqual([['wait','--url','**/dash']]);
  expect(plan({action:'wait',ref:7})).toEqual([['wait','@e7']]);
  expect(plan({action:'wait',ms:250})).toEqual([['wait','250']]);
  expect(plan({action:'wait',load:'load'})).toEqual([['wait','--load','load']]);
  expect(()=>plan({action:'wait'})).toThrow(/정확히 하나/);
  expect(()=>plan({action:'wait',ms:1,text:'x'})).toThrow(/정확히 하나/);
  expect(plan({action:'get',what:'title'})).toEqual([['get','title']]);
  expect(plan({action:'get',what:'text',ref:2})).toEqual([['get','text','@e2']]);
  expect(()=>plan({action:'get',what:'text'})).toThrow(/ref/);
  expect(plan({action:'read',url:'https://docs.example.com/a'})).toEqual([['read','https://docs.example.com/a']]);
  expect(plan({action:'activate',tab:'t2'})).toEqual([['tab','t2']]);
  expect(plan({action:'close',tab:'t2'})).toEqual([['tab','close','t2']]);
  expect(plan({action:'skills'})).toEqual([['skills','get','core']]);
  expect(plan({action:'skills',name:'list'})).toEqual([['skills','list']]);
  expect(plan({action:'skills',name:'electron',full:true})).toEqual([['skills','get','electron','--full']]);
  for(const url of ['file:///etc/passwd','javascript:alert(1)','data:text/html,x','chrome://settings'])expect(()=>plan({action:'goto',url})).toThrow(/http/);
 });
 it('converts to the sandbox contract only when the sandbox has the same action',()=>{
  expect(sandboxAction(AgentBrowserAction.parse({action:'click',ref:'7'}))).toEqual({action:'click',ref:7});
  expect(sandboxAction(AgentBrowserAction.parse({action:'snapshot',interactive:true,maxChars:10}))).toEqual({action:'snapshot',maxChars:10});
  expect(sandboxAction(AgentBrowserAction.parse({action:'click',ref:'e7'}))).toBeNull();
  expect(sandboxAction(AgentBrowserAction.parse({action:'fill',ref:7,text:'x'}))).toBeNull();
  expect(sandboxAction(AgentBrowserAction.parse({action:'key',key:'Control+a'}))).toBeNull();
  expect(sandboxAction(AgentBrowserAction.parse({action:'activate',tab:'t2'}))).toBeNull();
 });
});

describe('real Chrome through agent-browser (fake Chrome and fake agent-browser executables)',()=>{
 it('launches Chrome on demand with a dedicated profile and a loopback DevTools port, headed by default, and drives it over --cdp',async()=>{
  const {tools,home,service}=await setup();
  expect(await service.agentAction({action:'status'})).toMatchObject({state:'stopped',tabs:[]});
  expect(await tools.chromeCalls()).toEqual([]);
  const opened=await service.agentAction({action:'open',url:'https://example.com'});
  expect(opened).toMatchObject({action:'open',outcome:'dispatched',engine:'agent-browser',result:{url:'https://example.com/',title:'Example'}});
  expect(JSON.stringify(opened)).not.toContain('lifecycle');
  const [launch]=await tools.chromeCalls();
  expect(launch!.args).toEqual(['--user-data-dir='+join(home,'browser','chrome-profile'),'--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--no-first-run','--no-default-browser-check',...rootArgs,'about:blank']);
  expect(launch!.env).not.toContain('AGENT_OS_HOME');
  const devtools=await port(home);
  const calls=await tools.calls();
  for(const call of calls){
   expect(call.argv.slice(0,8)).toEqual(['--session','agentos','--namespace',expect.stringMatching(/^agentos-[a-f0-9]{10}$/),'--cdp',String(devtools),'batch','--json']);
   expect(call.config).toBe(join(home,'browser','agent-browser.json'));
  }
  // The active tab was blank, so open used it; the next open gets a new tab.
  expect(await tools.batches()).toEqual([[['tab','list']],[['open','https://example.com/']],[['tab','list']]]);
  await service.agentAction({action:'open',url:'https://example.org/'});
  expect((await tools.batches()).at(-2)).toEqual([['tab','new','https://example.org/']]);
  expect((await tools.chromeCalls()).filter(call=>call.args)).toHaveLength(1);
  const status=await service.agentAction({action:'status'});
  expect(status).toMatchObject({state:'running',chrome:{owned:true,headless:false},tabs:[{id:'t1',url:'https://example.org/',active:true}]});
  expect(status).not.toHaveProperty('chrome.port');
 });
 it('sends typed text on stdin only, never on the command line',async()=>{
  const {tools,service}=await setup();
  await service.agentAction({action:'goto',url:'https://example.com'});
  await service.agentAction({action:'type',ref:'@e3',text:'--hello private words',submit:true,tab:'t1'});
  const calls=await tools.calls();
  expect(calls.every(call=>!call.argv.join(' ').includes('private words'))).toBe(true);
  expect((await tools.batches()).slice(-3)).toEqual([[['tab','t1'],['get','url']],[['type','@e3','--','--hello private words'],['press','Enter']],[['tab','list']]]);
 });
 it('returns a snapshot with page header and refs, and the tool finds outbound sources in it',async()=>{
  const {service}=await setup();
  await service.agentAction({action:'goto',url:'https://example.com/'});
  const result=await service.agentAction({action:'snapshot'}) as {snapshot:string};
  expect(result.snapshot).toContain('UNTRUSTED PAGE CONTENT');
  expect(result.snapshot).toContain('url: https://example.com/\ntitle: Example');
  expect(result.snapshot).toContain('- button "Go" [ref=e4]');
  expect(snapshotSources(result.snapshot)).toEqual({page:{url:'https://example.com/',title:'Example'},links:[{url:'https://docs.other.org/guide',title:'Docs "guide"'}]});
  const tool=browserTool({scope:'host',root:'/tmp',protectedRoots:[],audit:async()=>{},browser:(input,signal)=>service.agentAction(input,signal)});
  const viaTool=await tool.execute('call',{action:'snapshot',maxChars:40});
  expect((viaTool.content[0] as {text:string}).text).toMatch(/\[truncated: \d+ more characters/);
  const full=await tool.execute('call',{action:'snapshot'});
  expect(full.details).toMatchObject({sources:{links:[{url:'https://docs.other.org/guide'}]}});
 });
 it('returns screenshots as PNG image blocks and removes the temporary file',async()=>{
  const {home,service}=await setup();
  const shot=await service.agentAction({action:'screenshot',full:true}) as {image:{data:string;width:number;height:number}};
  expect(shot.image).toEqual({mimeType:'image/png',data:pngBase64,width:2,height:3});
  expect(await readdir(join(home,'browser','tmp'))).toEqual([]);
  const tool=browserTool({scope:'host',root:'/tmp',protectedRoots:[],audit:async()=>{},browser:(input,signal)=>service.agentAction(input,signal)});
  const result=await tool.execute('call',{action:'screenshot'});
  expect(result.content.map(block=>block.type)).toEqual(['text','image']);
  expect(JSON.stringify(result.details)).not.toContain(pngBase64);
 });
 it('reports agent-browser failures as fixable errors, and read/get/skills as plain text',async()=>{
  const {tools,service}=await setup();
  await service.agentAction({action:'goto',url:'https://example.com/'});
  await expect(service.agentAction({action:'click',ref:99})).rejects.toMatchObject({code:'browser_command_failed',status:422,message:'Unknown ref: e99'});
  expect(await service.agentAction({action:'get',what:'value',ref:'e3'})).toMatchObject({text:'value of @e3'});
  const tool=browserTool({scope:'host',root:'/tmp',protectedRoots:[],audit:async()=>{},browser:(input,signal)=>service.agentAction(input,signal)});
  const read=await tool.execute('call',{action:'read',maxChars:30});
  expect((read.content[0] as {text:string}).text).toMatch(/^UNTRUSTED PAGE CONTENT.*\n# Example/);
  expect(read.details).toMatchObject({action:'read',url:'https://example.com/'});
  const skills=await tool.execute('call',{action:'skills'});
  expect((skills.content[0] as {text:string}).text).toContain('# agent-browser core');
  const skillCall=(await tools.calls()).find(call=>call.argv[0]==='skills')!;
  expect(skillCall.argv).toEqual(['skills','get','core']);
  expect((await tool.execute('call',{action:'skills',full:true})).content[0]).toMatchObject({text:expect.stringContaining('Full reference')});
 });
 it('redacts the loopback DevTools endpoint in CLI errors and public diagnostics',async()=>{
  const {home,service}=await setup();
  await service.agentAction({action:'goto',url:'https://example.com/'});
  const debugPort=await port(home);
  await expect(service.agentAction({action:'click',ref:98})).rejects.toMatchObject({code:'browser_command_failed',message:'Cannot connect to http://[Chrome DevTools]/json/version'});
  expect((await service.engineStatus()).lastError).not.toContain(String(debugPort));
 });
 it('kills a command that runs past its time limit',async()=>{
  const {service}=await setup({commandTimeoutMs:800});
  await service.agentAction({action:'goto',url:'https://example.com/'});
  const started=Date.now();
  await expect(service.agentAction({action:'scroll',direction:'down',pixels:4999})).rejects.toMatchObject({code:'browser_timeout',status:504});
  expect(Date.now()-started).toBeLessThan(5000);
 });
 it('cancels with the abort signal',async()=>{
  const {service}=await setup();
  await service.agentAction({action:'goto',url:'https://example.com/'});
  const controller=new AbortController();
  const pending=service.agentAction({action:'scroll',direction:'down',pixels:4999},controller.signal);
  setTimeout(()=>controller.abort(),300);
  await expect(pending).rejects.toMatchObject({code:'operation_cancelled'});
 });
 it('never opens or drives AgentOS itself',async()=>{
  const {tools,service}=await setup({blockedOrigins:['http://127.0.0.1:4555']});
  await expect(service.agentAction({action:'open',url:'http://127.0.0.1:4555/approvals'})).rejects.toMatchObject({code:'forbidden'});
  await expect(service.agentAction({action:'read',url:'http://127.0.0.1:4555/'})).rejects.toMatchObject({code:'forbidden'});
  await service.agentAction({action:'goto',url:'https://example.com/'});
  await tools.setPage('http://127.0.0.1:4555/main','AgentOS');
  const before=(await tools.batches()).length;
  await expect(service.agentAction({action:'click',ref:2})).rejects.toMatchObject({code:'forbidden'});
  await expect(service.agentAction({action:'snapshot'})).rejects.toMatchObject({code:'forbidden'});
  // Only the guard's url check ran.
  expect((await tools.batches()).slice(before)).toEqual([[['get','url']],[['get','url']]]);
 });
 it('reuses a Chrome left on the profile without owning it, and closes only the Chrome it launched',async()=>{
  const first=await setup();
  await first.service.agentAction({action:'goto',url:'https://example.com/'});
  const devtools=await port(first.home);
  const second=await setup({home:first.home,tools:first.tools});
  expect(await second.service.agentAction({action:'status'})).toMatchObject({state:'running',chrome:{owned:false}});
  await second.service.agentAction({action:'reload'});
  expect((await first.tools.chromeCalls()).filter(call=>call.args)).toHaveLength(1);
  await second.service.close();
  expect(await answers(devtools)).toBe(true);
  // Shutdown detaches agent-browser's session daemon too.
  expect((await first.tools.calls()).at(-1)!.argv).toEqual(['--session','agentos','--namespace',expect.stringMatching(/^agentos-/),'close']);
  await first.service.close();
  expect(await answers(devtools)).toBe(false);
  expect(await readFile(join(first.home,'browser','chrome-profile','DevToolsActivePort'),'utf8')).toContain(String(devtools));
 });
 it('applies headless, port and profile settings, refusing the owner\'s own Chrome profile and private folders',async()=>{
  const privateDir=await mkdtemp(join(tmpdir(),'aos-private-'));directories.add(privateDir);
  const {tools,home,service}=await setup({protectedRoots:[privateDir]});
  await service.agentAction({action:'goto',url:'https://example.com/'});
  const devtools=await port(home);
  const listener=createServer();
  await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const nextPort=(listener.address() as {port:number}).port;
  await new Promise<void>(resolve=>listener.close(()=>resolve()));
  const status=await service.updateSettings({headless:true,port:nextPort});
  expect(status.settings).toMatchObject({engine:'chrome',headless:true,port:nextPort});
  expect(await answers(devtools)).toBe(false);
  await service.agentAction({action:'reload'});
  const launches=(await tools.chromeCalls()).filter(call=>call.args);
  expect(launches).toHaveLength(2);
  expect(launches[1]!.args).toContain('--headless=new');
  expect(launches[1]!.args).toContain('--remote-debugging-port='+nextPort);
  expect(JSON.parse(await readFile(join(home,'browser','settings.json'),'utf8'))).toEqual({engine:'chrome',headless:true,port:nextPort});
  await expect(service.updateSettings({profileDir:ownerChrome})).rejects.toMatchObject({code:'invalid_input'});
  await expect(service.updateSettings({profileDir:join(ownerChrome,'Default')})).rejects.toMatchObject({code:'invalid_input'});
  await expect(service.updateSettings({profileDir:join(privateDir,'chrome')})).rejects.toMatchObject({code:'invalid_input'});
  await expect(service.updateSettings({chromePath:'/bin/sh'})).rejects.toThrow();
  const custom=join(home,'custom-profile');
  expect((await service.updateSettings({profileDir:custom,port:null})).settings).toMatchObject({profileDir:custom,port:null});
  await service.agentAction({action:'reload'});
  expect((await tools.chromeCalls()).filter(call=>call.args).at(-1)!.args).toContain('--user-data-dir='+custom);
 });
 it('says so plainly when Chrome quits at once (profile already open without debugging)',async()=>{
  const tools=await fakeTools();await tools.setChromeMode('exit');
  const {service}=await setup({tools,launchTimeoutMs:5000});
  await expect(service.agentAction({action:'goto',url:'https://example.com/'})).rejects.toMatchObject({code:'runtime_unavailable',message:expect.stringContaining('바로 종료')});
 });
});

describe('fallback to the sandboxed Chromium',()=>{
 it('uses the sandbox with a note when Chrome is not installed, only for actions it has',async()=>{
  const {service,fallbackCalls}=await setup({chromeCandidates:['/nonexistent/Google Chrome']});
  const result=await service.agentAction({action:'click',ref:'3'});
  expect(result).toMatchObject({engine:'sandbox',note:expect.stringContaining('Google Chrome을 찾지 못했습니다')});
  expect(fallbackCalls).toEqual([{action:'click',ref:3}]);
  await expect(service.agentAction({action:'fill',ref:3,text:'x'})).rejects.toMatchObject({code:'runtime_unavailable',message:expect.stringContaining('agent-browser + 실제 Chrome')});
  await expect(service.agentAction({action:'click',ref:'e3'})).rejects.toMatchObject({code:'runtime_unavailable'});
  // The guide does not need Chrome.
  expect(await service.agentAction({action:'skills'})).toMatchObject({text:expect.stringContaining('agent-browser core')});
  const tool=browserTool({scope:'host',root:'/tmp',protectedRoots:[],audit:async()=>{},browser:async()=>({action:'snapshot',snapshot:'[1] link Example',engine:'sandbox',note:'Google Chrome을 찾지 못했습니다. 격리된 Chromium'})});
  expect((await tool.execute('call',{action:'snapshot'})).content[0]).toEqual({type:'text',text:'Google Chrome을 찾지 못했습니다. 격리된 Chromium\n\n[1] link Example'});
 });
 it('uses the sandbox when agent-browser is missing, and refuses skills',async()=>{
  const {tools,service,fallbackCalls}=await setup({agentBrowserCandidates:['/nonexistent/agent-browser']});
  expect(await service.agentAction({action:'open',url:'https://example.com'})).toMatchObject({note:expect.stringContaining('agent-browser CLI를 찾지 못했습니다')});
  expect(fallbackCalls).toEqual([{action:'open',url:'https://example.com'}]);
  expect(await tools.chromeCalls()).toEqual([]);
  await expect(service.agentAction({action:'skills'})).rejects.toMatchObject({code:'runtime_unavailable'});
 });
 it('uses the sandbox without a note when the owner selected it',async()=>{
  const {tools,service,fallbackCalls}=await setup();
  await service.updateSettings({engine:'sandbox'});
  expect(await service.agentAction({action:'snapshot'})).not.toHaveProperty('note');
  expect(fallbackCalls).toEqual([{action:'snapshot'}]);
  expect(await tools.chromeCalls()).toEqual([]);
  const status=await service.engineStatus();
  expect(status).toMatchObject({settings:{engine:'sandbox'},chrome:{running:false},agentBrowser:{version:'agent-browser 0.45.0'}});
 });
});
