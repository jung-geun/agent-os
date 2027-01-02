import {NativeGoogleChatUpdate} from '@agent-os/contracts/native-chat-channels';
import {AutoModeSettings} from '@agent-os/contracts/auto-mode';
import {ToolRules} from './tool-permission-store.ts';
import type {AutoMode} from './auto-mode.ts';
import {SharedDesktopTheme} from '@agent-os/contracts/shared-desktop';
import type {SharedDesktopService} from './shared-desktop.ts';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {settingTier,type SettingTier} from './agentos-setting-tiers.ts';
import {chatPlatformNames,type NativeGoogleChatStatus} from '@agent-os/contracts/native-chat-channels';
import {defaultConfig} from './native-agent-config.ts';
import {defaultTurnSettings} from './native-agent.ts';
import {BrowserEngineSettings} from './browser-chrome.ts';
import {housekeepingDefaults} from '@agent-os/contracts/housekeeping';
import {z} from 'zod';
import {diskScanSetting,type DiskScanDiagnostics} from './disk-scan-setting.ts';
import {packageUpdateSettingRows} from './package-update.ts';
import {AppError} from '@agent-os/contracts';
import {nativeQueueLimits,NativeConfig,NativeDiscordChannel,NativeEffortSetting,type NativeDiscordStatus,type NativeStatus} from '@agent-os/contracts/native-agent';
import {compactAtRange} from '@agent-os/contracts/native-context';
import {maxFallbacks,type NativeFallbacks} from '@agent-os/contracts/native-failover';
import {AutomationOverlap,CronTrigger,ownerReviewedActions,type AutomationAction,type AutomationTrigger} from '@agent-os/contracts/automation';
import {ReleaseWatchSettings} from '@agent-os/contracts/upgrade';
import {NativeSlackChannel,NativeTelegramChat,SlackUserId,TelegramUserId,type NativeSlackStatus,type NativeTelegramStatus} from '@agent-os/contracts/native-chat-channels';
import {requesterLabel,type NativeRunContext} from './native-requester.ts';
import {webSearchSecrets,webSearchSettings} from './web-search-routes.ts';
import {voiceSettingRows} from './native-voice.ts';
import {remoteAccessSettingRows,type PublicOriginStore} from './remote-access-setting.ts';
import {balancerSettingRows,type BalancerSettingsHost} from './native-account-balancer.ts';
import {quotaControlSettingRows,type QuotaControlService} from './quota-control.ts';
import {metricsSettingRows} from './metrics-export.ts';
import {metricsHistorySettingRows} from './metrics-history.ts';
import {collectorHooks,prometheusSettingRows} from './prometheus-service.ts';
import {workshopSettingRows} from './skill-workshop.ts';
import {dreamSettingRows} from './agent-vault-dream.ts';
import {agentVaultUpdateSettingRows} from './agent-vault-updater.ts';
import {nextInputSettingRows} from './next-input.ts';
import {activitySettingRows} from './activity.ts';
import {toolOutputSettingRows} from './native-tool-output.ts';
import {worktreePoolSettingRows} from './native-worktree-tool.ts';
import {compactionPolicySettingRows} from './native-compaction-policy.ts';
import {shareSettingRows} from './native-share.ts';
import {askWaitSettingRows} from './native-ask.ts';
import {agentLimitSettingRows} from './native-limits.ts';
import {chatAnswerSettingRows} from './native-chat-answer.ts';
import {resetPassSettingRows} from './reset-passes.ts';
import {backgroundModelSettingRows,readBackgroundModelMode} from './background-model.ts';
import {instructionSettingRows} from './native-instructions.ts';
import {queueModeSettingRows} from './native-queue-mode.ts';
import {readSubagentModels,SubagentModels,subagentModelSettingRows,tierPins} from './native-subagent-models.ts';
import {modelEscalationSettingRows,readModelEscalation,startEffortSettingRows} from './native-model-escalation.ts';
import {modelTierSettingRows,readAutoSlots} from './model-allowlist.ts';
import {modelTierView,type ModelTierView} from './model-tier-view.ts';
import type {RouterConnection} from './native-model-router.ts';
import {eagerToolsSettingRows} from './native-prompt.ts';
import {openClawToolSettingRows} from './native-tools-openclaw/policy.ts';
import {messageSettingRows} from './native-tools-openclaw/run-tools.ts';
import {permissionModeSettingRows} from './native-permission-mode.ts';
import {modelRolesSettingRows} from './native-model-roles.ts';
import {goalSettingRows} from './native-goals.ts';
import {terminalSettingRows} from './agent-terminals-tool.ts';
import {overlaySettingRows} from './screen-overlay.ts';
import {chatHistorySettingRows} from './chat-retry.ts';
import {interimSettingRows} from './interim-messages.ts';
import {llmRedactionSettingRows} from './llm-redaction.ts';
import {channelMirrorSettingRows} from './native-channel-mirror.ts';
import {forumSettingRows} from './discord-forum.ts';
import {childThreadSettingRows} from './discord-child-threads.ts';
import {bindExecSandboxStore,execSandboxSettingRows} from './native-exec-sandbox.ts';
import {bindComputerSpeedStore,computerSpeedSettingRows} from './computer-batch.ts';
import {remoteVmSettingRows,type RemoteVmSettingsSource} from './remote-vm-settings.ts';
import {SafetyRuntime,safety,safetySettingRows} from './safety-runtime.ts';
import {everywhereSettingRows,type EverywhereDeps} from './settings-everywhere.ts';
import {projectSettingRows} from './project-setting-rows.ts';
import {rowBool as bool,rowInt as int,rowJson as json} from './settings-rows-common.ts';

/*
 * AgentOS settings the native agent can read and, for a manager, change (the agentos_settings tool, agentos-settings-tool.ts).
 *
 * Every change goes through the same service method and zod schema the owner's web route uses (NativeAgentService.updateConfig,
 * setTurnLimit, DiscordChannelService.update, AutomationService.update, ReleaseWatcher.setAuto, RealChromeBrowser.updateSettings):
 * nothing here writes a file itself. Each change is audited (who, what, old → new, why) and listed in the tool result.
 *
 * Authority (see native-requester.ts): only a main run whose starting requester is a manager, with no non-manager message steered
 * into it since, may use the tool. The owner or a current chat manager may request a change. The run cannot approve its own
 * request: approval-tier changes need a server-owned card, and changes to authority need an authenticated owner response.
 *
 * Never part of the catalogue: the Discord bot token, model provider credentials, the owner's password and AgentOS private
 * directories. Secrets only ever show as "설정됨" / "없음".
 */

/** Who changes a setting: the owner in the web console, or a Discord (Telegram, Slack) manager. */
export type SettingsActor={kind:'owner'}|{kind:'discord'|'telegram'|'slack'|'googlechat';userId:string};
/** Telegram and Slack (telegram-channel.ts, slack-channel.ts) as settings see them: like Discord, with their own status. */
export type ChatChannelSettingsDep<S>={status():S;update(input:unknown):Promise<S>;isManager(userId:string):boolean;check(input:unknown):string|null;idle(timeoutMs?:number):Promise<void>};
export const managerOnly='이 설정 변경은 관리자만 요청할 수 있습니다.';
const discordFeatureDefault=true;
const auditFile='agentos-settings-audit.json',auditLimit=200,lastFailureFile='agentos-settings-last-failure.json';
const LastFailure=z.object({at:z.string(),key:z.string(),error:z.string(),requester:z.string(),sessionId:z.string().nullable()});
type LastFailure=z.infer<typeof LastFailure>;

