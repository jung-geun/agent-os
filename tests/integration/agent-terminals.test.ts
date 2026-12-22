import {existsSync,readFileSync,statSync,readdirSync} from 'node:fs';
import {mkdtempSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {AgentTerminals,allowedKeys,loginShell,terminalArgv,terminalLabel,terminalState,toTerminal,type HcRunner} from '../../apps/control/src/agent-terminals.ts';
import {terminalTools} from '../../apps/control/src/agent-terminals-tool.ts';
import {sortTerminals} from '@agent-os/contracts/agent-terminals';
import {commandFileBody,openPlan,pickViewer,type InstalledApps,type OpenPlan} from '../../apps/control/src/terminal-viewer.ts';
import {readTerminalSettings,terminalSettingRows} from '../../apps/control/src/agent-terminals-tool.ts';
import {webApplications as webDesktopApps,applicationForPath as webAppForPath} from '../../apps/web/src/web-desktop-apps.ts';
import {termCommand} from '../../scripts/agentos-cli/term.ts';
import {parseCli} from '../../scripts/agentos-cli/args.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

/** A scripted hc: records every argv and answers like hc 0.1.x does with --json. */
function fakeHc(){
 const calls:string[][]=[];
 const terminals=new Map<string,Record<string,unknown>>();
 let next=1;
 const runner:HcRunner=async args=>{
  calls.push(args);
  const [command,...rest]=args;
  const json=(value:unknown)=>({stdout:JSON.stringify(value),stderr:'',code:0});
  switch(command){
   case '--version':return {stdout:'hc 0.1.21\n',stderr:'',code:0};
   case 'ls':return json({hidden_finished:0,terminals:[...terminals.values()]});
   case 'get':{const item=terminals.get(rest[0]!)??[...terminals.values()].find(value=>value.name===rest[0]);return item?json(item):{stdout:'',stderr:'no such terminal',code:1};}
   case 'run':{
    const labels:Record<string,string>={};let name:string|null=null,cwd='/tmp';
    for(let index=0;index<rest.length;index++){if(rest[index]==='--label'){const [key,value]=rest[++index]!.split('=');labels[key!]=value!;}else if(rest[index]==='--name')name=rest[++index]!;else if(rest[index]==='--cwd')cwd=rest[++index]!;else if(rest[index]==='--')break;}
    const argv=rest.includes('--')?rest.slice(rest.indexOf('--')+1):['zsh'];
    const address='t'+next++,item={address,name,agent:argv[0],argv,cwd,state:'live',status:null,turn:0,labels,created_ms:Date.now(),exit_code:null};
    terminals.set(address,item);return json(item);
   }
   case 'read':return {stdout:'line 1\nline 2\n$ ',stderr:'',code:0};
   case 'send':case 'keys':case 'interrupt':case 'wait':return json({});
   case 'kill':{const item=terminals.get(rest[0]!);if(item){item.state='finished';item.exit_code=130;}return json({});}
   case 'rm':terminals.delete(rest[0]!);return json({});
   default:return {stdout:'',stderr:'unknown',code:2};
  }
 };
 return {runner,calls,terminals};
}
const run=(role:'main'|'task'|'coding',sessionId:string):NativeRunContext=>({runId:'00000000-0000-4000-8000-000000000001',sessionId,role,authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>undefined});
const store=()=>{const data=new Map<string,string>();return {get:async(name:string)=>data.get(name),set:async(name:string,value:string)=>{data.set(name,value);}};};
const tool=(tools:ReturnType<typeof terminalTools>)=>tools[0]!;
const textOf=(result:{content:{type:string;text?:string}[]})=>result.content.map(part=>part.text??'').join('');

describe('agent terminals (herdr-core)',()=>{
 it('reads a program without a status from its command and foreground',()=>{
  const by='00000000-0000-4000-8000-0000000000aa',labels={agentos:'1','agentos.by':by,'agentos.kind':'shell'},base={address:'t2s',state:'live',exit_code:null,status:null,labels,pid:13138};
  const command=['/bin/zsh','-l','-i','-c','cd x; caffeinate -i .venv/bin/python rounds.py'],shell=['/bin/zsh','-l'];
  const python={argv:['python3.12','rounds.py'],cwd:'/tmp',name:'python3.12',pid:13493};
  expect(terminalState({...base,argv:command,foreground:python})).toBe('working');
  // Exec'ed by zsh -c: the foreground has the terminal's own pid, and may itself be a shell running a script.
  expect(terminalState({...base,argv:command,foreground:{argv:['/bin/zsh','./run.sh'],name:'zsh',pid:13138}})).toBe('working');
  expect(terminalState({...base,argv:command,foreground:{argv:command,name:'zsh',pid:13138}})).toBe('working');
  // An older hc has no foreground: a live command works, a shell does not.
  expect(terminalState({...base,argv:command})).toBe('working');
  expect(terminalState({...base,argv:['python3','x.py'],foreground:null})).toBe('working');
  expect(terminalState({...base,argv:shell})).toBe('idle');
  expect(terminalState({...base,argv:shell,foreground:{argv:['-zsh'],name:'zsh',pid:13138}})).toBe('idle');
  expect(terminalState({...base,argv:shell,foreground:{argv:[],name:'zsh',pid:13138}})).toBe('idle');
  expect(terminalState({...base,argv:shell,foreground:python})).toBe('working');
  // Kept open after its command ended (hc --keep): a prompt again.
  expect(terminalState({...base,argv:command,foreground:{argv:['/bin/zsh','-l'],name:'zsh',pid:13138}})).toBe('idle');
  // What the program reports wins; ended stays ended; an agent CLI without a report is not called working.
  expect(terminalState({...base,argv:command,foreground:python,status:'idle'})).toBe('idle');
  expect(terminalState({...base,argv:command,foreground:python,status:{app:'codex',state:'blocked'}})).toBe('blocked');
  expect(terminalState({...base,argv:command,foreground:python,state:'finished',exit_code:0})).toBe('exited');
  expect(terminalState({...base,argv:['/bin/zsh','-l','-i','-c','claude'],labels:{...labels,'agentos.kind':'agent'}})).toBe('idle');
 });
 it('names a terminal by its name, else its masked command of at most 120 characters',()=>{
  const secret=['ghp','A1b2C3d4E5'.repeat(4).slice(0,36)].join('_');
  expect(terminalLabel({address:'t1',name:'rounds',argv:['python','x']})).toBe('rounds');
  expect(terminalLabel({address:'t1',argv:terminalArgv('shell','pnpm  dev','/x/agentos',undefined,'/Users/o','/bin/zsh')})).toBe('pnpm dev');
  const long=terminalLabel({address:'t1',argv:['/bin/zsh','-c','x'.repeat(90)+' '+secret+' tail '+'y'.repeat(90)]});
  expect(long.length).toBe(120);expect(long).not.toContain('ghp_A1b2');
  expect(terminalLabel({address:'t9'})).toBe('t9');
 });
 describe('working(): the shared snapshot',()=>{
  const by='00000000-0000-4000-8000-0000000000aa';
  const raw=(address:string,owner:string,extra:object={})=>({address,name:null,state:'live',status:null,argv:['/bin/zsh','-c','sleep 9'],labels:{agentos:'1','agentos.by':owner,'agentos.kind':'shell'},created_ms:1000,...extra});
  const make=(items:()=>ReturnType<typeof raw>[],options:{fail?:()=>boolean;hold?:()=>Promise<void>}={})=>{
   const calls:string[]=[];let time=0;
   const hc:HcRunner=async args=>{
    calls.push(args.slice(0,2).join(' '));await options.hold?.();
    if(options.fail?.())return {stdout:'',stderr:'no server',code:1};
    return {stdout:JSON.stringify(args[0]==='ls'?{terminals:items()}:args[0]==='get'?items().find(item=>item.address===args[1]):{}),stderr:'',code:0};
   };
   return {calls,terminals:new AgentTerminals({hc,ghosttyInstalled:async()=>false,now:()=>time,workMs:{wait:200}}),tick:(ms:number)=>{time+=ms;}};
  };
  it('reads once for callers at the same time and within 5 s, and only terminals of sessions',async()=>{
   const {terminals,calls,tick}=make(()=>[raw('t1',by),raw('t2','owner'),raw('t3',by,{state:'finished'}),raw('t4',by,{status:'idle'})]);
   const [one,two]=await Promise.all([terminals.working(),terminals.working()]);
   expect(one).toEqual([{address:'t1',label:'sleep 9',createdBy:by,startedAt:new Date(1000).toISOString(),attach:'hc attach t1'}]);expect(two).toEqual(one);
   await terminals.working();
   expect(calls).toEqual(['ls --json','get t1','get t4']);
   tick(5000);await terminals.working();expect(calls.filter(call=>call==='ls --json')).toHaveLength(2);
   // A terminal ended here is seen at once.
   await terminals.kill('t1');await terminals.working();expect(calls.filter(call=>call==='ls --json')).toHaveLength(3);
  });
  it('keeps the last known terminals for a minute while hc fails, then none; never throws',async()=>{
   let down=false;const {terminals,tick}=make(()=>[raw('t1',by)],{fail:()=>down});
   expect(await terminals.working()).toHaveLength(1);
   down=true;tick(50_000);expect(await terminals.working()).toHaveLength(1);
   tick(11_000);expect(await terminals.working()).toEqual([]);
   down=false;tick(5000);expect(await terminals.working()).toHaveLength(1);
   expect(await new AgentTerminals({hc:null,ghosttyInstalled:async()=>false}).working()).toEqual([]);
  });
  it('does not make a caller wait for a hanging hc',async()=>{
   let open!:()=>void;const gate=new Promise<void>(done=>{open=done;}),{terminals}=make(()=>[raw('t1',by)],{hold:()=>gate});
   expect(await terminals.working()).toEqual([]);
   open();expect(await terminals.working()).toHaveLength(1);
  });
 });
 it('maps herdr states and labels',()=>{
  expect(terminalState({address:'t1',state:'live',status:'working'})).toBe('working');
  expect(terminalState({address:'t1',state:'live',status:'blocked'})).toBe('blocked');
  expect(terminalState({address:'t1',state:'live',status:null})).toBe('idle');
  expect(terminalState({address:'t1',state:'live',status:{app:'claude-code',state:'blocked'}})).toBe('blocked');   // hc get reports an object
  expect(terminalState({address:'t1',state:'finished'})).toBe('exited');
  const item=toTerminal({address:'t4',name:'rev',state:'live',status:'idle',labels:{agentos:'1','agentos.kind':'agent','agentos.by':'owner'},agent:'claude'});
  expect(item).toMatchObject({address:'t4',agentos:true,kind:'agent',createdBy:'owner',program:'claude',attach:'hc attach t4'});
  expect(sortTerminals([{...item,state:'idle'},{...item,address:'t5',state:'blocked'},{...item,address:'t6',state:'exited'},{...item,address:'t7',state:'working'}]).map((value:{state:string})=>value.state)).toEqual(['blocked','working','idle','exited']);
 });
 it('starts programs through the owner login shell so ~/.local/bin and nvm tools are found; an empty shell is that login shell',()=>{
  const home='/Users/someone';
  expect(terminalArgv('shell',undefined,'/x/agentos',undefined,home,'/bin/zsh')).toEqual(['/bin/zsh','-l']);
  expect(terminalArgv('shell','  ',' /x/agentos',undefined,home,'/bin/zsh')).toEqual(['/bin/zsh','-l']);
  expect(terminalArgv('agent','codex --yolo','/x/agentos',undefined,home,'/bin/zsh')).toEqual(['/bin/zsh','-l','-i','-c',"export PATH='/Users/someone/.local/bin':/opt/homebrew/bin:/usr/local/bin:\"$PATH\"; codex --yolo"]);
  expect(terminalArgv('agentos',undefined,"/x/it's/agentos",'0b2f1c3e-0000-4000-8000-000000000000',home,'/opt/homebrew/bin/fish')).toEqual(['/opt/homebrew/bin/fish','-l','-c',"export PATH='/Users/someone/.local/bin':/opt/homebrew/bin:/usr/local/bin:\"$PATH\"; exec '/x/it'\\''s/agentos' 'chat' '--session' '0b2f1c3e-0000-4000-8000-000000000000'"]);
  const previous=process.env.AGENTOS_TERMINAL_SHELL;
  try{process.env.AGENTOS_TERMINAL_SHELL='/bin/bash; rm -rf /';expect(loginShell()).toBe('/bin/zsh');process.env.AGENTOS_TERMINAL_SHELL='/bin/bash';expect(loginShell()).toBe('/bin/bash');}
  finally{if(previous===undefined)delete process.env.AGENTOS_TERMINAL_SHELL;else process.env.AGENTOS_TERMINAL_SHELL=previous;}
 });
 it('creates labelled terminals, refuses bad names, keys and addresses',async()=>{
  const {runner,calls}=fakeHc(),terminals=new AgentTerminals({hc:runner,hcPath:'/opt/test/hc',platform:'darwin',root:'/opt/agentos',ghosttyInstalled:async()=>false});
  const agent=await terminals.create({kind:'agent',command:'claude --model opus',name:'reviewer',cwd:'/tmp'},'owner');
  expect(agent).toMatchObject({address:'t1',name:'reviewer',kind:'agent',createdBy:'owner',agentos:true});
  const runArgs=calls.find(args=>args[0]==='run')!;
  expect(runArgs).toEqual(expect.arrayContaining(['--bg','--no-parent','--label','agentos=1','--label','agentos.kind=agent','--name','reviewer','--cwd','/tmp']));
  const shell=loginShell(),home=homedir(),pathPrefix="export PATH='"+join(home,'.local','bin')+"':/opt/homebrew/bin:/usr/local/bin:\"$PATH\"; ";
  const interactive=/(?:zsh|bash)$/.test(shell)?['-l','-i']:['-l'];
  expect(runArgs.slice(runArgs.indexOf('--')+1)).toEqual([shell,...interactive,'-c',pathPrefix+'claude --model opus']);
  const chat=await terminals.create({kind:'agentos'},'owner');
  const chatArgs=calls.filter(args=>args[0]==='run')[1]!;
  expect(chatArgs.slice(chatArgs.indexOf('--')+1)).toEqual([shell,...interactive,'-c',pathPrefix+"exec '/opt/agentos/scripts/bin/agentos' 'chat' '--new'"]);
  expect(chat.kind).toBe('agentos');
  await expect(terminals.create({kind:'agent'},'owner')).rejects.toThrow(/명령/);
  await expect(terminals.create({kind:'shell',name:'Bad Name!'},'owner')).rejects.toThrow(/이름/);
  await expect(terminals.input('t1',{keys:['\u001b[A']})).rejects.toThrow(/허용되지 않은 키/);
  await expect(terminals.screen('../etc',10)).rejects.toThrow(/주소/);
  await terminals.input('t1',{text:'hello',keys:['Ctrl+C']});
  expect(calls).toContainEqual(['send','t1','hello']);expect(calls).toContainEqual(['keys','t1','ctrl+c']);
  expect([...allowedKeys]).toContain('enter');
  expect((await terminals.screen('t1',2)).text).toBe('line 2\n$ ');
  await expect(terminals.openInGhostty('t1')).rejects.toThrow(/Ghostty/);
 });
 it('reports a missing runtime instead of failing',async()=>{
  const terminals=new AgentTerminals({hc:null,ghosttyInstalled:async()=>false});
  expect(await terminals.list()).toMatchObject({available:false,terminals:[]});
  await expect(terminals.create({kind:'shell'},'owner')).rejects.toThrow(/herdr-core/);
 });
 it('tool policy: off hides it, main only for the main agent, sub-agents see only their own terminals',async()=>{
  const {runner}=fakeHc(),terminals=new AgentTerminals({hc:runner,ghosttyInstalled:async()=>false}),settings=store();
  expect(terminalTools(terminals,settings,run('main','s-main'),'off')).toEqual([]);
  expect(terminalTools(terminals,settings,run('task','s-child'),'main')).toEqual([]);
  await terminals.create({kind:'shell',name:'owners'},'owner');
  const child=tool(terminalTools(terminals,settings,run('task','s-child'),'all'));
  const made=await child.execute('1',{action:'create',kind:'agent',command:'codex',name:'kid'});
  expect(textOf(made)).toContain('t2');
  expect(textOf(await child.execute('2',{action:'list'}))).not.toContain('owners');
  const denied=await child.execute('3',{action:'read',terminal:'t1'});
  expect(denied.isError).toBe(true);expect(textOf(denied)).toMatch(/자기가 만든/);
  const main=tool(terminalTools(terminals,settings,run('main','s-main'),'main'));
  expect(textOf(await main.execute('4',{action:'list'}))).toContain('owners');
  expect(textOf(await main.execute('5',{action:'read',terminal:'t1'}))).toContain('line 2');
  const kill=await main.execute('6',{action:'kill',terminal:'t1'});
  expect(kill.isError).toBeFalsy();
 });
});

const none:InstalledApps={ghostty:false,iterm:false,terminal:false};
const appPaths={ghostty:'/Applications/Ghostty.app',iterm:'/Applications/iTerm.app',terminal:'/System/Applications/Utilities/Terminal.app'};

describe('Mac terminal viewer',()=>{
 it('auto picks Ghostty, then iTerm, then Terminal.app; explicit choices need the app; none explains',()=>{
  expect(pickViewer('auto',{ghostty:true,iterm:true,terminal:true})).toBe('ghostty');
  expect(pickViewer('auto',{ghostty:false,iterm:true,terminal:true})).toBe('iterm');
  expect(pickViewer('auto',{...none,terminal:true})).toBe('terminal');
  expect(()=>pickViewer('auto',none)).toThrow(/열 수 있는 터미널 앱이 없습니다/);
  expect(()=>pickViewer('iterm',{...none,terminal:true})).toThrow(/iTerm.*설치/);
  expect(()=>pickViewer('off',{ghostty:true,iterm:true,terminal:true})).toThrow(/terminal\.viewer=off/);
  expect(pickViewer('terminal',{ghostty:true,iterm:true,terminal:true})).toBe('terminal');
 });
 it('plans fixed argv only and refuses anything but tN',()=>{
  expect(openPlan('ghostty','/h/hc','t3',null,appPaths)).toEqual({command:'/usr/bin/open',args:['-na','/Applications/Ghostty.app','--args','-e','/h/hc','attach','t3']});
  expect(openPlan('terminal','/h/hc','t3','/tmp/x.command',appPaths).args).toEqual(['-a','Terminal','/tmp/x.command']);
  for(const bad of ['web','t3; rm -rf /','t3 t4','../t3','T3','t','$(id)','t3\n'])expect(()=>openPlan('ghostty','/h/hc',bad,null,appPaths),bad).toThrow(/t3 같은 형식/);
  expect(commandFileBody("/Users/o'neil/.local/bin/hc",'t3')).toBe("#!/bin/sh\nexec '/Users/o'\\''neil/.local/bin/hc' attach t3\n");
  expect(()=>commandFileBody('hc','t3')).toThrow(/절대 경로/);
 });
 function setup(installed:InstalledApps,extra:{viewer?:'off'|'terminal'|'ghostty'|'iterm'|'auto';fail?:boolean}={}){
  const {runner,calls,terminals:raw}=fakeHc(),dir=mkdtempSync(join(tmpdir(),'aos-viewer-test-')),seen:{plan:OpenPlan;body:string|null;mode:number|null;dirMode:number|null}[]=[];
  // platform:'darwin': this describe is about the Mac viewers (Ghostty/iTerm/Terminal.app); Linux viewers have their own tests.
  const terminals=new AgentTerminals({hc:runner,hcPath:'/opt/test/hc',platform:'darwin',root:'/opt/agentos',installedApps:async()=>installed,commandDir:dir,cleanupMs:0,
   launch:async plan=>{
    const file=plan.args.find(arg=>arg.endsWith('.command'));
    seen.push({plan,body:file?readFileSync(file,'utf8'):null,mode:file?statSync(file).mode&0o777:null,dirMode:file?statSync(join(file,'..')).mode&0o777:null});
    if(extra.fail)throw new Error('open failed');
   }});
  if(extra.viewer)terminals.setViewerSource(async()=>extra.viewer!);
  return {terminals,seen,dir,calls,raw};
 }
 it('Terminal.app: a 0700 .command file with one exec line, removed after use',async()=>{
  const {terminals,seen,dir}=setup({...none,terminal:true});
  await terminals.create({kind:'shell',name:'web'},'owner');
  const result=await terminals.openViewer('web');   // a name resolves to its tN address
  expect(result).toMatchObject({app:'terminal',address:'t1'});
  expect(seen).toHaveLength(1);
  expect(seen[0]!.plan.args.slice(0,2)).toEqual(['-a','Terminal']);
  expect(seen[0]!.body).toBe("#!/bin/sh\nexec '/opt/test/hc' attach t1\n");
  expect(seen[0]!.mode).toBe(0o700);expect(seen[0]!.dirMode).toBe(0o700);
  await result.cleanup;
  expect(readdirSync(dir)).toEqual([]);
  rmSync(dir,{recursive:true,force:true});
 });
 it('removes the file also when opening fails, and says so',async()=>{
  const {terminals,dir}=setup({...none,terminal:true},{fail:true});
  await terminals.create({kind:'shell'},'owner');
  await expect(terminals.openViewer('t1')).rejects.toThrow(/Terminal\.app 창을 열지 못했습니다/);
  expect(readdirSync(dir)).toEqual([]);
  rmSync(dir,{recursive:true,force:true});
 });
 it('uses the setting, refuses exited terminals, and reports a missing viewer',async()=>{
  const g=setup({ghostty:true,iterm:true,terminal:true},{viewer:'ghostty'});
  await g.terminals.create({kind:'shell'},'owner');
  expect((await g.terminals.openViewer('t1')).app).toBe('ghostty');
  expect(g.seen[0]!.plan.args).toEqual(['-na','/Applications/Ghostty.app','--args','-e','/opt/test/hc','attach','t1']);
  expect(g.seen[0]!.body).toBeNull();
  await g.terminals.kill('t1');
  await expect(g.terminals.openViewer('t1')).rejects.toThrow(/끝난 터미널/);
  const missing=setup(none,{viewer:'auto'});
  await missing.terminals.create({kind:'shell'},'owner');
  await expect(missing.terminals.openViewer('t1')).rejects.toThrow(/열 수 있는 터미널 앱이 없습니다/);
  const list=await missing.terminals.list();
  expect(list).toMatchObject({viewer:'auto',viewerApp:null});
  for(const item of [g,missing])rmSync(item.dir,{recursive:true,force:true});
 });
 it('tool: open follows the main/all policy, autoOpen opens on create without failing it',async()=>{
  const {terminals,seen,dir}=setup({...none,terminal:true},{viewer:'terminal'});
  const settings=store();
  await terminals.create({kind:'shell',name:'owners'},'owner');
  const child=tool(terminalTools(terminals,settings,run('task','s-child'),'all'));
  const denied=await child.execute('1',{action:'open',terminal:'t1'});
  expect(denied.isError).toBe(true);expect(textOf(denied)).toMatch(/자기가 만든/);expect(seen).toHaveLength(0);
  const main=tool(terminalTools(terminals,settings,run('main','s-main'),'main'));
  expect(main.description).toMatch(/THIS Mac/);
  const opened=await main.execute('2',{action:'open',terminal:'t1'});
  expect(opened.isError).toBeFalsy();expect(textOf(opened)).toMatch(/Terminal\.app/);expect(seen).toHaveLength(1);
  expect((await main.execute('3',{action:'open',terminal:'t1; rm'})).isError).toBe(true);
  expect(terminalTools(terminals,settings,run('task','s-child'),'main')).toEqual([]);   // main-only policy keeps sub-agents out
  // autoOpen off by default: creating does not open
  await main.execute('4',{action:'create',kind:'shell',name:'quiet'});
  expect(seen).toHaveLength(1);
  const rows=terminalSettingRows(settings);
  await rows.find(row=>row.key==='terminal.autoOpen')!.write(true);
  await rows.find(row=>row.key==='terminal.agents')!.write('all');
  expect(await readTerminalSettings(settings)).toEqual({agents:'all',viewer:'auto',autoOpen:true});   // writes keep the other keys
  const made=await main.execute('5',{action:'create',kind:'shell',name:'loud'});
  expect(textOf(made)).toMatch(/창을 띄웠습니다/);expect(seen).toHaveLength(2);expect(seen[1]!.body).toContain('attach t3');
  // a failing viewer does not undo the terminal
  const bad=setup(none),badTool=tool(terminalTools(bad.terminals,settings,run('main','s-main'),'main'));
  const created=await badTool.execute('6',{action:'create',kind:'shell'});
  expect(created.isError).toBeFalsy();expect(textOf(created)).toMatch(/창을 띄우지 못했습니다/);
  for(const d of [dir,bad.dir])rmSync(d,{recursive:true,force:true});
 });
 it('setting rows validate terminal.viewer and terminal.autoOpen',()=>{
  const rows=terminalSettingRows(store()),viewer=rows.find(row=>row.key==='terminal.viewer')!,auto=rows.find(row=>row.key==='terminal.autoOpen')!;
  expect(viewer.parse('ghostty')).toBe('ghostty');expect(()=>viewer.parse('safari')).toThrow(/auto/);
  expect(auto.parse(true)).toBe(true);expect(()=>auto.parse('yes')).toThrow();
 });
 it('the web app is gone: no desktop app, no /terminals route',()=>{
  expect(webDesktopApps.some(app=>(app.id as string)==='agent-terminals'||app.path==='/terminals')).toBe(false);
  expect(webAppForPath('/terminals')).toBeNull();
  for(const file of ['apps/web/src/app-routes.tsx','apps/web/src/desktop-icons.tsx','apps/web/src/web-desktop-apps.ts'])expect(readFileSync(join(process.cwd(),file),'utf8')).not.toMatch(/agent-terminals|AgentTerminalsPage|\/terminals/);
  expect(existsSync(join(process.cwd(),'apps/web/src/agent-terminals.tsx'))).toBe(false);
 });
 it('agentos term: list, open through the viewer, parse rules',async()=>{
  const {terminals,seen,dir}=setup({...none,terminal:true});
  await terminals.create({kind:'shell',name:'web'},'owner');
  const out:string[]=[],err:string[]=[],io={out:(t:string)=>{out.push(t);},err:(t:string)=>{err.push(t);}};
  const deps={terminals:async()=>terminals,viewer:async()=>'terminal' as const,attach:async(_hc:string,_address:string)=>0};
  expect(await termCommand({kind:'term',action:'list',json:false},'/h',io,deps)).toBe(0);
  expect(out.join('\n')).toMatch(/t1\s+web/);
  expect(await termCommand({kind:'term',action:'open',target:'web',json:false},'/h',io,deps)).toBe(0);
  expect(seen).toHaveLength(1);expect(out.join('\n')).toMatch(/Terminal\.app 새 창/);
  expect(await termCommand({kind:'term',action:'open',target:'../x',json:false},'/h',io,deps)).toBe(1);expect(err.join('')).toMatch(/주소/);
  expect(parseCli(['term','open','t3']).command).toEqual({kind:'term',action:'open',target:'t3',json:false});
  expect(parseCli(['term'],false).command).toMatchObject({action:'list'});
  expect(()=>parseCli(['term','attach','t3'],false)).toThrow(/터미널에서만/);
  expect(()=>parseCli(['term','open'])).toThrow(/TARGET/);
  rmSync(dir,{recursive:true,force:true});
 });
});

// The real herdr-core runtime when this Mac has it: create, type, read, end, remove.
const hcPath=join(homedir(),'.local','bin','hc');
describe.skipIf(!existsSync(hcPath))('agent terminals against the real hc',()=>{
 const name='aostest'+String(process.pid).slice(-5);
 const terminals=new AgentTerminals({ghosttyInstalled:async()=>false});
 afterAll(async()=>{await terminals.kill(name).catch(()=>undefined);await new Promise(done=>setTimeout(done,500));await terminals.remove(name).catch(()=>undefined);});
 it('runs a shell, sends a line and reads it back',async()=>{
  const created=await terminals.create({kind:'shell',command:'bash --norc --noprofile',name,cwd:tmpdir()},'owner');
  expect(created.agentos).toBe(true);
  await new Promise(done=>setTimeout(done,800));
  await terminals.input(name,{text:'echo agentos-terminal-$((40+2))'});
  let text='';
  for(let index=0;index<20&&!text.includes('agentos-terminal-42');index++){await new Promise(done=>setTimeout(done,250));text=(await terminals.screen(name,50)).text;}
  expect(text).toContain('agentos-terminal-42');
  const list=await terminals.list();
  expect(list.terminals.find(item=>item.name===name)).toMatchObject({agentos:true,kind:'shell',createdBy:'owner'});
 },30_000);
});
