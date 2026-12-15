import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {EditionCapabilities,EditionInfo,editionLabel,editionProfiles,editions,type BootcStatus} from '@agent-os/contracts/edition';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import {bootcStatus,bootcSummary,detectEdition,editionInfo,parseBootcStatus,parseOsRelease,resetEditionCache,type EditionProbe} from '../../apps/control/src/edition.ts';
import {UpgradeService,readProposal,upgradeDirectory,writeProposal} from '../../apps/control/src/upgrade.ts';
import {ReleaseWatcher} from '../../apps/control/src/upgrade-releases.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';
import {editionCheck,linuxHostChecks,type Check,type LinuxProbe} from '../../scripts/doctor.ts';
import {runDoctor,type DoctorReport} from '../../scripts/agentos-cli/doctor.ts';
import {parseCli,UsageError} from '../../scripts/agentos-cli/args.ts';
import {editionCommand,editionReport,renderEdition} from '../../scripts/agentos-cli/edition.ts';
import {runUpgrade} from '../../scripts/upgrade.ts';

/*
 * The three editions (docs/editions.md): detection from injected files and environment, the capability profiles, the OS edition
 * refusing in-place upgrades (read-only /usr, bootc), the edition line of both doctors and `agentos edition`.
 */

const osRelease='NAME="Fedora Linux"\nVERSION_ID=45\nPRETTY_NAME="Fedora Linux 45 (AgentOS)"\nVARIANT_ID=agentos\nID=fedora\n';
function probe(over:{platform?:NodeJS.Platform;env?:NodeJS.ProcessEnv;files?:Record<string,string>;arch?:string}={}):EditionProbe{
 const files=over.files??{};
 return {platform:over.platform??'linux',arch:over.arch??'x64',env:over.env??{},readText:path=>files[path]??null,exists:path=>path in files};
}
const osFiles={'/usr/lib/agentos/edition':'os\n','/etc/os-release':osRelease,'/run/ostree-booted':'','/usr/lib/agentos/image-version':'2026.12.1\n'};
const osInfo=editionInfo(probe({files:osFiles}));
const bootcJson=JSON.stringify({apiVersion:'org.containers.bootc/v1',kind:'BootcHost',spec:{image:{image:'ghcr.io/jung-geun/agentos-os:45',transport:'registry'}},
 status:{staged:null,booted:{image:{image:{image:'ghcr.io/jung-geun/agentos-os:45',transport:'registry'},version:'45.20261201.0',timestamp:'2026-12-01T00:00:00Z',imageDigest:'sha256:'+'a'.repeat(64)},cachedUpdate:null,incompatible:false,pinned:false},
  rollback:{image:{image:{image:'ghcr.io/jung-geun/agentos-os:45',transport:'registry'},version:'45.20261115.0',timestamp:null,imageDigest:'sha256:'+'b'.repeat(64)}},type:'bootcHost'}});
const fakeBootc=async():Promise<BootcStatus>=>parseBootcStatus(bootcJson);

describe('edition detection',()=>{
 it('follows the shared order: AGENTOS_EDITION → darwin → /usr/lib/agentos/edition → linux',()=>{
  expect(detectEdition(probe({env:{AGENTOS_EDITION:'os'},platform:'darwin'}))).toEqual({edition:'os',source:'env'});
  expect(detectEdition(probe({env:{AGENTOS_EDITION:' Linux '},files:osFiles}))).toEqual({edition:'linux',source:'env'});
  // An unknown value is ignored, never trusted.
  expect(detectEdition(probe({env:{AGENTOS_EDITION:'windows'},platform:'darwin'}))).toEqual({edition:'macos',source:'platform'});
  expect(detectEdition(probe({platform:'darwin',files:osFiles}))).toEqual({edition:'macos',source:'platform'});
  expect(detectEdition(probe({files:osFiles}))).toEqual({edition:'os',source:'marker'});
  expect(detectEdition(probe({files:{'/usr/lib/agentos/edition':'linux\n'}}))).toEqual({edition:'linux',source:'default'});
  // VARIANT_ID=agentos or a bootc boot alone do not make an OS edition: only the marker file does.
  expect(detectEdition(probe({files:{'/etc/os-release':osRelease,'/run/ostree-booted':''}}))).toEqual({edition:'linux',source:'default'});
 });
 it('reports os-release, bootc and the image version, and labels each edition',()=>{
  expect(EditionInfo.parse(osInfo)).toEqual(osInfo);
  expect(osInfo).toMatchObject({edition:'os',name:'AgentOS OS',source:'marker',bootc:true,osName:'Fedora Linux',osVersion:'45',variantId:'agentos',imageVersion:'2026.12.1',updateMethod:'image'});
  expect(editionLabel(osInfo)).toBe('AgentOS OS (Fedora bootc 45, 이미지 2026.12.1)');
  expect(editionLabel(editionInfo(probe({files:{...osFiles,'/usr/lib/agentos/image-version':''}})))).toBe('AgentOS OS (Fedora bootc 45)');
  const ubuntu=editionInfo(probe({arch:'arm64',files:{'/etc/os-release':'NAME="Ubuntu"\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n','/usr/lib/agentos/image-version':'x'}}));
  expect(ubuntu).toMatchObject({edition:'linux',bootc:false,osPrettyName:'Ubuntu 24.04.1 LTS',imageVersion:null,updateMethod:'source'});
  expect(editionLabel(ubuntu)).toBe('Linux 네이티브 (Ubuntu 24.04.1 LTS, arm64)');
  const mac=editionInfo(probe({platform:'darwin',arch:'arm64',files:osFiles}));
  expect(mac).toMatchObject({edition:'macos',bootc:false,osName:null,imageVersion:null});
  expect(editionLabel(mac)).toBe('macOS 네이티브 (arm64)');
  expect(parseOsRelease('A="x \\"y\\""\n# c\nB=\'z\'\n')).toEqual({A:'x "y"',B:'z'});
 });
});

