import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateRawSync} from 'node:zlib';
import {afterEach,describe,expect,it} from 'vitest';
import {parse as parseYaml} from 'yaml';
import {
 agentosScript,cloudInitMetaData,cloudInitUserData,destroyVm,guestSyncScript,latestFedoraCloud,leaseIpFor,lockfileVendorTarballs,normalizeMac,
 packageManagerVersion,parseChecksumFile,parseCommand,parseDhcpLeases,parseSize,provisionScript,qcow2ToRaw,randomMac,sriSha512,sshConfigText,
 syncExcludes,UsageError,vendorCandidates,verifyChecksum,vmPaths,writeSeedFiles,type Io,type SeedInput,
} from '../../scripts/linux-vm.ts';
import {osCheckScript,osImageKey,osImageMemoryMiB} from '../../scripts/linux-vm.ts';

// Unit tests of scripts/linux-vm.ts (the Fedora VM on Virtualization.framework). No VM is booted here; the real boot,
// SSH, provision and sync were verified by hand (infra/os/vm/README.md).
const temps:string[]=[];
async function temp(){const dir=await mkdtemp(join(tmpdir(),'linux-vm-test-'));temps.push(dir);return dir;}
afterEach(async()=>{for(const dir of temps.splice(0))await rm(dir,{recursive:true,force:true});});
const host={cpus:8,memoryMiB:8192};
const silentIo=(tty=false,answer?:string):Io&{lines:string[]}=>{
 const lines:string[]=[];
 return {lines,out:text=>{lines.push(text);},err:text=>{lines.push(text);},tty,...answer===undefined?{}:{ask:async()=>answer}};
};

describe('cloud-init NoCloud seed',()=>{
 const input:SeedInput={name:'dev',instanceId:'agentos-dev-0123abcd',authorizedKey:'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUser agentos-vm-dev\n',
  hostPrivateKey:'-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nLINE2==\n-----END OPENSSH PRIVATE KEY-----\n',
  hostPublicKey:'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost agentos-vm-dev-host',share:true};
 it('declares the agentos user with the key, passwordless sudo, a pinned host key and the virtiofs fstab entry',()=>{
  const text=cloudInitUserData(input);
  expect(text.startsWith('#cloud-config\n')).toBe(true);
  const config=parseYaml(text) as Record<string,any>;
  expect(config.hostname).toBe('agentos-dev');
  expect(config.users).toEqual([expect.objectContaining({name:'agentos',sudo:'ALL=(ALL) NOPASSWD:ALL',lock_passwd:true,groups:['wheel'],ssh_authorized_keys:['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUser agentos-vm-dev']})]);
  expect(config.ssh_pwauth).toBe(false);
  expect(config.disable_root).toBe(true);
  expect(config.ssh_keys.ed25519_private).toBe(input.hostPrivateKey);
  expect(config.ssh_keys.ed25519_public).toBe(input.hostPublicKey);
  expect(config.ssh_genkeytypes).toEqual(['ed25519']); // an empty list fails cloud-init's schema
  expect(config.growpart).toEqual({mode:'auto',devices:['/']});
  expect(config.package_update).toBe(false);
  const commands=JSON.stringify([config.bootcmd,config.runcmd]);
  expect(commands).toContain("agentos-src /mnt/agentos-src virtiofs ro,nofail,x-systemd.device-timeout=5s 0 0' >> /etc/fstab");
  expect(commands).toContain('console=hvc0');
 });
 it('removes the share from fstab when the VM has none',()=>{
  const config=parseYaml(cloudInitUserData({...input,share:false})) as {bootcmd:string[][]};
  expect(JSON.stringify(config.bootcmd)).toContain("sed -i '/^agentos-src /d' /etc/fstab");
  expect(JSON.stringify(config.bootcmd)).not.toContain('>> /etc/fstab');
 });
 it('writes meta-data and user-data owner-only in a private directory',async()=>{
  const dir=join(await temp(),'cloud-init');
  await writeSeedFiles(dir,input);
  expect((await stat(dir)).mode&0o777).toBe(0o700);
  for(const name of ['user-data','meta-data'])expect((await stat(join(dir,name))).mode&0o777).toBe(0o600);
  expect(await readFile(join(dir,'meta-data'),'utf8')).toBe(cloudInitMetaData(input));
  expect(parseYaml(await readFile(join(dir,'meta-data'),'utf8'))).toEqual({'instance-id':'agentos-dev-0123abcd','local-hostname':'agentos-dev'});
 });
});

