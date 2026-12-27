import {AppError} from '@agent-os/contracts';
import {z} from 'zod';
import {MeetSource,type MeetHistoryState,type MeetListenView} from '@agent-os/contracts/meet-listen';

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const key='meet-transcripts.json',day=86_400_000;
export const MeetRetentionDays=z.number().int().min(1).max(30);
const Line=z.object({id:z.uuid(),text:z.string().max(2500),source:MeetSource,at:z.number()});
const Session=z.object({id:z.uuid(),title:z.string().max(200),owner:z.string(),link:z.string(),startedAt:z.number(),stoppedAt:z.number(),lines:z.array(Line),/** Saved while listening (stoppedAt = the time of that save); the save at the end replaces it without this field. */partial:z.literal(true).optional()});
type Saved=z.infer<typeof Session>;
const File=z.object({days:z.record(z.string(),z.unknown()),items:z.array(z.unknown())});
/** `broken`: entries this version cannot read. They are not shown, but they expire like the others and never stop them. */
interface Data {days:Record<string,number>;items:Saved[];broken:Record<string,unknown>[]}
function read(raw:string|undefined,now:number):Data{
 const data:Data={days:{},items:[],broken:[]};
 if(!raw)return data;
 const file=File.parse(JSON.parse(raw));
 for(const [owner,value] of Object.entries(file.days)){const days=MeetRetentionDays.safeParse(value);if(days.success)data.days[owner]=days.data;}
 for(const value of file.items){
  const item=Session.safeParse(value);
  if(item.success)data.items.push(item.data);
  else if(value&&typeof value==='object'&&!Array.isArray(value)){
   const entry=value as Record<string,unknown>,at=entry.stoppedAt;
   // Without a usable end time its retention starts now: private text must not stay for good. That alone may make it readable.
   const dated=typeof at==='number'&&at<=now?entry:{...entry,stoppedAt:now},repaired=Session.safeParse(dated);
   if(repaired.success)data.items.push(repaired.data);else data.broken.push(dated);
  }
 }
 return data;
}
export class MeetRetention {
 #queue=Promise.resolve<unknown>(undefined);
 /** Meetings this process listens to, by session id; a partial entry of any other meeting was cut off by a crash. */
 #live=new Map<string,string>();
 /** Live meetings whose entry the owner deleted: later saves must not bring it back. */
 #deleted=new Set<string>();
 #timer:ReturnType<typeof setInterval>;
 constructor(private readonly store:Store,private readonly now=Date.now){this.#timer=setInterval(()=>void this.sweep().catch(()=>undefined),60_000);this.#timer.unref();}
 private use<T>(operation:(data:Data)=>T):Promise<T>{
  const next=this.#queue.catch(()=>undefined).then(async()=>{
   const raw=await this.store.get(key),data=read(raw,this.now());
   const text=()=>JSON.stringify({days:data.days,items:[...data.items,...data.broken]}),before=raw??text();
   const kept=(owner:unknown,stoppedAt:unknown)=>Number(stoppedAt)+(data.days[String(owner)]??7)*day>this.now();
   const purge=()=>{data.items=data.items.filter(item=>kept(item.owner,item.stoppedAt));data.broken=data.broken.filter(item=>kept(item.owner,item.stoppedAt));};
   purge();
   const answer=operation(data);purge();
   const after=text();
   if(before!==after)await this.store.set(key,after);
   return answer;
  });
  this.#queue=next;return next;
 }
 sweep(){return this.use(()=>undefined);}
 async close(){clearInterval(this.#timer);await this.#queue.catch(()=>undefined);}
 /** `stoppedAt` null: still listening, a partial copy a crash leaves behind. The save at the end replaces it under the same id. */
 async save(owner:string,link:string,session:MeetListenView){
  if(!session.lines.length)return;
  const {id,title,startedAt,stoppedAt,lines}=session,listening=stoppedAt===null;
  const item=Session.parse({id,title,owner,link,startedAt,stoppedAt:stoppedAt??this.now(),lines,...listening?{partial:true}:{}});
  if(listening)this.#live.set(id,owner);
  try{await this.use(data=>{if(!this.#deleted.has(id))data.items=[item,...data.items.filter(existing=>existing.id!==id)];});}
  finally{if(!listening){this.#live.delete(id);this.#deleted.delete(id);}}
 }
 private state(item:Saved):MeetHistoryState{return !item.partial?'complete':this.#live.has(item.id)?'listening':'interrupted';}
 list(owner:string){return this.use(data=>({days:data.days[owner]??7,items:data.items.filter(item=>item.owner===owner).map(item=>({id:item.id,title:item.title,startedAt:item.startedAt,stoppedAt:item.stoppedAt,count:item.lines.length,expiresAt:item.stoppedAt+(data.days[owner]??7)*day,state:this.state(item)}))}));}
 async get(owner:string,id:string):Promise<Saved>{
  const item=await this.use(data=>data.items.find(item=>item.owner===owner&&item.id===id));
  if(!item)throw new AppError('not_found','회의 전사를 찾을 수 없습니다.',404);
  return item;
 }
 change(owner:string,days:unknown){const value=MeetRetentionDays.parse(days);return this.use(data=>{data.days[owner]=value;return {days:value};});}
 delete(owner:string,id:string){return this.use(data=>{
  if(this.#live.get(id)===owner)this.#deleted.add(id);
  data.items=data.items.filter(item=>item.owner!==owner||item.id!==id);return {ok:true};
 });}
}