describe('capability profiles',()=>{
 it('one valid profile per edition, matching what the code does on each',()=>{
  for(const edition of editions){expect(EditionCapabilities.parse(editionProfiles[edition].capabilities)).toBeTruthy();expect(editionProfiles[edition].edition).toBe(edition);}
  const {macos,linux,os}={macos:editionProfiles.macos.capabilities,linux:editionProfiles.linux.capabilities,os:editionProfiles.os.capabilities};
  expect(macos).toMatchObject({launchAgent:true,vzComputers:true,linuxVmHost:true,sandboxGateway:true,execIsolation:'sandbox-exec',keychain:'macos-keychain',selfUpgrade:'source',desktopShell:'macos-app'});
  expect(linux).toMatchObject({launchAgent:false,systemdUser:true,systemdSystem:false,vzComputers:false,sandboxGateway:false,execIsolation:'landlock',keychain:'secret-service',selfUpgrade:'source',releaseWatcher:true,desktopShell:'any'});
  expect(os).toMatchObject({systemdUser:false,systemdSystem:true,selfUpgrade:'image',releaseWatcher:false,readOnlySystem:true,desktopShell:'kiosk',browser:'chromium',docker:'builtin'});
  expect(new Set(editions.map(edition=>editionProfiles[edition].name))).toEqual(new Set(['macOS 네이티브','Linux 네이티브','AgentOS OS']));
 });
});

describe('bootc status (read-only)',()=>{
 it('parses booted, staged and rollback images',()=>{
  const status=parseBootcStatus(bootcJson);
  expect(status).toMatchObject({available:true,staged:null,booted:{image:'ghcr.io/jung-geun/agentos-os:45',version:'45.20261201.0',digest:'sha256:'+'a'.repeat(64)},rollback:{version:'45.20261115.0'}});
  expect(bootcSummary(status)).toBe('실행 중 ghcr.io/jung-geun/agentos-os:45 (45.20261201.0) · 되돌리기 가능: ghcr.io/jung-geun/agentos-os:45 (45.20261115.0)');
 });
 it('only ever runs `bootc status --format json`, and says why there is no status',async()=>{
  const calls:string[][]=[];
  expect(await bootcStatus({run:async(program,args)=>{calls.push([program,...args]);return {code:0,stdout:bootcJson,stderr:''};}})).toMatchObject({available:true});
  expect(calls).toEqual([['bootc','status','--format','json']]);
  expect(await bootcStatus({run:async()=>{throw Object.assign(new Error('spawn bootc ENOENT'),{code:'ENOENT'});}})).toMatchObject({available:false,error:'bootc가 설치되어 있지 않습니다'});
  expect(await bootcStatus({run:async()=>({code:1,stdout:'',stderr:'error: This command requires root privileges'})})).toMatchObject({available:false,error:expect.stringContaining('root 권한')});
  expect(await bootcStatus({run:async()=>({code:0,stdout:'{"kind":"x"}',stderr:''})})).toMatchObject({available:false,error:expect.stringContaining('형식')});
 });
});

