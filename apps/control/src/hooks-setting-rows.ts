import {defaultHookSettings,HookSettings,type HooksGateway} from './hooks-gateway.ts';
import {rowBool,rowInt,rowInvalid,rowJson,rowList,type SettingRow} from './settings-rows-common.ts';

/*
 * Catalogue rows `hooks.*` (web 설정 "웹훅", the TUI/CLI and chat edit the same service). Turning hooks on, letting a request pick its
 * session and adding delivery targets widen who can start agent runs or where results go: owner-only and confirm:true. The token is a
 * secret and never a row (secretNotes: `hooks.token`). Mappings are one JSON list (`hooks.mappings`).
 */
export type HooksSource=Pick<HooksGateway,'settings'|'updateSettings'|'status'|'replaceMappings'>;
export function hooksSettingRows(source:HooksSource):SettingRow[]{
 const field=(key:keyof ReturnType<HooksGateway['settings']>,input:{description:string;values:string;parse:(value:unknown)=>unknown;risk?:SettingRow['risk']}):SettingRow=>({
  key:'hooks.'+String(key),group:'웹훅',description:input.description,values:input.values,who:'owner',
  ...key==='deliveryTargets'||key==='allowedSessionKeyPrefixes'?{}:{defaultValue:()=>defaultHookSettings[key]},
  read:async()=>source.settings()[key],parse:input.parse,...input.risk?{risk:input.risk}:{},
  write:async value=>{await source.updateSettings({[key]:value,confirm:true});},
 });
 return [
  field('enabled',{description:'OpenClaw 호환 웹훅(POST /hooks/wake, /hooks/agent, /hooks/<이름>) 수신. 꺼져 있으면 404입니다. 토큰은 웹 설정 → 웹훅에서 만듭니다.',values:'true | false',parse:rowBool,
   risk:(value,_actor,current)=>value===true&&current!==true?'웹훅 수신을 켜면 토큰을 가진 외부 시스템이 에이전트를 실행할 수 있습니다(실행은 자동화 권한: 설정 변경·관리자 도구 불가). 접속 범위는 API 토큰의 외부 허용 스위치를 따릅니다.':null}),
  field('allowRequestSessionKey',{description:'요청이 sessionKey로 기존 대화를 이어 가게 허용(기본 꺼짐).',values:'true | false',parse:rowBool,
   risk:(value,_actor,current)=>value===true&&current!==true?'웹훅 요청이 sessionKey로 같은 대화를 이어 갈 수 있게 됩니다(이전 대화 내용이 새 외부 입력과 섞입니다).':null}),
  field('allowedSessionKeyPrefixes',{description:'허용하는 sessionKey 접두사 목록(비어 있으면 제한 없음).',values:'문자열 배열 또는 쉼표 목록',parse:input=>rowList(input,'접두사 목록',20)}),
  field('deliveryTargets',{description:'웹훅 결과를 보낼 수 있는 대상(그 외에는 소유자에게만). 형식 discord:<채널 id>, telegram:<chat id>, slack:<채널 id>.',values:'문자열 배열 또는 쉼표 목록',parse:input=>HookSettings.shape.deliveryTargets.parse(rowList(input,'전달 대상',50)),
   risk:(value,_actor,current)=>Array.isArray(value)&&Array.isArray(current)&&value.some(item=>!current.includes(item))?'웹훅 결과(에이전트 답변)를 보낼 수 있는 채널을 늘립니다.':null}),
  field('toolAccess',{description:'웹훅이 시작한 에이전트 실행의 권한. chat = 도구 없이 대화만(기본, 프롬프트 인젝션이 도구를 못 부름), system = 자동화 권한(파일·명령·네트워크 도구 가능, 설정 변경·관리자 도구는 항상 불가).',values:'chat | system',parse:input=>{if(input==='chat'||input==='system')return input;throw rowInvalid('chat 또는 system이어야 합니다.');},
   risk:(value,_actor,current)=>value==='system'&&current!=='system'?'웹훅 실행에 파일 쓰기·명령 실행·네트워크 도구를 허용합니다. 외부 입력이 프롬프트 인젝션을 시도하면 이 도구들이 쓰일 수 있습니다.':null}),
  field('perMinute',{description:'분당 받아들이는 웹훅 요청 수(넘으면 429).',values:'1 ~ 600 (정수)',parse:input=>rowInt(input,1,600)}),
  {key:'hooks.mappings',group:'웹훅',description:'매핑 목록(JSON 배열): {id,path,action:agent|wake,messageTemplate|textTemplate,source?,filter?,instruction?,deliver?,channel?,to?,sessionKey?,sessionMode?,forEach?}. 통째로 바뀝니다.',values:'JSON 배열',who:'owner',
   read:async()=>source.status().mappings,parse:input=>rowJson(input),
   risk:(value,_actor,current)=>Array.isArray(value)&&Array.isArray(current)&&value.length>current.length?'웹훅으로 에이전트를 실행하는 경로(매핑)를 늘립니다.':null,
   write:async value=>{await source.replaceMappings(value);}},
 ];
}
