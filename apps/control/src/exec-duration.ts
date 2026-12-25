import {createHash} from 'node:crypto';
/** Duration predicts only whether to request admission. A slow/light command does NOT become heavy by taking time. */
export class LongExecHistory{
 private readonly long=new Map<string,number>();
 constructor(private now=()=>performance.now(),private capacity=128,private thresholdMs=10000,private ttlMs=3600000){}
 probe(scope:string,root:string,cwd:string|undefined,command:string){
  // No persisted paths/command strings, no timer, no process sample just to learn a duration.
  const key=createHash('sha256').update(JSON.stringify([scope,root,cwd??'.',command])).digest('hex');
  const previous=this.long.get(key);if(previous!==undefined&&this.now()-previous>this.ttlMs)this.long.delete(key);
  return {knownLong:this.long.has(key),started:()=>{
   const at=this.now();return ()=>{
    const end=this.now();this.long.delete(key);if(end-at<this.thresholdMs)return;
    if(this.long.size>=this.capacity)this.long.delete(this.long.keys().next().value!);
    this.long.set(key,end);
   };
  }};
 }
}
export const localDurations=new LongExecHistory();
