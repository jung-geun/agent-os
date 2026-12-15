import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {evaluateVzAdmission} from '../../apps/control/src/vz-admission.ts';
import {sshFingerprint,vzBootstrapSshArgs,VzBaseSetupController,VZ_BASE_GUEST_USER,type VzBaseBootstrap,type VzBaseRegistry,type VzBaseSetupNative,type VzSetupGuest} from '../../apps/control/src/vz-base-setup.ts';
import {VzSandboxService} from '../../apps/control/src/vz-sandbox-service.ts';
import {integrationFixture} from './fixtures.ts';

// Only the destination disk probe is controlled for the real create() regression;
// every other admission function keeps its real implementation.
vi.mock('../../apps/control/src/vz-admission.ts',async importOriginal=>({...await importOriginal<typeof import('../../apps/control/src/vz-admission.ts')>(),readVzFreeDisk:vi.fn(async()=>200*1024**3)}));

const gib=1024**3;
const hostKey='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNvbnRyb2xsZWQtaG9zdC1rZXktZml4dHVyZS1vbmx5';
const png='iVBORw0KGgoAAAANSUhEUgAABQAAAAMgCAYAAAA';
const roots:string[]=[];
afterEach(async()=>{for(const path of roots.splice(0))await rm(path,{recursive:true,force:true});});

async function files(directory:string):Promise<string[]>{
 const found:string[]=[];
 for(const entry of await readdir(directory,{withFileTypes:true})){const path=join(directory,entry.name);if(entry.isDirectory())found.push(...await files(path));else if(entry.isFile())found.push(path);}
 return found;
}
/** Controlled native seam: no network, IPSW, VM, SSH or Apple restore is involved. */
async function harness(overrides:Partial<VzBaseSetupNative>={},writeHostKeyAfterAttempt=1){
 const root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-base-setup-')));roots.push(root);
 await mkdir(join(root,'golden'),{mode:0o700});
 const credentials:{username:string;password:string}[]=[],bootstraps:VzBaseBootstrap[]=[],exited=Promise.withResolvers<number|null>();
 const attestationEntered=Promise.withResolvers<void>(),attestationGate=Promise.withResolvers<void>();let attestationDirectory:string|undefined,attestationAttempts=0;
 const guest:VzSetupGuest={address:Promise.resolve('192.168.64.5'),exited:exited.promise,waitForFirstBootUI:vi.fn(async()=>{}),screenshot:vi.fn(async()=>png),input:vi.fn(async(input,signal)=>{if(input.kind!=='text'||!input.text.includes('host_key.pending'))return;attestationEntered.resolve();if(!signal)throw new Error('attestation signal missing');await Promise.race([attestationGate.promise,aborted(signal)]);if(!attestationDirectory)throw new Error('attestation directory missing');if(++attestationAttempts<writeHostKeyAfterAttempt)return;await writeFile(join(attestationDirectory,'host_key.pub'),`${hostKey} guest-host-key\n`,{mode:0o644});}),stop:vi.fn(async()=>{exited.resolve(0);return 0;})};
 const native={
  admission:vi.fn(async(memoryBytes:number)=>evaluateVzAdmission({hostSupported:true,memory:{level:1,totalBytes:64*gib,availableBytes:32*gib},freeDiskBytes:200*gib,activeSlots:0,requestedMemoryBytes:memoryBytes})),
  freeDisk:vi.fn(async()=>200*gib),
  latest:vi.fn(async()=>({url:'https://updates.cdn-apple.com/fixture/restore.ipsw',buildVersion:'26B123',memoryBytes:4*gib,bytes:18*gib})),
  download:vi.fn(async(_image:unknown,path:string)=>{await writeFile(path,'controlled restore bytes',{mode:0o600});}),
  install:vi.fn(async(_ipsw:string,bundle:string,progress:(fraction:number)=>void)=>{progress(1);await mkdir(bundle,{mode:0o700});await writeFile(join(bundle,'config.json'),'{"macAddress":"02:00:00:00:00:01"}',{mode:0o600});}),
  boot:vi.fn(async(_bundle:string,value:{username:string;password:string;setupId:string;attestationDirectory:string})=>{credentials.push({username:value.username,password:value.password});attestationDirectory=value.attestationDirectory;return guest;}),
  hostKey:vi.fn(async()=>hostKey),
  keypair:vi.fn(async(staging:string)=>{const privateKey=join(staging,'ssh-key');await writeFile(privateKey,'controlled private key fixture',{mode:0o600});return {privateKey,publicKey:'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGZpeHR1cmU agentos-base'};}),
  bootstrap:vi.fn(async(request:VzBaseBootstrap)=>{bootstraps.push(request);}),
  bundle:vi.fn(async()=>({cpuCount:2,memoryBytes:4*gib,diskSizeBytes:64*gib})),
  remove:vi.fn(async(bundle:string)=>{await rm(bundle,{recursive:true,force:true});}),
  terminate:vi.fn(async()=>{}),
  ...overrides,
 } satisfies VzBaseSetupNative;
 const rows=new Map<string,{pending:boolean;image?:unknown}>();
 const registry={begin:vi.fn(async(id:string)=>{rows.set(id,{pending:true});}),complete:vi.fn(async(id:string,image:unknown)=>{rows.set(id,{pending:false,image});}),pending:vi.fn(async(id:string)=>rows.get(id)?.pending??true),abandon:vi.fn(async(id:string)=>{if(rows.get(id)?.pending)rows.delete(id);})} satisfies VzBaseRegistry;
 const controller=new VzBaseSetupController(root,native,registry);
 return {root,native,registry,rows,guest,credentials,bootstraps,controller,attestationEntered:attestationEntered.promise,attest:()=>attestationGate.resolve(),ok:async()=>{}};
}
const absent=async(path:string)=>{await expect(lstat(path)).rejects.toMatchObject({code:'ENOENT'});};
const aborted=(signal:AbortSignal)=>{const {promise,reject}=Promise.withResolvers<never>(),fail=()=>reject(new Error('aborted'));if(signal.aborted)fail();else signal.addEventListener('abort',fail,{once:true});return promise;};