describe('upgrades on the OS edition',()=>{
 let base:string,live:string,privateDir:string,workspace:string,spawned:string[][];
 const write=async(root:string,path:string,text:string)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);};
 const service=(edition:'macos'|'linux'|'os')=>new UpgradeService({liveRoot:live,privateDir,workspaceRoot:workspace,edition,bootcStatus:fakeBootc,spawnRunner:args=>{spawned.push(args);}});
 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-edition-'));live=join(base,'live');privateDir=join(base,'private');workspace=join(base,'workspace');spawned=[];
  await mkdir(privateDir,{recursive:true});await mkdir(workspace,{recursive:true});
  await write(live,'apps/control/src/a.ts','export const a=1;\n');await write(live,'package.json','{"name":"agent-os","version":"0.1.0"}\n');await write(live,'tsconfig.json','{}\n');
  await chmod(live,0o755);
 },30000);
 afterEach(async()=>{delete process.env.AGENTOS_EDITION;resetEditionCache();await rm(base,{recursive:true,force:true});});

 const pendingProposal=async()=>{
  // Proposed while this was a source edition (or copied over): the OS edition must still never apply it.
  const mac=service('macos');
  const path=(await mac.agentAction({action:'prepare'}) as {path:string}).path;
  await write(path,'apps/control/src/a.ts','export const a=2;\n');
  return await mac.agentAction({action:'propose',summary:'a를 2로'}) as UpgradeProposal;
 };

 it('refuses to propose, approve, revert or auto-apply, and says to use bootc; preparing a copy and planning still work',async()=>{
  const proposal=await pendingProposal();
  const os=service('os');
  const refused=async(work:Promise<unknown>)=>{const error=await work.then(()=>null,(caught:unknown)=>caught);expect(error).toBeInstanceOf(AppError);expect(error).toMatchObject({code:'edition_image_update',status:409,message:expect.stringContaining('sudo bootc upgrade')});};
  await refused(os.approve(proposal.id,{confirm:proposal.confirm}));
  await refused(os.revert(proposal.id,{confirm:proposal.confirm}));
  await refused(os.agentAction({action:'propose',summary:'다시'}));
  await refused(os.recordRelease({version:'v0.2.0',summary:'r',candidate:join(workspace,'agentos-next'),plan:{files:[],problems:[],conflicts:[],migrations:[],totalBytes:0,manifestHash:'c'.repeat(64),confirm:'c'.repeat(12)} as never,problems:[]},true));
  expect(spawned).toEqual([]);
  expect((await readProposal(upgradeDirectory(privateDir,proposal.id))).state).toBe('pending');
  expect(await readFile(join(live,'apps/control/src/a.ts'),'utf8')).toBe('export const a=1;\n');
  expect(await os.agentAction({action:'plan'})).toMatchObject({files:[{path:'apps/control/src/a.ts'}]});
  // The status says which edition and how to update, with the read-only bootc state.
  const status=await os.status();
  expect(status.edition).toMatchObject({edition:'os',name:'AgentOS OS',updateMethod:'image',hint:expect.stringContaining('sudo bootc upgrade'),bootc:{available:true,booted:{version:'45.20261201.0'}}});
  expect((await service('macos').status()).edition).toMatchObject({edition:'macos',updateMethod:'source',bootc:null});
  expect((await service('linux').status()).edition).toMatchObject({edition:'linux',updateMethod:'source',bootc:null});
 });
 it('the source editions still approve as before',async()=>{
  const proposal=await pendingProposal();
  expect(await service('linux').approve(proposal.id,{confirm:proposal.confirm})).toMatchObject({state:'approved'});
 });
 it('the release watcher does not look for tags on the OS edition',async()=>{
  const gitCalls:string[][]=[];
  const watcher=new ReleaseWatcher({upgrade:service('os'),liveRoot:live,home:base,privateDir,git:async args=>{gitCalls.push([...args]);return '';},extract:async()=>{},firstCheckDelayMs:0});
  expect(watcher.applies).toBe(false);
  expect((await watcher.check()).lastResult).toMatchObject({state:'skipped',message:expect.stringContaining('bootc upgrade')});
  watcher.start();watcher.close();
  expect(gitCalls).toEqual([]);
  // A git checkout (a .git folder); a tar-delivered source install has none (upgrade-releases.test.ts).
  await mkdir(join(live,'.git'),{recursive:true});
  expect(new ReleaseWatcher({upgrade:service('macos'),liveRoot:live,home:base,privateDir,git:async()=>'',extract:async()=>{}}).applies).toBe(true);
 });
 it('the runner itself refuses on the OS edition and changes nothing',async()=>{
  const proposal=await pendingProposal(),dir=upgradeDirectory(privateDir,proposal.id);
  await writeProposal(dir,{...proposal,state:'approved'});
  process.env.AGENTOS_EDITION='os';resetEditionCache();
  const runtime={backup:async()=>{throw new Error('must not run');},stop:async()=>{throw new Error('must not run');},verify:async()=>{},build:async()=>{},start:async()=>{},health:async()=>{}};
  const outcome=await runUpgrade({privateDir,home:join(base,'home')} as AppConfig,proposal.id,'run',runtime,live);
  expect(outcome).toMatchObject({state:'failed',message:expect.stringContaining('sudo bootc upgrade')});
  expect(await readProposal(dir)).toMatchObject({state:'failed',result:{message:expect.stringContaining('아무것도 바꾸지 않았습니다')}});
  expect(await readFile(join(live,'apps/control/src/a.ts'),'utf8')).toBe('export const a=1;\n');
 });
});

