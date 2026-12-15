import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {LinuxActivityProbe,createActivityProbe,parseActiveWindow,parseLogindIdle,parseXprop} from '../../apps/control/src/activity-probe.ts';
import {AgentTerminals} from '../../apps/control/src/agent-terminals.ts';
import {linuxChromeCandidates,hasGraphicalSession} from '../../apps/control/src/browser-chrome.ts';
import {LocalOpusEncoder} from '../../apps/control/src/discord-voice-opus.ts';
import {NativeVoice,type VoiceKeys} from '../../apps/control/src/native-voice.ts';
import {detectLocalTts,espeakVoice} from '../../apps/control/src/native-voice-local.ts';
import {readPdf} from '../../apps/control/src/native-pdf.ts';
import {headlessMessage,linuxTerminalArgs,openPlan,pickViewer} from '../../apps/control/src/terminal-viewer.ts';

let work:string;
beforeEach(async()=>{work=await mkdtemp(join(tmpdir(),'linux-tools-'));});
afterEach(async()=>{await rm(work,{recursive:true,force:true});});
/** Fake programs: each script is `#!/bin/sh` + body; the folder is returned for use as PATH. */
async function fakeBin(scripts:Record<string,string>){
 const dir=join(work,'bin');await mkdir(dir,{recursive:true});
 for(const [name,body] of Object.entries(scripts)){await writeFile(join(dir,name),'#!/bin/sh\n'+body+'\n');await chmod(join(dir,name),0o755);}
 return dir;
}
const whichIn=(dir:string)=>async(name:string)=>{try{await chmod(join(dir,name),0o755);return join(dir,name);}catch{return null;}};

describe('PDF on Linux (pdftotext)',()=>{
 it('reads pages through pdftotext -layout with -f/-l and metadata from pdfinfo; says what to install when missing',async()=>{
  const bin=await fakeBin({
   pdftotext:'echo "$@" >> "'+work+'/args"\nprintf "한글 첫 쪽\\f둘째 쪽\\f"',
   pdfinfo:'printf "Title:          한글 문서\\nPages:          2\\n"',
  });
  const pdf=join(work,'a.pdf');await writeFile(pdf,'%PDF-1.4\n');
  const result=await readPdf(pdf,{osascript:null,pdftotext:join(bin,'pdftotext'),pdfinfo:join(bin,'pdfinfo'),from:1,to:2});
  expect(result).toMatchObject({engine:'pdftotext',pages:2,metadata:{Title:'한글 문서'},read:[{page:1,text:'한글 첫 쪽'},{page:2,text:'둘째 쪽'}]});
  expect(await readFile(join(work,'args'),'utf8')).toContain('-layout -f 1 -l 2');
  await expect(readPdf(pdf,{osascript:null,pdftotext:null})).rejects.toThrow(/dnf install poppler-utils/);
 });
});

