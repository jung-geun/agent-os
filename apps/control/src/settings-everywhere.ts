import {activitySourceSettingRows,type ActivitySource} from './activity-setting-rows.ts';
import {cliAgentSettingRows,type CliAgentsSource} from './cli-agent-setting-rows.ts';
import {envSettingRows,type EnvInfo} from './env-setting-rows.ts';
import {hostPolicySettingRows,type HostPolicySource} from './host-policy-setting-rows.ts';
import {hooksSettingRows,type HooksSource} from './hooks-setting-rows.ts';
import {limitsSettingRows,type LimitsSource} from './limits-setting-rows.ts';
import type {SettingRow} from './settings-rows-common.ts';
import {toolsSettingRows,type ToolsSource} from './tools-setting-rows.ts';

/*
 * W11 "설정 빈칸 채우기" (docs/settings-everywhere.md §5): the settings that only the web had, as catalogue rows. Every source is optional
 * and is the same service object the web route calls; a missing source simply has no rows. agentos-settings.ts adds the one line
 * `...everywhereSettingRows(this.deps.everywhere)`; the wiring (main.ts) passes the sources as `AgentOSSettingsDeps.everywhere`.
 *
 * Still web-only on purpose (secrets never become rows; see secretNotes): bot tokens, model credentials, web-search keys, the owner
 * password and login security (OTP·passkey·sessions: a chat path must never reach them).
 */
export interface EverywhereDeps{
 limits?:LimitsSource|undefined;tools?:ToolsSource|undefined;hostPolicy?:HostPolicySource|undefined;activity?:ActivitySource|undefined;
 cliAgents?:CliAgentsSource|undefined;env?:(()=>EnvInfo)|undefined;hooks?:HooksSource|undefined;
}
export function everywhereSettingRows(deps:EverywhereDeps|undefined):SettingRow[]{
 if(!deps)return [];
 return [
  ...deps.limits?limitsSettingRows(deps.limits):[],
  ...deps.tools?toolsSettingRows(deps.tools):[],
  ...deps.hostPolicy?hostPolicySettingRows(deps.hostPolicy):[],
  ...deps.activity?activitySourceSettingRows(deps.activity):[],
  ...deps.cliAgents?cliAgentSettingRows(deps.cliAgents):[],
  ...deps.env?envSettingRows(deps.env):[],
  ...deps.hooks?hooksSettingRows(deps.hooks):[],
 ];
}

export {secretNote,secretNotes} from './settings-secret-notes.ts';
