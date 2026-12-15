import type {ModelStreamRequest} from '@agent-os/contracts';
import {toolResults,userTexts,type Turn} from './native-model.ts';

/** A scripted model for agentos_settings tests (agentos-settings.test.ts, discord-settings-e2e.test.ts). */
type Messages={role:string;content:unknown}[];
const messagesOf=(request:ModelStreamRequest)=>(request.context as {messages:Messages}).messages;
/** The text of the newest tool result, when the request ends with one (the agent just called a tool). */
export const lastResult=(request:ModelStreamRequest)=>{const last=messagesOf(request).at(-1);return last?.role==='toolResult'?toolResults(request).at(-1)!.text:null;};
/** "SET <key> <json> [confirm]", "GET <key>", "LIST", "HISTORY" in the newest instruction become one agentos_settings call; its result is the answer. */
export function settingsCall(text:string):Turn|null{
 const set=/SET (\S+) (.+?)( confirm)?$/.exec(text);
 if(set){let value:unknown;try{value=JSON.parse(set[2]!);}catch{value=set[2];}return {tools:[{name:'agentos_settings',args:{action:'set',key:set[1]!,value,reason:'테스트 요청: '+text.slice(0,80),...set[3]?{confirm:true}:{}}}]};}
 const get=/GET (\S+)/.exec(text);
 if(get)return {tools:[{name:'agentos_settings',args:{action:'get',key:get[1]!}}]};
 if(/\bLIST\b/.test(text))return {tools:[{name:'agentos_settings',args:{action:'list'}}]};
 if(/\bHISTORY\b/.test(text))return {tools:[{name:'agentos_settings',args:{action:'history'}}]};
 return null;
}
export const settingsScript=(request:ModelStreamRequest):Turn=>{
 const result=lastResult(request);
 if(result!==null)return {text:'결과: '+result};
 return settingsCall(userTexts(request).at(-1)??'')??{text:'할 일이 없습니다'};
};

