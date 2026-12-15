import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {AppError} from '@agent-os/contracts';
import {downscalePng,pngSize} from './png-scale.ts';

/*
 * Fast screen operation without a screenshot round trip per step (docs/computer-batch.md, Skydive-style part ①), shared by every target:
 * the native `browser` tool, the AgentOS shared-desktop screen (agent_os_screen, shell-screen.ts) and guest computers
 * (agent_os_macos_vm on VZ and Linux containers).
 *  - A batch runs up to `maxBatchActions` steps in one tool call and observes the screen once at the end. It stops at the first
 *    failure and says which step failed and why. Every step still goes through the target's own per-action checks (frame, lease,
 *    owner control, risk refusal), so a batch never skips a check that a single call would make.
 *  - After acting, the screen is captured once it is stable (two equal captures, bounded by the speed profile). An unchanged screen
 *    is reported as text only, so no image tokens are spent on it.
 *  - `computer.actionSpeed` (slow | normal | fast) sets the pause between steps and the cursor animation; slow is for a person watching.
 *  - A person using the screen wins: the batch pauses before its next step and says so.
 */

export const computerSpeeds=['slow','normal','fast'] as const;
export type ComputerSpeed=typeof computerSpeeds[number];
export interface SpeedProfile {
 /** Pause between two steps of a batch. */
 gapMs:number;
 /** Cursor animation of a pointer step: intermediate moves and their total time (1 step = jump). */
 moveSteps:number;moveMs:number;
 /** Stable-screen wait after acting: capture interval and the upper bound. */
 settleIntervalMs:number;settleMaxMs:number;
}
export const speedProfiles:Readonly<Record<ComputerSpeed,SpeedProfile>>={
 slow:{gapMs:600,moveSteps:12,moveMs:480,settleIntervalMs:200,settleMaxMs:2500},
 normal:{gapMs:80,moveSteps:1,moveMs:0,settleIntervalMs:150,settleMaxMs:1500},
 fast:{gapMs:0,moveSteps:1,moveMs:0,settleIntervalMs:100,settleMaxMs:800},
};
export const maxBatchActions=20;
/** One wait step; longer waits are a sign the agent should observe instead. */
export const maxWaitMs=10_000;
/** Screenshots that go to a model are fitted into this box when the target's coordinates do not depend on the image size. */
export const imageBudget={maxWidth:1280,maxHeight:800} as const;

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const settingsFile='computer-speed.json';
let bound:Store|undefined;
/** Control binds its private settings store once (agentos-settings.ts); readers without one use the default. */
export function bindComputerSpeedStore(value:Store|undefined){bound=value;}
const validSpeed=(value:unknown):value is ComputerSpeed=>typeof value==='string'&&(computerSpeeds as readonly string[]).includes(value);
export async function readComputerSpeed(from:Pick<Store,'get'>|undefined=bound):Promise<ComputerSpeed>{
 try{const value=(JSON.parse(await from?.get(settingsFile)??'{}') as {speed?:unknown}).speed;return validSpeed(value)?value:'normal';}
 catch{return 'normal';}
}
export async function speedProfile(from?:Pick<Store,'get'>):Promise<SpeedProfile&{speed:ComputerSpeed}>{
 const speed=await readComputerSpeed(from);return {speed,...speedProfiles[speed]};
}
/** The `computer.actionSpeed` row of the agentos_settings catalogue. */
export function computerSpeedSettingRows(store:Store){
 return [{
  key:'computer.actionSpeed',group:'컴퓨터 사용',who:'manager' as const,
  description:'에이전트가 화면(공유 데스크톱 화면, macOS VM·Linux 컴퓨터, 브라우저 묶음 동작)을 조작하는 속도. slow: 동작 사이 0.6초 쉬고 커서가 움직이는 모습을 보여 줍니다(사람이 지켜볼 때). normal: 기본. fast: 쉬지 않고 화면 안정 대기도 짧게. 다음 동작부터 적용.',
  values:computerSpeeds.join(' | ')+' (기본 normal)',
  read:async()=>readComputerSpeed(store),
  parse:(input:unknown)=>{const value=typeof input==='string'?input.trim().toLowerCase():input;if(!validSpeed(value))throw new AppError('invalid_input','slow, normal, fast 중 하나여야 합니다.',422);return value;},
  write:async(value:unknown)=>{await store.set(settingsFile,JSON.stringify({speed:value}));},
 }];
}

/** Intermediate pointer positions from `from` to `to` (the last one is `to`); a jump when there is no animation or no start. */
export function cursorPath(from:{x:number;y:number}|null|undefined,to:{x:number;y:number},profile:Pick<SpeedProfile,'moveSteps'>):{x:number;y:number}[]{
 if(!from||profile.moveSteps<=1)return [to];
 const steps=profile.moveSteps;
 return Array.from({length:steps},(_,index)=>{
  const t=(index+1)/steps,ease=t<0.5?2*t*t:1-(-2*t+2)**2/2;
  return {x:Math.round(from.x+(to.x-from.x)*ease),y:Math.round(from.y+(to.y-from.y)*ease)};
 });
}

