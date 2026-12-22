import { chmod, mkdir, open, realpath, lstat, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { z } from 'zod';
import { AppError } from '@agent-os/contracts';
import {newInstallReleaseWatch,newInstallUpdateSettings,releaseWatchFile,updateSettingsFile} from '@agent-os/contracts/npm-package';

export interface AppConfig {
 home:string;privateDir:string;vault:string;origin:string;publicUrl?:string;controlPort:number;databasePath:string;authSecret:string;
 mem0Port:number;gatewayPort:number;gatewayUrl:string;mainGatewayPort:number;mem0Url:string;hostSocket:string;
 dockerContext?:string;computerBackend?:'vz'|'container';gatewayBindHost:'127.0.0.1'|'0.0.0.0';gatewayCallbackEndpoint?:string;gatewayHostGatewayIp?:string;
 maxRuns:number;maxSandboxes:number;cpu:number;memoryMiB:number;maxDepth:number;maxChildren:number;
 /** Archival restore/custody selectors only. Control never launches a managed Main runtime. */
 mainExecution:'host'|'sandbox';mainSandboxCpu:number;mainSandboxMemoryMiB:number;
}
const PublicOrigin=z.url().refine(value=>{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash;},'Public URL must be an HTTPS origin');
const HostGatewayIp=z.ipv4().refine(value=>{const [a=0,b=0]=value.split('.').map(Number);return a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168);},'Host gateway must be a private IPv4 address');
/** `postgresPort` is accepted only as a stored legacy key of pre-SQLite installations: Control ignores it; scripts/migrate-postgres-to-sqlite.ts reads it to locate the old database. */
const StoredFields=z.object({vault:z.string().refine(isAbsolute,'Vault must be an absolute path'),publicUrl:PublicOrigin.optional(),dockerContext:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).optional(),computerBackend:z.enum(['vz','container']).optional(),gatewayBindHost:z.enum(['127.0.0.1','0.0.0.0']).default('127.0.0.1'),gatewayCallbackEndpoint:z.string().optional(),gatewayHostGatewayIp:HostGatewayIp.optional(),controlPort:z.number().int().min(1).max(65535).default(4310),postgresPort:z.number().int().min(1).max(65535).optional(),mem0Port:z.number().int().min(1).max(65535).default(18888),gatewayPort:z.number().int().min(1).max(65535).default(17671),mainGatewayPort:z.number().int().min(1).max(65535).default(18791),maxRuns:z.number().int().min(1).max(32).default(4),maxSandboxes:z.number().int().min(1).max(32).default(4),cpu:z.number().int().min(1).max(32).default(2),memoryMiB:z.number().int().min(512).max(65536).default(2048),maxDepth:z.number().int().min(1).max(10).default(4),maxChildren:z.number().int().min(1).max(100).default(8),mainExecution:z.enum(['host','sandbox']).default('host'),mainSandboxCpu:z.number().int().min(1).max(32).default(2),mainSandboxMemoryMiB:z.number().int().min(1024).max(65536).default(3072)}).strict();
const StoredConfig=StoredFields.refine(value=>value.gatewayCallbackEndpoint===undefined||value.gatewayCallbackEndpoint==='https://host.docker.internal:'+value.gatewayPort,'Gateway callback must be https://host.docker.internal:<gatewayPort>').refine(value=>new Set([value.controlPort,value.mem0Port,value.gatewayPort]).size===3,'AgentOS service ports must be distinct');
const ConfigPatch=StoredFields.omit({vault:true,postgresPort:true,mainExecution:true,mainSandboxCpu:true,mainSandboxMemoryMiB:true,mainGatewayPort:true}).partial().extend({publicUrl:PublicOrigin.nullable().optional(),dockerContext:StoredFields.shape.dockerContext.nullable().optional(),computerBackend:StoredFields.shape.computerBackend.nullable().optional(),gatewayCallbackEndpoint:z.string().nullable().optional(),gatewayHostGatewayIp:HostGatewayIp.nullable().optional()}).strict();
export class PrivateStore {
 constructor(readonly dir:string){}
 async initialize(){await mkdir(this.dir,{recursive:true,mode:0o700});const stat=await lstat(this.dir);if(stat.isSymbolicLink()||!stat.isDirectory()||stat.uid!==process.getuid?.())throw new AppError('forbidden','Private directory must be an owner-owned directory',403);await chmod(this.dir,0o700);}
 private path(name:string){if(!/^[a-z0-9][a-z0-9_.-]{0,100}$/.test(name))throw new AppError('invalid_input','Invalid secret name');return join(this.dir,name);}
 async get(name:string):Promise<string|undefined>{try{const file=await open(this.path(name),constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await file.stat();if(!stat.isFile()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)throw new AppError('forbidden','Secret file permissions must be 0600',403);return await file.readFile('utf8');}finally{await file.close();}}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}}
 async create(name:string,value:string):Promise<string>{await this.initialize();try{const file=await open(this.path(name),'wx',0o600);try{await file.writeFile(value);await file.sync();}finally{await file.close();}return value;}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST'){const existing=await this.get(name);if(existing!==undefined)return existing;}throw error;}}
 /** Replace a durable JSON snapshot without truncating its last complete copy on a crash. */
 async setAtomic(name:string,value:string){
  await this.initialize();const path=this.path(name),temp=path+'.'+randomBytes(12).toString('hex')+'.tmp';
  const file=await open(temp,'wx',0o600);
  try{try{await file.writeFile(value);await file.sync();}finally{await file.close();}await rename(temp,path);}finally{await unlink(temp).catch(()=>undefined);}
 }
 async set(name:string,value:string){await this.initialize();const file=await open(this.path(name),constants.O_WRONLY|constants.O_CREAT|constants.O_TRUNC|constants.O_NOFOLLOW,0o600);try{const stat=await file.stat();if(!stat.isFile()||stat.uid!==process.getuid?.())throw new AppError('forbidden','Secret must be an owner file',403);await file.chmod(0o600);await file.writeFile(value);await file.sync();}finally{await file.close();}}
}
/** What decides the default AgentOS home; every field defaults to this process (tests inject another platform). */
export interface HomeContext {platform?:NodeJS.Platform;env?:NodeJS.ProcessEnv;userHome?:string}
/** An XDG base directory variable counts only when it is an absolute path (XDG Base Directory spec); otherwise the fallback. */
export const xdgDir=(value:string|undefined,fallback:string)=>value&&isAbsolute(value)?value:fallback;
/**
 * The platform's data folder for AgentOS when AGENT_OS_HOME is not set:
 * macOS `~/Library/Application Support/AgentOS`, Linux `$XDG_DATA_HOME/agentos` (default `~/.local/share/agentos`, the same
 * folder infra/os/session/agentos-env uses).
 */