describe('One-time default macOS base setup (controlled native seam)',()=>{
 it('admits measured capacity before any download, install, receipt or registry effect',async()=>{
  const memory=await harness({admission:vi.fn(async()=>evaluateVzAdmission({hostSupported:true,memory:{level:1,totalBytes:64*gib,availableBytes:32*gib},freeDiskBytes:12*gib,activeSlots:0,requestedMemoryBytes:4*gib}))});
  await expect(memory.controller.start('owner',memory.ok)).rejects.toMatchObject({code:'capacity_exceeded',message:'Insufficient disk space on the VM destination filesystem.'});
  expect(memory.controller.blocker()).toBe('Insufficient disk space on the VM destination filesystem.');
  const disk=await harness({freeDisk:vi.fn(async()=>60*gib)});
  await expect(disk.controller.start('agent',disk.ok)).rejects.toMatchObject({code:'capacity_exceeded',message:expect.stringMatching(/^Insufficient disk space on the VM destination filesystem: 72\.0 GiB free required .* 60\.0 GiB available\.$/)});
  for(const h of [memory,disk]){
   for(const step of ['download','install','boot','bootstrap'] as const)expect(h.native[step]).not.toHaveBeenCalled();
   expect(h.registry.begin).not.toHaveBeenCalled();expect(h.controller.status()).toBeNull();await absent(join(h.root,'base-setup.json'));
  }
 });
 it('refuses before effects when the caller preconditions (runtime, existing base, approval) fail',async()=>{
  const h=await harness(),refusal=Object.assign(new Error('base exists'),{code:'conflict'});
  await expect(h.controller.start('owner',async()=>{throw refusal;})).rejects.toBe(refusal);
  expect(h.native.latest).not.toHaveBeenCalled();expect(h.native.download).not.toHaveBeenCalled();await absent(join(h.root,'base-setup.json'));
 });
 it('is single-flight: concurrent and repeated starts converge on one job and one download',async()=>{
  const gate=Promise.withResolvers<void>(),h=await harness({download:vi.fn(async(_image:unknown,path:string,_progress:unknown,signal:AbortSignal)=>{await writeFile(path,'partial',{mode:0o600});await Promise.race([gate.promise,aborted(signal)]);})});
  const [one,two]=await Promise.all([h.controller.start('owner',h.ok),h.controller.start('agent',h.ok)]);
  expect(one.id).toBe(two.id);expect(one.phase).toBe('downloading');
  expect((await h.controller.start('owner',h.ok)).id).toBe(one.id);
  expect(h.native.latest).toHaveBeenCalledTimes(1);expect(h.native.download).toHaveBeenCalledTimes(1);expect(h.registry.begin).toHaveBeenCalledTimes(1);
  expect(h.controller.active()).toBe(true);
  await h.controller.cancel(one.id);
 });
 it('cancels an in-flight download and removes exactly its own artifacts',async()=>{
  const h=await harness({download:vi.fn(async(_image:unknown,path:string,_progress:unknown,signal:AbortSignal)=>{await writeFile(path,'partial',{mode:0o600});await aborted(signal);})});
  const started=await h.controller.start('owner',h.ok);await vi.waitFor(()=>expect(h.native.download).toHaveBeenCalled());
  const result=await h.controller.cancel(started.id);
  expect(result).toMatchObject({phase:'cancelled',error:null});expect(h.native.install).not.toHaveBeenCalled();
  await absent(join(h.root,'base-setup',started.id));await absent(join(h.root,'base-setup.json'));
  expect(h.registry.abandon).toHaveBeenCalledTimes(1);expect(h.rows.size).toBe(0);expect(h.controller.active()).toBe(false);
 });
 it('re-admits capacity immediately before the first boot and never boots on a stale measurement',async()=>{
  const h=await harness();let calls=0;
  vi.mocked(h.native.admission).mockImplementation(async(memoryBytes:number)=>evaluateVzAdmission({hostSupported:true,memory:{level:1,totalBytes:64*gib,availableBytes:++calls===1?32*gib:2*gib},freeDiskBytes:200*gib,activeSlots:0,requestedMemoryBytes:memoryBytes}));
  const started=await h.controller.start('owner',h.ok);
  await vi.waitFor(()=>expect(h.controller.status()?.phase).toBe('failed'));
  expect(h.controller.status()?.error).toBe('Insufficient host memory for requested guest memory plus 1 GiB host reserve.');
  expect(h.native.install).toHaveBeenCalledTimes(1);expect(h.native.boot).not.toHaveBeenCalled();expect(h.native.remove).toHaveBeenCalledTimes(1);
  await absent(join(h.root,'base-setup',started.id));await absent(join(h.root,'base-setup.json'));
 });
 it('normalizes the private guest trash directory before cancelling and removing staging',async()=>{
  const h=await harness(),started=await h.controller.start('owner',h.ok);
  await h.attestationEntered;
  const staging=join(h.root,'base-setup',started.id),attestation=vi.mocked(h.native.boot).mock.calls[0]![1].attestationDirectory,trash=join(attestation,'.Trashes');
  await mkdir(join(trash,'501'),{recursive:true,mode:0o700});
  await writeFile(join(trash,'501','temporary'),'guest trash entry',{mode:0o600});
  await chmod(trash,0o1713);
  expect((await stat(trash)).mode&0o7777).toBe(0o1713);
  const result=await h.controller.cancel(started.id);
  expect(result.phase).toBe('cancelled');
  await absent(staging);
  await absent(join(h.root,'base-setup.json'));
 },30_000);
 it('refuses a noncanonical staging path without changing the external attestation directory',async()=>{
  const h=await harness(),started=await h.controller.start('owner',h.ok);
  await h.attestationEntered;
  const staging=join(h.root,'base-setup',started.id),retained=join(h.root,'retained-staging'),external=join(h.root,'external'),externalAttestation=join(external,'attestation');
  await mkdir(externalAttestation,{recursive:true,mode:0o755});await chmod(externalAttestation,0o755);
  await rename(staging,retained);await symlink(external,staging);
  const result=await h.controller.cancel(started.id);
  expect(result.phase).toBe('failed');
  expect((await stat(externalAttestation)).mode&0o777).toBe(0o755);
  expect(h.controller.blocker()).toBeTruthy();
 },30_000);
 it('stops the setup guest and sends no SSH bootstrap password when cancelled during host-key attestation',async()=>{
  const h=await harness(),started=await h.controller.start('owner',h.ok);
  await h.attestationEntered;
  expect(h.controller.status()).toMatchObject({phase:'attesting',screen:true});
  expect(JSON.stringify(h.controller.status())).not.toContain(hostKey);
  const result=await h.controller.cancel(started.id);
  expect(result.phase).toBe('cancelled');expect(h.guest.stop).toHaveBeenCalled();expect(h.native.bootstrap).not.toHaveBeenCalled();
  expect(h.native.remove).toHaveBeenCalledTimes(1);expect(await readdir(join(h.root,'golden'))).toEqual([]);
  await expect(h.controller.screen(started.id)).rejects.toMatchObject({code:'conflict'});
 },30_000);
 it('attests the SSH host key automatically before bootstrap and keeps credentials out of persistent state',async()=>{
  const h=await harness(),started=await h.controller.start('owner',h.ok);
  await h.attestationEntered;
  const password=h.credentials[0]!.password;expect(password.length).toBeGreaterThanOrEqual(40);expect(h.credentials[0]!.username).toBe(VZ_BASE_GUEST_USER);
  const scan=async()=>{for(const path of await files(h.root))expect((await readFile(path)).includes(password)).toBe(false);expect(JSON.stringify(h.controller.status())).not.toContain(password);};
  await scan();
  expect(h.controller.status()).toMatchObject({phase:'attesting',screen:true});
  expect((await h.controller.screen(started.id)).image).toMatchObject({mimeType:'image/png',width:1280,height:800});
  h.attest();
  await vi.waitFor(()=>expect(h.controller.status()?.phase).toBe('ready'));
  expect(h.native.bootstrap).toHaveBeenCalledTimes(1);
  expect(h.bootstraps[0]).toMatchObject({password,hostKey,username:VZ_BASE_GUEST_USER});
  await scan();
  const [bundleId]=await readdir(join(h.root,'golden'));
  expect(h.registry.complete).toHaveBeenCalledWith(bundleId,expect.objectContaining({ssh:{username:VZ_BASE_GUEST_USER,port:22,hostPublicKey:hostKey},cpuCount:2}));
  expect(((await stat(join(h.root,'golden',bundleId!,'ssh-key'))).mode&0o777)).toBe(0o600);
  expect(await readFile(join(h.root,'golden',bundleId!,'known_hosts'),'utf8')).toBe(`aos-vz-${bundleId} ${hostKey}\n`);
  await absent(join(h.root,'base-setup.json'));await absent(join(h.root,'base-setup',started.id));
 },30_000);
 it('retries guest host-key attestation when first terminal input produces no key file',async()=>{
  const h=await harness({},2),started=await h.controller.start('owner',h.ok);
  await h.attestationEntered;h.attest();
  try {
   await vi.waitFor(()=>expect(h.controller.status()?.phase).toBe('ready'),{timeout:15_000});
   expect(h.native.bootstrap).toHaveBeenCalledTimes(1);
   const inputs=vi.mocked(h.guest.input).mock.calls.map(([input])=>input);
   expect(h.guest.waitForFirstBootUI).toHaveBeenCalledTimes(1);
   expect(vi.mocked(h.guest.waitForFirstBootUI).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(h.guest.input).mock.invocationCallOrder[0]!);
   expect(inputs.filter(input=>input.kind==='click'&&input.x===57&&input.y===755)).toHaveLength(1);
   expect(inputs.filter(input=>input.kind==='key'&&input.key==='cmd+shift+u')).toHaveLength(1);
   expect(inputs.filter(input=>input.kind==='key'&&input.key==='cmd+o')).toHaveLength(1);
   expect(inputs.filter(input=>input.kind==='text'&&input.text.includes('host_key.pending'))).toHaveLength(2);
  } finally {
   if(h.controller.active())await h.controller.cancel(started.id);
  }
 },20_000);
 it('never sends bootstrap credentials when the out-of-band host key differs from the SSH candidate',async()=>{
  const networkKey='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG5ldHdvcmstdmFsdWU';
  const h=await harness({hostKey:vi.fn(async()=>networkKey)}),started=await h.controller.start('owner',h.ok);
  await h.attestationEntered;h.attest();
  await vi.waitFor(()=>expect(h.controller.status()?.phase).toBe('failed'));
  expect(h.native.bootstrap).not.toHaveBeenCalled();expect(h.guest.stop).toHaveBeenCalled();
  await absent(join(h.root,'base-setup',started.id));await absent(join(h.root,'base-setup.json'));
  expect(await readdir(join(h.root,'golden'))).toEqual([]);
 },30_000);
 it('fences new setups and shutdown when guest cleanup cannot be joined',async()=>{
  const h=await harness();h.guest.stop=vi.fn(async()=>{throw new Error('native stop not joined');});
  const started=await h.controller.start('owner',h.ok);
  await h.attestationEntered;
  expect((await h.controller.cancel(started.id)).phase).toBe('failed');
  expect(h.controller.blocker()).toBeTruthy();await expect(h.controller.start('owner',h.ok)).rejects.toMatchObject({code:'runtime_unavailable'});
  await expect(h.controller.close()).rejects.toMatchObject({code:'runtime_unavailable'});
 },30_000);
 it('recovers an interrupted job by joining its recorded runner and never removes a completed base',async()=>{
  for(const completed of [false,true]){
   const h=await harness(),id=randomUUID(),bundleId=randomUUID(),identity={pid:999999,uid:process.getuid?.()??0,start:'Mon Jan 1 00:00:00 2026',command:'runner run'};
   await mkdir(join(h.root,'golden',bundleId),{mode:0o700});await mkdir(join(h.root,'base-setup',id),{recursive:true,mode:0o700});
   await writeFile(join(h.root,'base-setup.json'),JSON.stringify({version:1,id,bundleId,identity,args:['run','bundle'],createdAt:new Date().toISOString()}),{mode:0o600});
   h.rows.set(bundleId,{pending:!completed});
   await h.controller.recover();
   expect(h.native.terminate).toHaveBeenCalledWith(identity,['run','bundle']);
   await absent(join(h.root,'base-setup.json'));await absent(join(h.root,'base-setup',id));
   if(completed){expect(h.native.remove).not.toHaveBeenCalled();expect(h.rows.get(bundleId)?.pending).toBe(false);}
   else{expect(h.native.remove).toHaveBeenCalledWith(join(h.root,'golden',bundleId));expect(h.rows.has(bundleId)).toBe(false);}
   expect(h.controller.blocker()).toBeNull();
  }
 });
 it('derives the OpenSSH SHA256 fingerprint and rejects non-ed25519 or malformed host keys',()=>{
  expect(sshFingerprint(hostKey)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  expect(()=>sshFingerprint('ssh-rsa AAAAB3NzaC1yc2E')).toThrow();expect(()=>sshFingerprint('ssh-ed25519 not base64!')).toThrow();
 });
 it('verifies a strict SSH host-key pin when known_hosts path contains spaces',async()=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'agent-os-bootstrap-ssh-')));roots.push(directory);
  const hostKeyPath=join(directory,'host-key'),clientKeyPath=join(directory,'client-key'),knownHosts=join(directory,'known hosts'),user=(await promisify(execFile)('/usr/bin/id',['-un'])).stdout.trim();
  await promisify(execFile)('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',hostKeyPath],{timeout:15_000,maxBuffer:65536});
  await promisify(execFile)('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',clientKeyPath],{timeout:15_000,maxBuffer:65536});
  const hostKey=(await readFile(hostKeyPath+'.pub','utf8')).trim(),clientKey=(await readFile(clientKeyPath+'.pub','utf8')).trim();
  await writeFile(join(directory,'authorized_keys'),clientKey+'\n',{mode:0o600});
  const reservation=createServer(),listening=once(reservation,'listening');reservation.listen(0,'127.0.0.1');await listening;
  const address=reservation.address();if(!address||typeof address==='string')throw new Error('Could not reserve a loopback SSH test port');
  const port=address.port,reservationClosed=once(reservation,'close');reservation.close();await reservationClosed;
  const configPath=join(directory,'sshd_config');
  await writeFile(configPath,[
   `Port ${port}`,'ListenAddress 127.0.0.1',`HostKey ${hostKeyPath}`,`PidFile ${join(directory,'sshd.pid')}`,
   `AuthorizedKeysFile ${join(directory,'authorized_keys')}`,'PasswordAuthentication no','KbdInteractiveAuthentication no',
   'PubkeyAuthentication yes','UsePAM no','StrictModes no','PermitRootLogin no',`AllowUsers ${user}`,'LogLevel INFO'
  ].join('\n')+'\n',{mode:0o600});
  await promisify(execFile)('/usr/sbin/sshd',['-t','-f',configPath],{timeout:5000,maxBuffer:65536});
  const server=spawn('/usr/sbin/sshd',['-D','-e','-f',configPath],{stdio:['ignore','ignore','pipe']});
  let serverLog='';const ready=Promise.withResolvers<void>();void ready.promise.catch(()=>{});
  server.stderr?.setEncoding('utf8');server.stderr?.on('data',chunk=>{serverLog+=String(chunk);if(serverLog.includes(`Server listening on 127.0.0.1 port ${port}`))ready.resolve();});
  server.once('error',error=>ready.reject(error));
  server.once('close',code=>{if(!serverLog.includes(`Server listening on 127.0.0.1 port ${port}`))ready.reject(new Error(`Temporary sshd exited before listening: ${code} ${serverLog}`));});
  try{
   await ready.promise;
   const alias=`aos-vz-bootstrap-${randomUUID()}`;
   await writeFile(knownHosts,[alias,`[${alias}]:${port}`].map(host=>`${host} ${hostKey}`).join('\n')+'\n',{mode:0o600});
   const args=vzBootstrapSshArgs(knownHosts,alias),portIndex=args.indexOf('-p');args[portIndex+1]=String(port);
   expect(args).toContain(`UserKnownHostsFile="${knownHosts}"`);
   const {stdout}=await promisify(execFile)('/usr/bin/ssh',[...args,'-o','BatchMode=yes','-o','PreferredAuthentications=publickey','-o','PubkeyAuthentication=yes','-o','PasswordAuthentication=no','-o','KbdInteractiveAuthentication=no','-i',clientKeyPath,`${user}@127.0.0.1`,'/usr/bin/id','-u'],{timeout:15_000,maxBuffer:65536,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C'}});
   expect(stdout.trim()).toBe(String(process.getuid?.()));
  }finally{if(server.exitCode===null&&server.signalCode===null){const stopped=once(server,'close');server.kill('SIGTERM');await stopped;}}
 },30_000);
});

