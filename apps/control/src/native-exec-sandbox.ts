import {lstatSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {AppError} from '@agent-os/contracts';
import type {ExecIsolation} from './native-agent-tools.ts';
import {dockerLauncher,imagePattern,probeDocker,type ContainerLauncher,type ContainerRequest} from './native-exec-docker.ts';
import {lightVmLauncher,probeLightVm} from './native-exec-lightvm.ts';

/*
 * Which sandbox runs the agent's exec (docs/exec-sandbox.md). File tools are not affected: they stay on the host behind the path policy
 * of native-agent-tools.ts (resolveNativePath).
 *
 *  os      — the OS sandbox only (sandbox-exec on macOS, the Landlock helper on Linux): the behaviour before this setting existed.
 *  docker  — a short-lived Docker container per command (native-exec-docker.ts).
 *  lightvm — a light VM per command: Apple container on macOS, Docker with Kata/gVisor on Linux (native-exec-lightvm.ts).
 *  auto    — the OS sandbox when it works here, else docker when a daemon answers, else lightvm, else exec stays off and the error says
 *            what to install.
 * An explicit docker or lightvm choice never falls back to anything else: when the backend is missing, exec is off (fail closed).
 *
 * Where the choice comes from, strongest first: AGENTOS_EXEC_SANDBOX (+ _IMAGE, _NETWORK) in Control's environment (operators and
 * tests), then the settings agent.execSandbox / agent.execSandboxImage / agent.execSandboxNetwork (agentos_settings, stored in the
 * private store as exec-sandbox.json), then the defaults. A NativeToolContext.execIsolation set by the caller is final (tests).
 * Not to be confused with AGENT_OS_EXEC_SANDBOX, the path of the Linux Landlock helper.
 */

/**
 * The Linux Landlock helper (infra/native-exec-sandbox). Where it comes from, strongest first: AGENT_OS_EXEC_SANDBOX, the installed
 * /usr/local/libexec/agent-os/native-exec-sandbox, then the build in this checkout (`pnpm exec tsx scripts/build-exec-sandbox.ts`,
 * .build/native-exec-sandbox/native-exec-sandbox). A candidate counts only as an owner- or root-owned regular executable that group
 * and others cannot write, like the host PTY helper; the detection in native-agent-tools.ts then runs its --probe.
 */
export const installedExecSandboxHelper='/usr/local/libexec/agent-os/native-exec-sandbox';
export const builtExecSandboxHelper=fileURLToPath(new URL('../../../.build/native-exec-sandbox/native-exec-sandbox',import.meta.url));
export function trustedHelperFile(path:string,stat:(path:string)=>{isFile():boolean;uid:number;mode:number}|undefined=candidate=>{try{return lstatSync(candidate);}catch{return undefined;}}):boolean{
 const info=stat(path);
 return Boolean(info?.isFile()&&(info.uid===0||info.uid===process.getuid?.())&&(info.mode&0o022)===0&&(info.mode&0o100)!==0);
}
export function resolveExecSandboxHelper(env:NodeJS.ProcessEnv=process.env,trusted:(path:string)=>boolean=path=>trustedHelperFile(path)):string{
 if(env.AGENT_OS_EXEC_SANDBOX)return env.AGENT_OS_EXEC_SANDBOX;
 for(const candidate of [installedExecSandboxHelper,builtExecSandboxHelper])if(trusted(candidate))return candidate;
 return installedExecSandboxHelper;
}

export const execSandboxModes=['auto','os','docker','lightvm'] as const;
export type ExecSandboxMode=typeof execSandboxModes[number];
export type ExecSandboxNetwork='none'|'bridge';
/**
 * node:24-bookworm-slim: an official image (Docker Official Images) on Debian with bash, coreutils, node, npm and corepack (pnpm), the
 * same Node major AgentOS itself runs on, ~80 MB. debian:stable-slim is smaller but has no language runtime at all, and most of the
 * agent's work in AgentOS projects is Node/TypeScript. Owners who need git, python or compilers set agent.execSandboxImage.
 */
export const execSandboxDefaults={mode:'auto' as ExecSandboxMode,image:'node:24-bookworm-slim',network:'bridge' as ExecSandboxNetwork};
const settingsFile='exec-sandbox.json';
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}

let store:Store|undefined;
/** Lets exec read the owner's settings. AgentOSSettings binds Control's private store when it is created. */
export function bindExecSandboxStore(value:Store|undefined){store=value;}

