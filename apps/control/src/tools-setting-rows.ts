import {defaultDisabledTools} from './agent-tools.ts';
import {rowList,type SettingRow} from './settings-rows-common.ts';

/*
 * 기본 도구 켜고 끄기 (agent-tools.ts AgentToolSettings, 웹 `PUT /api/tools/disabled`) as the row `tools.disabled`: the list of switched-off
 * tools. Switching a tool back on gives the agent (and whatever injects it) a capability again: confirm:true. Switching more off is free.
 * Protected tools and MCP tools are refused by the service itself (its own error text is shown).
 */
export interface ToolsSource{disabled():ReadonlySet<string>;update(names:string[]):Promise<unknown>}
export function toolsSettingRows(source:ToolsSource):SettingRow[]{
 return [{
  key:'tools.disabled',group:'도구',
  description:'끄여 있는 기본 도구 이름 목록(새 작업부터 적용). 비어 있으면 전부 켜짐. 실행이 의존하는 도구와 MCP 도구는 끌 수 없습니다(MCP는 서버별 정책). 도구 이름은 웹 설정 → 도구에서 봅니다.',
  values:'도구 이름 배열 ["browser","web_search"] 또는 쉼표로 구분한 이름, none = 전부 켜기',who:'manager' as const,
  defaultValue:defaultDisabledTools,
  read:async()=>[...source.disabled()].sort(),
  parse:(input:unknown)=>rowList(input,'끌 도구 목록',100).sort(),
  risk:(value:unknown,_actor:unknown,current:unknown)=>{
   const turnedOn=(Array.isArray(current)?current as string[]:[]).filter(name=>!(value as string[]).includes(name));
   return turnedOn.length?'꺼 두었던 도구를 다시 켭니다: '+turnedOn.join(', ')+'. 에이전트(와 읽은 내용에 숨은 지시)가 이 도구를 다시 쓸 수 있게 됩니다.':null;
  },
  write:async(value:unknown)=>{await source.update(value as string[]);},
 }];
}
