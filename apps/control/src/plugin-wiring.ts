import type {AgentTool} from '@earendil-works/pi-agent-core';
import {AppError,type Principal} from '@agent-os/contracts';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import type {Database} from '@agent-os/db';
import type {PluginHost} from './plugin-host.ts';
import type {NativeRunContext} from './native-requester.ts';
import {setPluginToolRisks} from './run-policy.ts';
import {hostPolicy,updateHostPolicy} from './host-approval-policy.ts';
import type {SettingsService} from './settings.ts';
import type {AgentToolSettings} from './agent-tools.ts';
import type {EverywhereDeps} from './settings-everywhere.ts';
import type {ActivitySource} from './activity-setting-rows.ts';
import type {CliAgentsSource} from './cli-agent-setting-rows.ts';
import type {EnvInfo} from './env-setting-rows.ts';

/*
 * Wiring of the plugin host and the W11 setting sources into the native agent and the settings catalogue (docs/plugins.md §11 I1,
 * docs/settings-everywhere.md §5). Kept out of main.ts so that file only calls these.
 */

/** The slice of NativeAgentService the plugin wiring wraps. */
export interface PluginAgentHost {
 runTools:(run:NativeRunContext)=>AgentTool[];
 extraGuide:(role:NativeRole)=>string;
 disabledTools:()=>ReadonlySet<string>;
}

/**
 * Gives every run the tools of the active plugins (only declared names and roles; the owner's switched-off tools stay out) and adds
 * their prompt guides. The declared risks go to the run policy, so guest/member runs classify plugin tools by them. main.ts calls it
 * right after plugins.start(), before the agent starts; the later installers (installAgentOSSettings included) add to the chain.
 */
export function installPluginAgent(agent:PluginAgentHost,host:Pick<PluginHost,'toolsFor'|'guidesFor'|'toolRisks'>):void{
 setPluginToolRisks(host.toolRisks());
 const tools=agent.runTools,guide=agent.extraGuide;
 agent.runTools=run=>[...tools(run),...host.toolsFor(run,{disabled:agent.disabledTools()})];
 agent.extraGuide=role=>guide(role)+host.guidesFor(role).filter(text=>text.trim()).map(text=>'\n'+text.trim()).join('');
}

/** The owner as the settings catalogue acts for (its own who/confirm rules already ran): never delegated. */
export async function catalogueOwner(db:Pick<Database,'sql'>):Promise<Principal>{
 const [row]=await db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;
 if(!row?.user_id)throw new AppError('unauthorized','소유자 계정이 아직 없습니다.',401);
 return {id:'owner:'+String(row.user_id),kind:'owner',permissions:['*'],prefixes:[]};
}

export interface EverywhereWiring {
 db:Pick<Database,'sql'|'tx'>;
 settings:Pick<SettingsService,'limits'|'updateLimits'>;
 activity?:ActivitySource|undefined;
 cliAgents?:CliAgentsSource|undefined;
 env:()=>EnvInfo;
}
/**
 * The sources of the settings that were web-only. `tools` is filled later with useTools (installAgentTools runs after the settings
 * catalogue is installed); the catalogue reads the object each time it lists, so a source set later still shows up.
 * Limits: SettingsService.updateLimits refuses delegated principals, so the catalogue passes the (non-delegated) owner principal.
 */
export function everywhereSources(input:EverywhereWiring):EverywhereDeps&{useTools(settings:AgentToolSettings,known:()=>ReadonlySet<string>):void}{
 const deps:EverywhereDeps&{useTools(settings:AgentToolSettings,known:()=>ReadonlySet<string>):void}={
  limits:{get:()=>input.settings.limits(),update:async limits=>input.settings.updateLimits(await catalogueOwner(input.db),limits)},
  hostPolicy:{
   get:()=>input.db.tx(sql=>hostPolicy(sql)),
   set:async(mode,revision)=>{const owner=await catalogueOwner(input.db);return input.db.tx(sql=>updateHostPolicy(sql,{mode,revision},owner.id));}
  },
  activity:input.activity,
  cliAgents:input.cliAgents,
  env:input.env,
  useTools(settings,known){deps.tools={disabled:()=>settings.disabled(),update:names=>settings.update({disabled:names},known())};}
 };
 return deps;
}
