import {z} from 'zod';

/** Days between scheduled inspections; zero pauses the schedule, not manual inspection. */
export const HousekeepingSettings=z.object({interval:z.number().int().min(0).max(365),days:z.number().int().min(1).max(3650),failures:z.number().int().min(1).max(200),autoDisable:z.boolean(),protected:z.array(z.string().min(1).max(512)).max(1000)}).strict();
export type HousekeepingSettings=z.infer<typeof HousekeepingSettings>;
export const housekeepingDefaults:HousekeepingSettings={interval:7,days:30,failures:5,autoDisable:false,protected:[]};
export const reasons={stale:'미사용',failing:'연속 실패',dangling:'대상 없음',outdated:'갱신 필요',duplicate:'중복'} as const;
export const actions={disable:'끄기',delete:'삭제',keep:'유지',update:'갱신'} as const;
export type Reason=keyof typeof reasons;
export type Action=keyof typeof actions;
export type Kind='cron'|'hook'|'skill'|'mcp'|'tool'|'host';
export interface HousekeepingProposal {key:string;name:string;kind:Kind;reason:Reason;detail:string;lastUsed:string|null;actions:Action[];recommended:Action;revision:string}
export interface HousekeepingView {settings:HousekeepingSettings;last:number|null;next:number|null;items:HousekeepingProposal[];archive:{id:string;name:string;action:'disable'|'delete';expires:number;pending?:boolean}[];inventory:{key:string;name:string}[]}

export interface HousekeepingNotice {id:string;at:string;title:string;body:string}
