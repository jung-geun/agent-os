import {AppError} from '@agent-os/contracts';
import {ForwardDestination,sessionDestinationId,type DestinationMetadata} from '@agent-os/contracts/report-route';
import {safety} from './safety-runtime.ts';
import {redactSecretText} from './secret-patterns.ts';

export const maskDestinationText=(text:string)=>redactSecretText(safety.maskExact(text));
/** Cross-session text must not carry even the originating conversation's secret handles. */
export const maskNavigationText=(value:string)=>maskDestinationText(value).replace(/\u27easecret:[^\u27eb\r\n]*\u27eb|\u27e6secret:[^\u27e7\r\n]*\u27e7/gi,'[redacted]');
export interface DestinationSession {id:string;title:string;channel:string;parentSessionId:string|null;externalRef?:string|null;archivedAt?:string|null;origin?:unknown;updatedAt?:string;lastState?:string|null}
export const ownerConsole=(item:DestinationSession)=>item.channel==='console'&&item.parentSessionId===null&&!item.archivedAt&&!item.externalRef&&!item.origin;
const denied=()=>new AppError('forbidden','Destination is not authorized or is unavailable.',403);
interface DestinationDeps {
 sessions:{list():Promise<DestinationSession[]>;get(id:string):Promise<DestinationSession|null>;append(id:string,key:string,text:string):Promise<void>};
 connectorTargets():Promise<string[]>;
 checkConnector(target:string):Promise<{label:string}>;
 sendConnector(target:string,text:string,authorize:()=>Promise<void>):Promise<void>;
 claim?(key:string):Promise<boolean>;
}
export function contentDestinations(deps:DestinationDeps){
 async function connectorGrant(target:string){
  if(!ForwardDestination.safeParse(target).success||sessionDestinationId(target)||!(await deps.connectorTargets()).includes(target))throw denied();
 }
 async function session(id:string){
  const item=await deps.sessions.get(id).catch(()=>null);
  if(!item||!ownerConsole(item))throw denied();
  return item;
 }
 async function check(destination:string):Promise<DestinationMetadata>{
  const id=sessionDestinationId(destination);
  if(id)return {destination,label:maskDestinationText((await session(id)).title).slice(0,200)};
  await connectorGrant(destination);
  const {label}=await deps.checkConnector(destination);
  return {destination,label:maskDestinationText(label).slice(0,200)};
 }
 return {
  check,
  async list({sessions=true,connectors=true}:{sessions?:boolean;connectors?:boolean}={}):Promise<DestinationMetadata[]>{
   const local=sessions?(await deps.sessions.list()).filter(ownerConsole).slice(0,100).map(item=>({destination:'session:'+item.id,label:maskDestinationText(item.title).slice(0,200)})):[];
   // Enumerate exact grants only, never connector users, guilds, conversations, or message bodies.
   const targets=connectors?[...new Set(await deps.connectorTargets())].filter(target=>ForwardDestination.safeParse(target).success&&!sessionDestinationId(target)).slice(0,50):[];
   const configured=targets.map(destination=>({destination,label:destination}));
   return [...local,...configured];
  },
  async send(destination:string,content:string,key?:string,authorize:()=>Promise<void>=async()=>{}){
   const id=sessionDestinationId(destination);
   const recheck=async()=>{await authorize();if(id)await session(id);else await connectorGrant(destination);};
   await recheck();
   if(key&&deps.claim&&!await deps.claim(key))throw new AppError('conflict','Delivery already claimed; it will not be retried.',409);
   const text=maskDestinationText(content).slice(0,8000);
   if(id){if(!key)throw denied();await recheck();await deps.sessions.append(id,key,text);}
   else await deps.sendConnector(destination,text,recheck);
  },
 };
}
export type ContentDestinations=ReturnType<typeof contentDestinations>;
