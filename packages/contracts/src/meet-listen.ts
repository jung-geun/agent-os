import {z} from 'zod';
import {meetLink} from './meet-calendar.ts';

export const MeetSource=z.enum(['mic','tab']);
export type MeetSource=z.infer<typeof MeetSource>;
export const meetSourceLabel={mic:'나',tab:'회의'} as const;
export const meetConsentText='AgentOS로 이 회의의 음성을 글로 옮깁니다. 전사를 원하지 않으면 알려 주세요.';
export const MeetListenStart=z.object({consent:z.literal(true),title:z.string().trim().min(1).max(200),link:z.string().max(300).refine(value=>meetLink(value)===value)}).strict();
export const MeetListenChunk=z.object({source:MeetSource,rate:z.number().int().min(8000).max(96000),pcm:z.string().min(4).max(1_100_000).regex(/^[A-Za-z0-9+/]+={0,2}$/)}).strict();
export interface MeetLine {id:string;source:MeetSource;text:string;at:number}
export interface MeetListenView {id:string;title:string;startedAt:number;stoppedAt:number|null;lines:MeetLine[]}
/** A saved transcript: complete, still being listened to, or cut off because Control ended without closing the meeting. */
export type MeetHistoryState='complete'|'listening'|'interrupted';
export const meetHistoryStateLabel:Record<MeetHistoryState,string>={complete:'',listening:'듣는 중 · 저장된 부분까지',interrupted:'중단됨 · 저장된 부분까지'};
export const MeetPushToTalk=z.object({data:z.string().min(4).max(500_000).regex(/^[A-Za-z0-9+/]+={0,2}$/)}).strict();
