import {join} from 'node:path';
import {PrivateStore,type AppConfig} from '../apps/control/src/config.ts';
import type {RouterTarget} from './control-router.ts';

/* Private, inherited Node IPC. No network listener or durable command channel. The router parent keeps the one lease. */
export const routedSupervisor=()=>process.env.AGENTOS_ROUTED_SUPERVISOR==='1'&&process.connected===true;
export const adoptingSupervisor=()=>routedSupervisor()&&process.env.AGENTOS_SUPERVISOR_ADOPT==='1';
export const routerProcessFile='supervisor-router-process.json';
export const handoverFile='supervisor-handover.json';
export type HandoverStatus={state:'replacing'|'complete'|'failed'|'deferred';from:string;to:string;reason:string};
export const saveHandover=(config:Pick<AppConfig,'privateDir'>,status:HandoverStatus)=>new PrivateStore(config.privateDir).setAtomic(handoverFile,JSON.stringify(status));
export type RouterCommand={op:'lease'|'listen'|'close'|'ready'}|{op:'target'|'adopt';target:RouterTarget|null}|{op:'handover';root:string};
let sequence=0;
export function routerCommand(command:RouterCommand):Promise<boolean>{
 return new Promise((resolve,reject)=>{
  if(!routedSupervisor()||!process.send)return reject(new Error('Supervisor router IPC unavailable'));
  const id=++sequence;
  const clean=()=>{clearTimeout(timer);process.off('message',receive);process.off('disconnect',closed);};
  const closed=()=>{clean();reject(new Error('Supervisor router disconnected'));};
  const receive=(message:unknown)=>{const reply=message as {id?:number;ok?:boolean;error?:string}|null;if(reply?.id!==id)return;clean();if(reply.error)reject(new Error(reply.error));else resolve(reply.ok===true);};
  const timer=setTimeout(()=>{clean();reject(new Error('Supervisor router IPC timeout'));},15_000);
  process.on('message',receive);process.once('disconnect',closed);
  process.send({id,...command},error=>{if(error)closed();});
 });
}
/** In a fallback child the code root is old, but shared service records and new service starts still use the stable alias. */
export const routedServiceRoot=(root:string)=>routedSupervisor()&&process.env.AGENT_OS_HOME?join(process.env.AGENT_OS_HOME,'current'):root;
