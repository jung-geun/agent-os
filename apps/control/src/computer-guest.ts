import {setTimeout as delay} from 'node:timers/promises';
import type {z} from 'zod';
import type {VzInput as VzInputSchema,VzInputRequest,VzInputStep} from '@agent-os/contracts/vz-sandbox';

type VzInput=z.infer<typeof VzInputSchema>;
import {cursorPath,imageHash,observeScreen,runActionBatch,speedProfile,type BatchStop,type ScreenObservation} from './computer-batch.ts';

/*
 * agent_os_macos_vm `input` for both guest backends (VZ macOS and Linux containers): one input or a batch (actions), followed by the
 * screen once it is stable, so the agent needs no separate screenshot call. Every step is a normal `input` of the service, with its
 * own lease, owner-control and authority checks; this file adds no authority of its own.
 */
export interface GuestDisplay<A> {
 input(id:string,body:VzInputRequest,access:A,signal?:AbortSignal):Promise<{delivered:true}>;
 screenshot(id:string,leaseId:string|undefined,access:A,signal?:AbortSignal):Promise<{mimeType:'image/png';data:string}>;
 /** Who controls the guest now; anything but agent means a person took it over. */
 controlMode(id:string):Promise<string>;
}
export interface GuestInputResult {
 delivered:boolean;
 /** Batch only. */
 completed?:number;total?:number;stopped?:BatchStop|null;elapsedMs?:number;
 /** The screen after acting; null when it could not be captured (screenNote says why). */
 screen:ScreenObservation|null;screenNote?:string;
}

/**
 * A person using the guest viewer (screen-overlay.ts: pointer, wheel or keys while the agent acts) pauses a batch at its next step,
 * like taking over control does. main.ts sets it; without it only the control mode counts.
 */
let humanInput:((id:string)=>boolean)|undefined;
export function setGuestHumanInput(check:((id:string)=>boolean)|undefined){humanInput=check;}

// The last screen each agent lease saw and its pointer, so an unchanged screen costs no image and slow mode can animate.
const seen=new Map<string,{hash?:string;cursor?:{x:number;y:number}}>();
const keyOf=(id:string,leaseId:string)=>id+':'+leaseId;
function remember(key:string,value:{hash?:string;cursor?:{x:number;y:number}}){
 seen.set(key,{...seen.get(key),...value});
 if(seen.size>256)seen.delete(seen.keys().next().value!);
}
/** Called for the agent's own screenshot action: it is the screen the agent has seen. */
export function rememberGuestScreen(id:string,leaseId:string,data:string){remember(keyOf(id,leaseId),{hash:imageHash(data)});}

const pointerOf=(input:VzInput)=>input.kind==='click'||input.kind==='move'||input.kind==='drag'?{x:input.x,y:input.y}:undefined;

export async function guestInputAction<A>(display:GuestDisplay<A>,request:{id:string;leaseId:string;input?:VzInput;actions?:VzInputStep[]},access:A,signal?:AbortSignal):Promise<GuestInputResult>{
 const profile=await speedProfile(),key=keyOf(request.id,request.leaseId);
 const send=async(input:VzInput)=>{
  // computer.actionSpeed slow shows the pointer travelling from where the agent left it.
  const target=input.kind==='drag'?input.start:pointerOf(input);
  if(target&&profile.moveSteps>1){
   const path=cursorPath(seen.get(key)?.cursor,target,profile).slice(0,-1);
   for(const point of path){
    await display.input(request.id,{leaseId:request.leaseId,input:{kind:'move',x:point.x,y:point.y}},access,signal);
    await delay(Math.round(profile.moveMs/profile.moveSteps),undefined,{signal});
   }
  }
  await display.input(request.id,{leaseId:request.leaseId,input},access,signal);
  const pointer=pointerOf(input);if(pointer)remember(key,{cursor:pointer});
 };
 let result:GuestInputResult;
 if(request.input){
  // A single input fails exactly as before; only its result gains the screen.
  await send(request.input);
  result={delivered:true,screen:null};
 }else{
  const steps=request.actions!;
  const outcome=await runActionBatch(steps,{
   name:step=>step.kind,waitMs:step=>step.kind==='wait'?step.ms:undefined,gapMs:profile.gapMs,signal,
   perform:async step=>{if(step.kind!=='wait')await send(step);},
   // A refused step while the owner holds the guest is a person using it, not a failure of the step.
   userStop:async()=>humanInput?.(request.id)===true||(await display.controlMode(request.id).catch(()=>'agent'))!=='agent',
  });
  result={delivered:outcome.completed>0,completed:outcome.completed,total:outcome.total,stopped:outcome.stopped,elapsedMs:outcome.elapsedMs,screen:null};
 }
 try{
  const observed=await observeScreen(()=>display.screenshot(request.id,request.leaseId,access,signal),{previousHash:seen.get(key)?.hash,profile,signal});
  remember(key,{hash:observed.hash});result.screen=observed.observation;
 }catch(error){
  signal?.throwIfAborted();
  result.screenNote='The screen could not be captured: '+(error instanceof Error?error.message:String(error)).slice(0,200);
 }
 return result;
}