describe('system voice on Linux',()=>{
 const keys:VoiceKeys={openai:async()=>undefined,gemini:async()=>undefined};
 const store=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
 it('prefers piper with a model, else espeak-ng; none on a bare machine; not on other platforms',async()=>{
  const bin=await fakeBin({'espeak-ng':'true',piper:'true',ffmpeg:'true'});
  const model=join(work,'ko.onnx');await writeFile(model,'x');
  expect(await detectLocalTts('linux',whichIn(bin),{PIPER_MODEL:model},work)).toMatchObject({kind:'piper',model});
  expect(await detectLocalTts('linux',whichIn(bin),{},work)).toMatchObject({kind:'espeak',ffmpeg:join(bin,'ffmpeg')});
  expect(await detectLocalTts('linux',async()=>null,{},work)).toBeNull();
  expect(await detectLocalTts('win32',whichIn(bin),{},work)).toBeNull();
  expect(espeakVoice('alloy','안녕',['alloy'])).toBe('ko');
  expect(espeakVoice('','hello')).toBe('en');
  expect(espeakVoice('en-us','x')).toBe('en-us');
  expect(espeakVoice('$(id)','x')).toBe('en');
 });
 it('speaks with espeak-ng and turns the WAV into Ogg/Opus with ffmpeg; keeps the WAV without ffmpeg',async()=>{
  const bin=await fakeBin({
   'espeak-ng':'while [ $# -gt 0 ]; do case "$1" in -w) out="$2"; shift;; -v) echo "$2" > "'+work+'/voicearg";; esac; shift; done\nprintf RIFFWAVE > "$out"',
   ffmpeg:'for last; do :; done\nprintf OGGDATA > "$last"',
  });
  const voice=new NativeVoice({store:store(),root:join(work,'voice'),keys,path:bin,platform:'linux'});
  await voice.update({tts:'macos'});
  expect(await voice.ttsBackend()).toBe('macos');   // the stored choice name; it means "system voice"
  const record=await voice.speak('11111111-1111-4111-8111-111111111111','안녕하세요 반갑습니다.');
  expect(record).toMatchObject({state:'ready',mimeType:'audio/ogg',backend:'espeak'});
  expect((await voice.audioFile('11111111-1111-4111-8111-111111111111'))?.data.toString()).toBe('OGGDATA');
  expect((await readFile(join(work,'voicearg'))).toString()).toContain('ko');
  const plain=new NativeVoice({store:store(),root:join(work,'voice2'),keys,path:bin,platform:'linux'});
  await plain.update({tts:'macos'});
  await rm(join(bin,'ffmpeg'));
  expect(await plain.speak('22222222-2222-4222-8222-222222222222','hello there.')).toMatchObject({state:'ready',mimeType:'audio/wav'});
 });
 it('is off with an install hint when nothing is installed',async()=>{
  const voice=new NativeVoice({store:store(),root:join(work,'voice'),keys,path:join(work,'empty'),platform:'linux'});
  await voice.update({tts:'macos'});
  expect(await voice.ttsBackend()).toBeNull();
  expect((await voice.speak('33333333-3333-4333-8333-333333333333','hello')).note).toMatch(/dnf install espeak-ng/);
 });
 it('finds ffmpeg in a Linux folder for Discord Opus and ignores afconvert there',async()=>{
  const bin=await fakeBin({ffmpeg:'true',afconvert:'true'});
  expect(await new LocalOpusEncoder({path:bin,platform:'linux'}).tool()).toEqual({kind:'ffmpeg',file:join(bin,'ffmpeg')});
  await rm(join(bin,'ffmpeg'));
  expect(await new LocalOpusEncoder({path:bin,platform:'linux'}).tool()).toBeNull();
 });
});

describe('terminal window on Linux',()=>{
 it('builds each terminal\'s argv for hc attach',()=>{
  expect(linuxTerminalArgs('foot','/h/hc','t3')).toEqual(['/h/hc','attach','t3']);
  expect(linuxTerminalArgs('gnome-terminal','/h/hc','t3')).toEqual(['--','/h/hc','attach','t3']);
  expect(linuxTerminalArgs('konsole','/h/hc','t3')).toEqual(['-e','/h/hc','attach','t3']);
  expect(linuxTerminalArgs('xterm','/h/hc','t3')).toEqual(['-e','/h/hc','attach','t3']);
  expect(linuxTerminalArgs('xdg-terminal-exec','/h/hc','t3')).toEqual(['/h/hc','attach','t3']);
  const paths={ghostty:'',iterm:'',terminal:'','gnome-terminal':'/usr/bin/gnome-terminal'};
  expect(openPlan('gnome-terminal','/h/hc','t3',null,paths)).toEqual({command:'/usr/bin/gnome-terminal',args:['--','/h/hc','attach','t3'],detached:true});
  expect(()=>openPlan('foot','/h/hc','t3; id',null,paths)).toThrow(/t3 같은 형식/);
  expect(pickViewer('auto',{ghostty:false,iterm:false,terminal:false,konsole:true,xterm:true})).toBe('konsole');
 });
 const item={address:'t3',name:'web',agent:'zsh',argv:['zsh'],cwd:'/tmp',state:'live',status:null,turn:0,labels:{},exit_code:null};
 const hc=async(args:string[])=>({stdout:args[0]==='--version'?'hc 0.1.21\n':JSON.stringify(args[0]==='ls'?{hidden_finished:0,terminals:[item]}:item),stderr:'',code:0});
 it('opens the first installed terminal on a graphical session and explains a headless machine',async()=>{
  const bin=await fakeBin({foot:'true',xterm:'true'});
  const launched:{command:string;args:string[]}[]=[];
  const make=(env:Record<string,string>)=>new AgentTerminals({hc:hc as never,hcPath:'/opt/test/hc',platform:'linux',env,which:whichIn(bin),launch:async plan=>{launched.push(plan);},cleanupMs:0});
  const wayland=make({WAYLAND_DISPLAY:'wayland-0'});
  expect(await wayland.status()).toMatchObject({viewerApp:'foot'});
  const result=await wayland.openViewer('t3');
  expect(result.app).toBe('foot');
  expect(launched[0]).toEqual({command:join(bin,'foot'),args:['/opt/test/hc','attach','t3'],detached:true});
  const headless=make({});
  expect((await headless.status()).viewerApp).toBeNull();
  await expect(headless.openViewer('t3')).rejects.toThrow(/화면이 없어.*hc attach t3/);
  expect(headlessMessage('t3')).toContain('DISPLAY');
 });
});

