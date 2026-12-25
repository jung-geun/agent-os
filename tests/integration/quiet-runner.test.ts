import {spawn} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {expect,it} from 'vitest';

it('keeps PID/deadline for a silent runner, snapshots only after output and masks the final bytes',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'quiet-job-')),file=(name:string)=>join(dir,name);
 const runner=spawn(process.execPath,[join(import.meta.dirname,'../../apps/control/src/native-job-runner.mjs')],{cwd:dir,detached:true,stdio:['pipe','ignore','inherit']});
 const exit=new Promise(resolve=>runner.once('close',resolve));
 try{
  runner.stdin.end(JSON.stringify({keep:true,dir,cwd:dir,file:'/bin/sh',env:{PATH:'/usr/bin:/bin'},args:['-c','while [ ! -e go ]; do sleep .1; done; echo private-example; sleep 1.2; echo final-bytes'],mask:[['private-example','[masked]']],stdin:'ignore',timeoutMs:8000})+'\n');
  for(let i=0;i<30&&!await readFile(file('pid.json')).catch(()=>null);i++)await pause(100);
  expect(JSON.parse(await readFile(file('pid.json'),'utf8')).pid).toBe(runner.pid);
  await pause(1100);await expect(readFile(file('output.txt'))).rejects.toMatchObject({code:'ENOENT'});
  await writeFile(file('go'),'');
  expect(await exit).toBe(0);expect(await readFile(file('output.txt'),'utf8')).toBe('[masked]\nfinal-bytes\n');
  expect(JSON.parse(await readFile(file('exit.json'),'utf8'))).toMatchObject({code:0,timedOut:false});
 }finally{if(runner.exitCode===null&&runner.signalCode===null&&runner.pid)try{process.kill(-runner.pid,'SIGKILL');}catch{}await exit;await rm(dir,{recursive:true,force:true});}
},15_000);
