import {constants,accessSync,lstatSync,statSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {delimiter,join} from 'node:path';
import {UpdateSettings,updateSettingsFile,type SupervisorSetting} from '@agent-os/contracts/npm-package';
import {gatewayPaths,gatewaySupport} from '@agent-os/runtime';
import {PrivateStore,type AppConfig} from '../apps/control/src/config.ts';

/*
 * Which supervisor runs (docs/rust-supervisor.md). `agentos up`, launchd and systemd always start scripts/agent-os.ts; it replaces itself
 * (execve: same pid, so the service manager and the process record see one process) with the Rust program .build/supervisor/supervisor
 * when that is chosen and there, and otherwise goes on as the TypeScript supervisor. LaunchAgent and unit files therefore stay as they
 * are, and an older release put back in place starts its own supervisor from the same command.
 *
 * Choice: AGENTOS_SUPERVISOR=rust|node (emergency, service environment), else `agentos update --supervisor auto|rust|node`
 * (private/package-update-settings.json), else auto.
 */
export type SupervisorImplementation='rust'|'node';
export const supervisorBinary=(root:string)=>join(root,'.build/supervisor/supervisor');
/** What `auto` means: the platforms whose default is the Rust supervisor. None yet (docs/rust-supervisor.md, "기본값"). */
export const rustByDefault:readonly NodeJS.Platform[]=[];
export const automaticSupervisor=(platform:NodeJS.Platform=process.platform):SupervisorImplementation=>rustByDefault.includes(platform)?'rust':'node';
/** The running supervisor, from the command line in its process record. */
export const supervisorImplementation=(command:string):SupervisorImplementation=>/\.build\/supervisor\/supervisor up /.test(command)?'rust':'node';

/** A program on PATH (no process is started): a host without Docker must start and stop like any other. */
export function programOnPath(name:string,path=process.env.PATH??''):boolean{
 return path.split(delimiter).filter(Boolean).some(dir=>{try{const file=join(dir,name);if(!statSync(file).isFile())return false;accessSync(file,constants.X_OK);return true;}catch{return false;}});
}
const sound=(path:string)=>{try{const info=lstatSync(path);return info.isFile()&&info.uid===process.getuid?.()&&(info.mode&0o022)===0&&(info.mode&0o100)!==0;}catch{return false;}};

/** Starts of the Rust supervisor that did not get its services ready; it removes the file once they are. */
export const startGuardFile='supervisor-rust-start.json';
const guardLimit=3,guardMs=600_000;

export interface SupervisorChoice {implementation:SupervisorImplementation;reason:string}
export async function chooseSupervisor(config:Pick<AppConfig,'privateDir'>,root:string,options:{env?:NodeJS.ProcessEnv;platform?:NodeJS.Platform;now?:number}={}):Promise<SupervisorChoice>{
 const env=options.env??process.env,forced=env.AGENTOS_SUPERVISOR?.trim().toLowerCase();
 if(forced==='node')return {implementation:'node',reason:'AGENTOS_SUPERVISOR=node'};
 const setting:SupervisorSetting=await readFile(join(config.privateDir,updateSettingsFile),'utf8').then(text=>UpdateSettings.parse(JSON.parse(text)).supervisor??'auto',()=>'auto' as const);
 const wanted=forced==='rust'?'rust':setting==='auto'?automaticSupervisor(options.platform):setting;
 const reason=forced==='rust'?'AGENTOS_SUPERVISOR=rust':'supervisor '+setting;
 if(wanted==='node')return {implementation:'node',reason};
 if(!sound(supervisorBinary(root)))return {implementation:'node',reason:reason+', but there is no usable '+supervisorBinary(root)};
 const failed=await readStarts(config.privateDir,options.now);
 if(failed>=guardLimit)return {implementation:'node',reason:reason+', but its last '+failed+' starts did not get the services ready'};
 return {implementation:'rust',reason};
}
async function readStarts(privateDir:string,now=Date.now()){
 try{const value=JSON.parse(await readFile(join(privateDir,startGuardFile),'utf8')) as {count?:unknown;at?:unknown};return typeof value.count==='number'&&typeof value.at==='number'&&now-value.at<guardMs?value.count:0;}catch{return 0;}
}

/** The resolved configuration for the Rust program (Config::parse in infra/host-tools/supervisor/src/service.rs): paths and ports, no secret. */
export function rustSupervisorConfig(config:AppConfig,root:string,childEnv:NodeJS.ProcessEnv){
 const ports=config as AppConfig&{mainGatewayPort?:number;postgresPort?:number};
 const paths=gatewaySupport().supported?gatewayPaths({home:config.home,privateDir:config.privateDir,port:config.gatewayPort}):null;
 return {home:config.home,privateDir:config.privateDir,controlPort:config.controlPort,hostSocket:config.hostSocket,originHost:new URL(config.origin).host,
  usedPorts:[ports.gatewayPort,ports.mem0Port,ports.mainGatewayPort,ports.postgresPort].filter(port=>typeof port==='number'),
  node:process.execPath,nodeVersion:process.versions.node,root,childEnv,standalone:process.env.AGENT_OS_SUPERVISOR_MODE==='standalone',
  gateway:paths?{pidFile:paths.pidFile,binary:paths.binary,config:paths.config}:null};
}
/** Becomes the Rust supervisor when that is chosen; returns (with the reason) when the TypeScript one should run. */
export async function execRustSupervisor(config:AppConfig,root:string,childEnv:NodeJS.ProcessEnv):Promise<SupervisorChoice>{
 const choice=await chooseSupervisor(config,root);
 if(choice.implementation==='node')return choice;
 await new PrivateStore(config.privateDir).setAtomic(startGuardFile,JSON.stringify({count:await readStarts(config.privateDir)+1,at:Date.now()}));
 const binary=supervisorBinary(root);
 try{process.execve!(binary,[binary,'up','--foreground','--home',config.home],{...process.env as Record<string,string>,AGENTOS_SUPERVISOR_CONFIG:JSON.stringify(rustSupervisorConfig(config,root,childEnv))});}
 catch(error){return {implementation:'node',reason:choice.reason+', but it could not be started: '+(error instanceof Error?error.message:String(error))};}
 return {implementation:'node',reason:choice.reason+', but it could not be started'};
}
