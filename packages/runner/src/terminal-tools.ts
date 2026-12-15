import { z } from 'zod';
import type { ToolDescriptor } from '@agent-os/contracts';

export const terminalSocket='/sandbox/work/state/terminals/tmux.sock';
export const terminalRoot='/sandbox/work/state/terminals';
const size={cols:z.number().int().min(10).max(500).default(100),rows:z.number().int().min(2).max(200).default(30)};
export const terminalToolSchemas={
 terminal_create:z.object(size).strict(),
 terminal_send:z.object({terminal_id:z.uuid(),data:z.string().max(65536)}).strict(),
 terminal_read:z.object({terminal_id:z.uuid(),max_bytes:z.number().int().min(1).max(1048576).default(65536)}).strict(),
 terminal_resize:z.object({terminal_id:z.uuid(),...size}).strict(),
 terminal_close:z.object({terminal_id:z.uuid()}).strict(),
 sandbox_exec:z.object({command:z.string().min(1).max(65536).refine(v=>!v.includes('\0')),cwd:z.string().startsWith('/sandbox/work').max(4096).default('/sandbox/work'),timeout_ms:z.number().int().min(1).max(3600000).default(120000)}).strict()
};
export type TerminalToolName=keyof typeof terminalToolSchemas;
export const terminalToolDescriptors:ToolDescriptor[]=Object.entries(terminalToolSchemas).map(([id,schema])=>({id,description:id==='sandbox_exec'?'Execute a Linux sandbox command in a run-owned tmux session; return actual exit status, bounded output, timeout and truncation.':'Manage only this active agent run’s Linux tmux terminals. Owner terminals are separate.',inputSchema:z.toJSONSchema(schema) as Record<string,unknown>,location:'sandbox',requiredPermissions:[id==='sandbox_exec'?'sandbox:exec':'terminal:use']}));
export const shellQuote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
export const tmuxArgs=(...args:string[])=>['tmux','-S',terminalSocket,...args];
export const terminalName=(id:string)=>'aos_'+z.uuid().parse(id).replaceAll('-','');
export const nodeScript=(code:string,...args:string[])=>['/usr/local/bin/node','-e',code,...args];
export const terminalInit=nodeScript("require('node:fs').mkdirSync(process.argv[1],{recursive:true,mode:448})",terminalRoot);

export function transcriptPipe(id:string):string{return nodeScript(String.raw`const fs=require('node:fs'),path=require('node:path');const dir=process.argv[1],id=process.argv[2];fs.mkdirSync(dir,{recursive:true,mode:448});const file=fs.openSync(path.join(dir,id+'.log'),'a',384);let bytes=fs.fstatSync(file).size;process.stdin.on('data',data=>{const remain=Math.max(0,1048576-bytes);if(remain){const part=data.subarray(0,remain);fs.writeSync(file,part);bytes+=part.length}if(data.length>remain)fs.writeFileSync(path.join(dir,id+'.truncated'),'1',{mode:384})});process.stdin.on('end',()=>fs.closeSync(file));`,terminalRoot+'/transcripts',z.uuid().parse(id)).map(shellQuote).join(' ');}
export function transcriptRead(id:string):string[]{return nodeScript(String.raw`const fs=require('node:fs'),path=require('node:path');const [dir,id]=process.argv.slice(1);let output='';try{output=fs.readFileSync(path.join(dir,id+'.log'),'utf8')}catch(e){if(e.code!=='ENOENT')throw e}process.stdout.write(JSON.stringify({output,output_truncated:fs.existsSync(path.join(dir,id+'.truncated'))}))`,terminalRoot+'/transcripts',z.uuid().parse(id));}

