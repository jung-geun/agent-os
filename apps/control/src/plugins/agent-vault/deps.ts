import type {AgentVault} from '../../native-memory.ts';
import type {AgentVaultService} from '../../agent-vault-service.ts';
import type {AgentVaultTools} from '../../agent-vault-tools.ts';
import type {LegacySources} from '../../agent-vault-import.ts';
import type {DreamStore} from '../../agent-vault-dream.ts';
import type {LightModelHost} from '../../light-model.ts';
import type {memoryTools} from '../../native-agent-tools.ts';
import type {AgentVaultUpdater} from '../../agent-vault-updater.ts';
import type {AgentVaultMaintenance} from '../../agent-vault-maintenance.ts';

/*
 * What Control gives the Agent Vault plugin besides the memory facade (service `agent.memory-provider`): the pieces that main.ts builds
 * today before it creates the vault (home folders, the old stores for the one-time import, the private store of the dream settings, the
 * light-model host). main.ts calls configureAgentVaultPlugin() once before PluginHost.start(); without it the plugin fails to activate
 * with a clear message and Control keeps running.
 */
export interface AgentVaultPaths {bundle:string;vaultPath:string;homePath:string}
export interface AgentVaultPluginDeps {
 /** `<AgentOS home>`: the vault lives in `<home>/native-agent/{vault,vault-home,vault-backups}` (unchanged). */
 home:string;
 /** `<home>/private`: the upload staging folder is `<privateDir>/tmp/agent-vault-uploads`. */
 privateDir:string;
 /** The user's own home (`homedir()`): `.agents/skills/agent-vault` is a bundle candidate and the dream redacts its path. */
 userHome:string;
 /** Old memory/knowledge stores for the owner's one-time import (`legacySources({memory,knowledge})`). */
 legacy?:LegacySources|undefined;
 /** The private store of the dream settings and state (main.ts: hostPrivate). */
 store:DreamStore;
 /** The agent whose light model tidies the memory; a function because the agent is created after the memory facade. */
 light:()=>LightModelHost;
 /** Database for `memory_search active_recall` (main runs only); without it active_recall answers "unavailable". */
 db?:NonNullable<Parameters<typeof memoryTools>[1]>['db']|undefined;
 /** Extra bundle folders tried first (main.ts: AGENTOS_VAULT_BUNDLE). */
 bundleCandidates?:readonly string[]|undefined;
 /** false when the core still builds its own memory tools over the facade (no duplicates). Default true. */
 registerTools?:boolean|undefined;
 /** Tests: a stand-in for the MCP client. */
 createVault?:((paths:AgentVaultPaths)=>AgentVault)|undefined;
 onError?:((error:unknown)=>void)|undefined;
 /** Tells the owner about a new Agent Vault release or an automatic update (main.ts: automations.notifyOwner). */
 notifyOwner?:((text:string)=>Promise<void>|void)|undefined;
 /** Tests: the hourly auto-update look is not started (default true). */
 autoUpdateTimer?:boolean|undefined;
}
export interface AgentVaultHandles {vault:AgentVault|undefined;service:AgentVaultService;tools:AgentVaultTools;dream:{close():Promise<void>};
 /** The AgentOS-managed bundle in <home>/tools/agent-vault (check, install/update, rollback), and the owner's 1.4/1.5 upkeep. */
 updater?:AgentVaultUpdater|undefined;maintenance?:AgentVaultMaintenance|undefined}

let deps:AgentVaultPluginDeps|null=null;
let handles:AgentVaultHandles|null=null;
export function configureAgentVaultPlugin(value:AgentVaultPluginDeps|null):void{deps=value;}
export function agentVaultPluginDeps():AgentVaultPluginDeps|null{return deps;}
export function setAgentVaultHandles(value:AgentVaultHandles|null):void{handles=value;}
/** The live vault objects while the plugin is on, else null (for core pieces that still hold the vault: migration, sandbox agents). */
export function agentVaultHandles():AgentVaultHandles|null{return handles;}

/**
 * A stable stand-in for AgentVaultTools (sandboxed agents, agents.ts) that follows the plugin: it answers only while the plugin is
 * on and has a vault; otherwise `handles` is false, which sends the call to the old store exactly as "no bundle" does today.
 */
export function liveAgentVaultTools():AgentVaultTools{
 const live={
  get available(){return handles?.tools.available??false;},
  handles:(name:string,args:unknown)=>handles?.tools.handles(name,args)??false,
  invoke:(...args:Parameters<AgentVaultTools['invoke']>)=>{if(!handles)throw new Error('Agent Vault 플러그인이 꺼져 있습니다.');return handles.tools.invoke(...args);}
 };
 return live as unknown as AgentVaultTools;
}
