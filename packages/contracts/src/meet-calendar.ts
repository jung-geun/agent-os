import {z} from 'zod';

/** Never navigate to a Calendar URL until it has passed this check in the client too. */
export function meetLink(value:unknown):string|null{
 if(typeof value!=='string'||!/^https:\/\/meet\.google\.com\//i.test(value)||/[\s\\\u0000-\u001f\u007f]/u.test(value))return null;
 try{
  const rawPath=value.slice('https://meet.google.com'.length).split(/[?#]/,1)[0];
  const url=new URL(value);
  if(rawPath!==url.pathname)return null;
  if(url.origin!=='https://meet.google.com'||url.username||url.password||!/^\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[a-z0-9_-]{1,128})\/?$/i.test(url.pathname))return null;
  // A meeting path is sufficient. Do not keep arbitrary redirects, auth hints, or tracking parameters.
  return url.origin+url.pathname.replace(/\/$/,'');
 }catch{return null;}
}
export interface MeetEvent {id:string;title:string;start:string;end:string;link:string}
export type MeetIssue='no_gog'|'signed_out'|'choose_account'|'no_calendar'|'read_only'|'unavailable';
export interface MeetConnection {account:string|null;issue:MeetIssue|null;command?:string;meetScope:boolean;accounts?:string[]}
export interface MeetCalendarView {connection:MeetConnection;items:MeetEvent[];more:boolean}
const instant=z.string().datetime({offset:true});
export const MeetDraft=z.object({title:z.string().trim().min(1).max(200),start:instant,end:instant}).strict().refine(v=>Date.parse(v.end)>Date.parse(v.start),{message:'끝 시간은 시작 시간보다 늦어야 합니다.'});
export type MeetDraft=z.infer<typeof MeetDraft>;
export type MeetCreateStatus={state:'waiting';approvalId?:string}|{state:'created';event:MeetEvent|null}|{state:'failed';message:string};