export interface ExecSandboxSettings {mode:ExecSandboxMode;image:string;network:ExecSandboxNetwork;source:{mode:'env'|'setting'|'default';image:'env'|'setting'|'default';network:'env'|'setting'|'default'}}
async function stored(from:Store|undefined=store):Promise<Partial<Record<'mode'|'image'|'network',unknown>>>{
 try{const text=await from?.get(settingsFile);const value=text?JSON.parse(text) as unknown:{};return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}catch{return {};}
}
const validMode=(value:unknown):value is ExecSandboxMode=>typeof value==='string'&&(execSandboxModes as readonly string[]).includes(value);
const validNetwork=(value:unknown):value is ExecSandboxNetwork=>value==='none'||value==='bridge';
const validImage=(value:unknown):value is string=>typeof value==='string'&&value.length<=256&&imagePattern.test(value);
/** The effective choice and where each part came from. An invalid environment value is ignored rather than trusted. */
export async function readExecSandboxSettings(env:NodeJS.ProcessEnv=process.env):Promise<ExecSandboxSettings>{
 const saved=await stored();
 const pick=<T>(envValue:unknown,savedValue:unknown,valid:(value:unknown)=>value is T,fallback:T):[T,'env'|'setting'|'default']=>
  valid(envValue)?[envValue,'env']:valid(savedValue)?[savedValue,'setting']:[fallback,'default'];
 const [mode,modeSource]=pick(env.AGENTOS_EXEC_SANDBOX?.trim().toLowerCase(),saved.mode,validMode,execSandboxDefaults.mode);
 const [image,imageSource]=pick(env.AGENTOS_EXEC_SANDBOX_IMAGE?.trim(),saved.image,validImage,execSandboxDefaults.image);
 const [network,networkSource]=pick(env.AGENTOS_EXEC_SANDBOX_NETWORK?.trim().toLowerCase(),saved.network,validNetwork,execSandboxDefaults.network);
 return {mode,image,network,source:{mode:modeSource,image:imageSource,network:networkSource}};
}

/** The backend exec uses now, for prompts and errors that cannot wait for a probe (set by every resolution and status). */
let last:{isolation:ExecIsolation;settings:ExecSandboxSettings;hint:string}|undefined;
/**
 * The backend for the next command. `os` is the OS sandbox probe of native-agent-tools.ts. An unavailable explicit docker/lightvm
 * choice throws; auto with nothing available resolves to `none`, which execLauncher turns into its existing refusal (and, for a
 * host-scoped agent on Linux, the existing unconfined run).
 */
export async function resolveExecIsolation(os:()=>Promise<ExecIsolation>):Promise<{isolation:ExecIsolation;settings:ExecSandboxSettings}>{
 const settings=await readExecSandboxSettings();
 const remember=(isolation:ExecIsolation,hint='')=>{last={isolation,settings,hint};return {isolation,settings};};
 if(settings.mode==='os')return remember(await os());
 if(settings.mode==='docker'){
  const docker=await probeDocker();
  if(!docker.ok){remember('none');throw new AppError('service_unavailable','exec is turned off: agent.execSandbox is docker, but Docker is not available — '+docker.reason+' '+docker.install,503);}
  return remember('docker');
 }
 if(settings.mode==='lightvm'){
  const light=await probeLightVm();
  if(!light.ok){remember('none');throw new AppError('service_unavailable','exec is turned off: agent.execSandbox is lightvm, but no light VM sandbox is available — '+light.reason+' '+light.install,503);}
  return remember('lightvm');
 }
 const native=await os();
 if(native!=='none')return remember(native);
 if((await probeDocker()).ok)return remember('docker');
 if((await probeLightVm()).ok)return remember('lightvm');
 return remember('none',await installHint());
}
async function installHint():Promise<string>{
 const [docker,light]=await Promise.all([probeDocker(),probeLightVm()]);
 return ' Container sandboxes are not available either (agent.execSandbox auto): Docker — '+(docker.ok?'ok':docker.reason+' '+docker.install)+' Light VM — '+(light.ok?'ok':light.reason+' '+light.install);
}
/** What to install, appended to exec's "turned off" errors when auto found nothing (empty otherwise). */
export function execSandboxHint():string{return last?.isolation==='none'?last.hint:'';}

