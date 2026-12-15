import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { test } from 'vitest';
import { AuthProcess } from '../../packages/runner/src/native-auth/process.ts';

// On Linux AuthProcess starts every command through the sandbox image's PDEATHSIG launcher (packages/runner/src/native-auth/process.ts);
// that helper (infra/native-auth-exec) is installed only in the agent sandbox image, so a plain Linux host cannot run this one.
const launcher = process.platform !== 'linux' || existsSync('/usr/local/libexec/agent-os/native-auth-exec');
test.skipIf(!launcher)('native signal EPERM never becomes positive process-exit evidence',async()=>{
 const process=new AuthProcess('/bin/sleep',['30'],'/tmp',{PATH:'/usr/bin:/bin'});
 const child=process.child;await once(child,'spawn');const kill=child.kill.bind(child);
 let completed=false;void process.done.then(()=>{completed=true;});
 try{
  child.kill=()=>{child.emit('error',Object.assign(new Error('kill EPERM'),{code:'EPERM',syscall:'kill'}));return false;};
  await assert.rejects(process.stop(),error=>Boolean(error&&typeof error==='object'&&'code'in error&&error.code==='operation_uncertain'));
  await delay(20);assert.equal(completed,false,'a signalling error is not an exited process');
  assert.equal(child.exitCode,null);assert.equal(child.signalCode,null);
 }finally{child.kill=kill;kill('SIGKILL');await process.done;}
 assert.equal(completed,true);
});

test('native failed spawn completes only after close without an owned PID',async()=>{
 const process=new AuthProcess('/bin/sleep',['30'],'/agent-os-missing-directory',{PATH:'/usr/bin:/bin'});
 assert.notEqual(await process.done,0);assert.equal(process.child.pid,undefined);await process.stop();
});