describe('image checksum verification',()=>{
 const body=Buffer.from('fake fedora image\n');
 const sha=createHash('sha256').update(body).digest('hex');
 const checksum=`-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\n# Fedora-Cloud-Base-Generic-45-1.4.aarch64.qcow2: ${body.length} bytes\nSHA256 (Fedora-Cloud-Base-Generic-45-1.4.aarch64.qcow2) = ${sha}\nSHA256 (Other.raw.xz) = ${'0'.repeat(64)}\n-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----\n`;
 it('parses the SHA256 lines inside the PGP armour',()=>{
  expect(parseChecksumFile(checksum)).toEqual(new Map([['Fedora-Cloud-Base-Generic-45-1.4.aarch64.qcow2',sha],['Other.raw.xz','0'.repeat(64)]]));
 });
 it('accepts a matching file and rejects a tampered or unlisted one',async()=>{
  const dir=await temp(),file=join(dir,'Fedora-Cloud-Base-Generic-45-1.4.aarch64.qcow2');
  await writeFile(file,body);
  await expect(verifyChecksum(file,checksum)).resolves.toBe(sha);
  await writeFile(file,'tampered');
  await expect(verifyChecksum(file,checksum)).rejects.toThrow(/sha256 불일치/);
  await expect(verifyChecksum(file,checksum,'Missing.qcow2')).rejects.toThrow(/항목이 없습니다/);
 });
 it('finds the newest release that has a Generic aarch64 cloud image',async()=>{
  const pages:Record<string,string>={
   'https://dl.fedoraproject.org/pub/fedora/linux/releases/':'<a href="9/">9/</a><a href="44/">44/</a><a href="45/">45/</a><a href="46/">46/</a>',
   'https://dl.fedoraproject.org/pub/fedora/linux/releases/46/Cloud/aarch64/images/':'<a href="Fedora-Cloud-46-1.0-aarch64-CHECKSUM">x</a>',
   'https://dl.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/aarch64/images/':'<a href="Fedora-Cloud-45-1.4-aarch64-CHECKSUM">c</a><a href="Fedora-Cloud-Base-AmazonEC2-45-1.4.aarch64.raw.xz">a</a><a href="Fedora-Cloud-Base-Generic-45-1.4.aarch64.qcow2">g</a>',
  };
  const image=await latestFedoraCloud(async url=>{if(!(url in pages))throw new Error('404 '+url);return pages[url]!;});
  expect(image).toEqual({release:45,baseUrl:'https://dl.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/aarch64/images/',file:'Fedora-Cloud-Base-Generic-45-1.4.aarch64.qcow2',checksumFile:'Fedora-Cloud-45-1.4-aarch64-CHECKSUM'});
 });
 it('reads lockfile-pinned vendor tarballs and checks their sha512 integrity',()=>{
  const data=Buffer.from('tarball');
  const lock=`  '@nvidia/openshell-sdk@file:vendor/openshell-sdk-0.1.6.tgz':\n    resolution: {integrity: ${sriSha512(data)}, tarball: file:vendor/openshell-sdk-0.1.6.tgz}\n    version: 0.1.6\n`;
  expect(lockfileVendorTarballs(lock)).toEqual(new Map([['vendor/openshell-sdk-0.1.6.tgz',sriSha512(data)]]));
  expect(sriSha512(data)).toBe('sha512-'+createHash('sha512').update(data).digest('base64'));
  expect(vendorCandidates('/src','vendor/a.tgz',{AGENTOS_VENDOR_DIR:'/opt/vendor'})).toEqual(['/src/vendor/a.tgz','/opt/vendor/a.tgz']);
 });
});