/** The container or VM launcher for a resolved docker/lightvm isolation. */
export async function containerLauncher(isolation:'docker'|'lightvm',request:Omit<ContainerRequest,'image'|'network'>,signal?:AbortSignal,settings?:Pick<ExecSandboxSettings,'image'|'network'>):Promise<ContainerLauncher>{
 const chosen=settings??await readExecSandboxSettings();
 const full={...request,image:chosen.image,network:chosen.network};
 return isolation==='docker'?dockerLauncher(full,signal):lightVmLauncher(full,signal);
}

/**
 * One sentence for the exec tool description: which sandbox enforces the reach just described. The description is built before the
 * first command, so it tells what the last resolution found (and starts one, so the next run's description is exact).
 */
export function execSandboxSentence(scope:'host'|'workspace',explicit?:ExecIsolation,os?:()=>Promise<ExecIsolation>):string{
 if(!explicit&&!last&&os)void resolveExecIsolation(os).catch(()=>undefined);
 const isolation=explicit??last?.isolation,settings=last?.settings??{...execSandboxDefaults};
 if(!isolation)return 'A sandbox enforces this for everything the command does (the OS sandbox, or a Linux container or light VM when agent.execSandbox picks one; the result then says where it ran)';
 if(isolation==='docker'||isolation==='lightvm'){
  const where=scope==='workspace'?'only the workspace is mounted':'your home folder (read-only when it holds protected AgentOS state) and the workspace are mounted';
  return 'Each command runs in a fresh Linux '+(isolation==='docker'?'Docker container':'light VM')+' (image '+settings.image+', network '+settings.network+'): '+where+', at the same absolute paths; macOS programs are not inside, only the image\'s Linux tools, and nothing outside the mounted folders persists. This sandbox enforces that for everything the command does';
 }
 return 'An OS sandbox enforces this for everything the command does';
}

export interface ExecSandboxBackendState {state:'ok'|'unavailable';detail:string;install?:string}
export interface ExecSandboxStatus {
 mode:ExecSandboxMode;modeSource:'env'|'setting'|'default';image:string;network:ExecSandboxNetwork;
 /** What exec runs under right now (none = exec is off, or unconfined for a host-scoped agent on Linux). */
 active:ExecIsolation;
 os:ExecSandboxBackendState;docker:ExecSandboxBackendState;lightvm:ExecSandboxBackendState;
 /** One line for doctor and the CLI. */
 summary:string;
}
const labels:Record<ExecIsolation,string>={'sandbox-exec':'macOS sandbox-exec','landlock':'Linux Landlock','docker':'Docker 컨테이너','lightvm':'light VM','none':'없음'};
/** Every backend's availability and the one in use, for doctor (scripts/agentos-cli/doctor.ts) and the CLI overview. */
export async function execSandboxStatus(os:()=>Promise<ExecIsolation>):Promise<ExecSandboxStatus>{
 const settings=await readExecSandboxSettings();
 const [native,docker,light]=await Promise.all([os(),probeDocker(),probeLightVm()]);
 let active:ExecIsolation;
 try{active=(await resolveExecIsolation(async()=>native)).isolation;}catch{active='none';}
 const backend=(ok:boolean,detail:string,install?:string):ExecSandboxBackendState=>({state:ok?'ok':'unavailable',detail,...!ok&&install?{install}:{}});
 const status:ExecSandboxStatus={
  mode:settings.mode,modeSource:settings.source.mode,image:settings.image,network:settings.network,active,
  os:backend(native!=='none',native!=='none'?labels[native]:process.platform==='darwin'?'sandbox-exec가 이 환경에서 동작하지 않습니다 (이미 샌드박스 안에서 실행 중일 수 있음).':process.platform==='linux'?'Landlock 헬퍼('+resolveExecSandboxHelper()+')가 없거나 커널이 Landlock ABI 3(Linux 6.2)을 지원하지 않습니다. 헬퍼 빌드: pnpm exec tsx scripts/build-exec-sandbox.ts':'이 OS에는 OS 샌드박스가 없습니다.'),
  docker:docker.ok?backend(true,docker.cli.source+' · '+docker.cli.host+' · 런타임 '+docker.cli.runtimes.join(',')):backend(false,docker.reason,docker.install),
  lightvm:light.ok?backend(true,light.detail):backend(false,light.reason,light.install),
  summary:'',
 };
 const how=settings.source.mode==='env'?' (AGENTOS_EXEC_SANDBOX로 고정)':settings.source.mode==='setting'?'':' (기본값)';
 const extra=active==='docker'||active==='lightvm'?' · 이미지 '+settings.image+' · 네트워크 '+settings.network:'';
 status.summary='exec 격리: '+labels[active]+' — 설정 '+settings.mode+how+extra+(active==='none'?(process.platform==='linux'?' (작업공간 제한 모드에서는 exec 꺼짐, 기계 전체 모드에서는 격리 없이 실행)':' (exec 꺼짐)'):'');
 return status;
}

