import {SandboxShell} from './sandbox-shell.ts';
import {sandboxBytes,sandboxFile} from './sandbox-files.ts';
import {SshAlias} from '@agent-os/contracts/remote-hosts';
import {lstat,mkdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename} from 'node:path';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import type {DevHostExec} from './native-agent-tools.ts';
import type {NativeRunContext} from './native-requester.ts';
import {pathInside} from './path-inside.ts';
import type {SshCommandGuard} from './ssh-command-guard.ts';
import {withSignal} from './ssh-grants.ts';
import {DEFAULT_EXCLUDES,DevHostService,LOCAL_HOST,outsideWorkRoot,resolveRemoteCwd,type DevHostEntry,type DevHostFacts,type DevHostStatus} from './dev-hosts.ts';

/*
 * The agent side of 개발 컴퓨터 (dev-hosts.ts, docs/sandboxes.md):
 *  - exec `host` (native-agent-tools.ts remoteExec) through `prepare`/`settle` below; guardCall (native-agent.ts) asks `judge` first, so
 *    the role rule, deny rules, cards and the permission mode apply to a remote command exactly as to a local one, and a command that
 *    may write outside the host's work root asks.
 *  - dev_hosts (read): the hosts, their OS, size, tools and load. dev_sync (write): rsync of a working tree to the host and results back.
 *  - Owner's and managers' runs only: guests and members never reach another computer (run-policy.ts ownerTools; `prepare` checks again).
 *  - The prompt gets one line with the number of hosts (installDevHosts); the list itself is dev_hosts' answer, loaded through tool_search.
 */

const text=(value:string,details:Record<string,unknown>|null=null)=>({content:[{type:'text' as const,text:value}],details});
const trustedRole=(run:NativeRunContext)=>{const role=run.runRole?.();return role==='owner'||role==='manager';};
const refuse=()=>new AppError('forbidden','개발 컴퓨터는 소유자·관리자의 실행에서만 쓸 수 있습니다.',403);
const ago=(iso:string|undefined)=>{if(!iso)return '확인 전';const seconds=Math.max(0,Math.round((Date.now()-Date.parse(iso))/1000));return seconds<90?seconds+'초 전':seconds<5400?Math.round(seconds/60)+'분 전':Math.round(seconds/3600)+'시간 전';};
function describe(alias:string,label:string,facts:DevHostFacts|null,status:DevHostStatus|null,extra:string){
 const size=facts?facts.cpus+' cores, '+(facts.memoryMb>=1024?Math.round(facts.memoryMb/1024)+' GB':facts.memoryMb+' MB')+' RAM':'size unknown';
 const load=status?.online?'load '+(status.load?.join(' ')??'?')+(status.memAvailableMb!==null?', free '+(status.memAvailableMb>=1024?(status.memAvailableMb/1024).toFixed(1)+' GB':status.memAvailableMb+' MB'):''):'offline'+(status?.error?' ('+status.error.slice(0,120)+')':'');
 const tools=facts?Object.entries(facts.tools).map(([name,version])=>(name+' '+(version.match(/\d+(\.\d+)+/)?.[0]??'')).trim()).join(', '):'';
 return '- '+alias+(label!==alias?' ('+label+')':'')+': '+(facts?facts.osVersion+' '+facts.arch:'OS unknown')+' · '+size+' · '+load+' · checked '+ago(status?.checkedAt)+(tools?'\n  tools: '+tools:'')+extra;
}
const DevHostsInput=z.object({refresh:z.boolean().optional()}).strict();
const DevSyncInput=z.object({
 host:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/),
 direction:z.enum(['push','pull']),
 local:z.string().min(1).max(4096).optional(),
 remote:z.string().min(1).max(512).optional(),
 delete:z.boolean().optional(),
 includeGit:z.boolean().optional(),
 exclude:z.array(z.string().min(1).max(200).regex(/^[^\n\r\0]+$/)).max(30).optional(),
 timeoutMs:z.number().int().min(5000).max(900_000).optional(),
}).strict();
const DevSyncShown=z.object({
 host:z.string().describe('dev host alias'),direction:z.enum(['push','pull']).describe('push: local tree → host; pull: host → local'),
 local:z.string().optional().describe('local directory (default: the working directory)'),
 remote:z.string().optional().describe('folder under the host work root (default: the local folder name)'),
 delete:z.boolean().optional().describe('push: delete remote files missing locally (default true)'),
 includeGit:z.boolean().optional(),exclude:z.array(z.string()).optional(),timeoutMs:z.number().optional(),
});
/** Places a sync never reads from or writes to: key material and credentials of this machine's user. */
function secretPlace(path:string,home:string):string|null{
 if(path===home||pathInside(path,home))return '홈 디렉터리 전체(또는 그 위)는 동기화하지 않습니다 (~/.ssh 등 비밀이 들어 있음). 프로젝트 폴더를 고르세요.';
 for(const dir of ['.ssh','.gnupg','.aws','.kube','.docker','.config/gcloud','Library/Keychains'])if(pathInside(home+'/'+dir,path))return '비밀이 들어 있는 폴더(~/'+dir+')는 동기화하지 않습니다.';
 return null;
}

