import {test} from 'vitest';
import assert from 'node:assert/strict';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {planSteps,stepScript} from '../../apps/control/src/remote-agents-kinds.ts';

function run(script:string,unitExists:boolean){
 const home=mkdtempSync(join(tmpdir(),'aos-restart-'));
 try{
  const bin=join(home,'.local/bin');mkdirSync(bin,{recursive:true});const log=join(home,'calls.log');
  writeFileSync(join(bin,'systemctl'),'#!/bin/sh\necho "systemctl $*" >> "'+log+'"\n'+(unitExists?'':'[ "$2" = cat ] && exit 1\n')+'exit 0\n');
  writeFileSync(join(bin,'agentos'),'#!/bin/sh\necho "agentos $*" >> "'+log+'"\nexit 0\n');
  chmodSync(join(bin,'systemctl'),0o755);chmodSync(join(bin,'agentos'),0o755);
  const result=spawnSync('bash',['-c',script],{env:{HOME:home,PATH:bin+':/usr/bin:/bin'},encoding:'utf8'});
  let calls:string[]=[];try{calls=readFileSync(log,'utf8').trim().split('\n').map(line=>line.replace(/^(\S+) --home \S+/,'$1'));}catch{/* none */}
  return {code:result.status,calls,stderr:result.stderr};
 }finally{rmSync(home,{recursive:true,force:true});}
}

test('update and install plans restart the systemd unit and wait for readiness',()=>{
 for(const action of ['update','install'] as const){
  const steps=planSteps('agentos',action,{purge:false},'/src');
  const last=action==='update'?steps.find(item=>item.id==='restart')!:steps.find(item=>item.id==='up')!;
  assert.match(last.script,/systemctl --user restart agentos\.service/);
  assert.match(last.script,/aos up/);
  const withUnit=run(stepScript(last),true);
  assert.equal(withUnit.code,0,withUnit.stderr);
  const order=withUnit.calls.filter(call=>/systemctl --user restart|agentos (down|up)/.test(call));
  assert.deepEqual(order,['agentos down','systemctl --user restart agentos.service','agentos up']);
  const without=run(stepScript(last),false);
  assert.equal(without.code,0,without.stderr);
  assert.ok(!without.calls.some(call=>call.includes('restart agentos.service')));
  assert.ok(without.calls.includes('agentos restart'));
 }
});
