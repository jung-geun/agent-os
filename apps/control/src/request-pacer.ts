/*
 * Spacing of model requests after a burst limit (docs/rate-limits.md).
 *
 * Requests to one model on one account go out as they come. Only after a burst limit was seen are they spaced: they wait for the
 * provider's time, then leave one by one in the order they came, and each success halves the space until there is none. After a ramp
 * limit the space shrinks at most once a minute, as Anthropic asks ("increase it by at most one step per minute",
 * https://platform.claude.com/docs/en/api/rate-limits). The gaps are ours and short: no provider publishes a number for sign-ins.
 */
const firstGapMs=2000,maxGapMs=20_000,smallestGapMs=300,rampStepMs=60_000;
/** A provider's time further away than this is not waited for here (failover decides), and a space unused this long is over. */
const longestHoldMs=10*60_000;
interface Lane {
 gap:number;/** The provider's time: nothing leaves before it. */until:number;/** When the last request left. */left:number|undefined;
 ramp:boolean;easedAt:number;waiting:(()=>void)[];timer:ReturnType<typeof setTimeout>|undefined;
}

export class RequestPacer {
 private readonly lanes=new Map<string,Lane>();
 private readonly flying=new Map<string,number>();
 constructor(private readonly now:()=>number=Date.now){}
 private key(connectionId:string,model:string){return connectionId+'#'+model.toLowerCase();}
 /** Requests to this model on this account in flight now. */
 concurrent(connectionId:string,model:string){return this.flying.get(this.key(connectionId,model))??0;}
 /** The space between two requests now, in ms; 0 is no spacing. */
 gap(connectionId:string,model:string){return this.lanes.get(this.key(connectionId,model))?.gap??0;}
 burst(connectionId:string,model:string,until:number,ramp=false){
  const key=this.key(connectionId,model),now=this.now(),lane=this.lanes.get(key);
  if(!lane){this.lanes.set(key,{gap:firstGapMs,until,left:undefined,ramp,easedAt:until,waiting:[],timer:undefined});return;}
  // The other refusals of the same burst arrive while its wait is running: they do not widen the space again.
  if(lane.until<=now)lane.gap=Math.min(maxGapMs,Math.max(firstGapMs,lane.gap*2));
  lane.until=Math.max(lane.until,until);lane.easedAt=lane.until;lane.ramp||=ramp;
  this.pump(key,lane);
 }
 success(connectionId:string,model:string){
  const key=this.key(connectionId,model),lane=this.lanes.get(key),now=this.now();
  if(!lane||now<lane.until||lane.ramp&&now-lane.easedAt<rampStepMs)return;
  lane.gap=Math.max(smallestGapMs,lane.gap/2);lane.easedAt=now;
  this.pump(key,lane);
 }
 /** Lets the next waiting request go when its time has come, and sets the clock for the one after it. */
 private pump(key:string,lane:Lane){
  clearTimeout(lane.timer);lane.timer=undefined;
  // Nobody waits and the space is down to its smallest: the burst is over.
  if(!lane.waiting.length){if(lane.gap<=smallestGapMs)this.lanes.delete(key);return;}
  const next=typeof lane.left==='number'?lane.left+lane.gap:0,wait=Math.max(lane.until,next)-this.now();
  if(wait<=0){lane.left=this.now();lane.waiting.shift()!();}
  if(lane.waiting.length)lane.timer=setTimeout(()=>this.pump(key,lane),Math.max(1,wait<=0?lane.gap:wait));
 }
 /** Waits for this request's turn and counts it as in flight; the returned function ends that. */
 async enter(connectionId:string,model:string,signal?:AbortSignal):Promise<()=>void>{
  const key=this.key(connectionId,model),now=this.now(),lane=this.lanes.get(key);
  signal?.throwIfAborted();
  if(lane&&!lane.waiting.length&&now-Math.max(lane.until,lane.left??0)>longestHoldMs)this.lanes.delete(key);
  else if(lane&&lane.until-now<=longestHoldMs)await this.turn(key,lane,signal);
  this.flying.set(key,(this.flying.get(key)??0)+1);
  let left=false;
  return ()=>{
   if(left)return;
   left=true;
   const rest=(this.flying.get(key)??1)-1;
   if(rest>0)this.flying.set(key,rest);else this.flying.delete(key);
  };
 }
 private turn(key:string,lane:Lane,signal?:AbortSignal):Promise<void>{
  const done=Promise.withResolvers<void>();
  const go=()=>{signal?.removeEventListener('abort',stop);done.resolve();};
  const stop=()=>{
   const at=lane.waiting.indexOf(go);
   if(at>=0)lane.waiting.splice(at,1);
   done.reject(signal!.reason instanceof Error?signal!.reason:new DOMException('Aborted','AbortError'));
   this.pump(key,lane);
  };
  signal?.addEventListener('abort',stop,{once:true});
  lane.waiting.push(go);
  if(lane.waiting.length===1)this.pump(key,lane);
  return done.promise;
 }
}
