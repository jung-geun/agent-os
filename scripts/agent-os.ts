import {constants} from 'node:fs';
import {open,lstat} from 'node:fs/promises';
import {join,isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {createInterface} from 'node:readline/promises';
import {initializeConfig,loadConfig,readPrivateConfig,updatePrivateConfig,defaultHome,PrivateStore,type AppConfig} from '../apps/control/src/config.ts';
import {prepareGateway,inspectGateway,gatewaySupport} from '@agent-os/runtime';
import {prepareMem0Secrets} from '../apps/control/src/mem0-setup.ts';
import {doctor} from './doctor.ts';
import {up,down,status,supervise,installService,uninstallService,operator,inspectService,configuredHostEnvironment,imageEnvironment,appendServiceLog,gatewayConfiguration,ownedWorkQuiescent,activeWorkSummary,repoRoot} from './services.ts';
import {resolveEntry} from './entry-command.ts';
import {entryNodeFlags} from './install-root.ts';
import {routedSupervisor} from './supervisor-handover.ts';
import {execRustSupervisor} from './rust-supervisor.ts';
import {resetPassword} from './reset-password.ts';
import {upgradeCommand} from './upgrade.ts';

async function hiddenPrompt(label:string):Promise<string>{if(!process.stdin.isTTY||!process.stdout.isTTY)return '';process.stdout.write(label+' (empty to skip): ');const result=Promise.withResolvers<string>();let value='';process.stdin.setRawMode(true);process.stdin.resume();const onData=(chunk:Buffer)=>{for(const ch of chunk.toString()){if(ch==='\u0003'){cleanup();result.reject(new Error('Cancelled'));return;}if(ch==='\r'||ch==='\n'){cleanup();result.resolve(value.trim());return;}if(ch==='\u007f'||ch==='\b')value=value.slice(0,-1);else if(ch>=' '&&value.length<65536)value+=ch;}};function cleanup(){process.stdin.off('data',onData);process.stdin.setRawMode(false);process.stdin.pause();process.stdout.write('\n');}process.stdin.on('data',onData);return result.promise;}
async function keyFromFile(path:string){if(!isAbsolute(path))throw new Error('Private input requires an absolute file path');const info=await lstat(path);if(info.isSymbolicLink()||!info.isFile()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0)throw new Error('Private input must be an owner-owned 0600 regular file');const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const opened=await file.stat();if(opened.ino!==info.ino||opened.dev!==info.dev||opened.size>65536)throw new Error('Private input changed or is too large');return (await file.readFile('utf8')).trim();}finally{await file.close();}}
export async function main(args=process.argv.slice(2)){
 if(args.includes('--help'))console.log('reset-password: reset only the password. setup-owner: choose a new owner username/password without deleting data (replaces email login). Both require an interactive installation-owner terminal, RESET confirmation, hidden password and running Control; revoke all owner sessions/OAuth grants.');
 const {values,positionals}=parseArgs({args,allowPositionals:true,strict:true,options:{home:{type:'string'},vault:{type:'string'},provider:{type:'string'},'key-file':{type:'string'},'config-file':{type:'string'},'stop-active':{type:'boolean'},foreground:{type:'boolean'},help:{type:'boolean'}}});const action=positionals[0];
 if(values.help||!action){console.log('pnpm agent-os <doctor|setup|config|up|down|status|install-service|uninstall-service|install-cli|uninstall-cli|upgrade|cluster> [--home PATH]\ninstall-cli: links the agentos terminal tool (TUI, doctor, chat, settings) as ~/.local/bin/agentos; uninstall-cli removes that link.\nupgrade: status | recover ID (restore the saved files after an interrupted upgrade). run/revert ID are started by Control when the owner approves an upgrade in the agent chat.\nsetup: --vault PATH [--config-file PRIVATE_JSON] [--provider openai|anthropic --key-file PRIVATE_FILE]\nconfig: --config-file PRIVATE_JSON (services must be stopped; owner-only 0600 JSON patch)\nAgentOS connects to independently installed OpenClaw/Hermes hosts; it never starts, adopts, updates or stops their daemons. Connections are optional for Control readiness.\nup: starts/reuses one owned background supervisor and waits for Control readiness; --foreground runs that supervisor in this terminal. Explicit operator maintenance is respected until up.\ninstall-service: explicitly opt in to login startup with LaunchAgent; an owned standalone supervisor hands off without restarting connected hosts. No LaunchAgent is installed by up.\ndown: pauses recovery, requires --stop-active for active isolated work or unsettled desktop/capture, and stops only owned AgentOS services. External daemons and their state remain untouched.\nBackup: pnpm exec tsx scripts/backup.ts <create|restore> --help');return;}
 if(action==='cluster'){const {clusterCommand}=await import('./agentos-cli/cluster.ts');await clusterCommand(resolve(values.home??defaultHome()),positionals.slice(1));return;}
 if(action==='upgrade'?positionals.length<2||positionals.length>3:positionals.length!==1)throw new Error('Only one subcommand is allowed');if(values['config-file']&&!['setup','config'].includes(action))throw new Error('--config-file is only valid for setup or config');const home=resolve(values.home??defaultHome());
 // The agentos terminal tool (scripts/agentos.ts) as ~/.local/bin/agentos: needs no configuration, so it works before setup too.
 if(action==='install-cli'||action==='uninstall-cli'){const {installCli,uninstallCli}=await import('./agentos-cli/install-cli.ts');console.log(JSON.stringify(action==='install-cli'?await installCli(repoRoot):await uninstallCli(repoRoot),null,2));return;}
 if(action==='doctor'){try{const stored=await readPrivateConfig(home);if(stored.dockerContext){process.env.DOCKER_CONTEXT=stored.dockerContext;delete process.env.DOCKER_HOST;}}catch(error){if(!error||typeof error!=='object'||!('code'in error)||error.code!=='setup_required')throw error;}console.log(JSON.stringify(await doctor(home),null,2));return;}
 if(action==='setup'){
  const vault=values.vault??process.env.AGENT_OS_VAULT;let config;if(vault)config=await initializeConfig(vault,home);else config=await loadConfig(home);
  if(values['config-file']){await assertConfigStopped(config);await updatePrivateConfig(JSON.parse(await keyFromFile(values['config-file'])),home);config=await loadConfig(home);}if(config.dockerContext){process.env.DOCKER_CONTEXT=config.dockerContext;delete process.env.DOCKER_HOST;}
  const store=new PrivateStore(config.privateDir);if(values['key-file']&&!values.provider)throw new Error('--key-file requires --provider openai or anthropic');if(values.provider&&!['openai','anthropic'].includes(values.provider))throw new Error('Unknown provider');const providers=values.provider?[values.provider]:['openai','anthropic'];for(const provider of providers){const name=provider+'-api-key';const key=values['key-file']?await keyFromFile(values['key-file']):await store.get(name)?'':await hiddenPrompt(provider+' API key');if(key)await store.set(name,key);}const memory=await prepareMem0Secrets(store);await prepareGateway(gatewayConfiguration(config));const sandboxGateway=gatewaySupport();console.log(JSON.stringify({configured:true,home,bootstrap_secret_path:join(config.privateDir,'bootstrap-secret'),shared_memory:memory.configured?'configured_on_next_up':'not_configured',
  // Linux and other hosts without the pinned gateway build: setup and up continue, the gateway features stay off with this reason.
  sandbox_gateway:sandboxGateway.supported?'prepared':'unavailable',...sandboxGateway.reason?{sandbox_gateway_reason:sandboxGateway.reason}:{},next:'Run up, then open '+config.origin+' to register the single owner and choose actual provider/model/orchestrator settings. No model is auto-selected.'},null,2));return;
 }
 const config=await loadConfig(home);if(config.dockerContext){process.env.DOCKER_CONTEXT=config.dockerContext;delete process.env.DOCKER_HOST;}
 switch(action){
  case 'reset-password':await resetPassword(config);break;
  case 'setup-owner':await resetPassword(config,'account');break;
  case 'config':if(!values['config-file'])throw new Error('config requires --config-file PRIVATE_JSON');await assertConfigStopped(config);await updatePrivateConfig(JSON.parse(await keyFromFile(values['config-file'])),home);console.log(JSON.stringify({configured:true,home,next:'Run setup to refresh gateway configuration, then up. No secret values are returned.'},null,2));break;
  case 'up':if(values.foreground)await superviseChosen(config);else console.log(JSON.stringify(await up(config),null,2));break;
  case 'down':{let stop=Boolean(values['stop-active']);if(!stop&&process.stdin.isTTY&&await inspectService(config,'control')){const current=await operator(config,'quiesce');if(!ownedWorkQuiescent(current)){console.log('Active or unresolved work: '+activeWorkSummary(current));const input=createInterface({input:process.stdin,output:process.stdout});try{stop=(await input.question('Type STOP to cancel owned isolated work and stop AgentOS; connected host daemons remain untouched: '))==='STOP';}finally{input.close();}}}console.log(JSON.stringify(await down(config,stop),null,2));break;}
  case 'status':console.log(JSON.stringify(await status(config),null,2));break;
  case 'upgrade':console.log(JSON.stringify(await upgradeCommand(config,positionals[1],positionals[2]),null,2));break;
  case 'install-service':console.log(JSON.stringify(await installService(config),null,2));break;
  case 'uninstall-service':console.log(JSON.stringify(await uninstallService(config),null,2));break;
  default:throw new Error('Unknown subcommand');
 }
}
/** Becomes the Rust supervisor when that is chosen and there (scripts/rust-supervisor.ts); the TypeScript one otherwise, saying why. */
async function superviseChosen(config:AppConfig){
 if(routedSupervisor()){
  try{await supervise(config);}finally{if(process.connected)process.disconnect?.();}
  return;
 }
 const choice=await execRustSupervisor(config,repoRoot,configuredHostEnvironment(config,{...imageEnvironment(),AGENT_OS_HOME:config.home,AGENT_OS_CONTROL_URL:'http://127.0.0.1:'+config.controlPort}));
 const entry=resolveEntry(repoRoot,'scripts/agent-os.ts');
 // Service files name the TypeScript entry (supervisorArgumentsFor): a package goes on as compiled JavaScript, without tsx and esbuild.
 if(entry.form==='js'&&import.meta.url.endsWith('.ts'))
  try{process.execve!(process.execPath,[process.execPath,...entryNodeFlags(repoRoot),...entry.args,'up','--foreground','--home',config.home],process.env as Record<string,string>);}catch{/* goes on through tsx */}
 await appendServiceLog(config,'supervisor','TypeScript supervisor ('+choice.reason+')').catch(()=>{});
 await supervise(config);
}
async function assertConfigStopped(config:AppConfig){for(const name of ['control','host-bridge','supervisor'] as const)if(await inspectService(config,name))throw new Error('Stop AgentOS services and its supervisor before changing private configuration');if((await inspectGateway(gatewayConfiguration(config))).state==='running')throw new Error('Stop the dedicated gateway before changing private configuration');}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error instanceof Error?error.message:'Operator command failed');process.exitCode=1;});
