import {mkdir,open,readFile,chmod,lstat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';

/** Same private-socket/credential layout the Rust bridge (infra/host-tools/host-bridge) derives from AGENT_OS_HOME. */
export async function bridgeConfiguration(home=process.env.AGENT_OS_HOME??join(homedir(),'Library/Application Support/AgentOS'),controlUrl=process.env.AGENT_OS_CONTROL_URL??'http://127.0.0.1:4310'){
 const privateDir=join(home,'private');await mkdir(privateDir,{recursive:true,mode:0o700});await chmod(privateDir,0o700);const tokenPath=join(privateDir,'bridge-token');
 try{const file=await open(tokenPath,'wx',0o600);try{await file.writeFile(randomBytes(32).toString('hex'));await file.sync();}finally{await file.close();}}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
 const stat=await lstat(tokenPath);if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.())throw new Error('Bridge credential must be an owner-only regular file');const credential=(await readFile(tokenPath,'utf8')).trim();if(!/^[a-f0-9]{64}$/.test(credential))throw new Error('Invalid bridge credential');return {socketPath:join(privateDir,'host-bridge.sock'),journalDir:join(privateDir,'host-bridge-journal'),credential,authorizeUrl:new URL('/api/internal/bridge/authorize',controlUrl).href};
}