describe('qcow2 to raw',()=>{
 // A minimal qcow2 v3 (64 KiB clusters, 4 guest clusters): data, zlib-compressed, zero flag, unallocated.
 function qcow2(){
  const cluster=65536,image=Buffer.alloc(cluster*6);
  image.writeUInt32BE(0x514649fb,0);image.writeUInt32BE(3,4);image.writeUInt32BE(16,20);
  image.writeBigUInt64BE(BigInt(cluster*4),24);image.writeUInt32BE(1,36);image.writeBigUInt64BE(BigInt(cluster),40);image.writeUInt32BE(112,100);
  image.writeBigUInt64BE(BigInt(cluster*2)|(1n<<63n),cluster); // L1[0] -> L2 at cluster 2
  const plain=Buffer.alloc(cluster,0x41),packed=Buffer.alloc(cluster);packed.write('compressed cluster',0);packed.fill(0x7a,cluster-10);
  plain.copy(image,cluster*3);
  const deflated=deflateRawSync(packed),host=cluster*4+100,sectors=Math.ceil((host%512+deflated.length)/512)-1;
  deflated.copy(image,host);
  const l2=cluster*2,shift=62n-8n; // compressed offsets use 62-(cluster_bits-8) bits
  image.writeBigUInt64BE(BigInt(cluster*3)|(1n<<63n),l2);
  image.writeBigUInt64BE((1n<<62n)|(BigInt(sectors)<<shift)|BigInt(host),l2+8);
  image.writeBigUInt64BE(1n,l2+16); // zero flag
  return {image,plain,packed,cluster};
 }
 it('expands plain and compressed clusters and leaves zero/unallocated ones empty',async()=>{
  const dir=await temp(),{image,plain,packed,cluster}=qcow2();
  await writeFile(join(dir,'in.qcow2'),image);
  expect(await qcow2ToRaw(join(dir,'in.qcow2'),join(dir,'out.raw'))).toEqual({virtualSize:cluster*4});
  const raw=await readFile(join(dir,'out.raw'));
  expect(raw.length).toBe(cluster*4);
  expect(raw.subarray(0,cluster).equals(plain)).toBe(true);
  expect(raw.subarray(cluster,cluster*2).equals(packed)).toBe(true);
  expect(raw.subarray(cluster*2).equals(Buffer.alloc(cluster*2))).toBe(true);
  expect((await stat(join(dir,'out.raw'))).mode&0o777).toBe(0o600);
 });
 it('refuses images it cannot convert faithfully',async()=>{
  const dir=await temp(),{image}=qcow2();
  const backing=Buffer.from(image);backing.writeBigUInt64BE(512n,8);
  await writeFile(join(dir,'backing.qcow2'),backing);
  await expect(qcow2ToRaw(join(dir,'backing.qcow2'),join(dir,'a.raw'))).rejects.toThrow(/backing/);
  const zstd=Buffer.from(image);zstd.writeBigUInt64BE(8n,72);
  await writeFile(join(dir,'zstd.qcow2'),zstd);
  await expect(qcow2ToRaw(join(dir,'zstd.qcow2'),join(dir,'b.raw'))).rejects.toThrow(/incompatible_features=0x8/);
  await writeFile(join(dir,'not.qcow2'),Buffer.alloc(512));
  await expect(qcow2ToRaw(join(dir,'not.qcow2'),join(dir,'c.raw'))).rejects.toThrow(/qcow2가 아닙니다/);
 });
});

describe('DHCP leases (/var/db/dhcpd_leases)',()=>{
 const leases=`{
\tname=old
\tip_address=192.168.64.9
\thw_address=1,a6:ed:5f:3a:ca:85
\tidentifier=1,a6:ed:5f:3a:ca:85
\tlease=0x6b1d0000
}
{
\tname=agentos-dev
\tip_address=192.168.64.4
\thw_address=1,a6:ed:5f:3a:ca:85
\tidentifier=ff,2:3:4
\tlease=0x6b1dba2b
}
{
\tname=other
\tip_address=192.168.64.2
\thw_address=1,2:0:c:1:2:3
\tlease=0x6b1dbb00
}
{
\tname=broken
\tip_address=not-an-ip
\thw_address=1,2:0:c:1:2:4
}
`;
 it('normalizes MACs with dropped leading zeros',()=>{
  expect(normalizeMac('2:0:c:1:2:3')).toBe('02:00:0c:01:02:03');
  expect(normalizeMac('A6:ED:5F:3A:CA:85')).toBe('a6:ed:5f:3a:ca:85');
  expect(normalizeMac('1:2:3')).toBeUndefined();
  expect(normalizeMac('02:00:0c:01:02:zz')).toBeUndefined();
  expect(normalizeMac('002:00:0c:01:02:03')).toBeUndefined();
 });
 it('parses every valid block and picks the newest lease for a MAC',()=>{
  expect(parseDhcpLeases(leases).map(lease=>[lease.name,lease.ipAddress,lease.hwAddress])).toEqual([
   ['old','192.168.64.9','a6:ed:5f:3a:ca:85'],['agentos-dev','192.168.64.4','a6:ed:5f:3a:ca:85'],['other','192.168.64.2','02:00:0c:01:02:03']]);
  expect(leaseIpFor(leases,'a6:ed:5f:3a:ca:85')).toBe('192.168.64.4');
  expect(leaseIpFor(leases,'02:00:0C:01:02:03')).toBe('192.168.64.2');
  expect(leaseIpFor(leases,'02:00:0c:01:02:04')).toBeUndefined();
  expect(leaseIpFor('','02:00:0c:01:02:03')).toBeUndefined();
 });
 it('generates locally administered unicast MACs',()=>{
  expect(randomMac(Buffer.from([0xff,1,2,3,4,5]))).toBe('fe:01:02:03:04:05');
  expect(randomMac(Buffer.from([0x01,0,0,0,0,0]))).toBe('02:00:00:00:00:00');
  for(let i=0;i<50;i++){const first=Number.parseInt(randomMac().slice(0,2),16);expect(first&1).toBe(0);expect(first&2).toBe(2);}
 });
});

