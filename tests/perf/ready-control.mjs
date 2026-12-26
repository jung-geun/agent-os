/** Compare TS source and an emitted backend tree. Run inside a networkless, read-only Linux test container only,
 * with HOME=/tmp/perf-home, a private writable tmpfs and NO host effector/daemon sockets or persistent home. */
import {access,mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {networkInterfaces} from 'node:os';
import {join} from 'node:path';
const ext=process.argv[2];
if(!['ts','js'].includes(ext)||process.env.HOME!=='/tmp/perf-home'||process.platform!=='linux'||Object.values(networkInterfaces()).flat().some(i=>i&&!i.internal)||process.env.AGENT_OS_TEST_HOME)throw Error('isolated test container required');
await access('/.dockerenv');if(await access('/var/run/docker.sock').then(()=>true,()=>false))throw Error('do not mount a daemon socket');
const tmp=await mkdtemp('/tmp/ready-');process.env.AGENT_OS_HOME=join(tmp,'app');process.env.AGENTOS_METRICS_COLLECTOR='off';
await mkdir(process.env.HOME,{recursive:true});await mkdir(join(tmp,'vault'));
const load=path=>import(new URL('../../'+path+'.'+ext,import.meta.url));
const {configureBridgeBinary}=await load('apps/host-bridge/src/registry');const bridge=join(tmp,'test-bridge');await writeFile(bridge,'fixture',{mode:0o700});configureBridgeBinary(bridge);
const {initializeConfig}=await load('apps/control/src/config'),config=await initializeConfig(join(tmp,'vault'),process.env.AGENT_OS_HOME);
const {Database}=await load('packages/db/src/index');const db=new Database(config.databasePath);try{await db.migrate();}finally{await db.close();}
const {createControl}=await load('apps/control/src/main'),control=await createControl(config,{webRoot:join(tmp,'empty-web')});
try{
 const response=await control.app.inject('/health/ready');if(response.statusCode!==200||response.json().ready!==true)throw Error('not ready');
 const cpu=process.cpuUsage();console.log('READY_SAMPLE '+JSON.stringify({ext,elapsedMs:performance.now(),cpuMs:(cpu.user+cpu.system)/1000,rssMiB:process.memoryUsage.rss()/2**20}));
}finally{await control.close();}
