import type {NativeUsages} from '@agent-os/contracts/native-agent';
import type {RunStatusContext} from '@agent-os/contracts/native-run-status';
import type {NativeChannelGateway} from './native-channel.ts';

/**
 * The quota and turn limit a chat channel shows under its live view (native-run-status.ts). The `/usages` overview is read beside the
 * conversation (the gateway's side command, recorded nowhere) at most once a minute and kept; `context()` answers at once with what is
 * known, so a redraw never waits for a provider. A reading that fails leaves the last one (or nothing) and is not reported.
 */
export class RunStatusSource {
 #usages:NativeUsages|null=null;
 #readAt=0;
 #reading:Promise<void>|undefined;
 constructor(readonly agent:NativeChannelGateway,readonly options:{platform?:'telegram'|'slack'|'googlechat'|undefined;ttlMs?:number;now?:()=>number}={}){}
 /** Starts a reading of the overview when the kept one is old; does not wait for it. */
 warm(ref:string){
  const now=(this.options.now??Date.now)();
  if(this.#reading||!this.agent.side||this.#usages&&now-this.#readAt<(this.options.ttlMs??60_000))return;
  this.#reading=(async()=>{
   try{
    const answer=await this.agent.side!({channel:'discord',externalRef:ref,message:'/usages',platform:this.options.platform});
    if(answer?.usages)this.#usages=answer.usages;
   }catch{/* the line then shows no quota */}
   finally{this.#readAt=(this.options.now??Date.now)();this.#reading=undefined;}
  })();
 }
 /** Settles when the reading under way has finished. */
 settled(){return this.#reading??Promise.resolve();}
 context():RunStatusContext{
  let turnLimit:RunStatusContext['turnLimit']=null;
  try{turnLimit=this.agent.turnLimit?.()??null;}catch{turnLimit=null;}
  return {usages:this.#usages,turnLimit};
 }
}