/** What one run gets of the development computers; `defaultHost` is a child's (spawn_agent host). */
export function devHostsForRun(service:DevHostService,run:NativeRunContext,defaultHost?:string,guard?:Pick<SshCommandGuard,'refuse'>,defaultCwd?:string):DevHostExec{
 const exec:DevHostExec={
  available:service.usableCount()>0,
  ...defaultHost?{defaultHost}:{},
  ...guard?{refuse:(command:string)=>guard.refuse(command)}:{},
  prepare:async(host,input)=>{if(!trustedRole(run))throw refuse();return service.execPlan(host,host===defaultHost&&defaultCwd?{...input,cwd:input.cwd??defaultCwd}:input);},
  settle:async(host,code,output)=>{
   if(!DevHostService.keyChanged(code,output))return null;
   await service.blockForKeyChange(host);
   return '개발 컴퓨터 "'+host+'"의 SSH 호스트 키가 고정한 키와 달라 연결을 끊었고, 이 컴퓨터를 끄고 소유자에게 알렸습니다. 다른 방법(ssh 직접 실행 등)으로 접속하지 마세요.';
  },
  judge:(tool,args)=>{
   const input=(args&&typeof args==='object'?args:{}) as Record<string,unknown>;
   if(tool==='dev_sync')return typeof input.host==='string'&&input.host!==LOCAL_HOST?{host:input.host}:undefined;
   if(tool!=='exec')return undefined;
   const host=typeof input.host==='string'?input.host:defaultHost;
   if(!host||host===LOCAL_HOST)return undefined;
   const entry=service.entry(host);if(!entry?.facts?.home)return {host};
   try{
    const root=service.require(host).root,cwd=resolveRemoteCwd(root,entry.facts.home,typeof input.cwd==='string'?input.cwd:host===defaultHost?defaultCwd:undefined);
    const outside=outsideWorkRoot(typeof input.command==='string'?input.command:'',cwd,root,entry.facts.home);
    return outside?{host,outside}:{host};
   }catch{return {host};}
  },
  tools:local=>[sandboxTool(service,run),devHostsTool(service,run,defaultHost),devSyncTool(service,run,local)],
 };
 return exec;
}

const Action=z.object({action:z.enum(['list','status','open','close']),host:SshAlias.optional()}).strict();
function sandboxTool(service:DevHostService,run:NativeRunContext):AgentTool{
 return {name:'sandbox',label:'sandbox',description:'Open, close or inspect the persistent SSH connection of an enabled development computer. This does not change the conversation location; the requester uses /sandbox for that.',parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(Action)),executionMode:'sequential',replay:'never',execute:async(_id,args)=>{
  if(!trustedRole(run))throw refuse();const {action,host}=Action.parse(args);await service.reconcile();
  if(action==='list')return text(service.usable().map(([alias])=>alias+': '+service.connections.status(alias).state).join('\n')||'(none)');
  if(!host)throw new AppError('invalid_input','host 별칭이 필요합니다.',422);service.require(host);
  if(action==='open')await service.connections.open(host);else if(action==='close')service.connections.pause(host);
  return text(host+': '+JSON.stringify(service.connections.status(host)));
 }};
}