export interface BatchStop {
 /** 1-based step number. */
 index:number;action:string;
 /** failed: the step was refused or errored. user: a person is using the screen (사용자가 조작해 멈춤). */
 reason:'failed'|'user';
 message:string;code?:string;
}
export interface BatchOutcome {completed:number;total:number;stopped:BatchStop|null;elapsedMs:number}
export const userStopMessage='Paused because a person is using this screen (사용자가 조작해 멈춤). Do not continue on your own: observe again later, or ask them.';

/**
 * Runs the steps in order and stops at the first failure. Cancellation (signal) and errors `fatal` names propagate, because those leave
 * the target in a state nobody may report on (an uncertain dispatch); every other error becomes `stopped`.
 */
export async function runActionBatch<A>(actions:readonly A[],options:{
 perform:(action:A,index:number)=>Promise<void>;
 name:(action:A)=>string;
 /** Milliseconds of a wait step (handled here, never sent to the target). */
 waitMs?:(action:A)=>number|undefined;
 gapMs:number;signal?:AbortSignal;
 /** Checked before each step and during waits; true pauses the batch for the person. */
 userActive?:()=>boolean|Promise<boolean>;
 /** Whether a failed step means a person took the screen over (owner control). */
 userStop?:(error:unknown)=>boolean|Promise<boolean>;
 fatal?:(error:unknown)=>boolean;
}):Promise<BatchOutcome>{
 const started=Date.now(),total=actions.length;
 if(total<1||total>maxBatchActions)throw new AppError('invalid_input','actions must have 1 to '+maxBatchActions+' steps',422);
 const done=(completed:number,stopped:BatchStop|null):BatchOutcome=>({completed,total,stopped,elapsedMs:Date.now()-started});
 const user=async()=>options.userActive?await options.userActive():false;
 for(let index=0;index<total;index++){
  const action=actions[index]!,name=options.name(action);
  if(index>0&&options.gapMs>0)await delay(options.gapMs,undefined,{signal:options.signal});
  options.signal?.throwIfAborted();
  if(await user())return done(index,{index:index+1,action:name,reason:'user',message:userStopMessage});
  const wait=options.waitMs?.(action);
  if(wait!==undefined){
   const until=Date.now()+Math.min(Math.max(0,wait),maxWaitMs);
   while(Date.now()<until){
    await delay(Math.min(100,until-Date.now()),undefined,{signal:options.signal});
    if(await user())return done(index,{index:index+1,action:name,reason:'user',message:userStopMessage});
   }
   continue;
  }
  try{await options.perform(action,index);}
  catch(error){
   options.signal?.throwIfAborted();
   if(options.fatal?.(error))throw error;
   const byUser=options.userStop?await options.userStop(error):false;
   const message=byUser?userStopMessage:error instanceof Error?error.message:String(error);
   return done(index,{index:index+1,action:name,reason:byUser?'user':'failed',message:message.slice(0,500),...error instanceof AppError?{code:error.code}:{}});
  }
 }
 return done(total,null);
}

export const imageHash=(data:string)=>createHash('sha256').update(data).digest('hex');
/**
 * Captures until two consecutive captures are equal (the screen settled) or `maxMs` passed; returns the last capture either way.
 * `first` reuses a capture the caller already has.
 */
export async function settledCapture<T extends {data:string}>(capture:()=>Promise<T>,options:{intervalMs:number;maxMs:number;signal?:AbortSignal;first?:T}):Promise<{image:T;hash:string;stable:boolean;waitedMs:number;captures:number}>{
 const started=Date.now();
 let image=options.first??await capture(),hash=imageHash(image.data),captures=options.first?0:1;
 while(Date.now()-started<options.maxMs){
  await delay(Math.min(options.intervalMs,Math.max(1,options.maxMs-(Date.now()-started))),undefined,{signal:options.signal});
  const next=await capture(),nextHash=imageHash(next.data);captures++;
  if(nextHash===hash)return {image:next,hash,stable:true,waitedMs:Date.now()-started,captures};
  image=next;hash=nextHash;
 }
 return {image,hash,stable:false,waitedMs:Date.now()-started,captures};
}