export function platformDataHome({platform=process.platform,env=process.env,userHome=homedir()}:HomeContext={}):string{
 return platform==='linux'?join(xdgDir(env.XDG_DATA_HOME,join(userHome,'.local','share')),'agentos'):join(userHome,'Library/Application Support/AgentOS');
}
/** The default home as people write it in help texts (`~/…` when it is under the user's home). */
export function defaultHomeLabel(context:HomeContext={}):string{
 const platform=context.platform??process.platform,env=context.env??process.env;
 if(platform!=='linux')return '~/Library/Application Support/AgentOS';
 return env.XDG_DATA_HOME&&isAbsolute(env.XDG_DATA_HOME)?'$XDG_DATA_HOME/agentos':'~/.local/share/agentos';
}
/*
 * The Docker image (infra/docker/agentos, AGENTOS_EDITION=container) only: Control listens on every interface of the container so a
 * published port (`-p 127.0.0.1:4310:4310`) reaches it, and the browser's origin may be a plain-HTTP loopback name of the host
 * (`http://localhost:4310`). Everywhere else both variables are refused: a native Control stays on 127.0.0.1 and its origin is
 * http://127.0.0.1:<port> or the HTTPS public URL. The owner-only local-proof routes (first owner, recovery) still demand a loopback
 * socket peer, which a forwarded port never is — inside the container that is `docker exec … agentos owner bootstrap`.
 */