describe('command arguments',()=>{
 it('applies the documented defaults (2 CPU, 2560 MiB, 30G, fedora-cloud, source tree shared)',()=>{
  const command=parseCommand(['create'],host);
  expect(command).toMatchObject({kind:'create',name:'dev',cpus:2,memoryMiB:2560,diskBytes:30*1024**3,image:'fedora-cloud'});
  expect(command.kind==='create'&&command.share).toMatch(/agentos-next$|agent-os$|[^/]+$/);
  expect(parseCommand(['create','--name','box-2','--disk','40G','--cpus','4','--memory','4096','--image','/tmp/x.raw','--no-share'],host))
   .toEqual({kind:'create',name:'box-2',diskBytes:40*1024**3,cpus:4,memoryMiB:4096,image:'/tmp/x.raw',share:null});
  expect(parseCommand([],host)).toEqual({kind:'help'});
  expect(parseCommand(['forward'],host)).toEqual({kind:'forward',name:'dev',port:14310});
  expect(parseCommand(['forward','--name','box','--port','18080'],host)).toEqual({kind:'forward',name:'box',port:18080});
  expect(()=>parseCommand(['forward','--port','80'],host)).toThrow();
  expect(()=>parseCommand(['forward','--disk','9G'],host)).toThrow(/옵션/);
  expect(parseCommand(['start','--gui','--no-wait'],host)).toEqual({kind:'start',name:'dev',gui:true,wait:false});
  expect(parseCommand(['agentos','--timeout','120'],host)).toEqual({kind:'agentos',name:'dev',timeoutSeconds:120,install:true,foreground:false});
  expect(parseCommand(['agentos','--foreground','--no-install'],host)).toEqual({kind:'agentos',name:'dev',timeoutSeconds:90,install:false,foreground:true});
 });
 it('rejects bad names, sizes, CPU and memory beyond the host, and unknown options',()=>{
  const bad=[['create','--name','Dev'],['create','--name','../x'],['create','--disk','4G'],['create','--disk','lots'],['create','--cpus','0'],['create','--cpus','9'],
   ['create','--memory','512'],['create','--memory','7000'],['create','--memory','2.5'],['create','--share','/x','--no-share'],['start','--disk','30G'],
   ['status','extra'],['stop','--bogus'],['explode'],['agentos','--timeout','5'],['ssh','--name','Bad']];
  for(const argv of bad)expect(()=>parseCommand(argv,host),argv.join(' ')).toThrow(UsageError);
 });
 it('parses sizes in binary units',()=>{
  expect(parseSize('30G')).toBe(30*1024**3);expect(parseSize('1.5GiB')).toBe(1536*1024**2);expect(parseSize('512M')).toBe(512*1024**2);expect(parseSize('1T')).toBe(1024**4);
 });
 it('passes the ssh command through untouched',()=>{
  expect(parseCommand(['ssh'],host)).toEqual({kind:'ssh',name:'dev',args:[]});
  expect(parseCommand(['ssh','--name','box','--','ls','-la','/'],host)).toEqual({kind:'ssh',name:'box',args:['ls','-la','/']});
  expect(parseCommand(['ssh','uname','-a'],host)).toEqual({kind:'ssh',name:'dev',args:['uname','-a']});
 });
});

