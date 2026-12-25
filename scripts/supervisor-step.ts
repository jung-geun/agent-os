import {writeSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {loadConfig,PrivateStore} from '../apps/control/src/config.ts';
import {reconcileReadyRelease,readCurrent} from './agentos-cli/package-release.ts';
import {actForSupervisor,down,prepareServices,serviceStopPause} from './services.ts';

/*
 * The parts of supervision that need AgentOS' own libraries, as short processes the Rust supervisor starts (infra/host-tools/supervisor,
 * docs/rust-supervisor.md). It starts them from the release installed at that moment, so they never depend on the release it came from.
 *   prepare    before the bridge and Control start: secrets, Compose, database migration, sandbox gateway
 *   settle     the orderly stop when the service manager stops the supervisor
 *   reconcile  the running release is the installed one: record it and prune old releases ({done:false}: an update holds the lock)
 * The last output line is {ok:true,…} or {ok:false,message}.
 */
export async function supervisorStep(args:string[]):Promise<Record<string,unknown>>{
 const {values,positionals}=parseArgs({args,allowPositionals:true,strict:true,options:{home:{type:'string'}}}),pid=Number(process.env.AGENTOS_SUPERVISOR_PID);
 if(!values.home||!Number.isInteger(pid)||pid<1)throw new Error('supervisor-step is started by the supervisor only');
 const config=await loadConfig(values.home);if(config.dockerContext){process.env.DOCKER_CONTEXT=config.dockerContext;delete process.env.DOCKER_HOST;}
 actForSupervisor(pid);
 switch(positionals[0]){
  case 'prepare':{
   const store=new PrivateStore(config.privateDir);
   // The supervisor may end while this runs: its record then is gone or names another process.
   let own=true;const check=async()=>{own=await store.get('supervisor-process.json').then(raw=>raw?(JSON.parse(raw) as {pid?:unknown}).pid===pid:false,()=>false);};
   await check();const timer=setInterval(()=>void check(),1000);timer.unref();
   try{const {memory,note}=await prepareServices(config,()=>own);return {memory,...note?{note}:{}};}finally{clearInterval(timer);}
  }
  case 'settle':await down(config,false,serviceStopPause);return {};
  case 'reconcile':{const release=await readCurrent(config.home);return {done:release?await reconcileReadyRelease(config.home,release.root).catch(()=>false):true};}
  default:throw new Error('Unknown supervisor step');
 }
}
/** Written at once: the process ends right after it. */
const say=(value:Record<string,unknown>)=>{writeSync(1,'\n'+JSON.stringify(value)+'\n');};
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
 supervisorStep(process.argv.slice(2)).then(value=>say({ok:true,...value}),error=>{say({ok:false,message:error instanceof Error?error.message:'Owned service recovery failed; services retained'});process.exitCode=1;}).finally(()=>process.exit());
