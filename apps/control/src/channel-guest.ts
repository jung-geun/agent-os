/*
 * Guest handling for chat channels (docs/guest-safety.md §2, §4.3, §6). Pure decisions; the channel adapters call them.
 * Owner decision: guestAccess is off by default and a guest only talks (no tools).
 */

export type GuestAccess='off'|'mention'|'open';
export type ChannelVerdict='ignore'|'guest'|'member'|'manager';
export interface GuestInput{
 access:GuestAccess;
 isAllowedUser:boolean;
 isManager:boolean;
 mentioned:boolean;
 /** allowedChannels[].guest: a channel that overrides the account setting. */
 channelGuest?:GuestAccess;
 /** Epoch ms until which this sender is blocked (GuestCooldown.until). */
 cooldownUntil?:number;
 now?:number;
}
/** Allowed users keep their role (manager/member) whatever guestAccess says; others are guests only where guestAccess lets them in. */
export function guestDecision(input:GuestInput):ChannelVerdict{
 if(input.isAllowedUser)return input.isManager?'manager':'member';
 const access=input.channelGuest??input.access;
 if(access==='off')return 'ignore';
 if((input.cooldownUntil??0)>(input.now??Date.now()))return 'ignore';
 if(access==='mention')return input.mentioned?'guest':'ignore';
 return 'guest';
}

/** 3 blocked requests within 10 minutes block the sender for `cooldownMinutes`; `onTrip` tells the owner once per block. */
export class GuestCooldown{
 private readonly hits=new Map<string,number[]>();
 private readonly blocked=new Map<string,number>();
 constructor(private readonly cooldownMinutes:()=>number,private readonly onTrip?:(key:string,until:number)=>void,private readonly limit=3,private readonly windowMs=10*60_000){}
 until(key:string,now:number=Date.now()):number|undefined{
  const until=this.blocked.get(key);
  if(until===undefined)return undefined;
  if(until<=now){this.blocked.delete(key);return undefined;}
  return until;
 }
 /** Records one blocked request (a refused tool, a leak attempt, a denied action); returns the block end when this one tripped it. */
 recordBlock(key:string,now:number=Date.now()):number|undefined{
  const minutes=this.cooldownMinutes();
  if(minutes<=0||this.until(key,now)!==undefined)return undefined;
  const recent=[...(this.hits.get(key)??[]).filter(at=>now-at<this.windowMs),now];
  if(recent.length<this.limit){this.hits.set(key,recent);return undefined;}
  this.hits.delete(key);
  const until=now+minutes*60_000;
  this.blocked.set(key,until);
  this.onTrip?.(key,until);
  return until;
 }
}

/** A separate session per guest, so a guest run never sees the conversation of an allowed user in the same channel. */
export function guestSessionKey(channelRef:string,userId:string):string{
 return `${channelRef}#guest:${userId}`;
}

const rank={guest:0,member:1,manager:2,owner:3} as const;
export type RoutedRole=keyof typeof rank;
/** A message of a lower role is never steered into a higher role's run; it waits as its own run. */
export function routeIncoming(input:{runningRunRole:RoutedRole|null;incomingRole:RoutedRole}):'steer'|'queue-separate'{
 if(input.runningRunRole===null)return 'steer';
 return rank[input.incomingRole]<rank[input.runningRunRole]?'queue-separate':'steer';
}

/** Catalog rows (metadata only; registering them is up to the settings catalog owner). Turning guest access on needs approval. */
export interface GuestSettingMeta{key:string;type:'enum'|'number';values?:readonly string[];min?:number;max?:number;default:string|number;approvalToEnable?:boolean;description:string}
export const guestSettingRows:readonly GuestSettingMeta[]=(['discord','telegram','slack'] as const).flatMap(channel=>[
 {key:`${channel}.guestAccess`,type:'enum' as const,values:['off','mention','open'],default:'off',approvalToEnable:true,description:`${channel}에서 허용 목록 밖 사람(guest)에게 대화만 답할지: off=무시, mention=멘션한 사람만, open=모두. 켜기는 소유자 승인이 필요합니다.`},
 {key:`${channel}.guestCooldownMinutes`,type:'number' as const,min:0,max:1440,default:30,description:`${channel} guest가 10분에 3회 차단되면 이 시간(분) 동안 차단합니다. 0이면 쿨다운 없음.`}
]);
