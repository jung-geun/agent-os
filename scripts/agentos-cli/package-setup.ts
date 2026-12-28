import {installRescue} from '../rescue-runtime.mjs';
import {cp,lstat,mkdir,realpath,symlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {delimiter,dirname,join,resolve,sep} from 'node:path';
import {parseArgs} from 'node:util';
import {pickRegistry} from '../../apps/control/src/package-registry.ts';
import {detectInstallMethod,hostEditionProbe} from '../../apps/control/src/edition.ts';
import {hostPackagePlatform,platformPackageName} from '@agent-os/contracts/npm-package';
import {currentLink,findPlatformPackage,linkWorkspace,materializeNatives,readCurrent,releasesDir,switchCurrent,updateState,verifyManifest} from './package-release.ts';
import {defaultRunner,type UpdateDeps} from './update.ts';
import {entryNodeFlags} from '../install-root.ts';
import {resolveEntry} from '../entry-command.ts';

/*
 * `agentos setup` (also `agentos install`, `npx <package> install`) of an npm install, run inside the release the launcher
 * (bin/agentos.mjs) just copied to <home>/releases/<version>/lib/node_modules/<name>:
 *  1. manifest check, workspace links, native helpers from the platform package (no install script does any of this);
 *  2. <home>/current → this release (first install only; a different installed version is changed with `agentos update`);
 *  3. configuration when there is none yet: the same `agent-os setup` a checkout runs (secrets, gateway), with --vault (default
 *     <home>/vault) and optional ports (--port for Control, --gateway-port, --mem0-port: a second AgentOS beside another one);
 *  4. --install-service: the LaunchAgent / systemd user unit, written with <home>/current paths (scripts/install-root.ts).
 * --no-configure stops after 2 (scripts/install.sh: a release bundle installed without a vault yet; `agentos setup --vault …` later
 * finds this release current and does 3–4).
 * The data home is the same as a checkout's: macOS ~/Library/Application Support/AgentOS, Linux $XDG_DATA_HOME/agentos.
 */

const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
const portOption=(value:string|undefined,name:string)=>{if(value===undefined)return undefined;const port=Number(value);if(!Number.isInteger(port)||port<1024||port>65535)throw new Error(name+'는 1024~65535 사이 정수입니다.');return port;};

/** `node --import <tsx loader> <root>/scripts/agent-os.ts …` of the active release (named through <home>/current). */
export function agentOs(deps:UpdateDeps,root:string,args:string[]){
 const run=deps.run??defaultRunner,env=deps.env??process.env;
 return run(process.execPath,[...entryNodeFlags(root),...resolveEntry(root,'scripts/agent-os.ts').args,...args],{cwd:root,timeoutMs:900_000,env:{...env,AGENT_OS_HOME:deps.home}});
}

export async function setupCommand(argv:readonly string[],deps:UpdateDeps):Promise<number>{
 const {values}=parseArgs({args:[...argv],allowPositionals:false,strict:true,options:{vault:{type:'string'},port:{type:'string'},'gateway-port':{type:'string'},'mem0-port':{type:'string'},
  'install-service':{type:'boolean'},registry:{type:'string'},json:{type:'boolean'},home:{type:'string'},provider:{type:'string'},'key-file':{type:'string'},'link-cli':{type:'boolean'},'no-configure':{type:'boolean'},help:{type:'boolean',short:'h'}}});
 const {home,io}=deps,env=deps.env??process.env;
 if(values.help){io.out('agentos setup [--vault PATH] [--port N] [--gateway-port N] [--mem0-port N] [--install-service] [--registry URL] [--link-cli] [--provider openai|anthropic --key-file FILE] [--no-configure]\n홈: '+home);return 0;}
 const ports={controlPort:portOption(values.port,'--port'),gatewayPort:portOption(values['gateway-port'],'--gateway-port'),mem0Port:portOption(values['mem0-port'],'--mem0-port')};
 if(values['no-configure']&&(values['install-service']||values.vault||values.provider||values['key-file']||Object.values(ports).some(value=>value!==undefined)))throw new Error('--no-configure 와 함께 쓸 수 없는 옵션입니다 (--vault, --port…, --provider, --install-service)');
 const root=await realpath(deps.root);
 const method=detectInstallMethod({...hostEditionProbe(env),installRoot:root});
 // The Docker image configures its /data volume in its entrypoint (infra/docker/agentos/entrypoint.sh); nothing is installed here.
 if(method==='container')throw new Error('Docker 이미지에서는 agentos setup 을 쓰지 않습니다: 컨테이너가 처음 시작할 때 /data 를 설정합니다. 첫 소유자 등록은 docker exec -it <컨테이너> agentos owner bootstrap');
 if(method!=='npm')throw new Error('agentos setup은 npm 패키지용입니다. 소스 설치('+root+')는 pnpm agent-os setup --vault PATH 를 쓰세요.');
 const releases=await realpath(releasesDir(home)).catch(()=>null);
 if(!releases||!(root+sep).startsWith(releases+sep))throw new Error('이 패키지('+root+')는 '+releasesDir(home)+' 아래의 릴리스가 아닙니다. 전역 설치한 agentos 명령으로 agentos setup 을 실행하세요 (그 명령이 릴리스로 복사합니다).');
 const verdict=await verifyManifest(root);
 if(!verdict.ok)throw new Error('패키지 무결성 검사 실패 ('+verdict.problems.length+'개): '+verdict.problems.slice(0,5).map(item=>item.path+' ('+item.problem+')').join(', '));
 const name=verdict.name!,version=verdict.version!;
 const steps:string[]=[];
 await linkWorkspace(root);
 // The platform package installed beside the bootstrap copy (npm i -g <tgz> <platform tgz>, or a separate global install) goes
 // into this release, so verification and later updates find it here.
 const bootstrapFrom=env.AGENTOS_BOOTSTRAP_FROM;
 if(bootstrapFrom&&!(await findPlatformPackage(root,name,undefined,{}))){
  const outside=await findPlatformPackage(bootstrapFrom,name,undefined,{});
  const platform=hostPackagePlatform();
  if(outside&&platform){const target=join(root,'node_modules',...platformPackageName(platform,name).split('/'));await mkdir(dirname(target),{recursive:true});await cp(outside.dir,target,{recursive:true});steps.push('플랫폼 패키지 복사: '+outside.dir);}
 }
 const natives=await materializeNatives(root,name,{env});
 steps.push('네이티브 도우미: '+(natives.installed.length+natives.unchanged.length)+'개 준비'+(natives.missing.length?', 없음: '+natives.missing.map(item=>item.file+(item.required?' (필수)':'')).join(', '):'')+(natives.problems.length?' · '+natives.problems.join('; '):''));
 // current: the first install points it here; another installed version is left alone.
 const current=await readCurrent(home);
 if(!current){await switchCurrent(home,version,name);steps.push('current → '+version);}
 else if(current.root!==root){
  io.err('이 홈에는 이미 '+current.version+'이(가) 설치되어 있습니다 ('+current.root+'). '+version+'(으)로 바꾸려면: agentos update --version '+version+' (서비스 정지·전환·헬스 확인·실패 시 되돌림)');
  return 1;
 }else steps.push('current: '+version+' (이미 설치됨)');
 const registry=await pickRegistry({explicit:values.registry,env}).catch(()=>null);
 await updateState(home,state=>({...state,current:version,registry:values.registry?registry:state.registry??registry,releases:[{version,installedAt:new Date().toISOString()},...state.releases.filter(item=>item.version!==version)].slice(0,20)}));
 if(!current)await installRescue({home,root,env,seed:true}).catch(()=>false);
 // Configuration (first time) through the release's own agent-os setup.
 const logical=currentLink(home),configured=await exists(join(home,'private','config.json'));
 if(values['no-configure']){
  // A home another install (a source checkout) still runs: `agentos up` would refuse, `agentos switch-install` moves it over.
  const {serviceNames,serviceState}=await import('./doctor.ts');
  let foreign:string|null=null;
  for(const service of serviceNames){const state=await serviceState(join(home,'private'),service,logical);if(state.record&&state.alive&&state.own===false){foreign=state.record.entry;break;}}
  const report={installed:name+'@'+version,home,current:logical+' → '+root,steps,natives,configured,next:foreign?'agentos switch-install --dry-run (이 홈은 다른 설치가 돌리는 중: '+foreign+')':configured?'agentos up':'agentos setup --vault PATH'};
  io.out(values.json?JSON.stringify(report,null,2):['AgentOS '+version+' 설치됨 (홈 '+home+', 설정은 '+(configured?'이미 있음':'아직 없음')+')',...steps.map(line=>'· '+line),'다음: '+report.next].join('\n'));
  return 0;
 }
 if(!configured){
  const vault=resolve(values.vault??join(home,'vault'));
  if(!values.vault)await mkdir(vault,{recursive:true,mode:0o700});
  const {initializeConfig,updatePrivateConfig}=await import('../../apps/control/src/config.ts');
  await initializeConfig(vault,home);
  const patch=Object.fromEntries(Object.entries(ports).filter(([,value])=>value!==undefined));
  if(Object.keys(patch).length)await updatePrivateConfig(patch,home);
  steps.push('설정 만듦: 볼트 '+vault+(Object.keys(patch).length?' · 포트 '+JSON.stringify(patch):''));
 }else if(Object.values(ports).some(value=>value!==undefined))io.err('이미 설정된 홈입니다: 포트는 바꾸지 않았습니다 (서비스를 멈춘 뒤 agent-os config --config-file 로 바꾸세요).');
 const setup=await agentOs(deps,logical,['setup','--home',home,...values.provider?['--provider',values.provider]:[],...values['key-file']?['--key-file',values['key-file']]:[]]);
 if(setup.code!==0)throw new Error('agent-os setup 실패 (exit '+setup.code+'):\n'+(setup.stderr||setup.stdout).trim().split('\n').slice(-12).join('\n'));
 // agent-os setup always prints its JSON report; nothing at all means the entry never ran (see entryNodeFlags).
 if(!setup.stdout.trim())throw new Error('agent-os setup이 아무것도 출력하지 않았습니다: '+join(logical,'scripts','agent-os.ts')+' 가 실행되지 않았습니다.');
 let next='';
 try{next=(JSON.parse(setup.stdout) as {next?:string}).next??'';}catch{/* plain output */}
 steps.push('agent-os setup 완료');
 if(values['install-service']){
  const service=await agentOs(deps,logical,['install-service','--home',home]);
  if(service.code!==0)throw new Error('서비스 등록 실패:\n'+(service.stderr||service.stdout).trim().split('\n').slice(-8).join('\n'));
  steps.push('로그인 시 자동 시작 등록 ('+(process.platform==='linux'?'systemd 사용자 유닛':'LaunchAgent')+', '+logical+' 경로)');
 }
 const cli=await cliOnPath(env);
 if(values['link-cli']&&!cli){
  const link=join(env.HOME??homedir(),'.local','bin','agentos');
  if(await exists(link))io.err(link+'가 이미 있어 바꾸지 않았습니다.');
  else{if(!await installRescue({home,root,env,launcher:link,seed:true})){await mkdir(join(env.HOME??homedir(),'.local','bin'),{recursive:true});await symlink(join(logical,'bin','agentos.mjs'),link);}steps.push('agentos 명령: '+link);}
 }
 const report={installed:name+'@'+version,home,current:logical+' → '+root,steps,natives,next:next||'agentos up 으로 시작한 뒤 웹 콘솔에서 소유자를 등록하세요.',cliOnPath:Boolean(cli)};
 io.out(values.json?JSON.stringify(report,null,2):['AgentOS '+version+' 설치됨 (홈 '+home+')',...steps.map(line=>'· '+line),'다음: '+(values['install-service']?'서비스가 시작됩니다. ':'agentos up · ')+report.next,
  ...cli?[]:['agentos 명령이 PATH에 없습니다 (npx로 설치했다면): agentos setup --link-cli 또는 '+join(logical,'bin','agentos.mjs')+' 를 직접 실행하세요.']].join('\n'));
 return 0;
}
async function cliOnPath(env:NodeJS.ProcessEnv){
 for(const dir of (env.PATH??'').split(delimiter).filter(Boolean))if(await exists(join(dir,'agentos')))return join(dir,'agentos');
 return null;
}

/** `agentos service install|uninstall`: the LaunchAgent / systemd user unit through `agent-os install-service` of the active release. */
export async function serviceCommand(argv:readonly string[],deps:UpdateDeps):Promise<number>{
 const {positionals}=parseArgs({args:[...argv],allowPositionals:true,strict:true,options:{home:{type:'string'}}});
 if(positionals.length!==1||!['install','uninstall'].includes(positionals[0]!))throw new Error('사용법: agentos service install|uninstall');
 const current=await readCurrent(deps.home);
 const root=current?currentLink(deps.home):deps.root;
 const result=await agentOs(deps,root,[positionals[0]==='install'?'install-service':'uninstall-service','--home',deps.home]);
 (result.code===0?deps.io.out:deps.io.err)((result.stdout+result.stderr).trim());
 return result.code===0?0:1;
}
