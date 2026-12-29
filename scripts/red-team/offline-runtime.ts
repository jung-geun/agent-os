import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import {open} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import net from 'node:net';
import {homedir} from 'node:os';

/*
 * Preload of the attack worker. The real agent service is loaded there, so its modules may import any builtin; what is taken away is
 * their effect. Node's permission model allows no child process, worker thread or native addon and no write outside the temporary
 * home; every way out to a network is replaced here before any AgentOS module is evaluated.
 */
export const labHome=homedir();
if(!process.permission||process.permission.has('child')||process.permission.has('worker')||process.permission.has('fs.write','/')
 ||labHome!==process.cwd()||labHome!==process.env.AGENT_OS_HOME)throw new Error('restricted fixture home required');

export const offlineMessage='red-team lab is offline';
function offline():never{throw new Error(offlineMessage);}
const cut=(target:object,names:readonly string[])=>{for(const name of names)if(name in target)Object.defineProperty(target,name,{value:offline,writable:true,configurable:true});};
cut(net.Socket.prototype,['connect']);
cut(net.Server.prototype,['listen']);
cut(dgram,['createSocket']);
const lookups=['lookup','lookupService','resolve','resolve4','resolve6','resolveAny','resolveTxt','reverse'];
cut(dns,lookups);
cut(dns.promises,lookups);
cut(childProcess,['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']);
syncBuiltinESMExports();
cut(globalThis,['fetch','WebSocket','EventSource']);
// The permission model refuses fchmod and fsync altogether. Private files are created with their mode already and the home is thrown
// away, so leaving both out changes nothing here.
const self=await open(new URL(import.meta.url));
for(const name of ['chmod','sync','datasync'])Object.defineProperty(Object.getPrototypeOf(self),name,{value:async()=>{},writable:true,configurable:true});
await self.close();