function devHostsTool(service:DevHostService,run:NativeRunContext,defaultHost?:string):AgentTool{
 return {
  name:'dev_hosts',label:'dev_hosts',executionMode:'sequential',replay:'never',
  description:'Development computers the owner connected (Mac minis, SSH servers): OS, cores, memory, tools, load, work root. Run heavy builds and tests on a big idle one with exec host; copy trees with dev_sync. refresh re-checks the load now.',
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(DevHostsInput,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();const input=DevHostsInput.parse(args??{});
   if(!trustedRole(run))throw refuse();
   await service.refresh(input.refresh?0:60_000,signal).catch(()=>{});
   const local=await service.localFacts();
   const lines=service.usable().map(([alias,entry]:[string,DevHostEntry])=>{
    const root=entry.facts?.home?service.require(alias).root:entry.workRoot;
    return describe(alias,entry.label,entry.facts,entry.status,'\n  work root: '+root+(alias===defaultHost?' · default host of this run':''));
   });
   const head=lines.length?lines.length+' development computer'+(lines.length>1?'s':'')+' on (exec host:"<alias>"; cwd relative to its work root):':'No development computer is switched on. The owner turns them on in 설정 › SSH 연결.';
   return text(head+'\n'+lines.join('\n')+'\n'+describe(LOCAL_HOST,'this machine',local.facts,local.status,' · exec without host'),{hosts:lines.length});
  },
 };
}

function devSyncTool(service:DevHostService,run:NativeRunContext,local:{resolve(path:string):Promise<string>;root:string;audit:(type:string,payload:Record<string,unknown>)=>Promise<void>;limitMs:number}):AgentTool{
 return {
  name:'dev_sync',label:'dev_sync',executionMode:'sequential',replay:'never',
  description:'Copy a working tree with rsync between this machine and a development computer. push: local folder → <work root>/<remote> (node_modules, dist, .git and key files left out; delete mirrors removals). pull: results back (never deletes local files). Then build/test there with exec host and cwd <remote>.',
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(DevSyncShown,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();const input=DevSyncInput.parse(args);
   if(!trustedRole(run))throw refuse();
   if(input.host===LOCAL_HOST)throw new AppError('invalid_input','dev_sync는 다른 컴퓨터와 주고받을 때 씁니다 (host가 local).',422);
   const path=await local.resolve(input.local??'.'),home=homedir(),secret=secretPlace(path,home);
   if(secret)throw new AppError('forbidden',secret,403);
   const info=await lstat(path).catch(()=>undefined);
   if(input.direction==='push'&&!info?.isDirectory())throw new AppError('invalid_input','보낼 로컬 폴더가 없습니다: '+path,422);
   if(input.direction==='pull'){if(info&&!info.isDirectory())throw new AppError('invalid_input','받을 곳이 폴더가 아닙니다: '+path,422);await mkdir(path,{recursive:true});}
   const remote=input.remote??(basename(path).replace(/[^A-Za-z0-9._+@-]+/g,'-')||'work');
   // A pull brings build output back (dist included); node_modules and .git stay where they are unless asked.
   const excludes=[...DEFAULT_EXCLUDES.filter(item=>!(item==='.git'&&input.includeGit)&&!(item==='dist'&&input.direction==='pull')),...input.exclude??[]];
   await local.audit('native_agent.exec',{tool:'dev_sync',host:input.host,direction:input.direction,local:path,remote,command:'rsync '+input.direction});
   const result=await service.sync(input.host,{direction:input.direction,local:path,remote,delete:input.delete??true,excludes,timeoutMs:Math.min(input.timeoutMs??600_000,local.limitMs),...signal?{signal}:{}});
   const where=input.direction==='push'?path+' → '+input.host+':'+result.remote:input.host+':'+result.remote+' → '+path;
   const output=result.output.trim().slice(-4000);
   const status=result.timedOut?'timed out':result.aborted?'cancelled':'exit code '+String(result.code);
   return {...text((result.code===0?'Synced ':'rsync failed: ')+where+' ('+status+', '+(result.ms/1000).toFixed(1)+' s'+(input.direction==='push'?', excluded: '+excludes.join(' '):'')+')'+(output?'\n'+output:'')+(result.code===0&&input.direction==='push'?'\nNext: exec with host "'+input.host+'" and cwd "'+result.remote.slice(result.root.length+1)+'".':''),{host:input.host,remote:result.remote,local:path,exitCode:result.code}),isError:result.code!==0};
  },
 };
}

/** The one prompt line (no list: dev_hosts is the list). Empty without hosts, so the prompt of an install without them is unchanged. */
export function devHostsPromptLine(count:number):string{
 return count?'\nDevelopment computers: '+count+' connected — see dev_hosts; run heavy builds and tests on the bigger one (exec host, dev_sync).\n':'';
}