describe('doctor edition line',()=>{
 const byName=(checks:Check[])=>new Map(checks.map(check=>[check.name,check]));
 const linuxProbe=(over:Partial<LinuxProbe>={}):Partial<LinuxProbe>=>({
  env:{HOME:'/var/home/me',XDG_RUNTIME_DIR:'/run/user/1000'},user:'me',uid:1000,
  readText:async path=>{if(path==='/sys/kernel/security/lsm')return 'capability,landlock\n';throw Object.assign(new Error('no'),{code:'ENOENT'});},
  stat:async()=>({uid:1000,mode:0o40700,isDirectory:true,isSymbolicLink:false}),
  which:async name=>name==='chromium-browser'?'/usr/bin/chromium-browser':null,
  run:async(program,args)=>program==='systemctl'&&args.join(' ')==='is-system-running'?{code:0,stdout:'running\n',stderr:''}:program==='bootc'?{code:0,stdout:bootcJson,stderr:''}:{code:1,stdout:'',stderr:''},
  ...over});
 it('scripts/doctor.ts: the first line names the edition; AgentOS OS checks the system manager and bootc instead of the user manager',async()=>{
  expect(editionCheck(osInfo)).toEqual({name:'edition',state:'ready',detail:'AgentOS OS (Fedora bootc 45, 이미지 2026.12.1)'});
  const os=byName(await linuxHostChecks('/var/home/me/.local/share/agentos',linuxProbe(),'os'));
  expect(os.get('systemd-system')).toMatchObject({state:'ready',detail:'system manager running'});
  expect(os.get('bootc')).toMatchObject({state:'ready',detail:expect.stringContaining('45.20261201.0')});
  expect(os.get('linger')).toMatchObject({state:'not_applicable'});
  expect(os.has('systemd-user')).toBe(false);
  const needsRoot=byName(await linuxHostChecks('/h',linuxProbe({run:async program=>program==='bootc'?{code:1,stdout:'',stderr:'requires root'}:{code:0,stdout:'running\n',stderr:''}}),'os'));
  expect(needsRoot.get('bootc')).toMatchObject({state:'missing',detail:expect.stringContaining('needs root')});
  // The Linux edition keeps the user-manager checks.
  const linux=byName(await linuxHostChecks('/h',linuxProbe({run:async()=>({code:0,stdout:'running\n',stderr:''})})));
  expect(linux.has('systemd-user')&&linux.has('linger')&&!linux.has('systemd-system')&&!linux.has('bootc')).toBe(true);
 });

 describe('agentos doctor',()=>{
  let home:string,user:string;
  beforeEach(async()=>{
   home=await realpath(await mkdtemp(join(tmpdir(),'aos-edition-home-')));user=await realpath(await mkdtemp(join(tmpdir(),'aos-edition-user-')));
   await mkdir(join(home,'private'),{mode:0o700});
   await writeFile(join(home,'private','config.json'),JSON.stringify({vault:join(home,'vault'),controlPort:1,mem0Port:2,gatewayPort:3}),{mode:0o600});
  });
  afterEach(async()=>{await rm(home,{recursive:true,force:true});await rm(user,{recursive:true,force:true});});
  const check=(report:DoctorReport,id:string)=>report.checks.find(item=>item.id===id);
  const doctor=(extra:Partial<Parameters<typeof runDoctor>[0]>)=>runDoctor({home,root:'/nonexistent-root',userHome:user,skipHostTools:true,env:{PATH:'/usr/bin:/bin'},processes:async()=>[],...extra});

  it('AgentOS OS: edition first, the system service, bootc, and "해당 없음" for what the image does not have',async()=>{
   const calls:string[][]=[];
   const report=await doctor({platform:'linux',edition:osInfo,bootc:fakeBootc,systemctl:async args=>{calls.push(args);return {code:0,stdout:'LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nSubState=running\n',stderr:''};}});
   expect(report.checks[0]).toMatchObject({id:'edition',title:'에디션',state:'info',detail:'AgentOS OS (Fedora bootc 45, 이미지 2026.12.1) · 업데이트: 이미지 (bootc)'});
   expect(report.edition?.edition).toBe('os');
   expect(check(report,'systemd')).toMatchObject({title:'시스템 서비스 (agentos.service)',state:'ok',detail:expect.stringContaining('시스템 유닛 등록 enabled, 상태 active')});
   expect(calls[0]).toEqual(['show','--property=LoadState,UnitFileState,ActiveState,SubState','agentos.service']);
   expect(check(report,'bootc')).toMatchObject({group:'업그레이드',state:'ok',detail:expect.stringContaining('이미지 버전 2026.12.1')});
   expect(check(report,'gateway')).toMatchObject({state:'info',detail:expect.stringMatching(/^해당 없음 \(AgentOS OS\)/)});
   expect(check(report,'upgrade:last')?.detail).toMatch(/^해당 없음/);
   expect(check(report,'launchagent')).toBeUndefined();
   // A stage-1 image still runs AgentOS as a global user unit: reported, not an error.
   const fallback=await doctor({platform:'linux',edition:osInfo,bootc:fakeBootc,systemctl:async args=>({code:0,stdout:args[0]==='--user'?'LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nSubState=running\n':'LoadState=not-found\n',stderr:''})});
   expect(check(fallback,'systemd')).toMatchObject({state:'info',detail:expect.stringContaining('사용자 유닛으로 실행')});
  });
  it('Linux and macOS: the edition line, then the checks they always had',async()=>{
   const linux=await doctor({platform:'linux',systemctl:async()=>({code:0,stdout:'',stderr:''})});
   expect(linux.checks[0]).toMatchObject({id:'edition',detail:expect.stringMatching(/^Linux 네이티브 \(/)});
   expect(check(linux,'systemd')?.title).toBe('로그인 시 자동 시작 (systemd 사용자 유닛)');
   expect(check(linux,'bootc')).toBeUndefined();
   const mac=await doctor({platform:'darwin',edition:editionInfo(probe({platform:'darwin',arch:'arm64'}))});
   expect(mac.checks[0]).toMatchObject({id:'edition',detail:'macOS 네이티브 (arm64) · 업데이트: 소스 자체 업그레이드'});
   expect(check(mac,'launchagent')).toBeDefined();
   expect(check(mac,'gateway')?.detail).not.toMatch(/해당 없음/);
  });
 });
});

describe('agentos edition',()=>{
 it('parses `agentos edition [--json]` only',()=>{
  expect(parseCli(['edition'])).toEqual({command:{kind:'edition',json:false}});
  expect(parseCli(['edition','--json'],false)).toEqual({command:{kind:'edition',json:true}});
  expect(()=>parseCli(['edition','x'])).toThrow(UsageError);
  expect(()=>parseCli(['edition','--fix'])).toThrow(UsageError);
 });
 it('prints the edition, how it updates and its capabilities; --json is the same report',async()=>{
  const report=await editionReport({info:osInfo,bootc:fakeBootc});
  const text=renderEdition(report);
  expect(text[0]).toBe('에디션: AgentOS OS (Fedora bootc 45, 이미지 2026.12.1)');
  expect(text.join('\n')).toContain('판별: /usr/lib/agentos/edition · bootc 부팅 (/run/ostree-booted) · VARIANT_ID=agentos');
  expect(text.join('\n')).toContain('이미지 상태: 실행 중 ghcr.io/jung-geun/agentos-os:45');
  expect(text.find(line=>line.includes('업데이트 방식'))).toMatch(/이미지 \(bootc\)$/);
  expect(text.find(line=>line.includes('데스크톱'))).toMatch(/키오스크 세션/);
  const out:string[]=[];
  expect(await editionCommand({json:true},{out:text=>out.push(text)},{info:osInfo,bootc:fakeBootc})).toBe(0);
  const parsed=JSON.parse(out[0]!) as typeof report;
  expect(parsed).toMatchObject({label:'AgentOS OS (Fedora bootc 45, 이미지 2026.12.1)',capabilities:{selfUpgrade:'image',systemdSystem:true},bootc:{available:true}});
  // Source editions never ask bootc.
  const mac=await editionReport({info:editionInfo(probe({platform:'darwin',arch:'arm64'})),bootc:async()=>{throw new Error('must not run');}});
  expect(mac).toMatchObject({label:'macOS 네이티브 (arm64)',bootc:null,capabilities:{launchAgent:true}});
  expect(renderEdition(mac).find(line=>line.includes('업데이트 방식'))).toMatch(/소스 자체 업그레이드$/);
 });
});