describe('destroy',()=>{
 async function fakeVm(){
  const home=await temp(),paths=vmPaths(home,'dev');
  await mkdir(paths.ssh,{recursive:true});
  for(const file of [paths.disk,paths.efiVars,paths.seed,paths.consoleLog,paths.key,paths.knownHosts])await writeFile(file,'x');
  await writeFile(paths.config,JSON.stringify({version:1,name:'dev'}));
  return paths;
 }
 it('requires --yes without a terminal and the typed name with one',async()=>{
  const paths=await fakeVm();
  await expect(destroyVm({kind:'destroy',name:'dev',yes:false},paths,silentIo(false))).rejects.toThrow(/--yes/);
  expect(await destroyVm({kind:'destroy',name:'dev',yes:false},paths,silentIo(true,'nope'))).toBe(1);
  expect((await readdir(paths.dir)).length).toBeGreaterThan(0);
  expect(await destroyVm({kind:'destroy',name:'dev',yes:false},paths,silentIo(true,'dev'))).toBe(0);
  await expect(stat(paths.dir)).rejects.toThrow();
 });
 it('deletes with --yes but refuses a directory holding files it did not create',async()=>{
  const paths=await fakeVm();
  await writeFile(join(paths.dir,'notes.txt'),'mine');
  await expect(destroyVm({kind:'destroy',name:'dev',yes:true},paths,silentIo())).rejects.toThrow(/notes\.txt/);
  await rm(join(paths.dir,'notes.txt'));
  expect(await destroyVm({kind:'destroy',name:'dev',yes:true},paths,silentIo())).toBe(0);
  await expect(stat(paths.dir)).rejects.toThrow();
 });
});

describe('guest scripts',()=>{
 it('are valid bash',()=>{
  for(const script of [provisionScript('12.16.1'),guestSyncScript(),agentosScript(90,true),agentosScript(30,false),agentosScript(60,true,true)]){
   const result=spawnSync('bash',['-n'],{input:script,encoding:'utf8'});
   expect(result.stderr).toBe('');expect(result.status).toBe(0);
  }
 });
 it('agentos attempt: background up by default, --foreground on request, then down and cleanup',()=>{
  const background=agentosScript(90,true),foreground=agentosScript(60,false,true);
  const foregroundRun='up --foreground --home "$AGENT_OS_HOME" >';
  expect(background).toContain('scripts/agent-os.ts up --home "$AGENT_OS_HOME" >');expect(background).not.toContain(foregroundRun);
  expect(foreground).toContain(foregroundRun);
  for(const script of [background,foreground])expect(script.trimEnd().split('\n').at(-1)).toBe('[ "$ready" = yes ]');expect(foreground).not.toContain('pnpm install --frozen-lockfile;');
  for(const script of [background,foreground]){
   expect(script).toContain('pnpm host-bridge:build');expect(script).toContain('scripts/agent-os.ts down --home');
   expect(script).toContain('http://127.0.0.1:4310/health/ready');expect(script).toContain('pkill -KILL');
  }
 });
 it('verify Node against SHASUMS256 and use the packageManager pnpm',()=>{
  const script=provisionScript(packageManagerVersion());
  expect(script).toContain('https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt');
  expect(script).toContain('sha256sum -c -');
  expect(script).toMatch(/corepack prepare pnpm@\d+\.\d+\.\d+ --activate/);
  for(const pkg of ['chromium','poppler-utils','ffmpeg-free','espeak-ng','tmux','rustup','gcc-c++'])expect(script).toContain(pkg);
 });
 it('keep VM-local dependencies and build output out of the sync',()=>{
  for(const item of ['node_modules','.build','apps/*/dist','.git','vendor','infra/host-tools/target'])expect(syncExcludes).toContain(item);
  expect(guestSyncScript()).toContain("--exclude='node_modules'");
  expect(guestSyncScript()).toContain('rsync -a --delete');
 });
 it('pins the host key in the ssh config',()=>{
  const text=sshConfigText({hostKeyAlias:'agentos-vm-dev',user:'agentos'},{key:'/a b/id_ed25519',knownHosts:'/a b/known_hosts'},'192.168.64.4');
  expect(text).toContain('IdentityFile "/a b/id_ed25519"');
  expect(text).toContain('StrictHostKeyChecking yes');
  expect(text).toContain('HostKeyAlias agentos-vm-dev');
  expect(text).toContain('HostName 192.168.64.4');
 });
});