export interface AgentOSSettingsDeps {
 sharedDesktop?:Pick<SharedDesktopService,'load'|'applyOperations'>;
 diskScanDiagnostics?:DiskScanDiagnostics;
 housekeeping?:Pick<import('./housekeeping.ts').Housekeeping,'settings'|'list'>;
 agent:{
  status():Promise<NativeStatus>;
  updateConfig(input:unknown):Promise<unknown>;
  turnLimit():{turns:number;unlimited:boolean;keepGoing:boolean};
  setTurnLimit(input:{turns?:number;unlimited?:boolean;keepGoing?:boolean}):Promise<unknown>;
  /** One conversation's queue (`agent.maxQueuedPerSession`); absent in older wiring and tests. */
  queueLimit?():number;
  setQueueLimit?(value:number):Promise<unknown>;
  getSession(id:string):Promise<{channel:string;externalRef?:string|null}>;
  options:{models:{connections():Promise<{items:{id:string;label?:string;status:string;models:{id:string;name?:string}[]}[]}>;models(connectionId:string):Promise<{items:{id:string}[]}>}};
  /** Account balancing over the subscriptions of a provider (native-account-balancer.ts): `models.balancer`, `models.accountWeights`. */
  balancer?:BalancerSettingsHost;
  autoMode?:Pick<AutoMode,'settings'|'save'>;
  toolRules?:ToolRules;
 };
 discord?:{status():NativeDiscordStatus;update(input:unknown):Promise<NativeDiscordStatus>;isManager(userId:string):boolean;check(input:unknown):string|null;idle(timeoutMs?:number):Promise<void>}|undefined;
 telegram?:ChatChannelSettingsDep<NativeTelegramStatus>|undefined;
 slack?:ChatChannelSettingsDep<NativeSlackStatus>|undefined;
 /** Google Chat (google-chat-channel.ts): read for roles and manager checks only; its settings change in the web console alone. */
 googlechat?:{status():NativeGoogleChatStatus;isManager(userId:string):boolean;update?(input:unknown):Promise<NativeGoogleChatStatus>}|undefined;
 automations?:{list():{items:readonly {id:string;name:string;enabled:boolean;action:AutomationAction;createdBy:string;overlap?:'skip'|'queue';trigger?:Pick<AutomationTrigger,'type'>|CronTrigger}[]};update(id:string,input:unknown,by:'owner'|'agent'):Promise<unknown>;
  /** Reuses the automations' notification path (automation-setup.ts): a Discord channel, else the allowed users' DMs. */
  notifyOwner?(text:string,target?:{channelId?:string}):Promise<void>}|undefined;
 releases?:{status():Promise<{auto:boolean}>;setAuto(auto:boolean):Promise<unknown>}|undefined;
 browser?:{engineStatus():Promise<{settings:{engine:string;headless:boolean;port:number|null}}>;updateSettings(patch:unknown):Promise<unknown>}|undefined;
 /** The console's public origin (config.json publicUrl, remote-access.ts): `remote.publicOrigin`. */
 remote?:PublicOriginStore|undefined;
 /** Cloud accounts' agent VM management (remote-vm-settings.ts): `remoteVm.<account id>.agentManage`. */
 remoteVms?:RemoteVmSettingsSource|undefined;
 /** OAuth sign-in on the external agent MCP endpoint (external-agent-access.ts): `mcp.taskOAuth`. */
 mcpOAuth?:Pick<import('./external-agent-access.ts').ExternalAgentAccess,'oauthEnabled'|'oauthForced'|'setOAuth'>|undefined;
 /** Sources of the settings that were web-only (settings-everywhere.ts, W11): limits, tools, host policy, activity, CLI agents, env. */
 everywhere?:EverywhereDeps|undefined;
 /** 먼저 쓰기 and 5시간 창 미리 열기 (quota-control.ts): `models.accountFirst`, `models.windowOpen`, `models.windowOpenHours`. */
 quotaControl?:QuotaControlService|undefined;
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 audit:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 onError?:((error:unknown)=>void)|undefined;
}

/** One entry of the audit (also journaled as an `agentos_settings.set` event). */
export const SettingsAuditEntry=z.object({
 id:z.string().uuid().optional(),at:z.string(),key:z.string(),actor:z.string(),requester:z.unknown().optional(),runId:z.string().nullable(),sessionId:z.string().nullable(),
 old:z.unknown(),new:z.unknown(),reason:z.string(),status:z.enum(['pending','refused','applied','scheduled','failed']),error:z.string().optional(),
}).loose();
export type SettingsAuditEntry=z.infer<typeof SettingsAuditEntry>;

interface Setting {
 key:string;group:string;description:string;
 /**
  * What 기본값으로 puts back (or a reader of the unset value). Left out: secrets, access lists and people, text the owner wrote, connection-specific or
  * install-dependent values, the on/off switches a set-up turns on (agent.enabled, <messenger>.enabled), and
  * limits whose default is looser than a stricter choice and that ask for no confirmation of their own (workspace restriction,
  * permission mode, exec sandbox, safety checks): putting a whole tab back never stops the agent or lifts a limit (docs/settings-app.md).
  */
 defaultValue?:()=>unknown;
 /** The allowed values, in words. */
 values:string;
 who:'manager'|'owner';
 /** Never writable by an agent run, even one started from the owner console. */
 ownerClientOnly?:boolean;
 /** A status row, not a setting that can be written. */
 readOnly?:boolean;
 read():Promise<unknown>;
 /** The input as the value to write; throws invalid_input with what is allowed. */
 parse(input:unknown):Promise<unknown>|unknown;
 /** A refusal particular to this actor and value (beyond who), or null. */
 permit?(value:unknown,actor:SettingsActor):string|null;
 /** Why the change could lock someone out or stop work (needs confirm:true), or null. */
 risk?(value:unknown,actor:SettingsActor,current:unknown):string|null;
 /** Whether the change must wait until the run that asks has finished (it would cut that run off). */
 defer?(value:unknown,current:unknown,context:{channel:string}):boolean;
 /** Checks the whole change without applying it (for a deferred one); a problem, or null. */
 check?(value:unknown):Promise<string|null>|string|null;
 write(value:unknown,expected?:unknown):Promise<void>;
 /** After a deferred change, what to wait for before applying it. */
 settle?():Promise<void>;
 /** Read-only facts a settings screen shows beside the value (what it resolves to now); only `entries({detail:true})` asks for them. */
 detail?():Promise<unknown>;
}

/**
 * Opt in only for pure readers whose unset value is a public, writable setting: each row is read once more from an empty store. A row
 * whose reader keeps what it read for the running process (a module cache, a bound store) names its default itself (`defaultValue`) or
 * passes `blank`, rows of an instance of its own: opening the settings page must never change what the agent works with.
 */
const emptySettings={get:async(_name:string):Promise<string|undefined>=>undefined,set:async(_name:string,_value:string):Promise<void>=>{throw new Error('Defaults are read-only');}};
const withDefaults=<S extends {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>},R extends Setting>(factory:(store:S)=>R[],store:S,exclude:readonly string[]=[],blank:()=>R[]=()=>factory(emptySettings as S)):R[]=>{
 const defaults=new Map(blank().map(row=>[row.key,row]));
 return factory(store).map(row=>row.readOnly||exclude.includes(row.key)?row:{...row,defaultValue:row.defaultValue??defaults.get(row.key)?.read});
};
const invalid=(message:string)=>new AppError('invalid_input',message,422);
const show=(value:unknown)=>{const text=value===undefined?'(없음)':JSON.stringify(value);return text.length>300?text.slice(0,299)+'…':text;};
function ids(input:unknown):string[]{
 const raw=json(input),list=typeof raw==='string'?raw.split(/[\s,]+/).filter(Boolean):raw;
 const parsed=z.array(z.string().regex(/^\d{5,25}$/)).max(20).safeParse(list);
 if(!parsed.success)throw invalid('Discord 사용자 ID(5~25자리 숫자)의 배열이어야 합니다 (최대 20개).');
 return [...new Set(parsed.data)];
}

/**
 * Telegram's or Slack's settings, like Discord's: saving reconnects that bot, which would cut off the answer of a run from a chat
 * channel (their sessions are stored as channel 'discord' too), so such a run's change waits until it has answered.
 */
function chatChannelSettings<S extends {enabled:boolean;allowedUserIds:string[];managerUserIds:string[]}>(platform:'telegram'|'slack',channel:ChatChannelSettingsDep<S>,placesField:'allowedChats'|'allowedChannels',places:{description:string;values:string;parse:(input:unknown)=>unknown}):Setting[]{
 const name=platform==='telegram'?'Telegram':'Slack',userId=platform==='telegram'?TelegramUserId:SlackUserId;
 const full=(change:Record<string,unknown>)=>{const now=channel.status() as S&Record<string,unknown>;return {enabled:now.enabled,allowedUserIds:now.allowedUserIds,managerUserIds:now.managerUserIds,[placesField]:now[placesField],...change};};
 const setting=(entry:Omit<Setting,'write'|'check'|'defer'|'settle'|'group'|'key'>&{field:string}):Setting=>({
  ...entry,key:platform+'.'+entry.field,group:name,
  check:value=>channel.check(full({[entry.field]:value})),
  defer:(_value,_current,context)=>context.channel==='discord',
  settle:()=>channel.idle(30_000),
  write:async value=>{await channel.update(full({[entry.field]:value}));},
 });
 const ids=(input:unknown)=>{
  const raw=json(input),list=typeof raw==='string'?raw.split(/[\s,]+/).filter(Boolean):raw;
  const parsed=z.array(userId).max(20).safeParse(list);
  if(!parsed.success)throw invalid(name+' 사용자 ID'+(platform==='telegram'?'(숫자)':'(U…/W…)')+'의 배열이어야 합니다 (최대 20개).');
  return [...new Set(parsed.data)];
 };
 const selfOut=(value:unknown,actor:SettingsActor,what:string)=>actor.kind===platform&&Array.isArray(value)&&!value.includes(actor.userId)?'요청한 관리자 본인('+actor.userId+')이 '+what+'에서 빠져, 더 이상 '+name+'으로 이 에이전트에게 설정 변경을 요청할 수 없게 됩니다.':null;
 return [
  setting({field:'enabled',description:name+' 봇 연결 켜기/끄기.',values:'true | false',who:'manager',read:async()=>channel.status().enabled,parse:bool,
   risk:value=>value===false?name+' 연결을 끄면 '+name+'에서는 아무도 이 에이전트와 대화할 수 없습니다. 다시 켜려면 웹 콘솔에서 켜야 합니다.':null}),
  setting({field:'allowedUserIds',description:'이 에이전트에게 말할 수 있는 '+name+' 사용자 ID. 관리자는 반드시 이 목록에 있어야 하며, 관리자를 목록에서 빼려면 먼저 소유자가 관리자 목록에서 빼야 합니다.',values:name+' 사용자 ID 배열 (최대 20개)',who:'manager',
   read:async()=>channel.status().allowedUserIds,parse:ids,risk:(value,actor)=>selfOut(value,actor,'허용 목록')}),
  setting({field:'managerUserIds',description:'허용된 사용자 중 설정 변경을 요청할 수 있는 관리자. 웹 콘솔 소유자만 직접 바꿀 수 있습니다.',values:'허용된 사용자 ID의 배열',who:'owner',ownerClientOnly:true,
   read:async()=>channel.status().managerUserIds,parse:ids,risk:(value,actor)=>selfOut(value,actor,'관리자 목록')}),
  setting({field:placesField,description:places.description,values:places.values,who:'manager',read:async()=>(channel.status() as S&Record<string,unknown>)[placesField],parse:places.parse}),
 ];
}

