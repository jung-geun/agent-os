import {AppError} from '@agent-os/contracts';
import {dmReportLabel,parseForwardConnector,parseReportRoute,reportRouteValues} from '@agent-os/contracts/report-route';
import type {AutomationReports} from './automation.ts';
import type {ChatTarget} from './channel-common.ts';
import {safety} from './safety-runtime.ts';
import {redactSecretText} from './secret-patterns.ts';

/*
 * Report routes (packages/contracts/src/report-route.ts) on the chat channels: the automation engine (automation.ts) checks a route
 * here when it is saved, posts its lines here and has its agent runs shown here.
 *  - Discord: the server and channel (and thread) are checked on Discord when saved (the bot is in that server and sees the channel,
 *    the channel is in that server). Lines and whole runs (live view, interim replies, answer, question card) go there.
 *  - Telegram, Slack: only a chat the bot is allowed in (or, Telegram, a manager's own chat); result lines only.
 * Every text is masked like the channel's own messages (known secret values, secret-looking strings).
 */
interface DiscordReports {
 reportCheck(guildId:string,channelId:string,threadId?:string):Promise<{label:string}>;
 reportSend(channelId:string,text:string,authorize?:(()=>Promise<void>)):Promise<void>;
 reportFollow(channelId:string,run:{runId:string;sessionId:string},notice:string):Promise<true>;
}
interface ChatReports<S> {
 status():S;
 send(target:ChatTarget,markdown:string):Promise<unknown>;
}
type TelegramStatus={enabled:boolean;state:string;managerUserIds:readonly string[];allowedChats:readonly {chatId:string;title:string|null}[]};
type SlackStatus={enabled:boolean;state:string;allowedChannels:readonly {channelId:string;name:string|null}[]};
export interface ReportRouteDeps {
 discord?:DiscordReports|undefined;
 telegram?:ChatReports<TelegramStatus>|undefined;
 slack?:ChatReports<SlackStatus>|undefined;
}

const invalid=(message:string)=>new AppError('invalid_input',message,422);
const mask=(text:string)=>redactSecretText(safety.maskExact(text));

export function reportRoutes(deps:ReportRouteDeps){
 const parse=(route:string)=>{
  const parsed=parseReportRoute(route);
  if(!parsed)throw invalid('보고 경로는 '+reportRouteValues+' 형식이어야 합니다.');
  return parsed;
 };
 const routes:AutomationReports={
  async check(route){
   const place=parse(route);
   if(place.kind==='dm')return {route:'dm',label:dmReportLabel};
   if(place.kind==='discord'){
    if(!deps.discord)throw new AppError('service_unavailable','Discord 연결이 없어 Discord 보고 경로를 지정할 수 없습니다.',503);
    const {label}=await deps.discord.reportCheck(place.guildId,place.channelId,place.threadId);
    return {route:'discord:'+place.guildId+'/'+place.channelId+(place.threadId?'/'+place.threadId:''),label};
   }
   if(place.kind==='telegram'){
    const status=deps.telegram?.status();
    if(!deps.telegram||!status?.enabled)throw new AppError('service_unavailable','Telegram 연결이 꺼져 있어 Telegram 보고 경로를 지정할 수 없습니다.',503);
    const chat=status.allowedChats.find(item=>item.chatId===place.chatId);
    if(!chat&&!status.managerUserIds.includes(place.chatId))throw invalid('Telegram 채팅 '+place.chatId+'은(는) 봇이 허용된 채팅(또는 관리자 본인 채팅)이 아닙니다. Telegram 설정의 허용 채팅에 먼저 추가하세요.');
    return {route:'telegram:'+place.chatId,label:'Telegram '+(chat?.title?chat.title.slice(0,80):place.chatId)};
   }
   const status=deps.slack?.status();
   if(!deps.slack||!status?.enabled)throw new AppError('service_unavailable','Slack 연결이 꺼져 있어 Slack 보고 경로를 지정할 수 없습니다.',503);
   const channel=status.allowedChannels.find(item=>item.channelId===place.channelId);
   if(!channel)throw invalid('Slack 채널 '+place.channelId+'은(는) 봇이 허용된 채널이 아닙니다. Slack 설정의 허용 채널에 먼저 추가하세요.');
   return {route:'slack:'+place.channelId,label:'Slack #'+(channel.name?channel.name.slice(0,80):place.channelId)};
  },
  async send(route,text){
   const place=parse(route);
   if(place.kind==='dm')throw new Error('DM은 보고 경로로 보내지 않습니다');
   if(place.kind==='discord'){
    if(!deps.discord)throw new Error('Discord 연결이 없습니다');
    await deps.discord.reportSend(place.threadId??place.channelId,text);return;
   }
   const channel=place.kind==='telegram'?deps.telegram:deps.slack;
   const chatId=place.kind==='telegram'?place.chatId:place.channelId;
   if(!channel||!channel.status().enabled)throw new Error((place.kind==='telegram'?'Telegram':'Slack')+' 연결이 꺼져 있습니다');
   try{await channel.send({chatId,ref:place.kind+':'+chatId,dm:false},mask(text));}
   catch(error){throw new Error((place.kind==='telegram'?'Telegram':'Slack')+'에 보내지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,200));}
  },
  async follow(route,run){
   const place=parse(route);
   // Telegram and Slack get the result line only (with the answer's start).
   if(place.kind!=='discord')return false;
   if(!deps.discord)throw new Error('Discord 연결이 없습니다');
   return deps.discord.reportFollow(place.threadId??place.channelId,run,'⚙️ 자동화 "'+run.name.slice(0,100)+'" 실행 — 결과를 이 채널로 보고합니다.');
  },
 };
 return Object.assign(routes,{
  async checkConnector(route:string){
   const target=parseForwardConnector(route);
   if(!target)throw invalid('Not an authorized channel or thread.');
   const {place,base,threadId}=target;
   if(place.kind==='telegram'&&deps.telegram?.status().state!=='ready')throw invalid('Telegram is offline.');
   if(place.kind==='slack'&&deps.slack?.status().state!=='ready')throw invalid('Slack is offline.');
   const checked=await routes.check(base);
   return {route,label:checked.label+(threadId?' / '+threadId:'')};
  },
  async sendConnector(route:string,text:string,authorize:()=>Promise<void>){
   const target=parseForwardConnector(route);
   if(!target)throw invalid('Not an authorized channel or thread.');
   const {place,threadId}=target;
   const content=mask(text).slice(0,1900); // A single bounded report, not a sequence with partial duplication.
   const checkGrant=async()=>{await this.checkConnector(route);await authorize();};
   if(place.kind==='discord'){
    if(!deps.discord)throw invalid('Discord is offline.');
    await checkGrant();
    await deps.discord.reportSend(place.threadId??place.channelId,content,checkGrant);return;
   }
   await checkGrant();
   if(place.kind==='telegram'){
    if(!deps.telegram?.status().allowedChats.some(chat=>chat.chatId===place.chatId)||deps.telegram.status().state!=='ready')throw invalid('Telegram channel grant was revoked.');
    await deps.telegram.send({chatId:place.chatId,ref:'telegram:'+place.chatId+(threadId?':'+threadId:''),dm:false,...threadId?{threadId}:{}},content);return;
   }
   if(!deps.slack?.status().allowedChannels.some(channel=>channel.channelId===place.channelId)||deps.slack.status().state!=='ready')throw invalid('Slack channel grant was revoked.');
   await deps.slack.send({chatId:place.channelId,ref:'slack:'+place.channelId+(threadId?':'+threadId:''),dm:false,...threadId?{threadId}:{}},content);
  },
 });
}
