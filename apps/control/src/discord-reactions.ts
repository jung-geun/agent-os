import {setTimeout as delay} from 'node:timers/promises';
import type {NativeRunState} from '@agent-os/contracts/native-agent';
import type {Lane} from './discord-live.ts';

/**
 * The bot's own reaction on an owner's message shows where that message stands. Exactly one state reaction is kept:
 * 👀 read, ⏰ queued behind another run, ⚡ its run is working, then ✅ succeeded, ❌ failed, 🚫 cancelled, ⚠️ interrupted or refused.
 */
export const reactionIcons={read:'👀',queued:'⏰',working:'⚡',succeeded:'✅',failed:'❌',cancelled:'🚫',interrupted:'⚠️'} as const;
/** The final reaction for a finished run. */
export const finalReaction:Record<NativeRunState,string>={queued:reactionIcons.queued,running:reactionIcons.working,succeeded:reactionIcons.succeeded,failed:reactionIcons.failed,cancelled:reactionIcons.cancelled,interrupted:reactionIcons.interrupted};

type Item={channelId:string;messageId:string;shown:string|null;desired:string|null;scheduled:boolean;dead:boolean};

/**
 * Keeps the state reaction of messages. Updating removes the previous one (DELETE …/@me, only ever the bot's own) and adds the new one
 * (PUT …/@me). Requests go through a lane per channel with a gap, and a state that changes before its request goes out is
 * coalesced: only the newest is sent. A refusal (no Add Reactions permission, deleted message) is reported once per channel and
 * never raised.
 */
export class Reactions {
 #items=new Map<string,Item>();
 #reported=new Set<string>();
 constructor(readonly options:{request:(path:string,method:'PUT'|'DELETE')=>Promise<Response>;lane:(channelId:string)=>Lane;gapMs:number;signal:AbortSignal;report:(message:string)=>void}){}
 #path(item:Item,emoji:string){return `/channels/${item.channelId}/messages/${item.messageId}/reactions/${encodeURIComponent(emoji)}/@me`;}
 #item(channelId:string,messageId:string){
  const key=channelId+':'+messageId;
  let item=this.#items.get(key);
  if(!item){
   item={channelId,messageId,shown:null,desired:null,scheduled:false,dead:false};
   this.#items.set(key,item);
   if(this.#items.size>500)this.#items.delete(this.#items.keys().next().value!);
  }
  return item;
 }
 set(channelId:string,messageId:string,emoji:string){
  const item=this.#item(channelId,messageId);
  if(item.dead)return;
  item.desired=emoji;
  if(item.scheduled)return;
  item.scheduled=true;
  void this.options.lane(channelId).run(async()=>{
   item.scheduled=false;
   const want=item.desired;
   if(item.dead||want===null||want===item.shown)return;
   if(item.shown!==null){
    const old=item.shown;
    item.shown=null;
    const removed=await this.options.request(this.#path(item,old),'DELETE');
    await removed.body?.cancel();
    await delay(this.options.gapMs,undefined,{signal:this.options.signal});
   }
   const response=await this.options.request(this.#path(item,want),'PUT');
   await response.body?.cancel();
   if(!response.ok){
    item.dead=true;
    if(!this.#reported.has(channelId)){
     this.#reported.add(channelId);
     this.options.report('Discord 반응을 달지 못했습니다(HTTP '+response.status+'). 봇에 "반응 추가하기" 권한이 있는지 확인하세요.');
    }
    return;
   }
   item.shown=want;
  }).catch(()=>{
   item.scheduled=false;
   if(this.options.signal.aborted)return;
   item.dead=true;
   if(!this.#reported.has(channelId)){this.#reported.add(channelId);this.options.report('Discord 반응을 갱신하지 못했습니다.');}
  });
 }
 /** Whether the message carries a state reaction once everything queued has been sent. */
 async settled(channelId:string,messageId:string){
  const item=this.#items.get(channelId+':'+messageId);
  if(!item)return false;
  try{await this.options.lane(channelId).idle();if(item.scheduled)await this.options.lane(channelId).idle();}catch{return false;}
  return !item.dead&&item.shown!==null;
 }
}