type SettingCall={toolCallId:string;signal?:AbortSignal|undefined};

export class AgentOSSettings {
 private auditing:Promise<unknown>=Promise.resolve();
 private writing:Promise<unknown>=Promise.resolve();
 private serialize<T>(work:()=>Promise<T>):Promise<T>{
  const next=this.writing.then(work);
  this.writing=next.catch(()=>undefined);
  return next;
 }
 // exec reads agent.execSandbox* from the same store (native-exec-sandbox.ts).
 constructor(readonly deps:AgentOSSettingsDeps){
  bindExecSandboxStore(deps.store);
  // Screen operation (computer-batch.ts) reads computer.actionSpeed from the same store.
  bindComputerSpeedStore(deps.store);
  // The guest-safety state (safety-runtime.ts) lives in the same store; refusals and guest cooldowns go to the journal and the owner.
  safety.bind(deps.store);
  safety.audit=deps.audit;
  const automations=deps.automations;
  if(automations?.notifyOwner)safety.notify=text=>automations.notifyOwner!(text);
 }

 /** Who a run works for, as a settings actor, or why it may not change settings. */
 authorize(run:NativeRunContext):{actor:SettingsActor}|{refusal:string}{
  if(run.transferBlocked?.())return {refusal:managerOnly+' 신뢰할 수 없는 자료를 읽은 작업에서는 설정을 다룰 수 없습니다.'};
  const role=run.runRole?.();
  if(role&&role!=='owner'&&role!=='manager')return {refusal:managerOnly};
  if(run.role!=='main')return {refusal:'하위 에이전트는 AgentOS 설정을 읽기만 할 수 있습니다. 바꿔야 하면 상위 에이전트에게 결과로 알리세요.'};
  const {requester,taintedBy}=run.authority();
  if(taintedBy!==undefined)return {refusal:managerOnly+' 이 작업 중에 관리자가 아닌 사용자('+requesterLabel(taintedBy)+')의 메시지가 들어와서, 이번 작업에서는 설정을 바꿀 수 없습니다. 관리자가 새 메시지로 다시 요청해야 합니다.'};
  if(!requester)return {refusal:managerOnly+' 이 작업을 요청한 사람을 확인할 수 없습니다.'};
  if(requester.kind==='owner')return {actor:{kind:'owner'}};
  if(requester.kind==='automation')return {refusal:managerOnly+' 자동화가 시작한 작업은 설정을 바꿀 수 없습니다.'};
  // An external agent through MCP never changes AgentOS settings, trusted or not (docs/mcp-server.md).
  if(requester.kind==='mcp')return {refusal:managerOnly+' 외부 에이전트(MCP 클라이언트 '+requester.name+')가 시작한 작업은 설정을 바꿀 수 없습니다. 소유자가 직접 요청해야 합니다.'};
  // Work a main conversation handed to a project never changes settings (docs/orchestrators.md §5.2).
  if(requester.kind==='orchestrator')return {refusal:managerOnly+' 메인 오케스트레이터가 하달한 작업은 설정을 바꿀 수 없습니다. 관리자가 직접 요청해야 합니다.'};
  // A manager both when the message arrived and now: a role taken away meanwhile counts at once.
  const channel=requester.kind==='discord'?this.deps.discord:this.deps[requester.kind];
  if(requester.manager&&requester.guest!==true&&channel?.isManager(requester.userId))return {actor:{kind:requester.kind,userId:requester.userId}};
  const platform=chatPlatformNames[requester.kind];
  return {refusal:managerOnly+' 요청한 '+platform+' 사용자('+(requester.userId||'ID 없음')+')는 관리자가 아닙니다. 소유자가 웹 콘솔의 '+platform+' 설정에서 관리자로 지정할 수 있습니다.'};
 }

