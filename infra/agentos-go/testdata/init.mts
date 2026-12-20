// Only called by smoke.sh, with a fresh mktemp home and four unused loopback ports.
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Database} from '@agent-os/db';
import {startService,stopService,awaitBridge} from '../../../scripts/services.ts';
import {initializeConfig,loadConfig} from '../../../apps/control/src/config.ts';
const root=process.env.FAST_SMOKE_ROOT!,home=join(root,'home'),vault=join(root,'vault');
if(process.argv[2]==='stop'){await stopService(await loadConfig(home),'host-bridge');process.exit(0);}
await mkdir(vault,{mode:0o700});await initializeConfig(vault,home);
const [controlPort,mem0Port,gatewayPort,mainGatewayPort]=process.argv.slice(2).map(Number);
const file=join(home,'private','config.json');
await writeFile(file,JSON.stringify({...JSON.parse(await readFile(file,'utf8')),controlPort,mem0Port,gatewayPort,mainGatewayPort}),{mode:0o600});
const config=await loadConfig(home),db=new Database(config.databasePath);
await db.migrate();await db.close();
await startService(config,'host-bridge');await awaitBridge(config);
