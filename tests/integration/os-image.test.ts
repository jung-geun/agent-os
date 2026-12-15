import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {
 bibConfig,bibRunArgs,bootcInstallArgs,checkContainerfile,containerfile,defaults,dockerBuildArgs,imageVersion,lockfileVendorTarballs,minimumFree,
 osImageHome,parseCommand,parseSize,registryRef,repoRoot,requiredContainerfileLines,sriSha512,UsageError,verifyVendor,
} from '../../scripts/build-os-image.ts';

// Unit tests of the AgentOS OS edition image (infra/os/image) and scripts/build-os-image.ts. Nothing is built here; the real
// build, disk and VM boot are recorded in infra/os/image/README.md.
const temps:string[]=[];
async function temp(){const dir=await mkdtemp(join(tmpdir(),'os-image-test-'));temps.push(dir);return dir;}
afterEach(async()=>{for(const dir of temps.splice(0))await rm(dir,{recursive:true,force:true});});
const now=new Date(Date.UTC(2026,11,13,7,59));
const env={HOME:'/Users/o'} as NodeJS.ProcessEnv;
const read=(path:string)=>readFile(join(repoRoot,path),'utf8');

describe('build-os-image arguments',()=>{
 it('defaults: image tag, version <package>-<UTC date>, vendor from ~/code/agent-os/vendor, arm64',()=>{
  expect(imageVersion('0.1.0',now)).toBe('0.1.0-20261213.0759');
  expect(parseCommand(['image'],now,{...env,AGENTOS_VENDOR_DIR:'/v'})).toEqual({kind:'image',tag:defaults.tag,version:expect.stringMatching(/^\d+\.\d+\.\d+-20261213\.0759$/),
   vendor:'/v',hardware:'vm',platform:'linux/arm64',noCache:false});
  expect(parseCommand(['image','--vendor','/x/vendor','--version','0.2.0-test','--hardware','pc','--no-cache'],now,env))
   .toMatchObject({version:'0.2.0-test',vendor:'/x/vendor',hardware:'pc',noCache:true});
 });
 it('rejects unknown options, options of other commands, bad versions, sizes and registries',()=>{
  expect(()=>parseCommand(['image','--size','30G'],now,env)).toThrow(UsageError);
  expect(()=>parseCommand(['image','--version','a b'],now,env)).toThrow(/--version/);
  expect(()=>parseCommand(['image','--hardware','arm'],now,env)).toThrow(/--hardware/);
  expect(()=>parseCommand(['image','--platform','linux/riscv64'],now,env)).toThrow(/--platform/);
  expect(()=>parseCommand(['disk','--size','4G'],now,env)).toThrow(/--size/);
  expect(()=>parseCommand(['disk','--method','qemu'],now,env)).toThrow(/--method/);
  expect(()=>parseCommand(['disk','--registry','http://x'],now,env)).toThrow(/--registry/);
  expect(()=>parseCommand(['image','--bogus'],now,env)).toThrow(UsageError);
  expect(()=>parseCommand(['registry'],now,env)).toThrow(/start\|stop\|status/);
  expect(()=>parseCommand(['nope'],now,env)).toThrow(/알 수 없는 명령/);
 });
 it('disk: bib by default, 30 GiB, key and target reference optional',()=>{
  expect(parseCommand(['disk'],now,env)).toEqual({kind:'disk',tag:defaults.tag,method:'bib',sizeBytes:30*1024**3,sshKey:null,out:null,targetImgref:null,registry:'127.0.0.1:5050'});
  expect(parseCommand(['disk','--method','bootc','--size','20G','--ssh-key','/k.pub','--target-imgref','192.168.64.1:5050/agentos-os:latest'],now,env))
   .toMatchObject({method:'bootc',sizeBytes:20*1024**3,sshKey:'/k.pub',targetImgref:'192.168.64.1:5050/agentos-os:latest'});
  expect(parseSize('40GiB')).toBe(40*1024**3);
 });
 it('push, registry and paths',()=>{
  expect(parseCommand(['push','--as','agentos-os:v2'],now,env)).toEqual({kind:'push',tag:defaults.tag,registry:'127.0.0.1:5050',as:'agentos-os:v2'});
  expect(parseCommand(['registry','start','--port','5051'],now,env)).toEqual({kind:'registry',action:'start',port:5051});
  expect(registryRef('localhost/agentos-os:dev','127.0.0.1:5050')).toBe('127.0.0.1:5050/agentos-os:dev');
  expect(registryRef('localhost/agentos-os:dev','127.0.0.1:5050','agentos-os:latest')).toBe('127.0.0.1:5050/agentos-os:latest');
  expect(osImageHome({HOME:'/h',AGENTOS_VM_HOME:'/vmh'} as NodeJS.ProcessEnv)).toBe('/vmh/os-image');
  expect(minimumFree({})).toBe(20*1024**3);
  expect(minimumFree({AGENTOS_OS_MIN_FREE_GB:'2'})).toBe(8*1024**3);
 });
 it('docker build: checkout as context, vendor as named context, version build arg, both tags',()=>{
  const args=dockerBuildArgs({kind:'image',tag:'localhost/agentos-os:dev',version:'0.1.0-x',vendor:'/v',hardware:'vm',platform:'linux/arm64',noCache:false},'/repo');
  expect(args.slice(0,4)).toEqual(['build','--progress=plain','--platform','linux/arm64']);
  expect(args).toContain('/repo/infra/os/image/Containerfile');
  expect(args.join(' ')).toContain('--build-context vendor=/v');
  expect(args.join(' ')).toContain('--build-arg IMAGE_VERSION=0.1.0-x');
  expect(args.join(' ')).toContain('-t localhost/agentos-os:dev -t localhost/agentos-os:0.1.0-x');
  expect(args.at(-1)).toBe('/repo');
 });
 it('bootc-image-builder: privileged, containers-storage volume, raw xfs, root SSH key, root size',()=>{
  const config=bibConfig('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey os\n',30*1024**3);
  expect(config).toContain('name = "root"');
  expect(config).toContain('key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey os"');
  expect(config).toContain('minsize = "28 GiB"');
  expect(()=>bibConfig('not a key',30*1024**3)).toThrow(UsageError);
  const args=bibRunArgs({tag:'localhost/agentos-os:dev',out:'/o',config:'/o/c.toml',volume:'vol',bib:defaults.bib,targetArch:'aarch64'});
  expect(args).toEqual(expect.arrayContaining(['--privileged','vol:/var/lib/containers/storage','/o/c.toml:/config.toml:ro','/o:/output']));
  expect(args.join(' ')).toContain(defaults.bib+' --type raw --rootfs xfs --target-arch aarch64 --local localhost/agentos-os:dev');
 });
 it('bootc install to-disk: loopback, generic image, registry source, update target, root key',()=>{
  const args=bootcInstallArgs({tag:'localhost/agentos-os:dev',out:'/o',sourceImgref:'docker://127.0.0.1:5050/agentos-os:v1',targetImgref:'192.168.64.1:5050/agentos-os:latest',authorizedKeys:'/o/authorized_keys',registryInsecure:true});
  expect(args).toEqual(expect.arrayContaining(['--privileged','/dev:/dev','/o:/output','/o/authorized_keys:/run/agentos/authorized_keys:ro']));
  const script=args.at(-1)!;
  expect(script).toContain('location = "%s"');
  expect(script).toContain('"127.0.0.1:5050"');
  expect(script).toContain('bootc install to-disk --generic-image --via-loopback');
  expect(script).toContain('--source-imgref docker://127.0.0.1:5050/agentos-os:v1 --target-imgref 192.168.64.1:5050/agentos-os:latest');
  expect(script).toContain('--root-ssh-authorized-keys /run/agentos/authorized_keys /output/disk.raw');
 });
});

