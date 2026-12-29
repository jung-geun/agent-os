import {AppError,type Principal} from '@agent-os/contracts';
import type {WorkJournalHousekeeping} from '@agent-os/contracts/agent-vault';
import {z} from 'zod';
import type {DreamStore} from './agent-vault-dream.ts';
import {isLeaderProcess} from './control-generation.ts';
import {agentProject,type AgentVault} from './native-memory.ts';
import {reviewWorkJournal} from './work-journal.ts';

const file='agent-vault-work-journal.json',interval=24*60*60_000;
const count=z.number().int().nonnegative();
const Report=z.object({checkedAt:z.iso.datetime(),counts:z.object({pending:count,done:count,ignored:count,dropped:count}),archived:count,scanned:count,hasMore:z.boolean()});
/** Archive is logical: the immutable originals remain readable by ref. The report stores only counts, never a copy of the notes. */
export class WorkJournalUpkeep {
 private running:Promise<void>|undefined;
 private timer:NodeJS.Timeout|undefined;
 constructor(private readonly deps:{vault:Pick<AgentVault,'tool'>|undefined;store:DreamStore;now?:()=>Date;onError?:(error:unknown)=>void}){}
 start(){
  if(!this.deps.vault||this.timer)return;
  const check=()=>{if(isLeaderProcess())void this.tick().catch(error=>this.deps.onError?.(error));};
  this.timer=setInterval(check,60_000);this.timer.unref();check();
 }
 async close(){clearInterval(this.timer);this.timer=undefined;await this.running?.catch(()=>undefined);}
 private async report():Promise<WorkJournalHousekeeping|null>{
  const text=await this.deps.store.get(file);
  if(!text)return null;
  try{return Report.safeParse(JSON.parse(text)).data??null;}catch{return null;}
 }
 async status(principal:Principal):Promise<WorkJournalHousekeeping|null>{
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','저널 정리 결과는 소유자만 볼 수 있습니다.',403);
  return this.report();
 }
 tick(){
  if(this.running)return this.running;
  this.running=this.check().finally(()=>{this.running=undefined;});
  return this.running;
 }
 private async check(){
  const vault=this.deps.vault;if(!vault)return;
  const now=this.deps.now?.()??new Date(),last=await this.report();
  if(last&&now.getTime()-Date.parse(last.checkedAt)<interval)return;
  const result:WorkJournalHousekeeping={checkedAt:now.toISOString(),counts:{pending:0,done:0,ignored:0,dropped:0},archived:0,scanned:0,hasMore:false};
  // Bounded periodic snapshot of the newest entries. Active/archive views also classify older records as they are opened.
  const seen=new Set<unknown>();
  for(let offset=0;offset<250;offset+=25){
   const body=await vault.tool('history',{scope:'project',project:agentProject,kind:'log',limit:25,offset});
   const rows=Array.isArray(body.records)?body.records as Record<string,unknown>[]:[];
   result.hasMore=rows.length>0&&body.hasMore===true;
   for(const row of rows){
    if(seen.has(row.id))continue;seen.add(row.id);result.scanned++;
    const review=reviewWorkJournal(row);if(!review)continue;
    result.counts[review.state]++;if(review.archived)result.archived++;
   }
   if(!result.hasMore)break;
  }
  await this.deps.store.set(file,JSON.stringify(result));
 }
}
