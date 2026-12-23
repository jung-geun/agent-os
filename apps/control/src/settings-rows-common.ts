import {AppError} from '@agent-os/contracts';
import type {SettingsActor} from './agentos-settings.ts';

/*
 * Shared pieces of the `*-setting-rows.ts` files (docs/settings-everywhere.md §5, W11): the row shape the agentos_settings catalogue
 * takes (structurally the same as the `Setting` interface of agentos-settings.ts) and the value parsers. A row never carries a secret.
 */
export interface SettingRow {
 key:string;group:string;description:string;values:string;who:'manager'|'owner';
 defaultValue?:()=>unknown;
 read():Promise<unknown>;
 parse(input:unknown):Promise<unknown>|unknown;
 permit?(value:unknown,actor:SettingsActor):string|null;
 risk?(value:unknown,actor:SettingsActor,current:unknown):string|null;
 write(value:unknown):Promise<void>;
}
export const rowInvalid=(message:string)=>new AppError('invalid_input',message,422);
export function rowBool(input:unknown):boolean{
 if(typeof input==='boolean')return input;
 const text=typeof input==='string'?input.trim().toLowerCase():'';
 if(['true','on','yes','켜기','켬','1'].includes(text))return true;
 if(['false','off','no','끄기','끔','0'].includes(text))return false;
 throw rowInvalid('true 또는 false여야 합니다.');
}
export function rowInt(input:unknown,min:number,max:number):number{
 const value=typeof input==='string'&&input.trim()!==''?Number(input):input;
 if(typeof value!=='number'||!Number.isInteger(value)||value<min||value>max)throw rowInvalid(min+'~'+max+' 사이의 정수여야 합니다.');
 return value;
}
export const rowJson=(input:unknown):unknown=>{if(typeof input==='string'&&/^\s*[[{]/.test(input)){try{return JSON.parse(input) as unknown;}catch{throw rowInvalid('JSON 값을 읽지 못했습니다.');}}return input;};
/** A list given as a JSON array or as comma/newline separated text. */
export function rowList(input:unknown,what:string,max:number):string[]{
 const raw=rowJson(input);
 if(raw===null||raw==='none'||raw==='없음')return [];
 const items=typeof raw==='string'?raw.split(/[\n,]+/).map(item=>item.trim()).filter(Boolean):raw;
 if(!Array.isArray(items)||items.length>max||items.some(item=>typeof item!=='string'))throw rowInvalid(what+'은(는) 문자열 배열이어야 합니다 (최대 '+max+'개).');
 return [...new Set((items as string[]).map(item=>item.trim()).filter(Boolean))];
}
