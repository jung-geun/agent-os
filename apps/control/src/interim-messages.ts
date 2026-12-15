import {z} from 'zod';
import {AppError} from '@agent-os/contracts';

/**
 * Interim messages: what the agent says before it calls tools (the "네, 연결을 해제할게요." before a tool runs) is journaled as
 * `message.interim` and shown as a bubble of its own in the web console and as its own message in Discord, Telegram and Slack.
 * `agent.interimMessages` switches each of the two on or off (both on by default).
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export const interimSettingsFile='native-interim-messages.json';
const Settings=z.object({web:z.boolean().default(true),channels:z.boolean().default(true)});
export type InterimSettings=z.infer<typeof Settings>;
/** Both on; an unreadable file means the defaults. */
export async function readInterimSettings(store:Store|undefined):Promise<InterimSettings>{
 try{const text=await store?.get(interimSettingsFile);return text===undefined?{web:true,channels:true}:Settings.catch({web:true,channels:true}).parse(JSON.parse(text));}catch{return {web:true,channels:true};}
}
function parse(input:unknown):Partial<InterimSettings>{
 if(input===true||input==='true')return {web:true,channels:true};
 if(input===false||input==='false')return {web:false,channels:false};
 const value=typeof input==='string'?(()=>{try{return JSON.parse(input) as unknown;}catch{return null;}})():input;
 const parsed=z.strictObject({web:z.boolean().optional(),channels:z.boolean().optional()}).safeParse(value);
 if(!parsed.success||parsed.data.web===undefined&&parsed.data.channels===undefined)throw new AppError('invalid_input','true | false 또는 {"web":true|false,"channels":true|false} 여야 합니다.',422);
 return parsed.data;
}
/** Row for agentos-settings.ts: `...interimSettingRows(this.deps.store)`. */
export function interimSettingRows(store:Store){
 return [
  {key:'agent.interimMessages',group:'에이전트',description:'에이전트가 도구를 쓰기 전에 한 말(중간 응답)을 따로 남깁니다. web: 웹 콘솔 대화에 별도 말풍선으로 표시. channels: Discord·Telegram·Slack에 별도 메시지(2초 안에 이어지면 묶음)로 전송 — 끄면 메신저에는 최종 답과 내가 보낸 메시지에 대한 답만 갑니다. 기본 둘 다 켜짐. 웹 설정은 이후 실행부터 적용됩니다.',values:'{"web":true|false,"channels":true|false} 또는 true | false (둘 다)',who:'manager' as const,
   read:async()=>readInterimSettings(store),parse,write:async(value:unknown)=>{await store.set(interimSettingsFile,JSON.stringify({...await readInterimSettings(store),...value as Partial<InterimSettings>}));}},
 ];
}
