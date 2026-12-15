import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startHostBridge} from './daemon.ts';
import {bridgeConfiguration} from './config.ts';

// TypeScript reference daemon, kept only until the Rust bridge reaches browser parity (see .qa/host-bridge-conformance.ts).
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){const bridge=await startHostBridge(await bridgeConfiguration());let stopping=false;const stop=()=>{if(stopping)return;stopping=true;void bridge.close().then(()=>{process.exitCode=0;},error=>{console.error(error instanceof Error?error.message:'Host bridge shutdown failed');process.exitCode=1;});};process.once('SIGTERM',stop);process.once('SIGINT',stop);console.log('AgentOS host bridge ready');}
