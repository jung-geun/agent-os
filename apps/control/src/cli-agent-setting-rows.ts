import {CliAgentId,CliAgentSettings,cliAgentDefinitions} from '@agent-os/contracts/cli-agents';
import {rowInvalid,rowJson,type SettingRow} from './settings-rows-common.ts';

/*
 * CLI 에이전트(Antigravity·Muse Code) 설정 (cli-agents.ts CliAgentService.updateSettings, 웹 `PUT /api/native-agent/cli-agents/:id`) as one
 * row per engine: `cliAgents.<id>.settings`. The value is a patch merged onto the current settings. The binary path and the run
 * arguments decide which program the agent starts outside the sandbox, so changing them needs confirm:true and is the owner's alone.
 */
export interface CliAgentsSource{settings(id:CliAgentId):Promise<CliAgentSettings>;updateSettings(id:CliAgentId,input:unknown):Promise<unknown>}
const codeFields=['binaryPath','runArgs','modelArgs','statusArgs'] as const;
export function cliAgentSettingRows(source:CliAgentsSource):SettingRow[]{
 return CliAgentId.options.map(id=>({
  key:'cliAgents.'+id+'.settings',group:'CLI 에이전트',
  description:cliAgentDefinitions[id].label+'(CLI 에이전트) 설정: binaryPath(절대 경로·null=기본), runArgs({prompt} 포함·null=기본), modelArgs, statusArgs, model, timeoutMs, autoUpdate, maxOutputBytes. 바꿀 항목만 담은 객체를 주면 지금 값에 합칩니다.',
  values:'바꿀 항목만 담은 객체 예 {"model":"…","timeoutMs":600000,"autoUpdate":true}',who:'owner' as const,
  read:()=>source.settings(id),
  parse:async(input:unknown)=>{
   const raw=rowJson(input);
   if(!raw||typeof raw!=='object'||Array.isArray(raw))throw rowInvalid('바꿀 항목을 담은 객체여야 합니다.');
   const parsed=CliAgentSettings.safeParse({...await source.settings(id),...raw});
   if(!parsed.success)throw rowInvalid('CLI 에이전트 설정 값이 올바르지 않습니다: '+parsed.error.issues.slice(0,3).map(issue=>(issue.path.join('.')||'값')+': '+issue.message).join('; '));
   return parsed.data;
  },
  risk:(value:unknown,_actor:unknown,current:unknown)=>{
   const next=value as Record<string,unknown>,old=current as Record<string,unknown>;
   const changed=codeFields.filter(field=>JSON.stringify(next[field])!==JSON.stringify(old[field]));
   return changed.length?cliAgentDefinitions[id].label+'에서 실행할 프로그램·인자가 바뀝니다('+changed.join(', ')+'). 에이전트가 샌드박스 밖에서 시작하는 명령이 달라집니다.':null;
  },
  write:async(value:unknown)=>{await source.updateSettings(id,value);},
 }));
}