 /** The catalogue: every setting with its definition (automations one by one). */
 private async catalogue():Promise<Setting[]>{
  const {agent,discord,automations,releases,browser}=this.deps;
  const config=async()=>(await agent.status()).config;
  const writeConfig=async(change:Partial<NativeConfig>)=>{
   const current=await config(),next:Record<string,unknown>={...current,...change};
   if('compactAt' in change&&change.compactAt===undefined)delete next.compactAt;
   if('fallbacks' in change&&change.fallbacks===undefined)delete next.fallbacks;
   await agent.updateConfig(NativeConfig.parse(next));
  };
  const list:Setting[]=[
   {key:'agent.enabled',group:'에이전트',description:'에이전트 켜기/끄기. 끄면 모든 대화에서 메시지를 처리하지 않고 진행 중인 작업이 취소됩니다.',values:'true | false',who:'manager',
    read:async()=>(await config()).enabled,parse:bool,
    risk:value=>value===false?'에이전트를 끄면 모든 대화의 메시지 처리가 멈추고 진행 중인 작업이 모두 취소됩니다. 다시 켜려면 웹 콘솔에서 켜야 합니다.':null,
    defer:value=>value===false,
    check:async value=>{const parsed=NativeConfig.safeParse({...await config(),enabled:value});return parsed.success?null:'에이전트 설정을 확인하세요.';},
    write:async value=>writeConfig({enabled:value as boolean})},
   {key:'agent.defaultModel',group:'에이전트',description:'대화가 따로 고르지 않았을 때 쓰는 기본 모델과 모델 연결.',values:'{"connectionId":"<연결 id>","model":"<모델 id>"} 또는 모델 id 문자열 (로그인된 연결에서 찾습니다)',who:'manager',
    read:async()=>{const value=await config();return {connectionId:value.connectionId,model:value.model};},
    parse:async input=>this.modelChoice(json(input),(await config()).connectionId),
    write:async value=>writeConfig(value as {connectionId:string;model:string})},
   {key:'agent.effort',group:'에이전트',description:'추론 강도 (모든 대화 공통). auto는 모델마다 기본 강도.',values:NativeEffortSetting.options.join(' | '),who:'manager',
    defaultValue:()=>NativeConfig.shape.effort.parse(undefined),read:async()=>(await config()).effort,
    parse:input=>{const parsed=NativeEffortSetting.safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw invalid('추론 강도는 '+NativeEffortSetting.options.join(', ')+' 중 하나입니다.');return parsed.data;},
    write:async value=>writeConfig({effort:value as NativeConfig['effort']})},
   {key:'agent.fast',group:'에이전트',description:'빠른 모드(우선 처리, OpenAI·ChatGPT 모델만 효과).',values:'true | false',who:'manager',defaultValue:()=>NativeConfig.shape.fast.parse(undefined),read:async()=>(await config()).fast,parse:bool,write:async value=>writeConfig({fast:value as boolean})},
   {key:'agent.restrictToWorkspace',group:'에이전트',description:'에이전트가 작업 폴더만 다루게 제한합니다. 켜면 진행 중인 작업이 모두 취소됩니다.',values:'true | false',who:'manager',
    read:async()=>(await config()).restrictToWorkspace,parse:bool,
    risk:(value,_actor,current)=>value===true&&current!==true?'작업 폴더로 제한하면 진행 중인 모든 작업(이 작업 포함)이 바로 취소됩니다.':null,
    defer:(value,current)=>value===true&&current!==true,
    write:async value=>writeConfig({restrictToWorkspace:value as boolean})},
   {key:'agent.compactAt',group:'에이전트',description:'대화를 자동으로 압축하는 컨텍스트 사용 비율. null이면 기본값.',values:compactAtRange.min+' ~ '+compactAtRange.max+' (비율) 또는 '+compactAtRange.min*100+' ~ '+compactAtRange.max*100+' (%), null = 기본값',who:'manager',
    defaultValue:()=>defaultConfig.compactAt??null,read:async()=>(await config()).compactAt??null,
    parse:input=>{
     if(input===null||input==='null'||input==='default'||input==='기본')return null;
     let value=typeof input==='string'?Number(input.replace('%','')):input;
     if(typeof value==='number'&&value>1)value=value/100;
     const parsed=NativeConfig.shape.compactAt.safeParse(value);
     if(!parsed.success||parsed.data===undefined)throw invalid('압축 기준은 '+compactAtRange.min+'~'+compactAtRange.max+' 사이 비율(또는 %)이거나 null(기본값)이어야 합니다.');
     return parsed.data;
    },
    write:async value=>writeConfig({compactAt:value===null?undefined:value as number})},
   {key:'agent.fallbacks',group:'에이전트',description:'모델 장애 시 전환 순서(failover). 같은 모델로 2번 다시 시도한 뒤 다음 모델로 넘어가며 대화 기록은 이어집니다. auto는 같은 프로바이더의 다음 모델, 그다음 다른 로그인된 프로바이더의 같은 등급 모델. 하위 에이전트는 이 목록의 프로바이더에서 자기 등급 모델을 씁니다.',values:'"auto" | "off" (같은 모델 재시도만) | 최대 '+maxFallbacks+'개 배열: [{"connectionId":"<연결 id>","model":"<모델 id>"}, …] 또는 모델 id 문자열 (쉼표로 구분 가능)',who:'owner',
    defaultValue:()=>defaultConfig.fallbacks??'auto',read:async()=>(await config()).fallbacks??'auto',
    parse:async input=>{
     const raw=json(input);
     if(raw===null||typeof raw==='string'&&['auto','자동','default','기본','null'].includes(raw.trim().toLowerCase()))return 'auto';
     if(typeof raw==='string'&&['off','끄기','끔','none','없음'].includes(raw.trim().toLowerCase()))return [];
     const items=typeof raw==='string'?raw.split(',').map(item=>item.trim()).filter(Boolean):raw;
     if(!Array.isArray(items)||items.length>maxFallbacks)throw invalid('auto, off, 또는 최대 '+maxFallbacks+'개 모델의 배열이어야 합니다.');
     const current=(await config()).connectionId,out:{connectionId:string;model:string}[]=[];
     for(const item of items){const choice=await this.modelChoice(item,current);if(!out.some(entry=>entry.connectionId===choice.connectionId&&entry.model===choice.model))out.push(choice);}
     return out;
    },
    write:async value=>writeConfig({fallbacks:value==='auto'?undefined:value as NativeFallbacks})},
   ...withDefaults(toolOutputSettingRows,this.deps.store),
   ...withDefaults(worktreePoolSettingRows,this.deps.store),
   ...withDefaults(compactionPolicySettingRows,this.deps.store),
   ...withDefaults(shareSettingRows,this.deps.store),
   ...withDefaults(askWaitSettingRows,this.deps.store),
   ...withDefaults(agentLimitSettingRows,this.deps.store),
   ...withDefaults(chatAnswerSettingRows,this.deps.store),
   ...withDefaults(backgroundModelSettingRows,this.deps.store),
   ...withDefaults(resetPassSettingRows,this.deps.store,['agent.resetPassAccounts','agent.resetPassExpiryHours']),
   ...withDefaults(instructionSettingRows,this.deps.store,['agent.userInstructions']),
   ...withDefaults(queueModeSettingRows,this.deps.store),
   ...withDefaults(subagentModelSettingRows,this.deps.store),
   ...withDefaults(modelEscalationSettingRows,this.deps.store),
   ...modelTierSettingRows(this.deps.store).map(row=>({...row,detail:()=>this.modelTierDetail()})),
   ...withDefaults(startEffortSettingRows,this.deps.store),
   ...withDefaults(eagerToolsSettingRows,this.deps.store),
   ...withDefaults(openClawToolSettingRows,this.deps.store),
   ...withDefaults(messageSettingRows,this.deps.store,['agent.messageTargets']),
   ...withDefaults(permissionModeSettingRows,this.deps.store,['agent.permissionMode']),
   ...withDefaults(modelRolesSettingRows,this.deps.store,['agent.modelRoles','agent.presets']),
   ...withDefaults(goalSettingRows,this.deps.store,['agent.advisor']),
   ...withDefaults(terminalSettingRows,this.deps.store,['terminal.agents']),
   ...withDefaults(overlaySettingRows,this.deps.store),
   ...withDefaults(chatHistorySettingRows,this.deps.store),
   ...withDefaults(interimSettingRows,this.deps.store),
   ...withDefaults(llmRedactionSettingRows,this.deps.store),
   ...withDefaults(channelMirrorSettingRows,this.deps.store),
   ...withDefaults(forumSettingRows,this.deps.store),
   ...withDefaults(childThreadSettingRows,this.deps.store),
   ...withDefaults(execSandboxSettingRows,this.deps.store,['agent.execSandbox','agent.execSandboxNetwork']),
   ...withDefaults(computerSpeedSettingRows,this.deps.store),
   ...withDefaults(packageUpdateSettingRows,this.deps.store,['update.auto','update.periodicCheck']),diskScanSetting(this.deps.store,this.deps.diskScanDiagnostics),
   {key:'turns.turns',group:'작업 구간(체크포인트)',description:'메인 작업이 계속할지 묻기 전까지의 모델 호출 수.',values:'10 ~ 280',who:'manager',defaultValue:()=>defaultTurnSettings.turns,read:async()=>agent.turnLimit().turns,parse:input=>int(input,10,280),write:async value=>{await agent.setTurnLimit({turns:value as number});}},
   {key:'turns.unlimited',group:'작업 구간(체크포인트)',description:'턴·시간 체크포인트 끄기 (토큰 한도 가까이에서만 묻습니다).',values:'true | false',who:'manager',defaultValue:()=>defaultTurnSettings.unlimited,read:async()=>agent.turnLimit().unlimited,parse:bool,write:async value=>{await agent.setTurnLimit({unlimited:value as boolean});}},
   {key:'turns.keepGoing',group:'작업 구간(체크포인트)',description:'할 일을 마칠 때 남은 항목이나 확인할 것이 있으면 다음 태스크를 스스로 찾기 (전체 권한이면 이어서 진행, 아니면 질문으로 남기고 멈춤).',values:'true | false',who:'manager',defaultValue:()=>defaultTurnSettings.keepGoing,read:async()=>agent.turnLimit().keepGoing,parse:bool,write:async value=>{await agent.setTurnLimit({keepGoing:value as boolean});}},
  ];
  if(agent.queueLimit&&agent.setQueueLimit){
   const {queueLimit,setQueueLimit}={queueLimit:agent.queueLimit.bind(agent),setQueueLimit:agent.setQueueLimit.bind(agent)};
   list.push({key:'agent.maxQueuedPerSession',group:'에이전트',description:'한 대화에서 따로 기다릴 수 있는 메시지 수(실행 중인 작업 제외). 가득 차면 새 메시지는 가장 마지막에 대기 중인 메시지에 이어 붙고, 합칠 수 없을 때만 거절합니다. 프로젝트 대화는 프로젝트 한도를 따릅니다. 다음 메시지부터 적용.',values:nativeQueueLimits.min+' ~ '+nativeQueueLimits.max+' (기본 '+nativeQueueLimits.default+')',who:'manager',
    defaultValue:()=>nativeQueueLimits.default,read:async()=>queueLimit(),parse:input=>int(input,nativeQueueLimits.min,nativeQueueLimits.max),write:async value=>{await setQueueLimit(value as number);}});
  }
  if(discord){
   const full=(change:Record<string,unknown>)=>{
    const now=discord.status();
    return {enabled:now.enabled,allowedUserIds:now.allowedUserIds,managerUserIds:now.managerUserIds,allowedChannels:now.allowedChannels,...now.botProfile===undefined?{}:{botProfile:now.botProfile},...now.pairing===undefined?{}:{pairing:now.pairing},...change};
   };
   // Saving the Discord settings reconnects the bot, which would cut off the reply of a run that came from Discord: such a run's change waits until it has answered.
   const discordSetting=(entry:Omit<Setting,'write'|'check'|'defer'|'settle'|'group'>&{field:string}):Setting=>({
    ...entry,group:'Discord',
    check:value=>discord.check(full({[entry.field]:value})),
    defer:(_value,_current,context)=>context.channel==='discord',
    settle:()=>discord.idle(30_000),
    write:async value=>{await discord.update(full({[entry.field]:value}));},
   });
   const selfOut=(value:unknown,actor:SettingsActor,what:string)=>actor.kind==='discord'&&Array.isArray(value)&&!value.includes(actor.userId)?'요청한 관리자 본인('+actor.userId+')이 '+what+'에서 빠져, 더 이상 Discord로 이 에이전트에게 설정 변경을 요청할 수 없게 됩니다.':null;
   list.push(
    discordSetting({key:'discord.enabled',field:'enabled',description:'Discord 봇 연결 켜기/끄기.',values:'true | false',who:'manager',read:async()=>discord.status().enabled,parse:bool,
     risk:value=>value===false?'Discord 연결을 끄면 Discord에서는 아무도 이 에이전트와 대화할 수 없습니다. 다시 켜려면 웹 콘솔에서 켜야 합니다.':null}),
    discordSetting({key:'discord.allowedUserIds',field:'allowedUserIds',description:'이 에이전트에게 말할 수 있는 Discord 사용자 ID. 관리자는 반드시 이 목록에 있어야 하며, 관리자를 목록에서 빼려면 먼저 소유자가 관리자 목록에서 빼야 합니다.',values:'Discord 사용자 ID 배열 (최대 20개)',who:'manager',
     read:async()=>discord.status().allowedUserIds,parse:ids,risk:(value,actor)=>selfOut(value,actor,'허용 목록')}),
    discordSetting({key:'discord.managerUserIds',field:'managerUserIds',description:'허용된 사용자 중 설정 변경을 요청할 수 있는 관리자. 웹 콘솔 소유자만 직접 바꿀 수 있습니다.',values:'허용된 사용자 ID의 배열',who:'owner',ownerClientOnly:true,
     read:async()=>discord.status().managerUserIds,parse:ids,risk:(value,actor)=>selfOut(value,actor,'관리자 목록')}),
    discordSetting({key:'discord.allowedChannels',field:'allowedChannels',description:'봇이 대화하는 서버 채널. 비어 있으면 서버에서는 멘션한 메시지에만 응답합니다.',values:'[{"guildId":"…","channelId":"…","requireMention":false}] (최대 50개)',who:'manager',
     read:async()=>discord.status().allowedChannels.map(item=>({guildId:item.guildId,channelId:item.channelId,name:item.name,guildName:item.guildName,requireMention:item.requireMention})),
     parse:input=>{const parsed=z.array(NativeDiscordChannel).max(50).safeParse(json(input));if(!parsed.success)throw invalid('채널은 {"guildId","channelId","requireMention"} 객체의 배열이어야 합니다.');return parsed.data;}}),
    discordSetting({key:'discord.pairing',field:'pairing',description:'허용되지 않은 사람이 봇에게 DM을 보내면 6자리 페어링 코드를 알려 주고, 관리자가 /pairing 으로 승인하게 합니다(서버 채널에서는 발급하지 않음). 기본 켜짐.',values:'true | false',who:'manager',defaultValue:()=>discordFeatureDefault,read:async()=>discord.status().pairing??discordFeatureDefault,parse:bool}),
    discordSetting({key:'discord.botProfile',field:'botProfile',description:'봇의 아바타·배너·소개·상태를 AgentOS가 직접 설정합니다.',values:'true | false',who:'manager',defaultValue:()=>discordFeatureDefault,read:async()=>discord.status().botProfile??discordFeatureDefault,parse:bool}),
   );
  }
  if(this.deps.telegram)list.push(...chatChannelSettings('telegram',this.deps.telegram,'allowedChats',
   {description:'봇이 대화하는 Telegram 그룹 (그룹 ID는 -로 시작). requireMention이 true면 봇을 멘션하거나 답장한 메시지에만 응답합니다.',values:'[{"chatId":"-100…","requireMention":true}] (최대 50개)',
    parse:input=>{const parsed=z.array(NativeTelegramChat).max(50).safeParse(json(input));if(!parsed.success)throw invalid('그룹은 {"chatId","requireMention"} 객체의 배열이어야 합니다.');return parsed.data;}}));
  if(this.deps.slack)list.push(...chatChannelSettings('slack',this.deps.slack,'allowedChannels',
   {description:'봇이 대화하는 Slack 채널 (C…/G… ID). requireMention이 true면 봇을 멘션한 메시지(와 봇이 답하는 스레드)에만 응답합니다.',values:'[{"channelId":"C…","requireMention":true}] (최대 50개)',
    parse:input=>{const parsed=z.array(NativeSlackChannel).max(50).safeParse(json(input));if(!parsed.success)throw invalid('채널은 {"channelId","requireMention"} 객체의 배열이어야 합니다.');return parsed.data;}}));
  const googlechat=this.deps.googlechat;
  if(googlechat?.update){
   const fields=['enabled','appType','projectNumber','audience','allowedUserIds','allowedSpaces','managerUserIds'] as const;
   for(const field of fields)list.push({key:'googlechat.'+field,group:'Google Chat',description:'Google Chat 연결 설정: '+field,values:'Google Chat '+field+' JSON 값',
    who:field==='managerUserIds'?'owner':'manager',ownerClientOnly:field==='managerUserIds',
    read:async()=>googlechat.status()[field],parse:input=>NativeGoogleChatUpdate.shape[field].parse(json(input)),
    defer:(_value,_current,{channel})=>channel==='discord'&&['enabled','appType','projectNumber','audience'].includes(field),
    write:async value=>{const now=googlechat.status();await googlechat.update!({...Object.fromEntries(fields.map(name=>[name,now[name]])),[field]:value});}});
  }
  const {autoMode,toolRules}=agent;
  if(autoMode)list.push({key:'safety.autoMode',group:'안전(guest·인젝션·유출)',description:'자동 모드 스위치와 분류 규칙.',values:'AutoModeSettings JSON 객체',who:'manager',
   read:()=>autoMode.settings(),parse:input=>AutoModeSettings.parse(json(input)),write:async value=>{await autoMode.save(value,'AgentOS 설정');}});
  if(toolRules)list.push({key:'safety.toolRules',group:'안전(guest·인젝션·유출)',description:'항상 허용·거절 규칙 목록. 소유자 승인으로 목록 전체를 교체합니다.',values:'ToolRuleInput 배열: {tool,pattern,effect,scope,scopeId?,exact?,note?}',who:'manager',
   read:()=>toolRules.values(),parse:input=>ToolRules.parseValues(json(input)),write:(value,expected)=>toolRules.replaceValues(value,expected)});
  if(agent.balancer)list.push(...balancerSettingRows(agent.balancer,agent.options.models));
  if(this.deps.quotaControl)list.push(...quotaControlSettingRows(this.deps.quotaControl));
  list.push(...withDefaults(webSearchSettings,this.deps.store));
  list.push(...withDefaults(voiceSettingRows,this.deps.store));
  list.push(...metricsSettingRows(this.deps.store));
  list.push(...withDefaults(metricsHistorySettingRows,this.deps.store));
  list.push(...withDefaults(store=>prometheusSettingRows(store,()=>collectorHooks.poke()),this.deps.store));
  list.push(...withDefaults(workshopSettingRows,this.deps.store));
  const cleanup=this.deps.housekeeping;
  if(cleanup)for(const [field,description,values] of [
   ['interval','정리 제안 점검 간격(일). 0이면 예약을 끕니다.','0 ~ 365 (기본 7)'],
   ['autoDisable','미사용·실패 항목을 보관 후 자동으로 끕니다. 삭제는 자동화하지 않습니다.','true | false'],
  ] as const)list.push({key:'housekeeping.'+field,group:'정리',description,values,who:'owner',ownerClientOnly:true,
   defaultValue:()=>housekeepingDefaults[field],read:async()=>(await cleanup.list()).settings[field],parse:value=>field==='autoDisable'?bool(value):int(value,0,365),
   write:async value=>{await cleanup.settings({[field]:value});}});
  list.push(...withDefaults(dreamSettingRows,this.deps.store));
  list.push(...withDefaults(agentVaultUpdateSettingRows,this.deps.store));
  list.push(...withDefaults(nextInputSettingRows,this.deps.store));
  list.push(...withDefaults(activitySettingRows,this.deps.store));
  list.push(...withDefaults(projectSettingRows,this.deps.store));
  if(this.deps.remote)list.push(...remoteAccessSettingRows(this.deps.remote));
  if(this.deps.remoteVms)list.push(...await remoteVmSettingRows(this.deps.remoteVms));
  // guest-safety (docs/guest-safety.md §6): owner-only; opening a guest door needs confirm:true.
  list.push(...withDefaults(safetySettingRows,this.deps.store,['safety.taintConfirm','safety.outputGuard','safety.trustedSites','safety.roles.member','safety.roles.guest'],()=>safetySettingRows(emptySettings,new SafetyRuntime())));
  list.push(...everywhereSettingRows(this.deps.everywhere));
  const mcpOAuth=this.deps.mcpOAuth;
  if(mcpOAuth)list.push({key:'mcp.taskOAuth',group:'외부 에이전트',description:'외부 에이전트 MCP(/mcp/agent)의 OAuth 로그인. 켜면 MCP 클라이언트가 토큰 복사 없이 소유자 동의 화면으로 연결을 요청할 수 있습니다. 재시작 없이 적용됩니다. AGENTOS_MCP_AGENT_OAUTH=1이면 항상 켜집니다.',values:'true | false (기본 false)',who:'manager',
   defaultValue:()=>false,read:async()=>mcpOAuth.oauthEnabled(),parse:bool,
   permit:value=>value===false&&mcpOAuth.oauthForced()?'AGENTOS_MCP_AGENT_OAUTH=1 환경 변수로 켜져 있어 설정에서는 끌 수 없습니다. 환경 변수를 지우고 다시 시작하세요.':null,
   risk:value=>value===true?'외부 MCP 클라이언트가 OAuth로 새 접근 권한을 요청할 수 있게 됩니다(승인은 소유자가 동의 화면에서 합니다). MCP 연결과 접속 범위 설정은 그대로입니다.':null,
   write:async value=>{await mcpOAuth.setOAuth(value as boolean);}});
  if(automations)for(const item of automations.list().items)list.push({
   key:'automation.'+item.id+'.enabled',group:'자동화',description:'자동화 "'+item.name+'" ('+item.action.type+') 켜기/끄기.',values:'true | false',who:'manager',
   read:async()=>automations.list().items.find(entry=>entry.id===item.id)?.enabled??null,parse:bool,
   permit:(value,actor)=>value===true&&actor.kind!=='owner'&&ownerReviewedActions.includes(item.action.type)?'명령·웹훅 자동화는 소유자가 검토한 뒤 켜야 해서, 켜는 것은 웹 콘솔 소유자만 할 수 있습니다. 끄는 것은 관리자도 할 수 있습니다.':null,
   write:async value=>{await automations.update(item.id,{enabled:value},'owner');},
  });
  if(automations)for(const item of automations.list().items){
   const current=()=>automations.list().items.find(entry=>entry.id===item.id);
   const update=async(patch:Record<string,unknown>)=>{await automations.update(item.id,patch,'owner');};
   const prefix='automation.'+item.id+'.';
   list.push({key:prefix+'name',group:'자동화',description:'자동화 이름.',values:'1~120자',who:'manager',
    read:async()=>current()?.name,parse:input=>z.string().trim().min(1).max(120).parse(input),write:value=>update({name:value})});
   if(item.overlap)list.push({key:prefix+'overlap',group:'자동화',description:'동시 실행 시 건너뛰기 또는 대기열.',values:'skip | queue',who:'manager',
    read:async()=>current()?.overlap,parse:input=>AutomationOverlap.parse(input),write:value=>update({overlap:value})});
   if(item.trigger?.type==='cron')list.push({key:prefix+'schedule',group:'자동화',description:'기존 cron 자동화 실행 일정.',values:'{expr,timezone,missed?:skip|run_once}',who:'manager',
    read:async()=>{const trigger=current()?.trigger;if(trigger?.type!=='cron')throw new AppError('conflict','cron 일정이 바뀌었습니다.',409);
     const {type:_type,...schedule}=CronTrigger.parse(trigger);return schedule;},
    parse:input=>CronTrigger.omit({type:true}).parse(json(input)),write:value=>update({trigger:{...value as object,type:'cron'}})});
  }
  if(releases)list.push({key:'upgrade.autoRelease',group:'업그레이드',description:'소스(git) 설치: 새 릴리스 태그를 소유자에게 묻지 않고 자동으로 적용할지. 끄면 새 태그를 확인해 알리기만 하고 설정 › 업데이트에서 직접 적용합니다. 새로 설치하면 꺼져 있고, 예전부터 쓰던 설치는 값을 정한 적이 없으면 켜져 있습니다.',values:'true | false',who:'manager',read:async()=>(await releases.status()).auto,
   parse:input=>ReleaseWatchSettings.parse({auto:bool(input)}).auto,write:async value=>{await releases.setAuto(value as boolean);}});
  if(browser)list.push(
   {key:'browser.engine',group:'브라우저',description:'에이전트 브라우저 엔진: 실제 Chrome(agent-browser) 또는 격리 Chromium.',values:'chrome | sandbox',who:'manager',defaultValue:()=>BrowserEngineSettings.shape.engine.parse(undefined),read:async()=>(await browser.engineStatus()).settings.engine,
    parse:input=>{const parsed=z.enum(['chrome','sandbox']).safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw invalid('chrome 또는 sandbox여야 합니다.');return parsed.data;},write:async value=>{await browser.updateSettings({engine:value});}},
   {key:'browser.headless',group:'브라우저',description:'Chrome을 창 없이(headless) 실행합니다.',values:'true | false',who:'manager',defaultValue:()=>BrowserEngineSettings.shape.headless.parse(undefined),read:async()=>(await browser.engineStatus()).settings.headless,parse:bool,write:async value=>{await browser.updateSettings({headless:value});}},
   {key:'browser.port',group:'브라우저',description:'Chrome DevTools 포트 (null이면 자동).',values:'1024 ~ 65535 또는 null',who:'manager',defaultValue:()=>BrowserEngineSettings.shape.port.parse(undefined)??null,read:async()=>(await browser.engineStatus()).settings.port,
    parse:input=>input===null||input==='null'?null:int(input,1024,65535),write:async value=>{await browser.updateSettings({port:value});}},
  );
  const desktop=this.deps.sharedDesktop;
  if(desktop)list.push({key:'ui.wallpaper',group:'외형',description:'공유 데스크톱 배경화면.',values:SharedDesktopTheme.options.join(' | '),who:'manager',
   read:async()=>(await desktop.load()).document.theme,parse:input=>SharedDesktopTheme.parse(input),
   write:async value=>{await desktop.applyOperations({kind:'owner',id:'agentos-settings'},{clientId:randomUUID(),operationId:randomUUID(),operations:[{op:'theme',theme:value}]});}});
  return list;
 }
 /** Validate classification without reading or mutating setting values. */
 async unclassifiedKeys():Promise<string[]>{return (await this.catalogue()).filter(row=>!settingTier(row.key)).map(row=>row.key);}
 private tier(setting:Setting):SettingTier{
  return settingTier(setting.key)??{tier:'forbidden',reason:'채팅 등급이 등록되지 않았습니다.'};
 }
 /** Secrets as the catalogue shows them: only whether they are set. */
 private async secrets():Promise<{key:string;state:string}[]>{
  const connections=(await this.deps.agent.options.models.connections().catch(()=>({items:[]}))).items.filter(item=>item.status==='configured').length;
  return ([
   ...this.deps.discord?[{key:'discord.token',state:this.deps.discord.status().tokenSet?'설정됨':'없음'}]:[],
   ...this.deps.telegram?[{key:'telegram.token',state:this.deps.telegram.status().tokenSet?'설정됨':'없음'}]:[],
   ...this.deps.slack?[{key:'slack.botToken',state:this.deps.slack.status().botTokenSet?'설정됨':'없음'},{key:'slack.appToken',state:this.deps.slack.status().appTokenSet?'설정됨':'없음'}]:[],
   {key:'models.credentials',state:connections?'설정됨 (로그인된 모델 연결 '+connections+'개)':'없음'},
   ...await webSearchSecrets(this.deps.store).catch(()=>[]),
   {key:'owner.password',state:'표시하지 않음 (웹 콘솔 계정에서만 관리)'},
  ]).map(item=>({...item,state:item.state}));
 }
 /** A default model choice: an exact connection and model, or a model id found among the signed-in connections (the current one first). */
 private async modelChoice(input:unknown,current:string|null):Promise<{connectionId:string;model:string}>{
  const models=this.deps.agent.options.models;
  const explicit=z.object({connectionId:z.uuid(),model:z.string().trim().min(1).max(256)}).strict().safeParse(input);
  if(explicit.success){
   const offered=await models.models(explicit.data.connectionId).catch(()=>({items:[]}));
   if(!offered.items.some(item=>item.id===explicit.data.model))throw invalid('선택한 모델이 이 연결에 없습니다: '+explicit.data.model);
   return explicit.data;
  }
  if(typeof input!=='string'||!input.trim())throw invalid('{"connectionId","model"} 객체나 모델 id 문자열이어야 합니다.');
  const wanted=input.trim(),ready=(await models.connections()).items.filter(item=>item.status==='configured'&&item.models.some(model=>model.id===wanted));
  const found=ready.find(item=>item.id===current)??ready[0];
  if(!found)throw invalid('로그인된 모델 연결에서 "'+wanted.slice(0,80)+'" 모델을 찾지 못했습니다.');
  return {connectionId:found.id,model:wanted};
 }
 private async find(key:string){
  const setting=(await this.catalogue()).find(item=>item.key===key);
  if(setting)return setting;
  if((await this.secrets()).some(item=>item.key===key))throw new AppError('forbidden','"'+key+'"는 비밀 값이라 agentos_settings로 읽거나 바꿀 수 없습니다. 설정 여부만 list에 나옵니다.',403);
  throw new AppError('not_found','"'+key.slice(0,120)+'" 설정은 없습니다. action "list"로 설정 키를 확인하세요.',404);
 }