/** What to install when exec has no sandbox, from the backends' own guidance (null while one works). */
export function sandboxHint(status:ExecSandboxStatus):string|null{
 if(status.active!=='none')return null;
 if(status.docker.state==='ok')return 'Docker를 쓸 수 있습니다: agent.execSandbox를 auto 또는 docker로 바꾸세요.';
 if(status.lightvm.state==='ok')return 'light VM을 쓸 수 있습니다: agent.execSandbox를 auto 또는 lightvm으로 바꾸세요.';
 return [...new Set([status.docker,status.lightvm].map(item=>item.install).filter(Boolean))].join(' / ')||null;
}

/** agentos_settings rows (agentos-settings.ts): agent.execSandbox, agent.execSandboxImage, agent.execSandboxNetwork. */
export function execSandboxSettingRows(settingsStore:Store){
 const invalid=(message:string)=>new AppError('invalid_input',message,422);
 const write=async(change:Record<string,unknown>)=>{await settingsStore.set(settingsFile,JSON.stringify({...await stored(settingsStore),...change}));};
 const read=async<K extends 'mode'|'image'|'network'>(key:K,valid:(value:unknown)=>boolean)=>{const value=(await stored(settingsStore))[key];return valid(value)?value:execSandboxDefaults[key];};
 const text=(input:unknown)=>typeof input==='string'?input.trim():input;
 return [
  {key:'agent.execSandbox',group:'에이전트',who:'manager' as const,
   description:'에이전트 exec(명령 실행)를 어떤 격리에서 돌릴지. auto: OS 샌드박스(sandbox-exec/Landlock)가 되면 그것, 아니면 Docker, 아니면 light VM, 다 안 되면 exec 꺼짐. os/docker/lightvm은 그 백엔드만 쓰고 없으면 exec가 꺼집니다. 다음 명령부터 적용. 파일 도구는 영향 없음. Control 환경변수 AGENTOS_EXEC_SANDBOX가 있으면 그게 우선합니다.',
   values:execSandboxModes.join(' | ')+' (기본 auto)',
   read:async()=>read('mode',validMode),
   parse:(input:unknown)=>{const value=typeof input==='string'?input.trim().toLowerCase():input;if(!validMode(value))throw invalid(execSandboxModes.join(', ')+' 중 하나여야 합니다.');return value;},
   risk:(value:unknown)=>value==='docker'||value==='lightvm'||value==='os'?'선택한 격리('+String(value)+')를 이 기계에서 쓸 수 없으면 에이전트의 exec(명령 실행)가 꺼집니다. agentos doctor의 "exec 격리" 항목에서 사용 가능 여부를 먼저 확인하세요.':null,
   write:async(value:unknown)=>write({mode:value})},
  {key:'agent.execSandboxImage',group:'에이전트',who:'manager' as const,
   description:'docker·light VM 격리에서 명령을 돌릴 컨테이너 이미지 (/bin/bash 필요). 처음 쓸 때 한 번 받아 옵니다.',
   values:'이미지 참조 (예: node:24-bookworm-slim, debian:stable-slim, ghcr.io/org/img:tag), 기본 '+execSandboxDefaults.image,
   read:async()=>read('image',validImage),
   parse:(input:unknown)=>{const value=text(input);if(!validImage(value))throw invalid('컨테이너 이미지 참조여야 합니다 (소문자 이름[:태그][@sha256:…]).');return value;},
   write:async(value:unknown)=>write({image:value})},
  {key:'agent.execSandboxNetwork',group:'에이전트',who:'manager' as const,
   description:'docker·light VM 격리에서 명령의 네트워크. bridge: 인터넷 사용 가능(기본), none: 네트워크 없음.',
   values:'none | bridge (기본 bridge)',
   read:async()=>read('network',validNetwork),
   parse:(input:unknown)=>{const value=typeof input==='string'?input.trim().toLowerCase():input;if(!validNetwork(value))throw invalid('none 또는 bridge여야 합니다.');return value;},
   write:async(value:unknown)=>write({network:value})},
 ];
}