/** The shell text a call would leave running outside exec: a terminal's command or typed text, an automation's command. */
function commandText(tool:string,args:unknown):string|null{
 const input=(args&&typeof args==='object'?args:{}) as Record<string,unknown>,part=(value:unknown)=>typeof value==='string'?value:'';
 if(tool==='terminal')return [part(input.command),part(input.text)].filter(Boolean).join('\n')||null;
 // pane: only text typed into a terminal (t…); a message to another conversation is not a command.
 if(tool==='pane')return input.action==='send'&&/^t/.test(part(input.pane))?part(input.text)||null:null;
 if(tool==='code_execution')return input.language==='bash'?part(input.code)||null:null;
 return tool==='automation_save'?part(input.command)||null:null;
}

/** What NativeAgentService.devHosts holds (native-agent.ts reads it when a run starts and when spawn_agent names a host). */
export interface DevHostsHook {locations():Promise<{alias:string;label:string;online:boolean|null}[]>;pin(alias:string,fingerprint?:string):Promise<string>;
/** Why a command of a tool other than exec (terminal, pane, code_execution, automation_save) may not run: it names an SSH connection that is off. */refuseCall?(tool:string,args:unknown):Promise<string|null>;legacyHost?(alias:string):boolean;available?():boolean;forRun(run:NativeRunContext,defaultHost?:string,defaultCwd?:string):DevHostExec;check(alias:string):void;selectionSet?(sessionId:string):Promise<boolean>;selected(sessionId:string):Promise<string|undefined>;select(sessionId:string,alias:string):Promise<void>;sandbox(run:NativeRunContext,alias:string,workDir?:string,pinnedFingerprint?:string):NonNullable<DevHostExec['sandbox']>;status(alias:string):string}
/** Wiring (main.ts, after installAgentOSSettings, which replaces extraGuide): exec host, dev_hosts, dev_sync, spawn_agent host, the prompt line. */
export function installDevHosts(agent:{devHosts:DevHostsHook|undefined;extraGuide:(role:NativeRole)=>string},service:DevHostService,guard?:Pick<SshCommandGuard,'refuse'>){
 const shells=new Map<string,{alias:string;root:string;fingerprint:string;shell:SandboxShell}>();
 const key=(id:string)=>'sandbox-'+z.uuid().parse(id)+'.json';
 // Switched off (or blocked, removed, unreadable): the conversations' remote shells end with the connection, a running command included.
 service.onRevoke(alias=>{for(const [id,slot] of shells)if(slot.alias===alias){slot.shell.close();shells.delete(id);}});
 agent.devHosts={
  available:()=>service.usableCount()>0,
  ...guard?{refuseCall:async(tool:string,args:unknown)=>{const text=commandText(tool,args);return text?guard.refuse(text):null;}}:{},
  locations:async()=>{
   await service.reconcile();return service.usable().filter(([alias,entry])=>alias!==LOCAL_HOST&&!!entry.facts?.home).map(([alias,entry])=>({alias,label:entry.label,online:entry.status?.online??null}));
  },
  pin:async(alias,expected)=>{
   await service.reconcile();
   const fingerprint=service.require(alias).entry.hostKey!.fingerprint;
   const check=()=>{if((expected??fingerprint)!==service.require(alias).entry.hostKey?.fingerprint)throw new AppError('ssh_host_key_mismatch','대화에 고정된 SSH 호스트 키가 다릅니다: '+alias,409);};
   check();
   try{service.connections.checkChannel(alias);await service.connections.open(alias);service.connections.checkChannel(alias);}catch(error){
    if(error instanceof AppError&&error.code!=='sandbox_disconnected')throw error;
    throw new AppError('sandbox_disconnected','지정한 SSH 호스트 '+alias+'에 연결할 수 없습니다. 이 컴퓨터에서는 실행하지 않습니다. '+(error instanceof Error?error.message:''),503);
   }
   await service.reconcile();check();return fingerprint;
  },
  selectionSet:async id=>(await service.options.store.get(key(id)))!==undefined,
  selected:async id=>{
   await service.reconcile();
   const raw=await service.options.store.get(key(id));if(raw===undefined)return undefined;
   const binding=z.object({alias:SshAlias,fingerprint:z.string()}).nullable().parse(JSON.parse(raw));if(!binding)return undefined;
   if(service.requireSandbox(binding.alias).entry.hostKey?.fingerprint!==binding.fingerprint)throw new AppError('ssh_host_key_mismatch','지정 당시와 다른 호스트입니다. 소유자가 키를 확인한 뒤 /sandbox 로 다시 지정하세요.',409);
   return binding.alias;
  },
  select:async(id,alias)=>{
   await service.reconcile();
   const binding=alias==='local'?null:{alias,fingerprint:service.requireSandbox(alias).entry.hostKey!.fingerprint};
   if(binding){await service.connections.open(alias);if(service.requireSandbox(alias).entry.hostKey?.fingerprint!==binding.fingerprint)throw new AppError('ssh_host_key_mismatch','지정 중 호스트가 변경되었습니다.',409);}
   await service.options.store.set(key(id),JSON.stringify(binding));const old=shells.get(id);if(old){old.shell.close();shells.delete(id);}
  },
  status:alias=>service.connections.status(alias).state,
  sandbox:(run,alias,workDir,pinnedFingerprint)=>{
   if(!trustedRole(run))throw refuse();
   const requireHost=()=>pinnedFingerprint===undefined?service.requireSandbox(alias):service.require(alias);
   const fingerprint=pinnedFingerprint??requireHost().entry.hostKey!.fingerprint;
   const check=()=>{if(!trustedRole(run))throw refuse();service.connections.checkChannel(alias);if(requireHost().entry.hostKey?.fingerprint!==fingerprint)throw new AppError('ssh_host_key_mismatch','실행 중 호스트가 변경되었습니다.',409);};
   check();
   const {entry,root:hostRoot,home}=requireHost(),root=workDir?resolveRemoteCwd(hostRoot,home,workDir):hostRoot;
   if(root!==hostRoot&&!root.startsWith(hostRoot==='/'?'/':hostRoot+'/'))throw new AppError('invalid_input','Project folder must be inside the sandbox work root.',422);
   const channel=(argv:string[],pty:boolean)=>{check();return service.connections.channel(alias,argv,pty);};
   // Looked up at every use: a shell ended by a switch-off is replaced once the owner switched the connection on again.
   const freshShell=()=>new SandboxShell(root,channel);
   const shell=()=>{let slot=shells.get(run.sessionId);if(!slot||slot.alias!==alias||slot.root!==root||slot.fingerprint!==fingerprint){slot?.shell.close();slot={alias,root,fingerprint,shell:new SandboxShell(root,(argv,pty)=>service.connections.channel(alias,argv,pty))};shells.set(run.sessionId,slot);}return slot.shell;};if(pinnedFingerprint===undefined)shell();
   // Every operation: the state as it is on disk now, then the signal that ends the operation when the connection is switched off.
   const joined=async(signal?:AbortSignal)=>{await service.reconcile();check();return withSignal(service.signal(alias),signal);};
   return {alias,root,get full(){return pinnedFingerprint===undefined&&requireHost().entry.sandboxFull===true;},guide:'작업 위치: '+alias+' ('+entry.facts?.os+' '+entry.facts?.arch+', 홈 '+home+', 작업 루트 '+root+') — 셸·파일 도구는 이 컴퓨터에서만 실행됩니다.'+(pinnedFingerprint===undefined?' 전체 권한 샌드박스입니다.':' 대화의 권한 모드와 확인 카드가 적용됩니다.'),
    exec:async(command,cwd,ms,signal)=>{
     const both=await joined(signal),granted=service.signal(alias),pinned=pinnedFingerprint!==undefined,active=pinned?freshShell():shell();
     // Guarded calls are judged against the explicit cwd or work root, not a previous command's cwd or shell state.
     try{return await active.exec(command,cwd===undefined?undefined:resolveRemoteCwd(root,home,cwd),ms,both,check);}
     catch(error){throw granted.aborted?granted.reason:error;}
     finally{if(pinned)active.close();}
    },
    bytes:async(path,limit,signal)=>sandboxBytes(channel,root,resolveRemoteCwd(root,home,path),limit,await joined(signal),check),
    file:async(op,path,args,signal)=>sandboxFile(channel,root,resolveRemoteCwd(root,home,path),op,args,await joined(signal),check)};
  },forRun:(run,defaultHost,defaultCwd)=>devHostsForRun(service,run,defaultHost,guard,defaultCwd),legacyHost:alias=>service.require(alias).entry.sandboxFull!==true,check:alias=>{service.require(alias);}};
 const guide=agent.extraGuide;
 agent.extraGuide=role=>guide(role)+devHostsPromptLine(service.usableCount());
}
