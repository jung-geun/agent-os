import {activityKindLabels,activityKinds,activityLimits,defaultActivitySettings,type ActivityKind,type ActivitySettings} from '@agent-os/contracts/personal-activity';
import {rowBool,rowInt,rowList,type SettingRow} from './settings-rows-common.ts';

/*
 * 활동 수집 설정 (activity.ts ActivityService.updateSettings, 웹 `PUT /api/activity/settings`) as rows. `activity.agentAccess` and
 * `activity.vaultJournal` already exist (activity.ts activitySettingRows); these are the rest. All are the console owner's alone: they
 * decide what is recorded about the owner. Switching collection on, or taking an exclusion away, widens what is recorded: confirm:true.
 * The source is the running ActivityService (it keeps the settings cached; a file write would not reach its collector).
 */
export interface ActivitySource{settings():Promise<ActivitySettings>;updateSettings(patch:unknown):Promise<unknown>}
type Exclusion='apps'|'domains'|'titles';
const exclusionLabels:Record<Exclusion,string>={apps:'앱 이름·번들 ID(* ? 와일드카드)',domains:'도메인(*bank* 처럼 와일드카드 가능)',titles:'창 제목(와일드카드 가능, 아니면 포함 검사)'};
export function activitySourceSettingRows(source:ActivitySource):SettingRow[]{
 const group='활동';
 const rows:SettingRow[]=[
  {key:'activity.enabled',group,description:'활동 수집 전체 스위치(기본 꺼짐). 꺼져 있으면 아래 항목이 켜져 있어도 아무것도 읽거나 저장하지 않습니다. 기록은 이 Mac에만 남습니다.',values:'true | false',who:'owner',
   defaultValue:()=>defaultActivitySettings.enabled,read:async()=>(await source.settings()).enabled,parse:rowBool,
   risk:value=>value===true?'이 Mac에서 앞에 있는 앱 등 소유자의 활동 기록 수집이 시작됩니다(항목별 스위치가 켜진 것만).':null,
   write:async value=>{await source.updateSettings({enabled:value});}},
  ...activityKinds.map((kind:ActivityKind):SettingRow=>({key:'activity.collect.'+kind,group,description:'활동 수집 항목 "'+activityKindLabels[kind]+'" 켜기/끄기(기본 꺼짐). 전체 스위치(activity.enabled)도 켜져 있어야 수집합니다.',values:'true | false',who:'owner',
   defaultValue:()=>defaultActivitySettings.collect[kind],read:async()=>(await source.settings()).collect[kind],parse:rowBool,
   risk:value=>value===true?'"'+activityKindLabels[kind]+'" 수집을 켭니다. '+(kind==='windowTitles'?'창 제목에는 개인 정보가 들어 있을 수 있습니다.':kind==='browserDomains'?'방문한 사이트의 도메인이 기록됩니다.':'기록이 쌓입니다.'):null,
   write:async value=>{await source.updateSettings({collect:{[kind]:value}});}})),
  {key:'activity.intervalSec',group,description:'앞 창을 확인하는 간격(초).',values:activityLimits.minIntervalSec+' ~ '+activityLimits.maxIntervalSec,who:'owner',defaultValue:()=>defaultActivitySettings.intervalSec,read:async()=>(await source.settings()).intervalSec,parse:input=>rowInt(input,activityLimits.minIntervalSec,activityLimits.maxIntervalSec),write:async value=>{await source.updateSettings({intervalSec:value});}},
  {key:'activity.idleThresholdSec',group,description:'입력이 없으면 유휴로 보는 시간(초).',values:activityLimits.minIdleSec+' ~ '+activityLimits.maxIdleSec,who:'owner',defaultValue:()=>defaultActivitySettings.idleThresholdSec,read:async()=>(await source.settings()).idleThresholdSec,parse:input=>rowInt(input,activityLimits.minIdleSec,activityLimits.maxIdleSec),write:async value=>{await source.updateSettings({idleThresholdSec:value});}},
  {key:'activity.focusMinMinutes',group,description:'집중 시간으로 세는 최소 연속 시간(분).',values:activityLimits.minFocusMinutes+' ~ '+activityLimits.maxFocusMinutes,who:'owner',defaultValue:()=>defaultActivitySettings.focusMinMinutes,read:async()=>(await source.settings()).focusMinMinutes,parse:input=>rowInt(input,activityLimits.minFocusMinutes,activityLimits.maxFocusMinutes),write:async value=>{await source.updateSettings({focusMinMinutes:value});}},
  {key:'activity.retentionDays',group,description:'기록을 보관하는 기간(일). 줄이면 더 오래된 기록이 지워집니다.',values:activityLimits.minRetentionDays+' ~ '+activityLimits.maxRetentionDays,who:'owner',
   defaultValue:()=>defaultActivitySettings.retentionDays,read:async()=>(await source.settings()).retentionDays,parse:input=>rowInt(input,activityLimits.minRetentionDays,activityLimits.maxRetentionDays),
   risk:(value,_actor,current)=>typeof value==='number'&&typeof current==='number'&&value<current?'보관 기간을 '+current+' → '+value+'일로 줄이면 그보다 오래된 활동 기록이 지워집니다.':null,
   write:async value=>{await source.updateSettings({retentionDays:value});}},
  {key:'activity.excludePrivateBrowsing',group,description:'사생활 보호(시크릿) 창의 제목·도메인을 기록하지 않습니다(기본 켜짐).',values:'true | false',who:'owner',
   defaultValue:()=>defaultActivitySettings.excludePrivateBrowsing,read:async()=>(await source.settings()).excludePrivateBrowsing,parse:rowBool,
   risk:value=>value===false?'사생활 보호 창의 제목·도메인도 기록됩니다.':null,
   write:async value=>{await source.updateSettings({excludePrivateBrowsing:value});}},
 ];
 for(const field of ['apps','domains','titles'] as Exclusion[])rows.push({key:'activity.exclude.'+field,group,description:'수집에서 제외하는 '+exclusionLabels[field]+'. 기본 목록에는 비밀번호 관리자·은행·시크릿 창이 들어 있습니다. 목록 전체를 바꿉니다.',
  values:'문자열 배열(최대 '+activityLimits.maxPatterns+'개, 각 '+activityLimits.maxPatternLength+'자) 또는 쉼표로 구분한 텍스트, none = 비우기',who:'owner',
  defaultValue:()=>defaultActivitySettings.exclude[field],read:async()=>(await source.settings()).exclude[field],
  parse:input=>rowList(input,'제외 목록',activityLimits.maxPatterns),
  risk:(value,_actor,current)=>{const removed=(Array.isArray(current)?current as string[]:[]).filter(item=>!(value as string[]).includes(item));return removed.length?'제외 항목을 빼면 그 앱·도메인·창 제목도 기록됩니다: '+removed.slice(0,8).join(', ')+(removed.length>8?' 외 '+(removed.length-8)+'개':''):null;},
  write:async value=>{await source.updateSettings({exclude:{[field]:value}});}});
 return rows;
}