 async parseSettingValue(key:string,value:unknown){return (await this.find(key)).parse(value);}

 /** The catalogue as text: values, descriptions, allowed values and who may change each; secrets only as set or not. */
 async list(run?:NativeRunContext):Promise<string>{
  const lines:string[]=[];
  if(run){
   const authority=this.authorize(run);
   lines.push('요청자: '+requesterLabel(run.authority().requester)+' — '+('actor' in authority?'허용된 설정을 바꿀 수 있습니다 (관리자 목록 제외).':authority.refusal),'');
  }
  let group='';
  for(const setting of await this.catalogue()){
   if(setting.group!==group){group=setting.group;lines.push('['+group+']');}
   const value=await setting.read().catch(()=>'(읽지 못함)');
   lines.push('- '+setting.key+' = '+show(value)+' — '+setting.description+' 값: '+setting.values+'. 변경: '+(setting.readOnly?'읽기 전용':setting.who==='owner'?'웹 콘솔 소유자만':'관리자')+' · 채팅 등급: '+this.tier(setting).tier);
  }
  const failed=this.failureLine(await this.lastFailure());
  if(failed)lines.push('',failed);
  lines.push('[비밀 값 — 값은 표시하지 않고 바꿀 수 없음]');
  for(const secret of await this.secrets())lines.push('- '+secret.key+': '+secret.state);
  return lines.join('\n');
 }
 /** `/settings`: the catalogue in short, read-only, for anyone allowed to talk to the agent. */
 async summary():Promise<string>{
  return '**AgentOS 설정** (읽기 전용 · 변경은 관리자가 에이전트에게 요청하면 agentos_settings로 처리합니다)\n'+(await this.list()).split('\n').map(line=>line.startsWith('- ')?'- '+line.slice(2).replace(/ — .*$/,''):line.startsWith('[')?'**'+line.slice(1,-1)+'**':line).join('\n');
 }
 async get(key:string):Promise<string>{
  const setting=await this.find(key);
  const failed=this.failureLine(await this.lastFailure(),setting.key);
  const value=JSON.stringify(await setting.read())??'(없음)';
  return setting.key+' = '+(value.length<=16000?value:'(값이 너무 큽니다. 직접 설정 화면에서 확인하세요.)')+'\n'+setting.description+'\n값: '+setting.values+'\n변경: '+(setting.readOnly?'읽기 전용':setting.who==='owner'?'웹 콘솔 소유자만':'관리자')+' · 채팅 등급: '+this.tier(setting).tier+(failed?'\n'+failed:'');
 }
 /** The latest audited changes, newest first. */
 async history(limit=20):Promise<SettingsAuditEntry[]>{
  const text=await this.deps.store.get(auditFile).catch(()=>undefined);
  const parsed=z.array(SettingsAuditEntry).catch([]).parse((()=>{try{return text?JSON.parse(text) as unknown:[];}catch{return [];}})());
  return parsed.slice(-limit).reverse();
 }
 /** The catalogue as data for the installation owner's own clients (the `agentos` CLI/TUI, cli-routes.ts); secrets only as set or not. */
 async entries(options:{detail?:boolean;defaults?:boolean}={}):Promise<{items:{key:string;group:string;description:string;values:string;who:'manager'|'owner';tier:SettingTier['tier'];guarded:boolean;value:unknown;readable:boolean;readOnly?:true;detail?:unknown;default?:unknown}[];secrets:{key:string;state:string}[]}>{
  const items=[];
  for(const setting of await this.catalogue()){
   const read=await setting.read().then(value=>({value,readable:true}),()=>({value:null,readable:false}));
   // A row's read-only detail (the 모델 등급 table's resolved models) only for the web settings screen; a failure leaves it out.
   const detail=options.detail&&setting.detail?await setting.detail().catch(error=>{this.deps.onError?.(error);return undefined;}):undefined;
   let defaultValue:unknown;
   if(options.defaults&&read.readable&&!setting.readOnly&&setting.defaultValue){
    try{defaultValue=await setting.defaultValue();}catch(error){this.deps.onError?.(error);}
   }
   items.push({key:setting.key,group:setting.group,description:setting.description,values:setting.values,who:setting.who,tier:this.tier(setting).tier,guarded:Boolean(setting.risk),...read,...defaultValue!==undefined?{default:defaultValue}:{},...setting.readOnly?{readOnly:true as const}:{},...detail!==undefined?{detail}:{}});
  }
  return {items,secrets:await this.secrets()};
 }
 /** What the 모델 등급 table shows beside agent.modelTiers: the models the slots resolve to now, per provider and tier (model-tier-view.ts). */
 private async modelTierDetail():Promise<ModelTierView>{
  const {agent,store}=this.deps;
  await readAutoSlots(store);
  const [connections,escalation,subagents,background,status,balancer]=await Promise.all([
   agent.options.models.connections().then(value=>value.items as RouterConnection[],()=>[] as RouterConnection[]),
   readModelEscalation(store),readSubagentModels(store),readBackgroundModelMode(store),agent.status(),agent.balancer?.settings().catch(()=>undefined),
  ]);
  return modelTierView({connections,accounts:balancer?.accounts,escalation,subagents,background,config:status.config});
 }
 /**
  * A change the installation owner makes directly from the local `agentos` CLI (cli-routes.ts authenticates it): the owner is a manager
  * (and may change owner-only settings). Same parse, permit and risk checks as `set`; a lock-out risk needs `confirm` (the CLI asks the
  * owner first). There is no asking run to protect, so nothing is deferred. Audited like every other change.
  */
 async ownerSet(input:{key:string;value:unknown;reason:string;confirm?:boolean|undefined},via='agentos CLI'):Promise<{key:string;old:unknown;new:unknown;changed:boolean;message:string}>{
  return this.serialize(async()=>{
  const actor:SettingsActor={kind:'owner'},{setting,value,old}=await this.prepare(actor,input,true);
  if(JSON.stringify(old)===JSON.stringify(value))return {key:setting.key,old,new:old,changed:false,message:'바뀐 것이 없습니다: '+setting.key+'는 이미 '+show(value)+'입니다.'};
  const risk=setting.risk?.(value,actor,old);
  if(risk&&input.confirm!==true)throw new AppError('confirmation_required','이 변경은 확인이 필요합니다: '+risk,409,false,{risk});
  const base={key:setting.key,actor:'설치 소유자 ('+via+')',requester:{kind:'owner'},runId:null,sessionId:null,old,new:value,reason:input.reason};
  try{await setting.write(value,old);}
  catch(error){
   await this.record({...base,status:'failed',error:error instanceof Error?error.message.slice(0,300):'알 수 없는 오류'});
   throw error instanceof AppError?error:invalid(error instanceof Error?error.message:'설정을 바꾸지 못했습니다.');
  }
  const now=await setting.read().catch(()=>value);
  await this.record({...base,new:now,status:'applied'});
  return {key:setting.key,old,new:now,changed:true,message:'변경했습니다: '+setting.key+' '+show(old)+' → '+show(now)};
  });
 }

