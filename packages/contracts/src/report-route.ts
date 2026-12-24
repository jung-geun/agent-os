import {z} from 'zod';

/*
 * Report routes: where an automation (or a project's automations and notices) reports. The default is the managers' DM (`dm`), as
 * before. A route names one place, and once set everything that run reports goes there instead of the DM: the result line, a
 * notify action's message and — Discord only — an agent run's live view, interim replies, answer and question card. When the place
 * cannot be reached at run time, the report goes to the DM with the reason (never silently lost).
 *
 *  dm                                       the managers' DMs (the default)
 *  discord:<guildId>/<channelId>            a Discord server channel (text channel, or a forum: a post is made there)
 *  discord:<guildId>/<channelId>/<threadId> a thread (or forum post) of that channel
 *  telegram:<chatId>                        a Telegram chat the bot is allowed in (result lines only)
 *  slack:<channelId>                        a Slack channel the bot is allowed in (result lines only)
 *
 * A route only says where reports go: the people in that place get no right to run anything (a question card posted there is
 * answered by managers only).
 */
const snowflake='(\\d{5,25})';
export const reportRoutePattern=new RegExp('^(?:dm|discord:'+snowflake+'/'+snowflake+'(?:/'+snowflake+')?|telegram:(-?\\d{1,20})|slack:([CGD][A-Z0-9]{2,20}))$');
export const reportRouteValues='dm | discord:<서버 ID>/<채널 ID>[/<스레드 ID>] | telegram:<채팅 ID> | slack:<채널 ID>';
export const ReportRoute=z.string().trim().max(100).regex(reportRoutePattern,'보고 경로는 '+reportRouteValues+' 형식이어야 합니다.');
export type ReportRoute=z.infer<typeof ReportRoute>;

export type ParsedReportRoute=
 |{kind:'dm'}
 |{kind:'discord';guildId:string;channelId:string;threadId?:string}
 |{kind:'telegram';chatId:string}
 |{kind:'slack';channelId:string};

/** The parts of a route; null when it is not one. */
export function parseReportRoute(value:string):ParsedReportRoute|null{
 const match=reportRoutePattern.exec(value.trim());
 if(!match)return null;
 if(match[1]&&match[2])return {kind:'discord',guildId:match[1],channelId:match[2],...match[3]?{threadId:match[3]}:{}};
 if(match[4])return {kind:'telegram',chatId:match[4]};
 if(match[5])return {kind:'slack',channelId:match[5]};
 return {kind:'dm'};
}
/** Where a route posts on its platform: the thread when it names one, else the channel or chat. */
export function reportPlaceId(route:ParsedReportRoute):string|null{
 if(route.kind==='discord')return route.threadId??route.channelId;
 if(route.kind==='telegram')return route.chatId;
 if(route.kind==='slack')return route.channelId;
 return null;
}

/** A route as it is in force for one automation: the value, its name as checked when it was saved, and where it comes from. */
export const ReportRouteInEffect=z.object({
 route:ReportRoute,
 /** "#tablog (Tablog 서버)", "관리자 DM", … (looked up when it was saved). */
 label:z.string().max(200),
 /** automation: its own; project: inherited from the project it belongs to; default: none set (the DM). */
 from:z.enum(['automation','project','default']),
}).strict();
export type ReportRouteInEffect=z.infer<typeof ReportRouteInEffect>;
export const dmReportLabel='관리자 DM';
/** "보고: #채널 (서버)" — the one line the lists show. */
export function reportRouteText(effect:Pick<ReportRouteInEffect,'route'|'label'|'from'>|null|undefined):string{
 if(!effect||effect.route==='dm')return '보고: '+dmReportLabel+(effect?.from==='automation'?' (지정)':' (기본)');
 return '보고: '+effect.label+(effect.from==='project'?' (프로젝트 기본)':'');
}

/** Strict connector destinations reuse legacy channel syntax; Slack and Telegram additionally accept an exact thread/topic. */
export function parseForwardConnector(value:string){
 const slack=/^(slack:[CG][A-Z0-9]{2,20})\/(\d{1,12}\.\d{1,8})$/.exec(value);
 const telegram=/^(telegram:-\d{1,20})\/([1-9]\d{0,11})$/.exec(value);
 const base=(slack??telegram)?.[1]??value,place=parseReportRoute(base);
 if(!place||place.kind==='dm'||place.kind==='telegram'&&!place.chatId.startsWith('-')||place.kind==='slack'&&!place.channelId.startsWith('C')&&!place.channelId.startsWith('G'))return null;
 return {base,place,threadId:(slack??telegram)?.[2]};
}
/** An exact, explicitly selected content destination. Not a read or approval grant. */
export const ForwardDestination=z.string().trim().max(100).refine(value=>!!(sessionDestinationId(value)||parseForwardConnector(value)),'Select an allowed console session, channel or thread.');
export function sessionDestinationId(value:string):string|null{
 if(!value.startsWith('session:'))return null;
 const id=z.uuid().safeParse(value.slice(8));return id.success?id.data:null;
}
export const DestinationMetadata=z.object({destination:ForwardDestination,label:z.string().max(200)}).strict();
export type DestinationMetadata=z.infer<typeof DestinationMetadata>;