describe('activity on Linux',()=>{
 it('parses xprop and logind output',()=>{
  expect(parseActiveWindow('_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00007')).toBe('0x3a00007');
  expect(parseActiveWindow('_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0')).toBeNull();
  expect(parseXprop('_NET_WM_PID(CARDINAL) = 1234\nWM_CLASS(STRING) = "navigator", "firefox"\n_NET_WM_NAME(UTF8_STRING) = "한글 \\"제목\\""')).toEqual({pid:1234,name:'firefox',wmClass:'firefox',title:'한글 "제목"'});
  expect(parseLogindIdle('IdleHint=yes\nIdleSinceHint='+String((1_000_000-90_000)*1000),1_000_000)).toBe(90);
  expect(parseLogindIdle('IdleHint=no\nIdleSinceHint=0',5)).toBe(0);
  expect(parseLogindIdle('',5)).toBeNull();
 });
 it('X11: front window through xprop and idle through loginctl',async()=>{
  const calls:string[][]=[];
  const run=async(file:string,args:readonly string[])=>{
   calls.push([file,...args]);
   if(file==='xprop'&&args[0]==='-root')return '_NET_ACTIVE_WINDOW(WINDOW): window id # 0x42';
   if(file==='xprop')return '_NET_WM_PID(CARDINAL) = 77\nWM_CLASS(STRING) = "gnome-terminal-server", "Gnome-terminal"\n_NET_WM_NAME(UTF8_STRING) = "build"';
   return 'IdleHint=yes\nIdleSinceHint='+String((10_000_000-30_000)*1000);
  };
  const probe=new LinuxActivityProbe(run,{DISPLAY:':0',XDG_SESSION_TYPE:'x11'},()=>10_000_000);
  expect(probe).toMatchObject({supported:true,unsupportedReason:null});
  expect(await probe.frontApp()).toEqual({name:'Gnome-terminal',bundleId:'Gnome-terminal',pid:77});
  expect(await probe.windowTitle(77)).toEqual({title:'build',permission:'granted'});
  expect(await probe.idleSeconds()).toBe(30);
  expect(calls.at(-1)).toEqual(['loginctl','show-session','auto','-p','IdleHint','-p','IdleSinceHint']);
 });
 it('Wayland: idle only, with the reason; headless: unsupported with the reason; missing xprop names the package',async()=>{
  const run=async()=>'IdleHint=no';
  const wayland=new LinuxActivityProbe(run,{WAYLAND_DISPLAY:'wayland-0',DISPLAY:':0',XDG_SESSION_TYPE:'wayland'});
  expect(wayland.supported).toBe(true);
  expect(wayland.unsupportedReason).toMatch(/Wayland.*labwc/);
  expect(await wayland.frontApp()).toBeNull();
  expect(await wayland.idleSeconds()).toBe(0);
  const headless=createActivityProbe('linux',run,{});
  expect(headless.supported).toBe(false);
  expect(headless.unsupportedReason).toMatch(/화면이 없는/);
  expect(await headless.idleSeconds()).toBeNull();
  const noXprop=new LinuxActivityProbe(async()=>{throw Object.assign(new Error('x'),{code:'ENOENT'});},{DISPLAY:':0'});
  await expect(noXprop.frontApp()).rejects.toThrow(/x11-utils/);
 });
});

describe('Chrome on Linux',()=>{
 it('looks for chrome/chromium names in PATH and the distribution folders; headless without a screen',()=>{
  const list=linuxChromeCandidates('/opt/bin:relative:/usr/bin');
  expect(list).toEqual(expect.arrayContaining(['/usr/bin/chromium','/usr/bin/chromium-browser','/opt/bin/chromium','/usr/bin/google-chrome-stable','/snap/bin/chromium']));
  expect(list.some(path=>path.startsWith('relative'))).toBe(false);
  expect(hasGraphicalSession({},'linux')).toBe(false);
  expect(hasGraphicalSession({WAYLAND_DISPLAY:'wayland-0'},'linux')).toBe(true);
  expect(hasGraphicalSession({},'darwin')).toBe(true);
 });
});
