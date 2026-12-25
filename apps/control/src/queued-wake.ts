import {setImmediate as ioTurn} from 'node:timers/promises';
/** All pending notifications request the same scan. Wakes arriving during the scan get another pass. */
export class QueuedWake {
 private pending=false;
 request(enqueue:(run:()=>Promise<void>)=>void,work:()=>Promise<void>){
  if(this.pending)return;this.pending=true;
  enqueue(async()=>{await ioTurn();this.pending=false;await work();});
 }
}
