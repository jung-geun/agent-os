import {z} from 'zod';
import {GoogleChatSpaceId,GoogleChatUserId} from '@agent-os/contracts/native-chat-channels';
import type {GoogleChatAppType} from './google-chat-auth.ts';

/*
 * A Google Chat interaction event as the one thing this channel handles: a text message from a person. Two shapes, by how the app is
 * configured — https://developers.google.com/workspace/chat/receive-respond-interactions (checked 2026-12):
 *
 *   addon  {chat:{user,messagePayload:{space,message}}}   Google Workspace add-on events (new apps)
 *   chat   {type:'MESSAGE',user,space,message}            Chat app interaction events (older apps)
 *
 * Only the configured shape is read. Everything else (cards, dialogs, commands, added/removed) and anything inconsistent is null.
 */
const User=z.object({name:z.string().max(100),displayName:z.string().max(300).optional(),type:z.string().max(40).optional()}).loose();
const Space=z.object({name:z.string().max(100),displayName:z.string().max(500).optional(),spaceType:z.string().max(40).optional(),type:z.string().max(40).optional(),spaceThreadingState:z.string().max(60).optional(),sessionState:z.string().max(60).optional()}).loose();
const Message=z.object({
 name:z.string().max(300),sender:User,text:z.string().max(100_000).optional(),argumentText:z.string().max(100_000).optional(),
 thread:z.object({name:z.string().max(300)}).loose().optional(),threadReply:z.boolean().optional(),
 annotations:z.array(z.object({type:z.string().max(60).optional(),userMention:z.object({user:User.optional(),type:z.string().max(40).optional()}).loose().optional()}).loose()).max(1000).optional(),
 attachment:z.array(z.unknown()).max(1000).optional(),space:z.object({name:z.string().max(100)}).loose().optional(),
}).loose();
const AddonEvent=z.object({chat:z.object({user:User.optional(),messagePayload:z.object({space:Space,message:Message}).loose()}).loose()}).loose();
const ChatEvent=z.object({type:z.literal('MESSAGE'),user:User.optional(),space:Space,message:Message}).loose();

export interface GoogleChatMessage {
 /** The resource name `spaces/<space>/messages/<id>`: the durable key. */
 name:string;id:string;spaceId:string;spaceName:string|null;dm:boolean;
 /** The thread the answer belongs in. A DM has one only where the person wrote in a reply thread (or the app's DMs are threaded). */
 threadId:string|undefined;
 userId:string;userName:string|null;
 /** Ids of the apps (`users/…`) mentioned in the text; a link preview of another message mentions none. */
 mentionedApps:string[];
 text:string;attachments:number;
}

const personId=(name:string)=>{const id=/^users\/(.+)$/.exec(name)?.[1];return id&&GoogleChatUserId.safeParse(id).success?id:null;};

export function readGoogleChatMessage(raw:unknown,appType:GoogleChatAppType):GoogleChatMessage|null{
 let user:z.infer<typeof User>|undefined,space:z.infer<typeof Space>,message:z.infer<typeof Message>;
 if(appType==='addon'){
  const event=AddonEvent.safeParse(raw);if(!event.success)return null;
  user=event.data.chat.user;({space,message}=event.data.chat.messagePayload);
 }else{
  const event=ChatEvent.safeParse(raw);if(!event.success)return null;
  ({user,space,message}=event.data);
 }
 // People only: the app's own messages, other apps and webhooks are never answered.
 if(message.sender.type!=='HUMAN')return null;
 const userId=personId(message.sender.name);
 if(!userId||user&&user.name!==message.sender.name)return null;
 const spaceId=/^spaces\/(.+)$/.exec(space.name)?.[1];
 if(!spaceId||!GoogleChatSpaceId.safeParse(spaceId).success||message.space&&message.space.name!==space.name)return null;
 const prefix=space.name+'/',id=message.name.startsWith(prefix+'messages/')?message.name.slice(prefix.length+9):'';
 if(!/^[A-Za-z0-9_.-]{1,120}$/.test(id))return null;
 const kind=space.spaceType??space.type,dm=kind==='DIRECT_MESSAGE'||kind==='DM';
 if(!dm&&!['SPACE','ROOM','GROUP_CHAT'].includes(kind??''))return null;
 let threadId:string|undefined;
 if(message.thread){
  const thread=message.thread.name.startsWith(prefix+'threads/')?message.thread.name.slice(prefix.length+8):'';
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(thread))return null;
  threadId=thread;
 }
 const threaded=dm?message.threadReply===true||space.sessionState==='THREAD':space.spaceThreadingState!=='UNTHREADED_MESSAGES';
 // Without its thread an answer would start a new conversation in the space.
 if(!dm&&threaded&&!threadId)return null;
 const mentionedApps=[...new Set((message.annotations??[]).flatMap(item=>item.type==='USER_MENTION'&&item.userMention?.type!=='ADD'&&item.userMention?.user?.type==='BOT'?[item.userMention.user.name]:[]))];
 return {name:message.name,id,spaceId,spaceName:space.displayName?.trim()||null,dm,threadId:threaded?threadId:undefined,userId,userName:message.sender.displayName?.trim()||null,
  mentionedApps,text:(message.argumentText??message.text??'').trim(),attachments:message.attachment?.length??0};
}