// The wrapper owns a detached command process group. A completed shell is not
// enough: remaining descendants are terminated before a quiescent result exists.
export function commandPrepare(id:string,command:string,cwd:string,timeoutMs:number):string[]{return nodeScript(String.raw`const fs=require('node:fs'),path=require('node:path');const [dir,command,cwd,timeout]=process.argv.slice(1);fs.mkdirSync(dir,{recursive:true,mode:448});fs.writeFileSync(path.join(dir,'request.json'),JSON.stringify({command,cwd,timeout:Number(timeout)}),{mode:384})`,terminalRoot+'/'+z.uuid().parse(id),command,cwd,String(timeoutMs));}
// OpenShell rejects negative-PID kill calls. Enumerate the command's group and
// recheck each Linux start stamp and membership before signalling a positive PID.
const commandProcesses=String.raw`
const stat=pid=>{try{const text=fs.readFileSync('/proc/'+pid+'/stat','utf8'),fields=text.slice(text.lastIndexOf(')')+2).split(' ');return {pid,state:fields[0],parent:Number(fields[1]),group:Number(fields[2]),start:fields[19]}}catch(e){if(e.code==='ENOENT')return null;throw e}};
const members=group=>{const found=[];for(const name of fs.readdirSync('/proc')){if(!/^\d+$/.test(name))continue;const value=stat(Number(name));if(value&&value.group===group&&value.state!=='Z'&&value.state!=='X')found.push(value)}return found};
const send=(member,signal)=>{const current=stat(member.pid);if(!current||current.state==='Z'||current.state==='X')return;if(current.start!==member.start||current.group!==member.group)throw Error('Process identity changed before signal');try{process.kill(member.pid,signal)}catch(e){if(e.code!=='ESRCH')throw e}};
const stopGroup=async record=>{if(!Number.isInteger(record.pid)||record.pid<=0||!record.start)throw Error('Command process identity is unavailable');const leader=stat(record.pid);if(leader&&leader.start!==record.start)throw Error('Command group leader PID was reused');const signal=sig=>{for(const member of members(record.pid))send(member,sig)};if(members(record.pid).length){signal('SIGTERM');const until=Date.now()+5000;while(members(record.pid).length&&Date.now()<until)await delay(50);if(members(record.pid).length){signal('SIGKILL');const untilKill=Date.now()+2000;while(members(record.pid).length&&Date.now()<untilKill)await delay(50)}}return members(record.pid).length===0};
`;
export function commandLaunch(id:string):string {
 const script=String.raw`
const fs=require('node:fs'),cp=require('node:child_process'),path=require('node:path'),delay=require('node:timers/promises').setTimeout;
const dir=process.argv[1];const {command,cwd,timeout}=JSON.parse(fs.readFileSync(path.join(dir,'request.json'),'utf8'));
${commandProcesses}
let bytes=0,truncated=false,timedOut=false,cancelled=false,finished=false,child,timer,record,stopping,closed=false;const cap=1048576,chunks=[];
const stop=()=>stopping??=(record?.pid?stopGroup(record):Promise.resolve(true));
async function finish(code,signal,error){if(finished)return;finished=true;clearTimeout(timer);let quiescent=false;try{quiescent=await stop();const until=Date.now()+2000;while(child&&!closed&&Date.now()<until)await delay(20);if(child&&!closed){quiescent=false;error??='Command output streams did not close'}}catch(e){error=e.message}fs.writeFileSync(path.join(dir,'output'),Buffer.concat(chunks),{mode:384});const result=JSON.stringify({exit_code:code,signal,error,timed_out:timedOut,cancelled,output_truncated:truncated,quiescent});fs.writeFileSync(path.join(dir,'result.tmp'),result,{mode:384});fs.renameSync(path.join(dir,'result.tmp'),path.join(dir,'result.json'));process.exit(quiescent?0:1)}
try{
 const root=fs.realpathSync('/sandbox/work'),real=fs.realpathSync(cwd);if(real!==root&&!real.startsWith(root+'/'))throw Error('cwd escapes work');
 child=cp.spawn('/bin/bash',['--noprofile','--norc','-c',command],{cwd:real,detached:true,stdio:['ignore','pipe','pipe'],env:{...process.env,TERM:'xterm-256color'}});
 record={pid:child.pid,start:child.pid?stat(child.pid)?.start:undefined,wrapper:process.pid,wrapperStart:stat(process.pid).start};
 fs.writeFileSync(path.join(dir,'process.tmp'),JSON.stringify(record),{mode:384});fs.renameSync(path.join(dir,'process.tmp'),path.join(dir,'process.json'));
 const requestStop=()=>{void stop().catch(error=>{void finish(child.exitCode,child.signalCode,error.message)})};
 timer=setTimeout(()=>{timedOut=true;requestStop()},Number(timeout));
 process.on('SIGTERM',()=>{cancelled=true;requestStop()});process.on('SIGINT',()=>{cancelled=true;requestStop()});
 const collect=data=>{const remain=cap-bytes;if(data.length>remain)truncated=true;if(remain>0){const part=data.subarray(0,remain);chunks.push(part);bytes+=part.length;process.stdout.write(part)}};
 child.stdout.on('data',collect);child.stderr.on('data',collect);
 child.on('error',error=>{void finish(null,null,error.message)});child.on('exit',(code,signal)=>{void finish(code,signal)});child.on('close',()=>{closed=true});
}catch(error){void finish(null,null,error.message)}
`;
 return nodeScript(script,terminalRoot+'/'+z.uuid().parse(id)).map(shellQuote).join(' ');
}