// AgentOS OS edition disks (scripts/build-os-image.ts disk) booted with create --os-image; the real boot, bootc switch/rollback
// and the service checks were run by hand on this Mac (infra/os/image/README.md).
describe('OS edition VM (create --os-image, os-check)',()=>{
 it('create --os-image needs a disk, takes no cloud-init options and defaults to 3 GiB, root key from the disk folder',()=>{
  const command=parseCommand(['create','--name','os','--os-image','--image','/tmp/os/disk.raw'],host);
  expect(command).toEqual({kind:'create',name:'os',diskBytes:0,cpus:2,memoryMiB:osImageMemoryMiB,image:'/tmp/os/disk.raw',share:null,osImage:{sshKey:null}});
  expect(parseCommand(['create','--os-image','--image','/tmp/d.raw','--ssh-key','/tmp/k','--cpus','3','--memory','2048','--share','/tmp'],host))
   .toEqual({kind:'create',name:'dev',diskBytes:0,cpus:3,memoryMiB:2048,image:'/tmp/d.raw',share:'/tmp',osImage:{sshKey:'/tmp/k'}});
  expect(()=>parseCommand(['create','--os-image'],host)).toThrow(/--image DISK\.raw/);
  expect(()=>parseCommand(['create','--os-image','--image','fedora-cloud'],host)).toThrow(/--image DISK\.raw/);
  expect(()=>parseCommand(['create','--os-image','--image','/tmp/d.raw','--disk','40G'],host)).toThrow(/--disk/);
  expect(()=>parseCommand(['create','--os-image','--image','/tmp/d.raw','--share','/tmp','--no-share'],host)).toThrow(UsageError);
  expect(()=>parseCommand(['create','--os-image','--image','/tmp/d.raw','--memory','8192'],host)).toThrow(UsageError); // host 8 GiB - 2 GiB
  expect(()=>parseCommand(['create','--ssh-key','/tmp/k'],host)).toThrow(/--os-image/);
 });
 it('os-check: --wait bounded, no other options',()=>{
  expect(parseCommand(['os-check','--name','os'],host)).toEqual({kind:'os-check',name:'os',waitSeconds:300});
  expect(parseCommand(['os-check','--name','os','--wait','0'],host)).toEqual({kind:'os-check',name:'os',waitSeconds:0});
  expect(()=>parseCommand(['os-check','--wait','9999'],host)).toThrow(UsageError);
  expect(()=>parseCommand(['os-check','--gui'],host)).toThrow(/--gui/);
 });
 it('the key defaults to <disk folder>/ssh/id_ed25519 (written by build-os-image disk)',()=>{
  expect(osImageKey('/v/os-image/0.1.0/disk.raw',null)).toBe('/v/os-image/0.1.0/ssh/id_ed25519');
  expect(osImageKey('/v/os-image/0.1.0/disk.raw','/k/id')).toBe('/k/id');
 });
 it('OS edition host keys are trusted on first use (no cloud-init pinned one), cloud VMs stay pinned',()=>{
  const paths={key:'/k/id_ed25519',knownHosts:'/k/known_hosts'};
  expect(sshConfigText({hostKeyAlias:'agentos-vm-os',user:'root',osImage:true},paths,'192.168.64.5')).toContain('StrictHostKeyChecking accept-new');
  expect(sshConfigText({hostKeyAlias:'agentos-vm-os',user:'root',osImage:true},paths,'192.168.64.5')).toContain('User root');
  expect(sshConfigText({hostKeyAlias:'agentos-vm-dev',user:'agentos'},paths,'192.168.64.4')).toContain('StrictHostKeyChecking yes');
 });
 it('os-check covers the edition contract, bootc, the system service, readiness and the kiosk; fails unless ready and active',()=>{
  const script=osCheckScript(120);
  for(const part of ['/usr/lib/agentos/edition','/usr/lib/agentos/image-version','VARIANT|VARIANT_ID','bootc status','systemctl status agentos',
   'http://127.0.0.1:4310/health/ready','http://127.0.0.1:4310/api/health','greetd','systemctl --failed'])expect(script).toContain(part);
  expect(script).toContain('seq 1 $(( 120 / 5 + 1 ))');
  expect(script.trimEnd().split('\n').at(-1)).toBe('[ "$ready" = yes ] && [ "$(systemctl is-active agentos)" = active ]');
 });
});