describe('vendor tarballs',()=>{
 it('finds lockfile-pinned file:vendor tarballs and checks their sha512',async()=>{
  const dir=await temp(),data=Buffer.from('tarball');
  await writeFile(join(dir,'pkg-1.0.0.tgz'),data);
  const lockfile=`  '@x/pkg@file:vendor/pkg-1.0.0.tgz':\n    resolution: {integrity: ${sriSha512(data)}, tarball: file:vendor/pkg-1.0.0.tgz}\n`;
  expect([...lockfileVendorTarballs(lockfile)]).toEqual([['pkg-1.0.0.tgz',sriSha512(data)]]);
  expect(await verifyVendor(dir,lockfile)).toEqual(['pkg-1.0.0.tgz']);
  await writeFile(join(dir,'pkg-1.0.0.tgz'),'changed');
  await expect(verifyVendor(dir,lockfile)).rejects.toThrow(/sha512 불일치/);
  await expect(verifyVendor(join(dir,'missing'),lockfile)).rejects.toThrow(/vendor 파일이 없습니다/);
 });
 it('the real lockfile pins the openshell SDK tarball',async()=>{
  expect([...lockfileVendorTarballs(await read('pnpm-lock.yaml')).keys()]).toContain('openshell-sdk-0.1.6.tgz');
 });
});

describe('infra/os/image/Containerfile',()=>{
 it('has every required line (edition contract, app, service, multi-stage build, lint)',async()=>{
  expect(checkContainerfile(await readFile(containerfile,'utf8'))).toEqual([]);
  expect(requiredContainerfileLines.length).toBeGreaterThan(15);
 });
 it('reports what is missing and compilers in the final stage',()=>{
  expect(checkContainerfile('FROM quay.io/fedora/fedora-bootc:${FEDORA_VERSION}\n')).toEqual(expect.arrayContaining(['edition file "os"','build stage','system service']));
  const withGcc='FROM x AS app-build\nRUN true\nFROM quay.io/fedora/fedora-bootc:${FEDORA_VERSION}\nRUN dnf -y install gcc chromium\n';
  expect(checkContainerfile(withGcc)).toContain('no compilers in the final stage');
 });
 it('writes the edition contract exactly: edition "os", image-version, os-release VARIANT/VARIANT_ID in /usr/lib/os-release',async()=>{
  const text=await readFile(containerfile,'utf8');
  expect(text).toContain("printf 'os\\n' > /usr/lib/agentos/edition");
  expect(text).toContain('printf \'%s\\n\' "$IMAGE_VERSION" > /usr/lib/agentos/image-version');
  expect(text).toContain('VARIANT="AgentOS"\\nVARIANT_ID=agentos');
  expect(text).toMatch(/sed -i [^\n]*\/usr\/lib\/os-release/);
  // The version ARG comes after the package and application layers, so an update only changes small layers.
  expect(text.indexOf('ARG IMAGE_VERSION')).toBeGreaterThan(text.indexOf('COPY --from=app-build'));
 });
 it('keeps host build output and the Mac app out of the build context',async()=>{
  const ignore=await read('infra/os/image/Containerfile.dockerignore');
  for(const entry of ['**/node_modules','**/.build','apps/*/dist','apps/desktop-mac','.git'])expect(ignore.split('\n')).toContain(entry);
 });
});