export function commandResult(id:string):string[]{return nodeScript(String.raw`const fs=require('node:fs');${commandProcesses}const p=process.argv[1];const read=()=>{try{const result=JSON.parse(fs.readFileSync(p+'/result.json','utf8'));result.output=fs.readFileSync(p+'/output','utf8');return result}catch(e){if(e.code!=='ENOENT')throw e;return null}};let result=read();if(!result){let lost=false;try{const record=JSON.parse(fs.readFileSync(p+'/process.json','utf8')),wrapper=stat(record.wrapper);lost=!wrapper||wrapper.state==='Z'||wrapper.state==='X'||wrapper.start!==record.wrapperStart}catch(error){if(error.code!=='ENOENT')throw error}result=read()??{pending:true,lost}}process.stdout.write(JSON.stringify(result))`,terminalRoot+'/'+z.uuid().parse(id));}

export function commandCancel(id:string):string[]{return nodeScript(String.raw`const fs=require('node:fs'),delay=require('node:timers/promises').setTimeout;${commandProcesses}const p=process.argv[1];(async()=>{try{try{if(JSON.parse(fs.readFileSync(p+'/result.json','utf8')).quiescent)return}catch(e){if(e.code!=='ENOENT')throw e}const record=JSON.parse(fs.readFileSync(p+'/process.json','utf8'));if(!Number.isInteger(record.pid)||record.pid<=0||!record.start)throw Error('Command process identity is unavailable');const wrapper=stat(record.wrapper);if(wrapper){if(wrapper.start!==record.wrapperStart)throw Error('Command wrapper PID was reused');send(wrapper,'SIGTERM')}if(!await stopGroup(record))process.exitCode=2}catch(error){process.stderr.write(error.message);process.exitCode=2}})()`,terminalRoot+'/'+z.uuid().parse(id));
}

// Kill only descendants of this tmux pane, never the tmux server or other panes.
export function killPaneTree(pid:number):string[]{return nodeScript(String.raw`const fs=require('node:fs'),delay=require('node:timers/promises').setTimeout;${commandProcesses}const root=Number(process.argv[1]),parents=new Map();for(const name of fs.readdirSync('/proc')){if(!/^\d+$/.test(name))continue;const value=stat(Number(name));if(value)parents.set(value.pid,value)}const owned=new Map();if(parents.has(root))owned.set(root,parents.get(root));let changed=true;while(changed){changed=false;for(const [pid,value] of parents)if(owned.has(value.parent)&&!owned.has(pid)){owned.set(pid,value);changed=true}}const alive=()=>{for(const value of owned.values()){const current=stat(value.pid);if(current&&current.start===value.start&&current.state!=='Z'&&current.state!=='X')return true}return false};(async()=>{try{for(const value of [...owned.values()].reverse())send(value,'SIGTERM');const until=Date.now()+5000;while(alive()&&Date.now()<until)await delay(50);if(alive()){for(const value of [...owned.values()].reverse())send(value,'SIGKILL');const untilKill=Date.now()+2000;while(alive()&&Date.now()<untilKill)await delay(50)}if(alive())process.exitCode=2}catch(error){process.stderr.write(error.message);process.exitCode=2}})()`,String(z.number().int().positive().parse(pid)));}
