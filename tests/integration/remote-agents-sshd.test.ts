import {test} from 'vitest';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import type {Principal} from '@agent-os/contracts';
import {knownHostsLine,parseHostKeys,sshEnvironment} from '../../apps/host-bridge/src/ssh.ts';
import {RemoteAgentService} from '../../apps/control/src/remote-agents.ts';
import {SshRemoteShell} from '../../apps/control/src/remote-agents-ssh.ts';

/*
 * One real SSH round trip: an Alpine container with sshd and a stand-in `openclaw` command, reached through SshRemoteShell (the production
 * sshExecArgv: pinned host key, BatchMode, publickey only, no forwarding). Detection, send, config masking and a management command run for real.
 * Skipped when Docker is not usable (REMOTE_AGENTS_SSHD=0 skips it too). Needs network for `apk add openssh-server` on first use.
 */

const run=promisify(execFile);
const owner:Principal={id:'owner-1',kind:'owner',permissions:[],prefixes:[]};
async function dockerReady(){if(process.env.REMOTE_AGENTS_SSHD==='0')return false;try{await run('docker',['info','--format','{{.ServerVersion}}'],{timeout:10_000});return true;}catch{return false;}}
const FAKE_OPENCLAW=`#!/bin/sh
case "$1" in
 --version) echo "OpenClaw 2026.12.1 (fake)" ;;
 gateway) if [ "$2" = status ]; then exit 1; fi; echo "gateway $2 ok" ;;
 agent) msg=$(cat); sid=""; while [ $# -gt 0 ]; do [ "$1" = --session-id ] && sid=$2; shift; done; printf '{"payloads":[{"text":"echo: %s"}],"meta":{},"sessionId":"%s"}\\n' "$msg" "$sid" ;;
 logs) echo "log line 1"; echo "log line 2" ;;
esac
`;

test.skipIf(!await dockerReady())('real sshd: detection, send, masked config and a management command over SSH exec only', {timeout:240_000}, async()=>{
 const dir=await mkdtemp(join(tmpdir(),'agentos-ra-sshd-'));let container='';
 try{
  await run('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-C','agentos-test','-f',join(dir,'id')]);
  const pub=(await readFile(join(dir,'id.pub'),'utf8')).trim();
  const setup=['set -e','apk add --no-cache openssh-server >/dev/null','ssh-keygen -A >/dev/null','adduser -D -s /bin/sh ubuntu','sed -i "s/^ubuntu:!/ubuntu:*/" /etc/shadow',
   'mkdir -p /home/ubuntu/.ssh /home/ubuntu/.openclaw','printf "%s\\n" "$PUB" > /home/ubuntu/.ssh/authorized_keys','printf "%s" "$FAKE" > /usr/local/bin/openclaw','chmod 755 /usr/local/bin/openclaw',
   'printf "{\\n  gateway: {\\n    port: 18789,\\n    auth: { mode: \\"token\\", token: \\"secret-gateway-token-xyz\\" },\\n  },\\n}\\n" > /home/ubuntu/.openclaw/openclaw.json',
   'chown -R ubuntu /home/ubuntu','chmod 700 /home/ubuntu/.ssh','chmod 600 /home/ubuntu/.ssh/authorized_keys','exec /usr/sbin/sshd -D -e'].join('\n');
  container=(await run('docker',['run','-d','--rm','-e','PUB='+pub,'-e','FAKE='+FAKE_OPENCLAW,'-p','127.0.0.1::22','alpine:3','sh','-c',setup],{timeout:60_000})).stdout.trim();
  const port=Number((await run('docker',['port',container,'22'])).stdout.trim().split(':').pop());
  let key;
  for(let attempt=0;attempt<90&&!key;attempt++){
   const scanned=await run('/usr/bin/ssh-keyscan',['-T','3','-p',String(port),'-t','ed25519','127.0.0.1'],{timeout:10_000}).catch(()=>({stdout:''}));
   key=parseHostKeys(scanned.stdout).find(item=>item.type==='ssh-ed25519');
   if(!key)await new Promise(resolve=>setTimeout(resolve,1000));
  }
  assert.ok(key,'sshd did not come up');
  const config={kind:'ssh' as const,alias:'dockertest',label:'docker sshd',user:'ubuntu',host:'127.0.0.1',port,source:'manual' as const,hostKey:{type:'ssh-ed25519' as const,key:key.key,fingerprint:key.fingerprint}};
  const knownHosts=join(dir,'pinned.known_hosts');await writeFile(knownHosts,knownHostsLine(config),{mode:0o600});
  const hostId=randomUUID();
  const shell=new SshRemoteShell({
   remoteAgentHosts:async()=>[{id:hostId,alias:config.alias,label:config.label,user:config.user,host:config.host,port,source:'manual',hostKey:{type:config.hostKey.type,fingerprint:config.hostKey.fingerprint},auth:'agentos-key',revision:1,createdAt:new Date()}],
   commandContext:async()=>({config,revision:1,auth:'agentos-key' as const,env:sshEnvironment(false,process.env),extra:{identityFile:join(dir,'id')},knownHosts}),
   trackedRun:async(signal:AbortSignal|undefined,work:(signal:AbortSignal)=>Promise<unknown>)=>work(signal??new AbortController().signal),
  } as never);
  const files=new Map<string,string>();
  const service=new RemoteAgentService({store:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},shell,sourceRoot:dir});
  const detected=await service.detect(owner,hostId);
  assert.equal(detected.detection.ok,true,String(detected.detection.error));
  assert.equal(detected.detection.os,'Linux');assert.equal(detected.detection.user,'ubuntu');
  const oc=detected.detection.agents.openclaw;
  assert.deepEqual([oc.installed,oc.version,oc.port,oc.config],[true,'2026.12.1',18789,'/home/ubuntu/.openclaw/openclaw.json']);
  const agent=detected.agents.find(item=>item.kind==='openclaw')!;
  const answer=await service.sendWait((await service.send({owner},agent.id,{message:'hello from AgentOS 안녕'})).id);
  assert.equal(answer.state,'succeeded',String(answer.error));assert.equal(answer.text,'echo: hello from AgentOS 안녕');assert.match(answer.sessionId!,/^agentos-/);
  const configView=await service.config(owner,agent.id);
  assert.equal(configView.output.includes('secret-gateway-token-xyz'),false);assert.match(configView.output,/port: 18789/);
  const started=await service.manage({owner},agent.id,{action:'start'});
  assert.equal(started.ok,true);assert.match(started.output,/gateway start ok/);
  const logs=await service.logs(owner,agent.id,{lines:'2'});
  assert.match(logs.output,/log line 2/);
  // Nothing on the container listens besides sshd: AgentOS opened no port.
  const listening=(await run('docker',['exec',container,'netstat','-tln'])).stdout;
  assert.deepEqual(listening.split('\n').filter(line=>/LISTEN/.test(line)).map(line=>line.trim().split(/\s+/)[3]).sort(),['0.0.0.0:22',':::22']);
 }finally{
  if(container)await run('docker',['rm','-f',container]).catch(()=>{});
  await rm(dir,{recursive:true,force:true});
 }
});