const containerEdition=(env:NodeJS.ProcessEnv)=>env.AGENTOS_EDITION?.trim().toLowerCase()==='container';
/** The address Control listens on: 127.0.0.1, or AGENT_OS_LISTEN_HOST (0.0.0.0 / ::) in the Docker image. */
export function controlListenHost(env:NodeJS.ProcessEnv=process.env):string{
 const value=env.AGENT_OS_LISTEN_HOST?.trim();
 if(!value||value==='127.0.0.1')return '127.0.0.1';
 if(!containerEdition(env))throw new AppError('invalid_input','AGENT_OS_LISTEN_HOST is only honoured in the Docker image (AGENTOS_EDITION=container); a native Control listens on 127.0.0.1');
 if(!['0.0.0.0','::'].includes(value))throw new AppError('invalid_input','AGENT_OS_LISTEN_HOST must be 127.0.0.1, 0.0.0.0 or ::');
 return value;
}
const LocalHttpOrigin=z.url().refine(value=>{const url=new URL(value);return url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash;},'AGENT_OS_ORIGIN must be http://localhost:<port>, http://127.0.0.1:<port> or http://[::1]:<port>');
/** AGENT_OS_ORIGIN of the Docker image (the host's loopback address of the published port), or undefined. */
export function containerOrigin(env:NodeJS.ProcessEnv=process.env):string|undefined{
 const value=env.AGENT_OS_ORIGIN?.trim();
 if(!value)return undefined;
 if(!containerEdition(env))throw new AppError('invalid_input','AGENT_OS_ORIGIN is only honoured in the Docker image (AGENTOS_EDITION=container); use the HTTPS public URL elsewhere');
 return new URL(LocalHttpOrigin.parse(value)).origin;
}
export const defaultHomeFor=(context:HomeContext={})=>resolve((context.env??process.env).AGENT_OS_HOME??platformDataHome(context));
export const defaultHome=()=>defaultHomeFor();
export async function readPrivateConfig(home=defaultHome()){const text=await new PrivateStore(join(home,'private')).get('config.json');if(text===undefined)throw new AppError('setup_required','Run pnpm agent-os setup first',503);const value=JSON.parse(text);if(value&&typeof value==='object'&&!Array.isArray(value))delete value.desktopPort;return StoredConfig.parse(value);}
export async function loadConfig(home=defaultHome()):Promise<AppConfig>{
 const privateDir=join(home,'private'),store=new PrivateStore(privateDir),{postgresPort:_legacyPostgresPort,...stored}=await readPrivateConfig(home);
 const configuredVault=process.env.AGENT_OS_VAULT??stored.vault;if(!isAbsolute(configuredVault))throw new AppError('invalid_input','AGENT_OS_VAULT must be an absolute path');const publicUrl=PublicOrigin.optional().parse(process.env.AGENT_OS_PUBLIC_URL??stored.publicUrl);
 let vault=resolve(configuredVault);try{const stat=await lstat(vault);if(stat.isSymbolicLink()||!stat.isDirectory())throw new AppError('invalid_input','Vault must be a real directory');vault=await realpath(vault);}catch(error){if(!['ENOENT','ENODEV','ENXIO','EIO','ESTALE','ETIMEDOUT','ENETDOWN','ENETUNREACH','EHOSTUNREACH'].includes((error as NodeJS.ErrnoException).code??''))throw error;}
 const authSecret=await store.get('auth-secret');if(!authSecret)throw new AppError('setup_required','Private credentials missing; run setup',503);
 return {...stored,home,privateDir,vault,publicUrl,authSecret,origin:publicUrl?new URL(publicUrl).origin:containerOrigin()??'http://127.0.0.1:'+stored.controlPort,databasePath:join(privateDir,'agent-os.db'),mem0Url:'http://127.0.0.1:'+stored.mem0Port,gatewayUrl:'https://127.0.0.1:'+stored.gatewayPort,hostSocket:join(privateDir,'host-bridge.sock')};
}
/** Owner-host configuration only; credentials and vault identity cannot be patched here. */
export async function updatePrivateConfig(patch:unknown,home=defaultHome()):Promise<void>{const store=new PrivateStore(join(home,'private')),current=await readPrivateConfig(home),changes=ConfigPatch.parse(patch),merged:Record<string,unknown>={...current};for(const [key,value]of Object.entries(changes)){if(!Object.hasOwn(patch as object,key))continue;if(value===null)delete merged[key];else if(value!==undefined)merged[key]=value;}await store.set('config.json',JSON.stringify(StoredConfig.parse(merged),null,2));}
/**
 * A home nothing has been configured in yet: no configuration and no database. Read before config.json is created; running setup
 * again on a configured home (or on one whose database survived) is an existing install.
 */
async function isNewHome(store:PrivateStore){
 if(await store.get('config.json')!==undefined)return false;
 return lstat(join(store.dir,'agent-os.db')).then(()=>false,error=>(error as NodeJS.ErrnoException).code==='ENOENT');
}
/** Automatic updates start switched off on a new install (npm-package.ts newInstallUpdateSettings); a stored value is never replaced. */
async function storeNewInstallDefaults(store:PrivateStore){
 await store.create(updateSettingsFile,JSON.stringify(newInstallUpdateSettings));
 await store.create(releaseWatchFile,JSON.stringify(newInstallReleaseWatch));
}
export async function initializeConfig(vault:string,home=defaultHome()):Promise<AppConfig>{if(!isAbsolute(vault))throw new AppError('invalid_input','An absolute QA or owner vault path is required');const stat=await lstat(vault);if(stat.isSymbolicLink()||!stat.isDirectory())throw new AppError('invalid_input','Vault must be a real directory');const store=new PrivateStore(join(home,'private'));await store.initialize();const fresh=await isNewHome(store);await store.create('config.json',JSON.stringify(StoredConfig.parse({vault}),null,2));for(const name of ['postgres-password','mem0-postgres-password','auth-secret','bootstrap-secret','mem0-bootstrap-secret'])await store.create(name,randomBytes(32).toString('base64url'));if(fresh)await storeNewInstallDefaults(store);for(const name of ['library','artifacts','runtime'])await mkdir(join(home,name),{recursive:true,mode:0o700});return loadConfig(home);}
export async function assertPortAvailable(port:number,host='127.0.0.1'):Promise<void>{const {promise,resolve,reject}=Promise.withResolvers<void>();const server=createServer();server.once('error',()=>reject(new AppError('port_conflict','Port '+host+':'+port+' is occupied; change AgentOS config, do not kill its owner',409)));server.listen(port,host,()=>server.close(error=>error?reject(error):resolve()));await promise;}
