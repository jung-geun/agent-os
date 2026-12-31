import {readDemoBundle} from './bundle.ts';
import {createDemoServer} from './server.ts';

const port=4320;
// Loopback by default; DEMO_HOST names an internal address for a reverse proxy.
const host=process.env.DEMO_HOST||'127.0.0.1';
createDemoServer(readDemoBundle()).listen(port,host,()=>console.log(`AgentOS demo: http://${host}:${port}/`));