describe('Owner/agent creation from the default base (real DB, controlled native clone)',()=>{
 it('persists the base identity so every later read of the new computer still parses',async()=>{
  const f=await integrationFixture(),root=join(f.root,'vz-create'),service=new VzSandboxService(root,join(f.root,'absent-native-runner'),f.db.sql),id=randomUUID(),baseId=randomUUID();
  try{
   await service.initialize();
   await f.db.sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${baseId},${f.db.sql.json({id:baseId,name:'macOS 26B123',platform:'macos',cpuCount:2,memoryBytes:4*gib,diskSizeBytes:64*gib,createdAt:new Date().toISOString(),ssh:{username:'agentos',port:22,hostPublicKey:hostKey},pending:false})})`;
   await mkdir(join(root,'golden',baseId),{mode:0o700});await writeFile(join(root,'golden',baseId,'ssh-key'),'controlled private key fixture',{mode:0o600});
   const seam=service as unknown as {validateBundle(path:string):Promise<unknown>;nativeCommand(command:string,args:string[]):Promise<void>};
   vi.spyOn(seam,'validateBundle').mockResolvedValue({cpuCount:2,memoryBytes:4*gib,diskSizeBytes:64*gib,macAddress:'02:00:00:00:00:01'});
   vi.spyOn(seam,'nativeCommand').mockImplementation(async(command,args)=>{if(command==='clone')await mkdir(args[1]!,{mode:0o700});});
   expect((await service.create({id,name:'Default base clone'})).baseImage).toBe(baseId);
   expect((await service.get(id)).baseImage).toBe(baseId);
   expect((await service.list()).items.map(item=>item.id)).toEqual([id]);
   const [row]=await f.db.sql`SELECT golden_id,spec FROM vz_sandboxes WHERE id=${id}`;expect(row).toMatchObject({golden_id:baseId,spec:{goldenImage:baseId,name:'Default base clone'}});
  }finally{vi.restoreAllMocks();await service.close();await f.close();}
 });
});
