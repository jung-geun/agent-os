import {createSocket,type Socket} from 'node:dgram';
import {getServers} from 'node:dns';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium,firefox,webkit,type BrowserContext} from 'playwright';

/*
 * Which names a browser looks up, for studio-frame-browser.test.ts: `dns-prefetch` opens no connection, so only the lookup tells.
 *  - `dns`: a DNS server of this test at 127.0.0.1:53, when that is the only resolver of the machine (a container started with
 *    `--dns 127.0.0.1`, see docs/artifacts.md). Works for every engine; answers NXDOMAIN.
 *  - `log`: the browser's own network log. Chromium and Firefox have one, WebKit has none.
 */
export type Engine='chromium'|'firefox'|'webkit';
export interface HintBrowser {context:BrowserContext;close():Promise<void>}
export interface NameRecorder extends HintBrowser {kind:'dns'|'log';/** Ends the browser and gives every name it looked up. */finish():Promise<string[]>}
/** The name in a DNS query (one question, no compression). */
function queryName(message:Buffer):string{
 const labels:string[]=[];
 for(let at=12;at<message.length&&message[at];at+=message[at]!+1)labels.push(message.toString('latin1',at+1,at+1+message[at]!));
 return labels.join('.').toLowerCase();
}
async function dnsServer(names:Set<string>):Promise<Socket|null>{
 if(getServers().some(address=>address!=='127.0.0.1'))return null;
 const socket=createSocket('udp4');
 socket.on('message',(message,from)=>{names.add(queryName(message));const answer=Buffer.from(message);answer[2]=0x81;answer[3]=0x83;answer.fill(0,6,12);socket.send(answer,from.port,from.address);});
 return new Promise(resolve=>{socket.once('error',()=>{socket.close();resolve(null);});socket.bind(53,'127.0.0.1',()=>resolve(socket));});
}
/**
 * The engine with connection hints as the shipped browser has them, or null. Chromium follows them in an ordinary profile only: never in its
 * headless shell nor in Playwright's usual contexts, which are private windows. Playwright switches Firefox's speculative connections off.
 */
export async function hintBrowser(engine:Engine,log?:string):Promise<HintBrowser|null>{
 if(engine==='chromium'){
  const profile=await mkdtemp(join(tmpdir(),'studio-profile-')),clean=()=>rm(profile,{recursive:true,force:true,maxRetries:5});
  const start=(channel:string)=>chromium.launchPersistentContext(profile,{channel,headless:true,args:log?['--log-net-log='+log,'--net-log-capture-mode=Everything']:[]});
  const context=await start('chrome').catch(()=>start('chromium')).catch(()=>null);
  if(!context){await clean();return null;}
  return {context,close:async()=>{await context.close();await clean();}};
 }
 const browser=engine==='webkit'?await webkit.launch({headless:true})
  :await firefox.launch({headless:true,firefoxUserPrefs:{'network.http.speculative-parallel-limit':6},...log?{env:{...process.env as Record<string,string>,MOZ_LOG:'nsHostResolver:5',MOZ_LOG_FILE:log}}:{}});
 return {context:await browser.newContext(),close:()=>browser.close()};
}
export async function nameRecorder(engine:Engine):Promise<NameRecorder|null>{
 const names=new Set<string>(),server=await dnsServer(names);
 if(!server&&engine==='webkit')return null;
 const dir=await mkdtemp(join(tmpdir(),'studio-names-')),hinted=await hintBrowser(engine,join(dir,'net.log'));
 const clean=async()=>{server?.close();await rm(dir,{recursive:true,force:true});};
 if(!hinted){await clean();return null;}
 return {kind:server?'dns':'log',context:hinted.context,
  finish:async()=>{
   await hinted.close();
   if(server)return [...names];
   const logs=await Promise.all((await readdir(dir)).map(name=>readFile(join(dir,name),'utf8')));
   return [...new Set(logs.join('\n').toLowerCase().match(/[a-z0-9-]+\.leak\.test/g)??[])];
  },
  close:async()=>{await hinted.close().catch(()=>undefined);await clean();}};
}