export interface FittedImage {mimeType:'image/png';data:string;width:number;height:number;scaled:boolean}
/** Fits a PNG into the image budget (only for targets whose coordinates do not follow the image pixels). */
export function fitImage(image:{mimeType:'image/png';data:string},budget:{maxWidth:number;maxHeight:number}=imageBudget):FittedImage{
 const png=Buffer.from(image.data,'base64'),size=pngSize(png)??{width:0,height:0};
 try{
  const scaled=downscalePng(png,budget.maxWidth,budget.maxHeight);
  if(scaled)return {mimeType:'image/png',data:scaled.png.toString('base64'),width:scaled.width,height:scaled.height,scaled:true};
 }catch{/* An image this cannot decode is sent as it is. */}
 return {mimeType:'image/png',data:image.data,...size,scaled:false};
}

/** What the agent learns about the screen after acting. `image` is present only when the screen changed. */
export interface ScreenObservation {changed:boolean;stable:boolean;waitedMs:number;image?:FittedImage}
/**
 * Waits for a stable screen after acting and compares it with `previousHash` (the last screen the agent saw). The returned hash is
 * the new baseline.
 */
export async function observeScreen(capture:()=>Promise<{mimeType:'image/png';data:string}>,options:{previousHash?:string|null;profile:SpeedProfile;signal?:AbortSignal;fit?:boolean;forceImage?:boolean}):Promise<{observation:ScreenObservation;hash:string}>{
 const settled=await settledCapture(capture,{intervalMs:options.profile.settleIntervalMs,maxMs:options.profile.settleMaxMs,signal:options.signal});
 const changed=!options.previousHash||settled.hash!==options.previousHash;
 const observation:ScreenObservation={changed,stable:settled.stable,waitedMs:settled.waitedMs};
 if(changed||options.forceImage)observation.image=options.fit===false?{...settled.image,...pngSize(Buffer.from(settled.image.data.slice(0,44),'base64'))??{width:0,height:0},scaled:false}:fitImage(settled.image);
 return {observation,hash:settled.hash};
}

/** One line for the model about a batch and the screen after it. */
export function batchText(outcome:BatchOutcome|null,observation:ScreenObservation|null,note?:string):string{
 const parts:string[]=[];
 if(outcome){
  const seconds=(outcome.elapsedMs/1000).toFixed(1)+'s';
  parts.push(outcome.stopped
   ?'Stopped at step '+outcome.stopped.index+'/'+outcome.total+' ('+outcome.stopped.action+'): '+outcome.stopped.message+' Steps 1-'+outcome.completed+' ran; later steps did not.'
   :'Done: '+outcome.completed+'/'+outcome.total+' steps in '+seconds+'.');
 }
 if(observation)parts.push(observation.image
  ?'Screen '+(observation.changed?'changed':'shown')+(observation.stable?'':' (still moving after '+observation.waitedMs+'ms)')+'; image attached'+(observation.image.scaled?' ('+observation.image.width+'x'+observation.image.height+', scaled)':'')+'.'
  :'No visible change (화면 변화 없음); image omitted.');
 if(note)parts.push(note);
 return parts.join(' ');
}

/*
 * Context hygiene for screen images: the model needs the latest screens, not every one it ever saw. Images in results of screen tools
 * older than the newest `keep` become a short text. The cut moves only every `slack + 1` new images and depends on nothing but the
 * messages, so the cached prompt prefix stays the same between those moves. Message count and order never change (compaction
 * indexes stay valid); user photos are never touched.
 */
const screenTool=(name:string)=>name==='browser'||/(?:^|_)(?:screen|computer|browser|macos_vm|screenshot)(?:$|_)/i.test(name);
export const prunedImageText='[이전 화면 이미지: 컨텍스트 절약을 위해 생략됨]';
export function pruneScreenImages<M extends {role:string}>(messages:readonly M[],options:{keep?:number;slack?:number}={}):M[]{
 const keep=options.keep??3,slack=options.slack??3;
 const positions:{message:number;block:number}[]=[];
 messages.forEach((message,index)=>{
  const result=message as unknown as {role:string;toolName?:string;content?:unknown};
  if(result.role!=='toolResult'||typeof result.toolName!=='string'||!screenTool(result.toolName)||!Array.isArray(result.content))return;
  result.content.forEach((block:{type?:string},position:number)=>{if(block?.type==='image')positions.push({message:index,block:position});});
 });
 const total=positions.length;
 if(total<=keep+slack)return messages as M[];
 const drop=(slack+1)*Math.floor((total-keep)/(slack+1));
 const dropped=new Map<number,Set<number>>();
 for(const {message,block} of positions.slice(0,drop)){const set=dropped.get(message)??new Set<number>();set.add(block);dropped.set(message,set);}
 return messages.map((message,index)=>{
  const blocks=dropped.get(index);if(!blocks)return message;
  const result=message as unknown as {content:{type:string}[]};
  return {...message,content:result.content.map((block,position)=>blocks.has(position)?{type:'text',text:prunedImageText}:block)} as M;
 });
}
