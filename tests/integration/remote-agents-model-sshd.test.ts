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
import {SshRemoteShell,runWithStdin} from '../../apps/control/src/remote-agents-ssh.ts';
import type {RemoteModelSource} from '../../apps/control/src/remote-agents-models.ts';

/*
 * "모델 연결" over a real SSH channel (Alpine sshd, BusyBox sh/awk/mktemp, a stand-in `hermes`): the approved plan writes the key into
 * ~/.hermes/.env (0600, other lines kept) and the key travels only as the key step's stdin — it is in no ssh argv and no remote argv.
 * Skipped without Docker (REMOTE_AGENTS_SSHD=0 skips too). Needs network for `apk add openssh-server` on first use.
 */

const run=promisify(execFile);
const owner:Principal={id:'owner-1',kind:'owner',permissions:[],prefixes:[]};
const FAKE_KEY='AQ.Fake.Remote.Key.ssh:42';
async function dockerReady(){if(process.env.REMOTE_AGENTS_SSHD==='0')return false;try{await run('docker',['info','--format','{{.ServerVersion}}'],{timeout:10_000});return true;}catch{return false;}}
const FAKE_HERMES=`#!/bin/sh
echo "$*" >> "$HOME/hermes-argv.log"
case "$1 $2" in
 "--version ") echo "Hermes Agent v0.24.1 (fake)" ;;
 "config set") echo "$3: $4" >> "$HOME/.hermes/config.yaml" ;;
 "config get") grep "^$3: " "$HOME/.hermes/config.yaml" | tail -n 1 | cut -d" " -f2 ;;
esac
`;

test.skipIf(!await dockerReady())('real sshd: a Hermes model plan writes ~/.hermes/.env 0600 with the key from stdin only', {timeout:240_000}, async()=>{
 const dir=await mkdtemp(join(tmpdir(),'agentos-rm-sshd-'));let container='';
 try{
  await run('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-C','agentos-test','-f',join(dir,'id')]);
  const pub=(await readFile(join(dir,'id.pub'),'utf8')).trim();
  const setup=['set -e','apk add --no-cache openssh-server >/dev/null','ssh-keygen -A >/dev/null','adduser -D -s /bin/sh ubuntu','sed -i "s/^ubuntu:!/ubuntu:*/" /etc/shadow',
   'mkdir -p /home/ubuntu/.ssh /home/ubuntu/.hermes','printf "%s\\n" "$PUB" > /home/ubuntu/.ssh/authorized_keys','printf "%s" "$FAKE" > /usr/local/bin/hermes','chmod 755 /usr/local/bin/hermes',
   'printf "# keep\\nOPENAI_API_KEY=old\\nAPI_SERVER_PORT=8642\\n" > /home/ubuntu/.hermes/.env','chmod 644 /home/ubuntu/.hermes/.env',
   'chown -R ubuntu /home/ubuntu','chmod 700 /home/ubuntu/.ssh','chmod 600 /home/ubuntu/.ssh/authorized_keys','exec /usr/sbin/sshd -D -e'].join('\n');
  container=(await run('docker',['run','-d','--rm','-e','PUB='+pub,'-e','FAKE='+FAKE_HERMES,'-p','127.0.0.1::22','alpine:3','sh','-c',setup],{timeout:60_000})).stdout.trim();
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
  const hostId=randomUUID(),argvs:string[][]=[];
  const shell=new SshRemoteShell({
   remoteAgentHosts:async()=>[{id:hostId,alias:config.alias,label:config.label,user:config.user,host:config.host,port,source:'manual',hostKey:{type:config.hostKey.type,fingerprint:config.hostKey.fingerprint},auth:'agentos-key',revision:1,createdAt:new Date()}],
   commandContext:async()=>({config,revision:1,auth:'agentos-key' as const,env:sshEnvironment(false,process.env),extra:{identityFile:join(dir,'id')},knownHosts}),
   trackedRun:async(signal:AbortSignal|undefined,work:(signal:AbortSignal)=>Promise<unknown>)=>work(signal??new AbortController().signal),
  } as never,(program,args,options)=>{argvs.push([program,...args]);assert.equal(JSON.stringify(options.env).includes(FAKE_KEY),false,'no key in the ssh environment');return runWithStdin(program,args,options);});
  const connectionId=randomUUID();let reads=0;
  const models:RemoteModelSource={connections:async()=>({items:[{id:connectionId,providerId:'openai',label:'회사 키',methodId:'api-key',status:'configured',models:[{id:'gpt-5.4'}]}]}),remoteApiKey:async()=>{reads++;return {providerId:'openai',label:'회사 키',key:FAKE_KEY};}};
  const files=new Map<string,string>();
  const service=new RemoteAgentService({store:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},shell,sourceRoot:dir,models});
  const detected=await service.detect(owner,hostId);
  assert.equal(detected.detection.agents.hermes.installed,true,String(detected.detection.error));
  const plan=await service.preparePlan(owner,{hostId,kind:'hermes',action:'model',connectionId});
  let job=await service.approvePlan(owner,plan.id,{hash:plan.hash});
  for(let index=0;index<200&&job.state==='running';index++){await new Promise(resolve=>setTimeout(resolve,100));job=await service.jobView(job.id);}
  assert.equal(job.state,'succeeded',job.error+'\n'+job.log.join('\n'));
  assert.equal(reads,1);
  const remote=async(command:string)=>(await run('docker',['exec','-u','ubuntu',container,'sh','-c',command])).stdout;
  assert.equal(await remote('cat /home/ubuntu/.hermes/.env'),'# keep\nAPI_SERVER_PORT=8642\nOPENAI_API_KEY='+FAKE_KEY+'\n');
  assert.equal((await remote('stat -c %a /home/ubuntu/.hermes/.env')).trim(),'600');
  assert.equal((await remote('ls -A /home/ubuntu/.agentos-remote | wc -l')).trim(),'0','the temporary key file is gone');
  assert.equal((await remote('cat /home/ubuntu/hermes-argv.log')).includes(FAKE_KEY),false);
  assert.match(await remote('cat /home/ubuntu/hermes-argv.log'),/config set model.default gpt-5.4/);
  assert.ok(argvs.length>=5);for(const argv of argvs)assert.equal(argv.join(' ').includes(FAKE_KEY),false,'no key in any ssh argv');
  assert.equal(JSON.stringify({job,files:[...files.values()]}).includes(FAKE_KEY),false);
 }finally{
  if(container)await run('docker',['rm','-f',container]).catch(()=>{});
  await rm(dir,{recursive:true,force:true});
 }
});