describe('OS edition system files',()=>{
 it('agentos.service: system unit, user agentos, AGENT_OS_HOME=/var/lib/agentos, restart, hardening, enabled for multi-user',async()=>{
  const unit=await read('infra/os/image/system/agentos.service');
  for(const line of ['User=agentos','ExecStart=/usr/libexec/agentos/agentos-os-service','StateDirectory=agentos','Restart=always','RestartPreventExitStatus=78',
   'KillMode=process','NoNewPrivileges=yes','ProtectSystem=full','PrivateTmp=yes','WantedBy=multi-user.target'])expect(unit.split('\n')).toContain(line);
  expect(unit).toMatch(/^Environment=.*AGENT_OS_HOME=\/var\/lib\/agentos/m);
 });
 it('AgentOS starts after the boot-time clock step: time-sync.target, chrony-wait enabled and bounded without failing',async()=>{
  // The supervisor identifies its processes by `ps lstart`; a chronyd step right after start made it withdraw (seen on the VM).
  const unit=await read('infra/os/image/system/agentos.service');
  expect(unit).toMatch(/^After=.*\btime-sync\.target\b/m);
  expect(unit).toMatch(/^Wants=.*\btime-sync\.target\b/m);
  const dropIn=await read('infra/os/image/system/chrony-wait-agentos.conf');
  expect(dropIn.split('\n')).toEqual(expect.arrayContaining(['[Service]','ExecStart=','ExecStart=-/usr/bin/chronyc -h 127.0.0.1,::1 waitsync 90 0.1 0.0 1']));
  const containerfile=await read('infra/os/image/Containerfile');
  expect(containerfile).toContain('COPY infra/os/image/system/chrony-wait-agentos.conf /usr/lib/systemd/system/chrony-wait.service.d/50-agentos.conf');
  expect(containerfile).toMatch(/systemctl enable agentos\.service chrony-wait\.service /);
 });
 it('sysusers pins the service and kiosk ids and adds agentos to docker',async()=>{
  const text=await read('infra/os/image/system/agentos-os.sysusers');
  expect(text).toMatch(/^u\s+agentos\s+@AGENTOS_UID@\s+"AgentOS service"\s+\/var\/lib\/agentos\s+\/usr\/sbin\/nologin$/m);
  expect(text).toMatch(/^u\s+agentos-kiosk\s+@KIOSK_UID@\s/m);
  expect(text).toMatch(/^m\s+agentos\s+docker$/m);
  expect(await read('infra/os/image/agentos-os-tmpfiles.conf')).toContain('d /var/lib/agentos 0700 agentos agentos - -');
 });
 it('first boot runs setup without a terminal, then the foreground supervisor; never as root',async()=>{
  const text=await read('infra/os/image/system/agentos-os-service');
  expect(text).toContain('setup --home "$home" --vault "$home/vault" </dev/null');
  expect(text).toContain('exec "$node" --import "$loader" "$app/scripts/agent-os.ts" up --foreground --home "$home"');
  expect(text).toContain('refusing to run AgentOS as root');
 });
 it('greetd auto-logs the kiosk user into agentos-session auto; tuigreet stays as the fallback',async()=>{
  const text=await read('infra/os/image/system/greetd-config.toml');
  expect(text).toContain('[initial_session]\ncommand = "/usr/libexec/agentos/agentos-session auto"\nuser = "agentos-kiosk"');
  expect(text).toMatch(/\[default_session\]\ncommand = "tuigreet /);
  const session=await read('infra/os/session/agentos-session');
  expect(session).toContain('[ "$compositor" = auto ] && compositor="$AGENTOS_COMPOSITOR"');
  expect(session).toContain('[ "$AGENTOS_SERVICE" = system ]');
 });
 it('bootc install defaults (xfs) and image kernel arguments (virtio console)',async()=>{
  expect(await read('infra/os/image/system/bootc-install.toml')).toMatch(/\[install\.filesystem\.root\]\ntype = "xfs"/);
  expect(await read('infra/os/image/system/kargs.toml')).toContain('kargs = ["console=hvc0", "console=tty0"]');
 });
});