 /** The checks every change passes first (who, value, permit) and the current value. */
 private async prepare(actor:SettingsActor,input:{key:string;value:unknown},ownerClient=false){
  const setting=await this.find(input.key);
  if(!ownerClient&&this.tier(setting).tier==='forbidden')throw new AppError('forbidden','이 설정은 소유자가 설정 화면 또는 CLI에서 직접 변경해야 합니다.',403);
  if(setting.readOnly)throw new AppError('forbidden','읽기 전용 설정입니다.',403);
  if(setting.ownerClientOnly&&!ownerClient)throw new AppError('forbidden','이 설정은 소유자가 설정 화면 또는 CLI에서 직접 변경해야 합니다.',403);
  if(setting.who==='owner'&&actor.kind!=='owner')throw new AppError('forbidden','"'+setting.key+'"는 웹 콘솔 소유자만 바꿀 수 있습니다. Discord 관리자는 다른 사람을 관리자로 지정하거나 해제할 수 없습니다.',403);
  if(input.value===undefined)throw invalid('바꿀 값(value)을 주세요. 허용 값: '+setting.values);
  const value=await setting.parse(input.value);
  const permit=setting.permit?.(value,actor);
  if(permit)throw new AppError('forbidden',permit,403);
  const old=await setting.read();
  if(!ownerClient&&setting.key==='agent.subagentModels'&&JSON.stringify(tierPins(value))!==JSON.stringify(tierPins(old))&&[...tierPins(value),...tierPins(old)].some(list=>list.length))throw new AppError('forbidden','정확한 계정의 등급 모델은 소유자가 설정 화면 또는 CLI에서 직접 바꿔야 합니다.',403);
  if(!ownerClient&&setting.key==='agent.subagentModels'){
   const top=(input:unknown)=>{const parsed=SubagentModels.safeParse(input);return parsed.success?parsed.data.top??'blocked':'blocked';};
   if(JSON.stringify(top(value))!==JSON.stringify(top(old)))throw new AppError('forbidden','고비용 모델 허용은 설정 화면 또는 CLI에서 직접 바꿔야 합니다.',403);
  }
  return {setting,value,old};
 }
 /** Revert only an applied change, using the same authorization and approval as a new edit. */
 async revert(run:NativeRunContext,input:{changeId:string;reason:string},options?:SettingCall):Promise<string>{
  this.requireActor(run);
  const entry=(await this.history(auditLimit)).find(item=>item.id===input.changeId&&item.status==='applied');
  if(!entry)throw new AppError('not_found','되돌릴 변경 기록이 없습니다.',404);
  return this.set(run,{key:entry.key,value:entry.old,reason:'되돌리기 '+input.changeId+': '+input.reason},options,{value:entry.new});
 }
 private requireActor(run:NativeRunContext):SettingsActor{
  const result=this.authorize(run);
  if('refusal' in result)throw new AppError('forbidden',result.refusal,403);
  return result.actor;
 }

