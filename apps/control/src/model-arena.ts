import {randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {arenaKey,arenaKinds,arenaProposal,arenaTable,type ArenaDecision,type ArenaEdits,type ArenaKind,type ArenaLocalStat,type ArenaRule,type ArenaSettingsView,type ArenaTable} from '@agent-os/contracts/model-arena';
import {z} from 'zod';
import {arenaDayMs,arenaSnapshot,fetchArenaSnapshot} from './model-arena-data.ts';
import {buildArenaTable,fuseArenaTable,type ArenaConnection} from './model-arena-rules.ts';

export const arenaFile='model-arena.json';
const reason=z.enum(['score','cost']);
const evidence=z.object({key:z.string(),reason});
const Ledger=z.object({
 enabled:z.boolean().default(true),checkedAt:z.iso.datetime().nullable().default(null),successAt:z.iso.datetime().nullable().default(null),lastError:z.string().nullable().default(null),
 latest:arenaSnapshot.nullable().default(null),previous:arenaSnapshot.nullable().default(null),approvedSnapshot:arenaSnapshot.nullable().default(null),
 approved:arenaTable.nullable().default(null),proposal:arenaProposal.nullable().default(null),pendingSignature:z.string().nullable().default(null),
 signals:z.partialRecord(z.enum(arenaKinds),evidence).default({}),refused:z.array(z.string()).default([]),
 unmapped:z.array(z.object({name:z.string(),reason:z.enum(['unknown','ambiguous','effort'])})).default([]),
});
type Ledger=z.infer<typeof Ledger>;
const head=(rule:ArenaRule)=>rule.pin??rule.order[0]??null;
const key=(rule:ArenaRule)=>{const first=head(rule);return first?arenaKey(first):null;};
function keepPin(old:ArenaRule,next:ArenaRule):ArenaRule{
 if(!old.pin)return next;
 return {...next,pin:next.order.find(candidate=>arenaKey(candidate)===arenaKey(old.pin!))??old.pin};
}
function comparison(kind:ArenaKind,before:ArenaRule,after:ArenaRule):z.infer<typeof evidence>|null{
 const old=head(before),first=head(after);
 if(!old||!first)return null; // disappearance/new coverage alone is not evidence of improvement
 const a=old.metrics[0],b=first.metrics[0];
 const from=arenaKey(old),to=arenaKey(first);
 if(from!==to&&a&&b&&a.name===b.name&&(a.upper<b.lower||b.upper<a.lower))return {key:JSON.stringify([kind,from,to,'score']),reason:'score'};
 // Cost drift is a comparison of the same Arena variant, not the price difference between two models.
 const previous=from===to?old:before.order.find(item=>arenaKey(item)===to);
 if(previous?.cost!=null&&previous.cost>0&&first.cost!=null&&Math.abs(first.cost/previous.cost-1)>=0.30-1e-9)
  return {key:JSON.stringify([kind,from,to,'cost',Math.sign(first.cost-previous.cost)]),reason:'cost'};
 const incumbent=after.order.find(item=>arenaKey(item)===from);
 if(old.cost!=null&&old.cost>0&&incumbent?.cost!=null&&Math.abs(incumbent.cost/old.cost-1)>=0.30-1e-9)
  return {key:JSON.stringify([kind,from,to,'cost',Math.sign(incumbent.cost-old.cost)]),reason:'cost'};
 return null;
}
function evaluate(state:Ledger,table:ArenaTable){
 const approved=state.approved;
 if(!approved){
  if(!arenaKinds.some(kind=>{const rule=table.rules[kind];return rule.order.length||rule.approvalOnly.length||rule.maxOnly.length;})){state.proposal=null;state.pendingSignature=null;return;}
  const signature=JSON.stringify(arenaKinds.map(kind=>key(table.rules[kind])));
  if(!state.refused.includes(signature)){
   state.pendingSignature=signature;
   state.proposal={id:randomUUID(),table,changed:[...arenaKinds],reasons:Object.fromEntries(arenaKinds.map(kind=>[kind,'first']))};
  }else if(state.refused.includes(signature)){state.proposal=null;state.pendingSignature=null;}
  return;
 }
 const signals:Ledger['signals']={},changed:ArenaKind[]=[],reasons:NonNullable<Ledger['proposal']>['reasons']={};
 // Nonqualifying rows stay exactly as approved, including human ordering; pins survive even when absent from the new data.
 const next={...table,rules:{...approved.rules}};
 for(const kind of arenaKinds){
  const before=approved.rules[kind],after=keepPin(before,table.rules[kind]),signal=comparison(kind,before,after);
  if(!signal)continue;
  signals[kind]=signal;
  if(state.signals[kind]?.key!==signal.key||state.refused.includes(signal.key))continue;
  next.rules[kind]=after;changed.push(kind);reasons[kind]=signal.reason;
 }
 state.signals=signals;
 const signature=changed.length?JSON.stringify(changed.map(kind=>signals[kind]?.key)):null;
 if(signature===null&&state.pendingSignature===null)return;
 state.pendingSignature=signature;
 state.proposal=signature?{id:randomUUID(),table:next,changed,reasons}:null;
}

function edit(table:ArenaTable,edits:ArenaEdits|undefined):ArenaTable{
 const rules={...table.rules};
 for(const kind of arenaKinds){
  const input=edits?.[kind], rule=rules[kind];if(!input)continue;
  const offered=new Map(rule.order.map(candidate=>[arenaKey(candidate),candidate]));
  const order=input.order.map(model=>offered.get(arenaKey(model)));
  const pin=input.pin?(offered.get(arenaKey(input.pin))??(rule.pin&&arenaKey(rule.pin)===arenaKey(input.pin)?rule.pin:undefined)):null;
  if(order.length!==offered.size||new Set(input.order.map(arenaKey)).size!==offered.size||order.some(item=>!item)||pin===undefined)
   throw new AppError('invalid_input','표에 있는 기본 후보만 순서를 바꾸거나 고정할 수 있습니다.',422);
  rules[kind]={...rule,order:order.map(item=>item!),pin};
 }
 return {...table,rules};
}

function collectionError(error:unknown):string{
 const message=error instanceof Error?error.message:'';
 if(error instanceof z.ZodError||message.includes('pagination')||message.includes('row out of order')||message.includes('revision changed'))return 'Arena 자료의 형식 또는 페이지가 올바르지 않아 수집하지 못했습니다.';
 if(message.includes('too large')||message.includes('limit exceeded'))return 'Arena 자료가 안전한 크기 제한을 넘어 수집하지 못했습니다.';
 if(error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError'))return 'Arena 자료 확인 시간이 초과되었습니다.';
 return 'Arena 자료를 가져오거나 검증하지 못했습니다. 네트워크 상태를 확인해 주세요.';
}
interface Store{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
interface Options{store:Store;leader:()=>boolean;connections:()=>Promise<readonly ArenaConnection[]>;fetcher?:typeof fetch;now?:()=>number;notify?:()=>Promise<void>;onError?:()=>void}
export class ModelArena {
 #writes=Promise.resolve<unknown>(null);
 #collection:Promise<void>|null=null;
 #abort:AbortController|null=null;
 constructor(private readonly options:Options){}
 async #read(){const text=await this.options.store.get(arenaFile);return Ledger.parse(text?JSON.parse(text):{});}
 #update<T>(fn:(state:Ledger)=>T){
  const pending=this.#writes.then(async()=>{
   const state=await this.#read();const value=fn(state);
   if(value!==undefined)await this.options.store.set(arenaFile,JSON.stringify(state));
   return value;
  });
  this.#writes=pending.catch(()=>null);return pending;
 }
 #leader(){if(!this.options.leader())throw new AppError('conflict','잠시 뒤 다시 시도하세요. 설정을 맡은 Control이 바뀌는 중입니다.',409);}
 collect():Promise<void>{
  if(!this.options.leader())return Promise.resolve();
  if(this.#collection)return this.#collection;
  const controller=new AbortController();this.#abort=controller;
  this.#collection=this.#collect(controller).catch(async(error:unknown)=>{if(!controller.signal.aborted){this.options.onError?.();await this.#update(state=>{if(!this.options.leader()||!state.enabled)return;state.lastError=collectionError(error)+' 기존 자료를 유지하고 다음 확인 때 다시 시도합니다.';return true;});}}).finally(()=>{controller.abort();this.#collection=null;this.#abort=null;});
  return this.#collection;
 }
 abort(){this.#abort?.abort();return this.#collection;}
 async #collect(controller:AbortController){
  const check=await this.#update(state=>{
   if(!this.options.leader()||!state.enabled||controller.signal.aborted)return;
   const now=(this.options.now??Date.now)();
   if(state.checkedAt&&now-Date.parse(state.checkedAt)<arenaDayMs)return;
   state.checkedAt=new Date(now).toISOString();
   return {sha:state.latest?.revision.sha??null,checkedAt:state.checkedAt};
  });
  if(!check)return;
  const snapshot=await fetchArenaSnapshot(this.options.fetcher??fetch,check.sha,controller.signal);
  if(!this.options.leader()||controller.signal.aborted)return;
  if(!snapshot){await this.#update(state=>{if(!state.enabled||!this.options.leader()||state.checkedAt!==check.checkedAt)return;state.successAt=new Date((this.options.now??Date.now)()).toISOString();state.lastError=null;return true;});return;}
  const {table,unmapped}=buildArenaTable(snapshot,await this.options.connections());
  const notify=await this.#update(state=>{
   if(!state.enabled||!this.options.leader()||controller.signal.aborted||state.checkedAt!==check.checkedAt||state.latest?.revision.sha===snapshot.revision.sha)return;
   const prior=state.pendingSignature;
   state.previous=state.latest;state.latest=snapshot;state.unmapped=unmapped;state.successAt=new Date((this.options.now??Date.now)()).toISOString();state.lastError=null;
   evaluate(state,table);
   return !!state.proposal&&prior!==state.pendingSignature;
  });
  if(notify&&this.options.leader())await this.options.notify?.().catch(()=>this.options.onError?.());
 }
 async view(stats:readonly ArenaLocalStat[]=[]):Promise<Omit<ArenaSettingsView,'cells'>>{
  const {enabled,latest,checkedAt,successAt,lastError,approved,proposal,unmapped}=await this.#read();
  const fused=latest?fuseArenaTable(buildArenaTable(latest,await this.options.connections()).table,stats):null;
  return {enabled,latest:latest?.revision??null,checkedAt,successAt,lastError,fused,approved,proposal,unmapped};
 }
 async pick(kind:ArenaKind){
  const {approved}=await this.#read();
  if(!approved)return {first:null,revision:null};
  const rule=approved.rules[kind],connections=await this.#currentConnections();
  const first=[...rule.pin?[rule.pin]:[],...rule.order].find(candidate=>connections.some(conn=>conn.status==='configured'&&(kind==='writing'||conn.providerId!=='antigravity-cli')&&conn.models.some(model=>model.id===candidate.id&&(candidate.effort?model.efforts?.includes(candidate.effort):model.efforts?.length===1&&model.efforts[0]==='off'))));
  return {first:first?{id:first.id,effort:first.effort}:null,revision:approved.revision.sha};
 }
 #catalogue:{until:number;promise:ReturnType<Options['connections']>}|null=null;
 #currentConnections(){
  if(this.#catalogue&&this.#catalogue.until>Date.now())return this.#catalogue.promise;
  const promise=this.options.connections();this.#catalogue={until:Date.now()+30_000,promise};
  void promise.catch(()=>{if(this.#catalogue?.promise===promise)this.#catalogue=null;});
  return promise;
 }
 async setEnabled(enabled:boolean){
  await this.#update(state=>{this.#leader();state.enabled=enabled;return true;});
  if(!enabled)this.#abort?.abort();
 }
 async decide(id:string,input:ArenaDecision,who:'owner'|'manager'|'guest'){
  if(who!=='owner'&&who!=='manager')throw new AppError('forbidden','소유자 또는 관리자만 답할 수 있습니다.',403);
  return this.#update(state=>{
   this.#leader();
   const proposal=state.proposal;
   if(!proposal||proposal.id!==id)throw new AppError('conflict','이미 처리됐거나 새 제안이 있습니다. 화면을 다시 확인하세요.',409);
   if(input.decision==='approve'){
    state.approved=edit(proposal.table,input.edits);
    const snapshots=[state.latest,state.previous,state.approvedSnapshot];
    state.approvedSnapshot=snapshots.find(snapshot=>snapshot?.revision.sha===proposal.table.revision.sha)??null;
    state.signals={};
   }else{
    const refused=state.approved?proposal.changed.flatMap(kind=>state.signals[kind]?.key??[]):[state.pendingSignature!];
    state.refused=[...new Set([...state.refused,...refused])];
   }
   state.proposal=null;state.pendingSignature=null;
   return {message:input.decision==='approve'?'기록에 쓸 표를 승인했습니다. 실제 모델은 바뀌지 않습니다.':'거절했습니다. 기존 표를 그대로 둡니다.'};
  });
 }
}
