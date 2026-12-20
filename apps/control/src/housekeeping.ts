import {createHash,randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {actions,reasons,housekeepingDefaults,HousekeepingSettings,type Action,type HousekeepingNotice,type HousekeepingProposal,type HousekeepingView} from '@agent-os/contracts/housekeeping';
import {isLeaderProcess} from './control-generation.ts';
import {classify,DAY,type Facts} from './housekeeping-rules.ts';

export interface Store {get(file:string):Promise<string|undefined>;set(file:string,text:string):Promise<void>;setAtomic?(file:string,text:string):Promise<void>}
export interface Entry extends Facts {snapshot?:unknown;change?:(action:Exclude<Action,'keep'>)=>Promise<unknown>}
export interface Archived {id:string;key:string;name:string;action:'disable'|'delete';expires:number;definition:unknown;pendingRevision?:string}
interface State {
 settings:HousekeepingSettings;last:number|null;lastScheduledBase?:number|null;items:HousekeepingProposal[];
 inventory:{name:string;key:string}[];archive:Archived[];kept:Record<string,string>;restored?:Record<string,number>;noticed:string;
}
interface Deps {
 store:Store;entries:()=>Promise<Entry[]>;restore:(a:Archived)=>Promise<void>;notify?:(message:string)=>Promise<void>;
 now?:()=>number;onClose?:()=>Promise<void>;onError?:(e:unknown)=>void;
}
const file='housekeeping.json',noticeFile='housekeeping-notice.json';
export const conflict=(text:string)=>new AppError('revision_conflict',text,409);
const token=(p:HousekeepingProposal)=>[p.key,p.reason,p.revision,p.lastUsed].join('|');
function proposals(rows:Entry[],s:State,now:number){
 const grace=Object.entries(s.restored??{}).filter(([,until])=>until>now).map(([key])=>key);
 return classify(rows,{...s.settings,protected:[...s.settings.protected,...grace]},now);
}
export class Housekeeping {
 private pending:Promise<unknown>=Promise.resolve();
 private timer?:NodeJS.Timeout;
 constructor(private deps:Deps){}
 private now(){return this.deps.now?.()??Date.now();}
 private serial<T>(fn:()=>Promise<T>){const work=this.pending.then(fn);this.pending=work.catch(()=>undefined);return work;}
 private async load():Promise<State>{
  const text=await this.deps.store.get(file);
  if(text){const state:State=JSON.parse(text);state.settings=HousekeepingSettings.parse({...housekeepingDefaults,...state.settings});return state;}
  return {settings:structuredClone(housekeepingDefaults),last:null,items:[],inventory:[],archive:[],kept:{},noticed:''};
 }
 private write(name:string,value:unknown){const {store}=this.deps,text=JSON.stringify(value);return store.setAtomic?store.setAtomic(name,text):store.set(name,text);}
 private save(s:State){return this.write(file,s);}
 private async prune(s:State){
  const prev=s.archive.length,now=this.now();s.archive=s.archive.filter(a=>a.expires>now);
  let changed=prev!==s.archive.length;
  for(const [k,until] of Object.entries(s.restored??{}))if(until<=now){delete s.restored![k];changed=true;}
  if(changed)await this.save(s);
 }
 private next(s:State,now=this.now()){const base=s.lastScheduledBase===undefined?s.last:s.lastScheduledBase;return !s.settings.interval?null:base===null?now:base+s.settings.interval*DAY;}
 private view(s:State):HousekeepingView{
  return {settings:s.settings,last:s.last,next:this.next(s),items:s.items,inventory:s.inventory,archive:s.archive.map(({id,name,action,expires,pendingRevision})=>({id,name,action,expires,...pendingRevision?{pending:true}:{}}))};
 }
 /** The owner's bell polls only this small document, never the archive or inventory. */
 async notice():Promise<HousekeepingNotice|null>{const text=await this.deps.store.get(noticeFile);const v:HousekeepingNotice|null=text?JSON.parse(text):null;return v&&Date.parse(v.at)+30*DAY>this.now()?v:null;}
 list(){return this.serial(async()=>{const s=await this.load();await this.prune(s);return this.view(s);});}
 settings(patch:unknown){return this.serial(async()=>{
  const s=await this.load();s.settings=HousekeepingSettings.parse({...s.settings,...HousekeepingSettings.partial().parse(patch)});
  s.items=s.items.filter(p=>!s.settings.protected.includes(p.key));await this.save(s);return this.view(s);
 });}
 start(){
  if(this.timer)return;
  const tick=()=>{if(isLeaderProcess())void this.run('scheduled').catch(e=>this.deps.onError?.(e));};
  this.timer=setInterval(tick,60_000);this.timer.unref();tick();
 }
 async close(){clearInterval(this.timer);this.timer=undefined;await this.pending;await this.deps.onClose?.();}
 run(source:'scheduled'|'owner'|'agent'){return this.serial(async()=>{
  const s=await this.load(),now=this.now();await this.prune(s);
  const due=this.next(s,now);if(source==='scheduled'&&(due===null||now<due))return this.view(s);
  const rows=await this.deps.entries(),all=proposals(rows,s,now);
  s.inventory=rows.filter(r=>!r.builtin).map(({key,name})=>({key,name}));
  s.items=all.filter(p=>s.kept[p.key]!==token(p));
  s.kept=Object.fromEntries(all.filter(p=>s.kept[p.key]===token(p)).map(p=>[p.key,token(p)]));
  // Inspection by a tool records the true last inspection but cannot postpone the leader or trigger automatic changes.
  s.lastScheduledBase=source==='agent'?(s.lastScheduledBase===undefined?s.last:s.lastScheduledBase):now;s.last=now;
  const items=[...s.items],byKey=new Map(rows.map(r=>[r.key,r])),disabled=new Set<string>(),failed=new Set<string>();
  if(source!=='agent'&&s.settings.autoDisable){
   for(const p of items){
    const row=byKey.get(p.key)!;
    if(row.manualOnly||row.group&&disabled.has(row.group)||p.recommended!=='disable'||!['stale','failing','dangling'].includes(p.reason))continue;
    try{await this.change(s,row,p,'disable');disabled.add(row.key);}
    catch(error){failed.add(row.key);this.deps.onError?.(error);}
   }
   s.items=s.items.filter(p=>!disabled.has(byKey.get(p.key)?.group??''));
  }
  const tokens=items.map(token).sort(),previous=new Set<string>(s.noticed?JSON.parse(s.noticed):[]);
  if(tokens.some(id=>!previous.has(id))){
   const body=items.map(p=>`${p.name} · ${reasons[p.reason]}: ${p.detail} → ${disabled.has(p.key)?'자동으로 끔':failed.has(p.key)?'자동 끄기 실패 · 직접 확인':actions[p.recommended]}`).join('\n').slice(0,1500);
   const notice:HousekeepingNotice={id:createHash('sha256').update(JSON.stringify(tokens)).digest('hex'),at:new Date(now).toISOString(),title:`정리 제안 ${items.length}건`,body};
   await this.write(noticeFile,notice);await this.deps.notify?.(`${notice.title}\n${body}`);
  }
  s.noticed=JSON.stringify(tokens);await this.save(s);return this.view(s);
 });}
 private async change(s:State,row:Entry,p:HousekeepingProposal,action:Action){
  if(action==='keep')s.kept[p.key]=token(p);
  else {
   if(!row.change)throw conflict('이 항목에서 지원하지 않는 조치입니다.');
   let staged:Archived|undefined;
   if(action==='disable'||action==='delete'){
    if(row.snapshot===undefined)throw conflict('복원할 정의를 보관할 수 없습니다.');
    // Write ahead: even if the process stops after the service mutation, the definition already exists on disk.
    staged=s.archive.find(a=>a.key===p.key&&a.action===action&&a.pendingRevision===p.revision&&a.expires>this.now());
    if(!staged){staged={id:randomUUID(),key:p.key,name:p.name,action,expires:this.now()+30*DAY,definition:structuredClone(row.snapshot),pendingRevision:p.revision};s.archive.push(staged);}
    await this.save(s);
   }
   await row.change(action);if(staged)delete staged.pendingRevision;
  }
  s.items=s.items.filter(v=>v.key!==p.key);await this.save(s);
 }
 apply(selected:{key:string;revision:string}[],action:Action,confirmDelete=false){return this.serial(async()=>{
  if(action==='delete'&&!confirmDelete)throw conflict('삭제를 명시적으로 확인해야 합니다.');
  const s=await this.load(),rows=await this.deps.entries(),fresh=proposals(rows,s,this.now());
  const batch=selected.map(({key,revision})=>{
   const p=s.items.find(v=>v.key===key),updated=fresh.find(v=>v.key===key);
   if(!p||!updated||revision!==p.revision||token(p)!==token(updated)||!updated.actions.includes(action))throw conflict('항목이 달라졌거나 선택한 조치를 지원하지 않습니다. 다시 점검하세요.');
   return {p,row:rows.find(r=>r.key===key)!};
  });
  const keys=new Set(selected.map(v=>v.key));if(keys.size!==batch.length)throw conflict('중복 선택입니다.');
  const off=action==='delete'||action==='disable';
  for(const {p,row} of batch){if(off&&row.group&&keys.has(row.group))continue;await this.change(s,row,p,action);}
  if(off){const covered=new Set(rows.filter(r=>r.group&&keys.has(r.group)).map(r=>r.key));s.items=s.items.filter(p=>!covered.has(p.key));await this.save(s);}
  return this.view(s);
 });}
 restore(id:string){return this.serial(async()=>{
  const s=await this.load();await this.prune(s);const item=s.archive.find(a=>a.id===id);
  if(!item)throw conflict('보관 기간이 지났거나 이미 복원했습니다.');
  await this.deps.restore(item);(s.restored??={})[item.key]=this.now()+s.settings.days*DAY;
  s.items=s.items.filter(p=>p.key!==item.key);s.archive=s.archive.filter(a=>a!==item);await this.save(s);return this.view(s);
 });}
}