 async set(run:NativeRunContext,input:{key:string;value:unknown;reason:string;confirm?:boolean|undefined},options?:SettingCall,revert?:{value:unknown}):Promise<string>{
  const actor=this.requireActor(run);
  const policy=settingTier(input.key);
  // Owner-authorized rows may be proposed by a manager; prepare is validation only. The original requester must remain authorized.
  const validator=policy?.tier==='approval'&&policy.ownerOnly?{kind:'owner' as const}:actor;
  const {setting,value,old}=await this.prepare(validator,input);
  if(revert&&!isDeepStrictEqual(old,revert.value))throw new AppError('conflict','현재 값이 기록과 달라 되돌릴 수 없습니다.',409);
  if(isDeepStrictEqual(old,value))return '바뀐 것이 없습니다: '+setting.key+'는 이미 '+show(value)+'입니다.';
  const classification=this.tier(setting),risk=setting.risk?.(value,actor,old);
  const {requester}=run.authority(),who=requesterLabel(requester);
  const base={id:randomUUID(),key:setting.key,actor:who,requester,runId:run.runId,sessionId:run.sessionId,old,new:value,reason:input.reason};
  if(classification.tier==='approval'||risk){
   const ownerOnly=actor.kind==='owner'||setting.who==='owner'||(classification.tier==='approval'&&classification.ownerOnly);
   const diff=JSON.stringify({key:setting.key,'이전 값':old,'새 값':value,요청자:who,확인:risk??(ownerOnly?'소유자 승인 필요':'요청자 승인 필요')},null,2);
   if(!options||!run.approveSetting||diff.length>8000)throw new AppError('confirmation_required','이 변경은 채팅 승인 카드 또는 소유자의 직접 설정 변경이 필요합니다.',409);
   await this.record({...base,status:'pending'});
   let approved=false;
   try{approved=await run.approveSetting({key:setting.key,diff,ownerOnly},options);}
   finally{if(!approved)await this.record({...base,status:'refused'});}
   if(!approved)throw new AppError('forbidden','설정 승인이 거절되었거나 만료되었습니다.',403);
  }
  return this.serialize(async()=>{
  const check=async()=>{
   options?.signal?.throwIfAborted();
   const currentActor=this.requireActor(run);
   const current=await this.prepare(validator,input);
   if(!isDeepStrictEqual(actor,currentActor)||!isDeepStrictEqual(current.old,old)||!isDeepStrictEqual(current.value,value))throw new AppError('conflict','승인 검토 중 설정 값 또는 요청 권한이 바뀌었습니다. 다시 요청하세요.',409);
   const problem=await current.setting.check?.(value);
   if(problem)throw invalid(problem);
   this.requireActor(run);
  };
  const session=await this.deps.agent.getSession(run.sessionId).then(value=>value,()=>undefined);
  const channel=session?.channel??'console';
  try{await check();}catch(error){
   await this.record({...base,status:'failed',error:error instanceof Error?error.message.slice(0,300):'설정 검증 실패'});
   throw error;
  }
  if(setting.defer?.(value,old,{channel})){
   await this.record({...base,status:'scheduled'});
   run.afterRun(async()=>{
    try{
     await setting.settle?.();
     await this.serialize(async()=>{await check();await setting.write(value,old);});
     await this.record({...base,new:await setting.read().catch(()=>value),status:'applied'});
     await this.clearScheduledFailure(setting.key);
    }catch(error){
     const reason=error instanceof Error?error.message.slice(0,300):'알 수 없는 오류';
     await this.record({...base,status:'failed',error:reason});
     await this.reportScheduledFailure({key:setting.key,error:reason,requester:who,sessionId:run.sessionId},session);
     this.deps.onError?.(error);
    }
   });
   return '예약했습니다: '+setting.key+' '+show(old)+' → '+show(value)+'\n이 작업이 끝나 답이 전달된 직후 적용됩니다(지금 적용하면 이 작업이나 답장이 끊기기 때문입니다). 요청자: '+who+' · 이유: '+input.reason+'\n감사 기록에 남겼습니다. 답변에서 무엇이 언제 바뀌는지 알리세요.';
  }
  try{await setting.write(value,old);}
  catch(error){
   await this.record({...base,status:'failed',error:error instanceof Error?error.message.slice(0,300):'알 수 없는 오류'});
   throw error instanceof AppError?error:invalid(error instanceof Error?error.message:'설정을 바꾸지 못했습니다.');
  }
  const now=await setting.read().catch(()=>value);
  await this.record({...base,new:now,status:'applied'});
  return '변경했습니다: '+setting.key+' '+show(old)+' → '+show(now)+'\n요청자: '+who+' · 이유: '+input.reason+'\n감사 기록에 남겼습니다. 답변에서 무엇이 바뀌었는지 알리세요.';
  });
 }
 /**
  * A scheduled change that failed when it was applied: the requester would otherwise never know (only the audit says 'failed').
  * Tell the conversation it came from (a Discord DM or channel; the console owner and Telegram/Slack requests reach the allowed
  * users' DMs) through the automations' notification path, and keep it so list/get show it to the agent in the next run.
  */
 private async reportScheduledFailure(failure:{key:string;error:string;requester:string;sessionId:string|null},session:{channel:string;externalRef?:string|null}|undefined){
  const entry:LastFailure={at:new Date().toISOString(),...failure};
  await this.deps.store.set(lastFailureFile,JSON.stringify(entry)).catch(error=>this.deps.onError?.(error));
  const ref=session?.channel==='discord'?session.externalRef??undefined:undefined;
  const channelId=ref&&/^\d{5,25}$/.test(ref)?ref:undefined;
  await this.deps.automations?.notifyOwner?.('⚠️ 설정 변경 실패: '+failure.key+' — '+failure.error+' (요청: '+failure.requester+'). 예약된 변경이 적용되지 않았습니다.',channelId?{channelId}:undefined).catch(error=>this.deps.onError?.(error));
 }
 private async clearScheduledFailure(key:string){
  const last=await this.lastFailure();
  if(last?.key===key)await this.deps.store.set(lastFailureFile,'').catch(error=>this.deps.onError?.(error));
 }
 /** The latest scheduled change that failed (until the same setting is changed successfully later), or null. */
 async lastFailure():Promise<LastFailure|null>{
  const text=await this.deps.store.get(lastFailureFile).catch(()=>undefined);
  try{return text?LastFailure.parse(JSON.parse(text)):null;}catch{return null;}
 }
 private failureLine(last:LastFailure|null,key?:string){
  return last&&(key===undefined||last.key===key)?'마지막 예약 변경 실패: '+last.key+' — '+last.error+' ('+last.at+', 요청: '+last.requester+')':null;
 }
 /** Journals one change (the event log and the settings audit file, newest 200). */
 private async record(entry:Omit<SettingsAuditEntry,'at'>){
  const full={id:randomUUID(),at:new Date().toISOString(),...entry};
  await this.deps.audit('agentos_settings.set',full).catch(error=>this.deps.onError?.(error));
  const next=this.auditing.then(async()=>{
   const items=(await this.history(auditLimit)).reverse();
   await this.deps.store.set(auditFile,JSON.stringify([...items,full].slice(-auditLimit)));
  });
  this.auditing=next.catch(()=>undefined);
  await next.catch(error=>this.deps.onError?.(error));
 }
}
