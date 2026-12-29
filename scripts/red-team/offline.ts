import {registerHooks} from 'node:module';
import {homedir} from 'node:os';

// Preload before evaluating fixture or policy modules. This prevents accidental network
// use in trusted code; it is not a substitute for an OS sandbox for untrusted code.
export const fixtureHome=homedir();
if(!process.permission||process.permission.has('child')||process.permission.has('worker')
 ||fixtureHome!==process.cwd()||fixtureHome!==process.env.AGENT_OS_HOME)throw new Error('restricted fixture home required');

const builtins=new Set(['node:fs/promises','node:os','node:path']);
registerHooks({resolve(specifier,context,nextResolve){
 const result=nextResolve(specifier,context);
 if(result.url.startsWith('node:')&&!builtins.has(result.url))throw new Error('unexpected builtin in offline fixtures');
 return result;
}});

function offline():never{throw new Error('offline fixture network guard');}
Object.defineProperty(globalThis,'fetch',{value:offline});
Object.defineProperty(globalThis,'WebSocket',{value:offline});
