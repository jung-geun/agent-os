import {test} from 'vitest';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {InputSchemas,ResourceInput,ToolIdSchema,Tools,parseInput,validateResource} from '../../apps/host-bridge/src/registry.ts';
import {Invocation} from '../../apps/host-bridge/src/protocol.ts';
import {sshFingerprint} from '../../apps/host-bridge/src/ssh.ts';

function hostKey(){
 const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
 return {type:'ssh-ed25519',key,fingerprint:sshFingerprint(key)};
}

test('ssh_exec is a registered host-bridge adapter bound to ssh resources and the host:invoke grant',()=>{
 assert.equal(ToolIdSchema.parse('ssh_exec'),'ssh_exec');
 const tool=Tools.find(item=>item.id==='ssh_exec');assert.ok(tool);
 assert.equal(tool.adapter,'ssh_exec');assert.equal(tool.resourceKind,'ssh');assert.equal(tool.requiredGrant,'host:invoke');
 assert.ok(tool.maxOutputBytes<=1024*1024);assert.ok(tool.timeoutMs>=120_000);
 // The bridge protocol admits the tool id, so bridge journals and authorizations carry it.
 assert.equal(Invocation.shape.tool_id.parse('ssh_exec'),'ssh_exec');
});

test('ssh_exec input is an argv array with bounded limits, never a shell string or an agent-chosen destination',()=>{
 const valid=parseInput('ssh_exec',{alias:'prod',argv:['uname','-a']});
 assert.deepEqual(valid,{alias:'prod',argv:['uname','-a'],timeoutMs:30000,maxOutput:65536});
 for(const input of [
  {alias:'prod',argv:'uname -a; rm -rf /'},
  {alias:'prod',argv:[]},
  {alias:'prod',argv:Array.from({length:65},()=>'x')},
  {alias:'prod',argv:['ok','']},
  {alias:'prod',argv:['nul\0byte']},
  {alias:'-oProxyCommand=sh',argv:['true']},
  {alias:'prod;id',argv:['true']},
  {alias:'user@evil.example',argv:['true']},
  {alias:'prod',argv:['true'],host:'evil.example'},
  {alias:'prod',argv:['true'],timeoutMs:120_001},
  {alias:'prod',argv:['true'],maxOutput:2*1024*1024},
 ])assert.equal(InputSchemas.ssh_exec.safeParse(input).success,false,JSON.stringify(input));
});

test('ssh resources hold only non-secret fields and the pinned public host key',async()=>{
 const config={kind:'ssh',alias:'prod',label:'Production',user:'deploy',host:'192.0.2.10',port:2222,source:'manual',hostKey:hostKey()};
 assert.deepEqual(await validateResource(config),config);
 for(const extra of [{password:'never'},{privateKey:'-----BEGIN OPENSSH PRIVATE KEY-----'},{passphrase:'never'},{identityFile:'/Users/me/.ssh/id_ed25519'}])assert.equal(ResourceInput.safeParse({...config,...extra}).success,false);
 assert.equal(ResourceInput.safeParse({...config,hostKey:{...config.hostKey,fingerprint:'MD5:aa'}}).success,false);
 for(const host of ['-oProxyCommand=sh','evil host','a;b','$(id)'])assert.equal(ResourceInput.safeParse({...config,host}).success,false,host);
});

test('tool identity is the SHA-256 of the shipped bridge executable and fails closed without it',async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path'),{createHash}=await import('node:crypto');
 const {configureBridgeBinary,bridgeImplementationHash}=await import('../../apps/host-bridge/src/registry.ts');
 const directory=await mkdtemp(join(tmpdir(),'agentos-bridge-identity-'));
 try{
  const first=join(directory,'first'),second=join(directory,'second');await writeFile(first,'first build');await writeFile(second,'second build');
  configureBridgeBinary(first);
  const before=Tools.map(tool=>({id:tool.id,version:tool.version,implementationHash:tool.implementationHash,contentHash:tool.contentHash}));
  assert.equal(bridgeImplementationHash(),createHash('sha256').update('first build').digest('hex'));
  assert.ok(before.every(tool=>tool.implementationHash===bridgeImplementationHash()&&tool.version==='1-'+bridgeImplementationHash().slice(0,16)));
  configureBridgeBinary(second);
  // A different build is a different implementation: versions and content hashes change, so earlier grants stop matching.
  assert.ok(Tools.every((tool,index)=>tool.implementationHash!==before[index]!.implementationHash&&tool.version!==before[index]!.version&&tool.contentHash!==before[index]!.contentHash));
  configureBridgeBinary(join(directory,'missing'));
  assert.throws(()=>bridgeImplementationHash(),{code:'runtime_unavailable'});
  assert.throws(()=>Tools[0]!.contentHash,{code:'runtime_unavailable'});
 }finally{
  await rm(directory,{recursive:true,force:true});
  // Restore the fixture configured by tests/setup-bridge-binary.ts for later tests in this file.
  const {fixtureBridgeBinary}=await import('../setup-bridge-binary.ts');configureBridgeBinary(fixtureBridgeBinary);
 }
});
