import {sessionNavigationTools} from './native-session-navigation.ts';
import {collaborationOpened} from './collaboration-accounts.ts';
import {GoogleChatChannelService} from './google-chat-channel.ts';
import {registerGoogleChatRoutes} from './google-chat-routes.ts';
import {isMessengerRef} from '@agent-os/contracts/native-chat-channels';
import {CollaborationShares,registerCollaborationShareRoutes} from './collaboration-shares.ts';
import {CollaborationProjects,registerCollaborationProjectRoutes} from './collaboration-projects.ts';
import {CollaborationDevices,registerCollaborationDeviceRoutes} from './collaboration-devices.ts';
import {installMemberBoundary,memberAccess,registerCollaborationAccountRoutes} from './collaboration-routes.ts';
import {meetRealtimeFor} from './meet-realtime.ts';
import {meetTools} from './meet-tools.ts';
import {MeetRetention} from './meet-retention.ts';
import {MeetMinutes} from './meet-minutes.ts';
import {registerMeetHistoryRoutes} from './meet-history-routes.ts';
import {MeetQuestions} from './meet-questions.ts';
import {MeetListening} from './meet-listen.ts';
import {registerMeetListenRoutes} from './meet-listen-routes.ts';
import {MeetCalendar} from './meet-calendar.ts';
import {registerMeetRoutes} from './meet-routes.ts';
import {MessengerProjects} from './messenger-projects.ts';
import {ChannelDelivery} from './channel-delivery.ts';
import {readHostMemory} from './host-memory-admission.ts';
import {registerControlLatency} from './control-latency.ts';
import {configuredHostAliases} from './ssh-hosts.ts';
import {createHousekeeping} from './housekeeping-inventory.ts';
import {housekeepingTool,registerHousekeepingRoutes} from './housekeeping-routes.ts';
import {StorageCleaner} from './storage-clean.ts';
import {registerStorageCleanRoutes,registerStorageOperatorRoutes} from './storage-clean-routes.ts';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import staticFiles from '@fastify/static';
import {createReadStream} from 'node:fs';
import {assetContentTypes,staleAssetFinder} from './stale-assets.ts';
import websocket from '@fastify/websocket';
import {UpdateState} from '@agent-os/contracts/npm-package';
import {registerRequestLimits,trustedProxy} from './request-limits.ts';
import { fileURLToPath } from 'node:url';
import { stat,readFile,realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import {homedir} from 'node:os';
import {NextInputService,registerNextInputRoutes} from './next-input.ts';
import { z } from 'zod';
import { AppError } from '@agent-os/contracts';
import { Database, appendEvent } from '@agent-os/db';
import { controlListenHost, loadConfig, PrivateStore, updatePrivateConfig, type AppConfig } from './config.ts';
import { authAddresses, createAuth, type AuthService } from './auth.ts';
import { SettingsService, registerSettingsRoutes } from './settings.ts';
import { KnowledgeService } from '@agent-os/knowledge';
import { mainMemoryAction, registerKnowledgeRoutes } from './knowledge-routes.ts';
import { MemoryService, registerMemoryRoutes } from './memory.ts';
import { activeMaintenanceMarker, OperatorService, registerOperatorRoutes } from './operator.ts';
import { configureCompatibleProvider } from './compatible-provider.ts';
import { registerMcpRoutes } from './mcp.ts';
import { requestHeaders } from './settings.ts';
import {registerOwnerEventRoutes} from './owner-events.ts';
import { createSandboxRuntime, gatewayPaths, gatewaySupport, agentImageVolumes } from '@agent-os/runtime';
import { LibraryService, registerLibraryRoutes } from './library.ts';
import { LibraryMarketplaceService } from './library-marketplace.ts';
import { registerLibraryMarketplaceRoutes } from './library-marketplace-routes.ts';
import { TerminalService, registerTerminalRoutes } from './terminals.ts';
import { HostService, registerHostRoutes } from './host.ts';
import { bridgeConfiguration } from '../../host-bridge/src/config.ts';
import { AgentService, registerAgentRoutes } from './agents.ts';
import { ArtifactService, registerArtifactRoutes } from './artifacts.ts';
import { registerLocalMemoryRoutes } from './memory-routes-local.ts';
import {registerModelConnectionRoutes} from './model-connections.ts';
import {AntigravityModelConnectionService,registerAntigravityRoutes} from './antigravity-model-connections.ts';
import {OllamaConnectionService,registerOllamaRoutes} from './ollama-connections.ts';
import {registerNativeSubscriptionRoutes} from './native-subscription-routes.ts';
import {requireSupportedNodeRuntime} from '@agent-os/contracts/node-runtime';
import {createComputerService,assertComputerBackendUnoccupied} from './computer-service.ts';
import {BrowserSandboxService} from './browser-sandbox.ts';
import {registerBrowserRoutes} from './browser-routes.ts';
import {RealChromeBrowser} from './browser-chrome.ts';
import {registerVzSandboxRoutes} from './vz-sandbox-routes.ts';
import {RetiredMainFence} from './retired-main.ts';
import {assertRetiredMediaSettled} from './retired-media.ts';
import {ComputeBudgetService} from './compute-budget.ts';
import {SystemMetricsService,registerSystemMetricsRoutes} from './system-metrics.ts';
import {TaskManagerService} from './task-manager.ts';
import {registerTaskManagerRoutes} from './task-manager-routes.ts';
import {registerSystemMemoryRoutes} from './system-memory.ts';
import {AgentPrincipalService} from './agent-principal.ts';
import {ShellService,registerShellRoutes} from './shell.ts';
import {SharedDesktopService} from './shared-desktop.ts';
import {registerSharedDesktopRoutes} from './shared-desktop-routes.ts';
import {ScreenOverlay,installScreenOverlay} from './screen-overlay.ts';
import {setGuestHumanInput} from './computer-guest.ts';
import {registerScreenOverlayRoutes} from './screen-overlay-routes.ts';
import {DockerProxyService} from './docker-proxy.ts';
import {DockerHostService,recordedProtectedImages} from './docker-host.ts';
import {DockerEndpointRegistry} from './docker-endpoints.ts';
import {AgentSshIdentity} from './ssh-identity.ts';
import {ShellScreenService} from './shell-screen.ts';
import {ExternalAgentService,registerExternalAgentRoutes} from './external-agents.ts';
import {RemoteProposalService,registerRemoteProposalRoutes} from './external-agents-proposals.ts';
import {SshHostService,registerSshHostRoutes} from './ssh-hosts.ts';
import {registerShellScreenRoutes} from './shell-screen-routes.ts';
import {StandaloneControlService,registerStandaloneControlRoutes,revokeStandaloneControl,standaloneControlGrant,standaloneControlDescriptor,type StandaloneControlVmRevoke} from './standalone-control.ts';
import {AgentMigrationService} from './agent-migration.ts';
import {registerAgentMigrationRoutes} from './agent-migration-routes.ts';
import {OntologySources} from './ontology-sources.ts';
import {OntologyService} from './ontology-service.ts';
import {registerOntologyRoutes} from './ontology-routes.ts';
import {ontologyModelExtractor} from './ontology-model.ts';
import {SourceDevService} from './source-dev.ts';
import {AgentRoutineService,registerAgentRoutineRoutes} from './agent-routines.ts';
import {NativeAgentService} from './native-agent.ts';
import {backgroundSummary} from './light-model.ts';
import {MemoryFacade} from './memory-facade.ts';
import {agentVaultHandles,configureAgentVaultPlugin,liveAgentVaultTools} from './plugins/agent-vault/deps.ts';
import {legacySources} from './agent-vault-import.ts';
import {registerNativeAgentRoutes} from './native-agent-routes.ts';
import {ChatStartService,registerChatStartRoutes} from './chat-start.ts';
import {registerWebSearchRoutes} from './web-search-routes.ts';
import {connectionAnswerKeys,setAnswerKeys} from './native-web-answer.ts';
import {connectionKeys,NativeVoice,openAiApiConnections} from './native-voice.ts';
import {VoiceCalls} from './voice-calls.ts';
import {registerVoiceCallRoutes} from './voice-calls-routes.ts';
import {registerNativeVoiceRoutes} from './native-voice-routes.ts';
import {UpgradeService,detachedRunner,serveSwappedWebFiles} from './upgrade.ts';
import {systemGit,systemTar,type ReleaseWatcher} from './upgrade-releases.ts';
import {detectEnvironmentKind,ensureWorkspace} from './native-environment.ts';
import {ChromeTableRenderer} from './discord-table-image.ts';
import {DiscordChannelService,registerDiscordChannelRoutes} from './discord-channel.ts';
import {DiscordApprovals} from './discord-approvals.ts';
import {TelegramChannelService,registerTelegramChannelRoutes} from './telegram-channel.ts';
import {startAutomations} from './automation-setup.ts';
import {HooksGateway,registerHooksIngressRoutes} from './hooks-gateway.ts';
import {registerHooksRoutes} from './hooks-routes.ts';
import {installAgentOSSettings} from './agentos-settings-tool.ts';
import {installMcpServers} from './mcp-servers.ts';
import {SlackChannelService} from './slack-channel.ts';
import {registerSlackRoutes} from './slack-routes.ts';
import {ChannelPairing} from './channel-pairing.ts';
import {NativeStatusbarService} from './native-statusbar.ts';
import {registerMetricsRoutes} from './metrics-export.ts';
import {createMetricsHistory,registerMetricsHistoryRoutes} from './metrics-history.ts';
import {PrometheusCollector,collectorHooks,registerPrometheusRoutes} from './prometheus-service.ts';
import {migrateGeneration} from './generation-migrate.ts';
import {DiscordMcpApprovals} from './discord-mcp-approvals.ts';
import {DiscordRemoteApprovals} from './discord-remote-approvals.ts';
import {DiscordVmHostKeys} from './discord-vm-hostkeys.ts';
import {TelegramMcpApprovals} from './telegram-mcp-approvals.ts';
import {installCliAgents} from './cli-agents.ts';
import {readStoredConfig} from './native-agent-config.ts';
import {registerCliRoutes} from './cli-routes.ts';
import {RemoteCloneService} from './remote-clone.ts';
import {WorkspaceProjectService} from './workspace-projects.ts';
import {canonicalHome,localHostId} from './workspace-host.ts';
import {NativeExecService} from './native-exec.ts';
import {RemoteAccessService,registerRemoteAccessRoutes} from './remote-access.ts';
import {ApiTokenService,registerApiTokenRoutes} from './api-tokens.ts';
import {registerOpenAiBillingRoutes} from './openai-billing-routes.ts';
import {registerAnthropicBillingRoutes} from './anthropic-billing-routes.ts';
import {registerGeminiBillingRoutes} from './gemini-billing-routes.ts';
import {registerOllamaCloudReportingRoutes} from './ollama-cloud-reporting-routes.ts';
import {McpAgentTasks,McpClientService,externalAgentOwner,externalRoster,mcpTaskChanged,registerExternalAgentOwnerRoutes,registerMcpAgentRoutes} from './mcp-agent.ts';
import {registerA2aRoutes} from './a2a-agent.ts';
import {ExternalAgentAccess} from './external-agent-access.ts';
import {ExternalAgentTester} from './external-agent-test.ts';
import {configureSecretRefs,registerSecretRefRoutes} from './secret-ref.ts';
import {VoiceLive} from './native-voice-live.ts';
import {RemoteVmService} from './remote-vm.ts';
import {AgentTerminals,registerAgentTerminalRoutes} from './agent-terminals.ts';
import {installChatHistory} from './chat-history.ts';
import {ActivityService,ActivitySpans} from './activity.ts';
import {registerAgentOSSettingsRoutes} from './agentos-settings-routes.ts';
import {RestartService,detachedRestartRunner,registerRestartRoutes} from './agentos-restart.ts';
import {currentEdition,currentInstallMethod,describeEdition,ownInstallRoot} from './edition.ts';
import {createActivityProbe} from './activity-probe.ts';
import {registerActivityRoutes} from './activity-routes.ts';
import {DiskExplorer} from './disk-explorer.ts';
import {registerDiskExplorerRoutes} from './disk-explorer-routes.ts';
import {DiskScanDiagnostics,readDiskScanImpl} from './disk-scan-setting.ts';
import {DiskScans} from './disk-scan.ts';
import {installActivity} from './activity-tool.ts';
import {installAgentTerminals} from './agent-terminals-tool.ts';
import {registerRemoteVmRoutes} from './remote-vm-routes.ts';
import {installRemoteVm} from './remote-vm-tool.ts';
import {ProjectService} from './projects.ts';
import {installProjects} from './project-tools.ts';
import {ensureWorkspaceProjectWorktree} from './native-worktree.ts';
import {readWorktreePool,writeWorktreePool} from './native-worktree-tool.ts';
import {ProjectSidebarGroups} from './project-sidebar.ts';
import {registerProjectRoutes} from './projects-routes.ts';
import {ProjectImportService,importProjectFolder} from './project-imports.ts';
import {registerProjectImportRoutes} from './project-import-routes.ts';
import {ProjectDiscordLinks} from './project-discord.ts';
import {ProjectConversations} from './project-conversations.ts';
import {DiscordPlaceNames} from './chat-place-names.ts';
import {ProjectChecks} from './project-check.ts';
import {RemoteAgentService,registerRemoteAgentRoutes} from './remote-agents.ts';
import {PluginHost,currentPluginEnvironment} from './plugin-host.ts';
import {registerPluginRoutes} from './plugin-routes.ts';
import {devMode as detectDevMode,readDevEnabled} from './dev-mode.ts';
import {SshRemoteShell} from './remote-agents-ssh.ts';
import {installRemoteAgents} from './remote-agents-tool.ts';
import {registerVoiceLiveRoutes} from './native-voice-live-routes.ts';
import {SkillWorkshop,installSkillWorkshop,registerSkillWorkshopRoutes} from './skill-workshop.ts';
import {registerSkillRoutes} from './skill-import.ts';
import {installAgentTools} from './agent-tools.ts';
import {everywhereSources,installPluginAgent} from './plugin-wiring.ts';
import {registerOpenAiCompatRoutes} from './openai-compat-routes.ts';
import {ModelArena} from './model-arena.ts';
import {ArenaRecorder} from './model-arena-record.ts';
import {registerModelArenaRoutes} from './model-arena-routes.ts';
import {DiscordModelArena} from './model-arena-discord.ts';
import {ControlGeneration,EffectorFence,effectorsPreparingMessage,generationFromEnv,isLeaderProcess,leadership,registerGenerationRoutes} from './control-generation.ts';
import {AgentOSStatus,AgentOSVersionTracker,drainNote,readUpdateState} from './agentos-status.ts';
import {installAgentOSStatus} from './agentos-status-tool.ts';
import {KubernetesService} from './kubernetes.ts';
import {registerKubernetesRoutes} from './kubernetes-routes.ts';
import {installKubernetesTool} from './kubernetes-tool.ts';
import {publish as publishAutomationEvent} from './automation-events.ts';
import {installToolRules} from './native-tools-openclaw/policy.ts';
import {contentDestinations} from './content-destinations.ts';
import {checkAutomationContext} from './chat-history.ts';
import {installOpenClawRunTools,readMessageSettings} from './native-tools-openclaw/run-tools.ts';
import {sweepVoiceFolders} from './native-voice-local.ts';
import {reportRoutes} from './report-routes.ts';
import {DevHostService} from './dev-hosts.ts';
import {gitRepoSources,registerGitRepoRoutes} from './git-repos-routes.ts';
import {RemoteWatch,discoverRemotes} from './remote-watch.ts';
import {recordPipelinePoll,recordPipelineRequest} from './dev-pipeline-remote.ts';
import {recordPipelineDecision} from './dev-pipeline.ts';
import {DevPipelineForks} from './dev-pipeline-fork.ts';
import {registerDevPipelineRoutes} from './dev-pipeline-routes.ts';
import {RemoteGitWorkspaces,remoteGitProjects} from './remote-git-workspace.ts';
import {registerRemoteGitRoutes} from './remote-git-routes.ts';
import {registerDevHostRoutes} from './dev-hosts-routes.ts';
import {SshConnectionService,registerSshConnectionRoutes} from './ssh-connections.ts';
import {registerGitSourceRoutes} from './git-sources-routes.ts';
import {GitSourceService} from './git-sources.ts';
import {SecurityCheck} from './security-check.ts';
import {relaySession,SecurityFixes} from './security-fix.ts';
import {SecurityReviews} from './security-review.ts';
import {SecuritySchedule} from './security-schedule.ts';
import {registerSecurityRoutes,securityFixTool,securityTool} from './security-routes.ts';
import {installGitSources} from './git-sources-tool.ts';
import {installDevHosts} from './dev-hosts-tool.ts';
import {StudioStore} from './studio-store.ts';
import {registerStudioRoutes} from './studio-routes.ts';
import {registerStudioShareRoutes} from './studio-share-routes.ts';
import {StudioShares} from './studio-shares.ts';
import {installViewerGate,isViewerUrl,registerStudioViewerRoutes} from './studio-viewer-routes.ts';
import {installStudio} from './studio-tools.ts';
import {safety} from './safety-runtime.ts';
import {ResetPassService,installResetPasses} from './reset-passes.ts';
import {CliAccountRegistry,registerCliAccountRoutes} from './cli-accounts.ts';
import {CliAccountTaskPanes,registerCliAccountPaneRoutes} from './cli-account-panes.ts';
import {registerResetPassRoutes} from './reset-pass-routes.ts';
import {QuotaControlService,windowOpenRecorder} from './quota-control.ts';
import {registerQuotaControlRoutes} from './quota-control-routes.ts';
import {WindowOpener,windowClaims} from './window-opener.ts';
export interface Control { app:FastifyInstance;db:Database;auth:AuthService;config:AppConfig;agentPrincipals:AgentPrincipalService;shell:ShellService;shellScreen:ShellScreenService;/** Generation mode only (AGENTOS_GENERATION_ID): this Control's generation; it listens on generation.identity.port. */generation?:ControlGeneration;/** A signal told Control to stop: called at once, before `close` (NativeAgentService.prepareExit). */prepareExit():void;close():Promise<void> }
export async function createControl(config:AppConfig,options:{webRoot?:string}={}):Promise<Control>{
 requireSupportedNodeRuntime();
 if(await new PrivateStore(config.privateDir).get('main-restore-pending'))throw new AppError('restore_incomplete','Complete native main restoration before starting services',503);
 if(config.dockerContext){process.env.DOCKER_CONTEXT=config.dockerContext;delete process.env.DOCKER_HOST;}
 const db=new Database(config.databasePath);await db.sql`SELECT 1`;
 const app=Fastify({bodyLimit:1048576,logger:{level:'info',redact:['req.headers.authorization','req.headers.cookie','req.body','res.headers.set-cookie'],serializers:{req:(request:FastifyRequest)=>({method:request.method,url:request.url.split('?')[0],hostname:request.hostname,remoteAddress:request.ip})}},trustProxy:trustedProxy});
 const webDir=options.webRoot??fileURLToPath(new URL('../../web/dist/',import.meta.url));
 // Set once sign-in exists below; until then no request counts as the owner's.
 let ownerSignedIn:(headers:Headers)=>Promise<boolean>=async()=>false;
 // Before any other hook or route: a viewer of a shared artifact (studio-viewer-routes.ts) reaches the routes under /shared and no other,
 // the member routes included (their boundary would answer it otherwise).
 installViewerGate(app);
 installMemberBoundary(app,webDir,()=>collaborationOpened(db.sql),headers=>ownerSignedIn(headers));
 const latency=registerControlLatency(app);
 const shutdownFailures:unknown[]=[];
 const settleShutdown=async(work:()=>Promise<unknown>)=>{try{await work();}catch(error){shutdownFailures.push(error);}};
 try{
 app.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string'},(_request,body,done)=>done(null,body));
 await registerRequestLimits(app,()=>({auth,agentPrincipals}));
 // Set before any route: a route takes the error handler in force when it is registered, and routes are registered early now
 // (the plugin host awaits its scopes), so a handler set later left them on Fastify's default body ({statusCode,error,message}).
 app.setErrorHandler((error,request,reply)=>{if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input',message:'Request validation failed',retryable:false,details:error.issues}});if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message,retryable:error.retryable,details:error.details}});if(error instanceof Error&&'code' in error&&error.code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:{code:'payload_too_large',message:'Request body exceeds this route limit',retryable:false}});request.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Request failed');return reply.code(500).send({error:{code:'internal_error',message:'Internal operation failed',retryable:false}});});
 /*
  * Generation mode (control-generation.ts, docs/zero-downtime-update.md): the supervisor of a release-bundle install starts Control as
  * a "generation" (AGENTOS_GENERATION_ID/PORT/ROLE) on an internal port behind its router on controlPort. Services that must run once
  * per installation follow the leader lease (chat channels start and stop with it; cron, feeds, watchers and recorders check it per
  * tick), and a generation started while another one lives leaves the host effectors to that one until it ends (EffectorFence).
  * Outside generation mode `generation` is undefined and everything below behaves as before.
  */
 const ownRoot=await realpath(fileURLToPath(new URL('../../../',import.meta.url)));
 const sourceVersion=await readFile(join(ownRoot,'package.json'),'utf8').then(text=>String((JSON.parse(text) as {version?:unknown}).version??'0.0.0'),()=>'0.0.0');
 const generationIdentity=generationFromEnv(process.env,{version:sourceVersion,root:ownRoot,port:config.controlPort});
 // A zero-downtime switch does not restart through the supervisor (which migrates for a full start): the new generation applies its own
 // pending migrations — additive only, after a database copy — before anything reads its tables (generation-migrate.ts).
 if(generationIdentity){const migrated=await migrateGeneration(db,{databasePath:config.databasePath,privateDir:config.privateDir,version:generationIdentity.version});if(migrated.applied.length)app.log.info({migrations:migrated.applied,snapshot:migrated.snapshot},'Generation applied new database migrations');}
 const generation=generationIdentity?new ControlGeneration(db,generationIdentity,generationIdentity.role,new PrivateStore(config.privateDir),{onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Control generation reported a problem')}):undefined;
 const othersAlive=generation?[...await generation.registry.alive()].filter(id=>id!==generation.id).length:0;
 const effectors=new EffectorFence(othersAlive===0);effectors.alone=othersAlive===0;
 if(generation){leadership.isLeader=()=>generation.gate.leader;generation.server=app.server;app.log.info({generation:generation.id,role:generation.role,others:othersAlive},othersAlive?'Generation mode: another generation lives; host effectors wait until it ends':'Generation mode');}
 // Host effector routes answer "preparing" while another generation still owns the effectors (docs/zero-downtime-update.md §5, Q2).
 app.addHook('onRequest',async request=>{if(effectors.blocks(request.method,request.url))throw new AppError('service_unavailable',effectorsPreparingMessage,503,true);});
 await app.register(websocket,{options:{maxPayload:2*1024*1024}});
 // The web build served (its entry script, read once from index.html) goes with every API answer, so a page left open across an update
 // notices it runs an older build and reloads (apps/web/src/web-version.ts). The page itself is never cached, so a reload brings the new build.
 let webEntry:Promise<string|null>|undefined;
 const servedWebEntry=()=>webEntry??=readFile(join(webDir,'index.html'),'utf8').then(text=>/assets\/index-[A-Za-z0-9_-]+\.js/.exec(text)?.[0]??null,()=>null);
 app.addHook('onSend',async(request,reply,payload)=>{
  // A personal console is never a search result, whatever address it is published on. The viewers' pages say so themselves.
  if(!reply.hasHeader('x-robots-tag'))reply.header('x-robots-tag','noindex, nofollow, noarchive, nosnippet');
  if(request.url.startsWith('/api/')){const entry=await servedWebEntry();if(entry)reply.header('x-agentos-web',entry);}
  // The viewers' pages set their own, stricter headers (no-store).
  else if(!isViewerUrl(request.url)&&reply.getHeader('cache-control')!=='no-store'&&String(reply.getHeader('content-type')??'').startsWith('text/html'))reply.header('cache-control','no-cache');
  return payload;
 });
 const agentPrincipals=new AgentPrincipalService(db,config.origin);agentPrincipals.install(app,{webRoot:webDir});
 const ownerAuth=await createAuth(config,db),auth=agentPrincipals.wrapAuth(ownerAuth);
ownerSignedIn=headers=>auth.ownerPrincipal(headers).then(()=>true,()=>false);
const hostPrivate=new PrivateStore(config.privateDir);
// Plugins (plugin-host.ts, docs/plugins.md): first-party apps under apps/control/src/plugins/<id>. Routes are registered once here
// under /api/plugins/<id> behind an on/off gate; a plugin that fails to load or start is marked failed and Control goes on.
// Development mode (dev-mode.ts) gates the dev-only agent-upgrade plugin. The capability services (`pluginServices`) are filled as the core
// services are created below; plugins.start() runs once they all exist (right after the native agent is built).
const pluginServices:Record<string,unknown>={};
const devState=detectDevMode({installRoot:ownInstallRoot,env:process.env,installMethod:currentInstallMethod(),settings:{enabled:await readDevEnabled(hostPrivate)}});
const plugins=new PluginHost({privateStore:hostPrivate,dataRoot:join(config.home,'plugin-data'),environment:currentPluginEnvironment(devState.active),devMode:{active:devState.active,reasons:devState.reasons},auth:ownerAuth,logger:app.log,services:pluginServices});
await plugins.load();plugins.register(app);registerPluginRoutes(app,{plugins,auth:ownerAuth});
// Remote VMs (remote-vm*.ts): set where the SSH host service exists, used again for the remote_vm tool after automations.
let remoteVms:RemoteVmService|undefined;
let remoteAgents:RemoteAgentService|undefined;
let sshServers:SshHostService|undefined;
// Remote access (remote-access.ts): strips trusted-proxy identity headers from every request and, when the owner enabled it, signs in an allowlisted Tailscale/Cloudflare Access identity.
const remoteAccess=await new RemoteAccessService({db,auth:ownerAuth,store:hostPrivate,config,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},writePublicOrigin:value=>updatePrivateConfig({publicUrl:value},config.home),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Remote access reported a problem')}).load();remoteAccess.install(app);
 let ontologySources:OntologySources|undefined,ontology:OntologyService|undefined;
 let routines:AgentRoutineService|undefined;
 await assertComputerBackendUnoccupied(db.sql,config.computerBackend);
 const vzSandbox=createComputerService(config.home,db.sql,{dockerContext:config.dockerContext,backend:config.computerBackend});
 vzSandbox.validateActor=async actor=>{
  if(actor.kind!=='main'||!actor.id.startsWith('external:')||!z.string().uuid().safeParse(actor.id.slice(9)).success)throw new AppError('forbidden','등록된 주 에이전트 연결이 필요합니다.',403);
  const grant=await standaloneControlGrant(hostPrivate,actor.id.slice(9));
  if(!grant?.capabilities.includes('vm:use'))throw new AppError('forbidden','현재 vm:use 권한이 승인된 연결이 필요합니다.',403);
 };
 const revokeVmActor:StandaloneControlVmRevoke=actor=>vzSandbox.revokeActor(actor);
 const invalidateControlEvidence=async(id:string)=>{await ontologySources?.invalidateNative('control',id);};
 const externalAgents=new ExternalAgentService(hostPrivate,{revokeControl:id=>revokeStandaloneControl(hostPrivate,id,revokeVmActor),invalidateEvidence:async id=>{
  const grant=await standaloneControlGrant(hostPrivate,id);
  const results=await Promise.allSettled([ontologySources?.invalidateNative('external',id),...grant?.capabilities.length?[]:[invalidateControlEvidence(id)]]);
  const failure=results.find(result=>result.status==='rejected');if(failure?.status==='rejected')throw failure.reason;
 }});registerExternalAgentRoutes(app,{externalAgents,auth});
 const remoteProposals=new RemoteProposalService(db,externalAgents);registerRemoteProposalRoutes(app,{proposals:remoteProposals,auth});
 const sshHosts=new SshHostService(db,{store:hostPrivate,privateDir:config.privateDir,identity:new AgentSshIdentity(config.privateDir)});sshServers=sshHosts;registerSshHostRoutes(app,{ssh:sshHosts,auth});remoteVms=new RemoteVmService({store:hostPrivate,db,ssh:sshHosts,notifyOwner:text=>automations.notifyOwner(text)});registerRemoteVmRoutes(app,{remoteVms,auth});
 remoteAgents=new RemoteAgentService({store:hostPrivate,shell:new SshRemoteShell(sshHosts),legacy:externalAgents,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}});registerRemoteAgentRoutes(app,{remoteAgents,auth});
 const externalEvidence=externalAgents.ontologyReader();
 const controlEvidence={describe:(id:string)=>standaloneControlDescriptor(hostPrivate,id)};
 registerOwnerEventRoutes(app,{auth,db});
 const shell=new ShellService(db);registerShellRoutes(app,{shell,auth,origin:config.origin,draining:()=>generation?.draining()??false});
 // Draining: shell streams reconnect to the active generation (otherwise reports there answer 409 until this one exits).
 if(generation)generation.releaseOnDrain.push(()=>{shell.releaseTransports();});
 const sharedDesktop=new SharedDesktopService(db);
 registerSharedDesktopRoutes(app,{shared:sharedDesktop,auth});
 const screenOverlay=new ScreenOverlay(sharedDesktop,hostPrivate);
 registerScreenOverlayRoutes(app,{overlay:screenOverlay,auth});
 screenOverlay.observeComputerInput(vzSandbox);
 setGuestHumanInput(id=>screenOverlay.humanPaused('computer',id));
 // The Docker app and its /api/docker* routes are the docker plugin (plugins/docker); the proxy stays core (old Docker agents use it).
 const docker=new DockerProxyService({db,context:config.dockerContext});
 pluginServices.docker={proxy:docker,createHost:()=>new DockerHostService(docker,{endpoints:new DockerEndpointRegistry(config.privateDir,{sshHosts}),protectedImages:()=>recordedProtectedImages(db),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}})};
 const settings=new SettingsService(db,config);registerSettingsRoutes(app,{settings,auth});
 const models=new AntigravityModelConnectionService(join(config.privateDir,'model-providers'),{antigravity:{canReadQuota:()=>!generation||generation.gate.leader&&effectors.ready&&effectors.alone}});
 registerModelConnectionRoutes(app,{models,auth});registerAntigravityRoutes(app,{models,auth});
 const quotaPolling={name:'antigravity-quota',start:()=>models.antigravity.startUsagePolling(error=>app.log.warn({errorName:error instanceof Error?error.name:'UnknownError'},'Antigravity 한도 자동 갱신 실패')),stop:()=>models.antigravity.stopUsagePolling()};
 if(generation)generation.gate.add(quotaPolling);
 else app.addHook('onReady',async()=>{quotaPolling.start();});
 app.addHook('preClose',async()=>{await settleShutdown(()=>models.antigravity.close());});
 const ollama=new OllamaConnectionService(models,{privateRoot:join(config.privateDir,'model-providers'),store:hostPrivate});registerOllamaRoutes(app,{ollama,auth});
 // Remote agents may receive one of these API-key connections (remote-agents-models.ts); the key is read only when an approved plan runs.
 remoteAgents?.useModels(models);
const operator=new OperatorService(db);operator.maintenanceMarker=()=>activeMaintenanceMarker(settings.store);operator.onRecoveryError=error=>app.log.warn({errorName:error instanceof Error?error.name:'UnknownError'},'Could not reopen admission after maintenance');operator.effectorsOwned=()=>effectors.ready;operator.sharedAdmission=()=>effectors.alone;await registerOperatorRoutes(app,{operator,store:settings.store});
 app.addHook('preClose',async()=>{
  // A browser can leave a half-finished socket that Node never classifies as idle, which would hold server.close() forever.
  // Streams and owned work settle first; connections still open after this bounded grace are closed so shutdown always completes.
  setTimeout(()=>app.server.closeAllConnections(),15_000).unref();
  await settleShutdown(async()=>{await routines?.close();});
  await settleShutdown(async()=>{await ontology?.close();});await settleShutdown(()=>externalAgents.close());await settleShutdown(async()=>{await remoteAgents?.close();});await settleShutdown(()=>sshHosts.close());await settleShutdown(()=>operator.quiesce({shutdown:true}));
  await settleShutdown(()=>assertRetiredMediaSettled(db,config));
 });
 const knowledge=new KnowledgeService(db,{vault:config.vault,embeddingApiKey:async()=>{const [provider]=await db.sql`SELECT state FROM provider_bindings WHERE name='openai'`;return provider?.state==='disabled'?undefined:settings.store.get('openai-api-key');},ontologySourceCurrent:async source=>{try{const current=source.kind==='external'?await externalEvidence.describe(source.native_id):source.kind==='control'?await controlEvidence.describe(source.native_id):null;return current!==null&&current.enabled&&current.incarnation===source.incarnation;}catch{return false;}}});
 registerKnowledgeRoutes(app,{knowledge,auth});
 registerMcpRoutes(app,{auth,knowledge,config});
 const memory=new MemoryService(db,config,settings.store);registerMemoryRoutes(app,{memory,auth});
// The default memory and knowledge base of every agent is Agent Vault when its bundle is on this machine: `AGENTOS_VAULT_BUNDLE`, a copy under <home>/tools, or the user's installed skill. Its vault lives in <home>/native-agent, which backups include.
// The old shared memory (Mem0) and knowledge (ontology) stores stay as the fallback without the bundle and as the source of the owner's one-time import.
// The Library the skill workshop publishes approved drafts to (set below when the sandbox runtime starts).
let workshopLibrary:LibraryService|undefined;
// Agent Vault is a plugin (plugins/agent-vault): it builds the vault, its service, routes, uploads and the daily memory tidying, and hands
// the vault to this core memory facade while it is on. The native agent, the activity journal and the sandbox agents go through the
// facade (or liveAgentVaultTools); the memory tools stay core (registerTools:false) so there is one set of them.
const memoryFacade=new MemoryFacade();
pluginServices['agent.memory-provider']=memoryFacade;
configureAgentVaultPlugin({home:config.home,privateDir:config.privateDir,userHome:homedir(),legacy:legacySources({memory,knowledge}),store:hostPrivate,light:()=>nativeAgent,
 bundleCandidates:[process.env.AGENTOS_VAULT_BUNDLE??''].filter(Boolean),registerTools:false,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Memory tidying reported a problem'),
 notifyOwner:text=>automations.notifyOwner(text)});
const vaultTools=liveAgentVaultTools();
 operator.add({pause:()=>knowledge.stop(),resume:()=>knowledge.start()});
 ontologySources=new OntologySources(db,{external:externalEvidence,control:controlEvidence,knowledge,artifactRoot:join(config.home,'artifacts'),validateModelSelection:async(connectionId,modelId)=>{const available=await models.models(connectionId);if(!available.items.some(item=>item.id===modelId))throw new AppError('model_unavailable','승인할 모델을 해당 연결에서 찾을 수 없습니다.',422);}});
 ontology=new OntologyService(db,{knowledge,sources:ontologySources,modelExtract:ontologyModelExtractor(models)});
 registerOntologyRoutes(app,{ontology,auth:ownerAuth});operator.add(ontology);
 const runtime=await createSandboxRuntime({gateway:config.gatewayUrl,tlsDir:gatewayPaths({home:config.home,privateDir:config.privateDir,port:config.gatewayPort}).tlsDir,command:['/usr/local/bin/node','--import','/opt/agent-os/node_modules/tsx/dist/loader.mjs','/opt/agent-os/packages/runner/src/main.ts']});
 // Old Docker agents: their image and volumes only where the sandbox gateway exists (macOS); elsewhere imageDigest is null and the store refuses.
 const {imageDigest,volumes}=await agentImageVolumes(runtime);
 if(imageDigest)await db.sql`INSERT INTO settings(key,value) VALUES('agent_image',${db.sql.json(imageDigest)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
 let agents:AgentService;
 const library=new LibraryService(db,config,volumes,{resolveProfile:profile=>models.resolveProfile(profile)});workshopLibrary=library;registerLibraryRoutes(app,{library,auth});
 registerLibraryMarketplaceRoutes(app,{marketplace:new LibraryMarketplaceService(db,config,library),auth});
 const [ownerRow]=await db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;if(ownerRow?.user_id)await library.seedDefaults({id:'owner:'+ownerRow.user_id,kind:'owner',permissions:['*'],prefixes:[]});
 const host=new HostService(db,await bridgeConfiguration(config.home,'http://127.0.0.1:'+config.controlPort));await host.initialize();registerHostRoutes(app,{host,auth});
 // SSH connections that are switched off (설정 › SSH 연결): refused before the bridge runs them, and stopped when they run.
 host.sshAllowed=(id,label,alias)=>sshHosts.allowed(id,label,alias);sshHosts.onOff(id=>{void host.stopResource(id).catch(error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'A host operation on a switched-off SSH connection could not be stopped'));});sshHosts.watch();
 const terminals=new TerminalService(db,runtime,{getSandboxRef:id=>agents.getSandboxRef(id)});registerTerminalRoutes(app,{terminals,auth,origin:config.origin});
 const artifacts=new ArtifactService(db,join(config.home,'artifacts'));registerArtifactRoutes(app,auth,artifacts);
 agents=new AgentService(db,config,{runtime,library,host,terminals,knowledge,memory,vaultTools,volumes,store:settings.store,artifacts,models,docker});registerAgentRoutes(app,{agents,auth});registerLocalMemoryRoutes(app,{auth,agents});registerNativeSubscriptionRoutes(app,{agents,auth});
 const sourceDev=new SourceDevService({db,home:config.home,privateDir:config.privateDir,artifactsDir:join(config.home,'artifacts'),volumes,spawn:(authority,input,journal,hooks)=>agents.orchestration.mainSource(authority,input,journal,hooks),connections:async()=>(await models.connections()).items.filter(item=>item.status==='configured').map(item=>({id:item.id,providerId:item.providerId,label:item.label,models:item.models.map(model=>model.id)}))});
 if(effectors.ready)await sourceDev.recover();// its /api/source-dev* routes are the agent-upgrade plugin's (dev only); generation mode beside another generation: later (openHostEffectors)
 const retirement=new RetiredMainFence(db,config,runtime);operator.setRetirementFence(()=>retirement.assertStopped());operator.setRetiredMediaFence(()=>assertRetiredMediaSettled(db,config));
 if(ownerRow?.user_id)await db.sql`UPDATE owner_settings SET setup_complete=true WHERE singleton AND user_id=${ownerRow.user_id}`;
 const screenImage=z.object({image:z.string().min(1)}).parse(JSON.parse(await readFile(new URL('../../../infra/image-identities.json',import.meta.url),'utf8'))['desktop-gui']).image;
 const shellScreen=new ShellScreenService(db,{home:config.home,controlPort:config.controlPort,origin:config.origin,image:screenImage,dockerContext:config.dockerContext,principals:agentPrincipals,humanActivity:()=>sharedDesktop.ownerActivityAt()});
 if(effectors.ready)try{await shellScreen.initialize();}catch(error){app.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Optional AgentOS screen recovery remains fenced; future screen requests must verify the durable allocation before admission');}
 registerShellScreenRoutes(app,{screen:shellScreen,auth});
 shellScreen.computer=screenOverlay.observeScreen(invocation=>({kind:'native',id:invocation.nativeExecutionRunId}),shellScreen.computer.bind(shellScreen));
const browserSandbox=new BrowserSandboxService({home:config.home,dockerContext:config.dockerContext});
if(effectors.ready)try{await browserSandbox.initialize();}catch(error){app.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'AgentOS browser could not confirm a clean state; it is started only after a fresh image and capacity check');}
// The native agent's browser: agent-browser driving the real Google Chrome (dedicated profile under <home>/browser), falling back to the sandbox.
const realChrome=new RealChromeBrowser({home:config.home,protectedRoots:[config.privateDir],blockedOrigins:[config.origin,'http://127.0.0.1:'+config.controlPort,'http://localhost:'+config.controlPort],fallback:(input,signal)=>browserSandbox.agentAction({actor:{kind:'main',id:'native-agent'},assertCurrent:async()=>{}},input,signal)});
registerBrowserRoutes(app,{browser:browserSandbox,engine:realChrome,live:realChrome,auth,origin:config.origin});
operator.add({pause:()=>browserSandbox.pause(),resume:()=>browserSandbox.resume()},{effector:true});
operator.add({pause:()=>realChrome.pause(),resume:()=>realChrome.resume()},{effector:true});
// Effectors this generation never owned (another generation used them the whole time) are not stopped by its shutdown.
app.addHook('preClose',async()=>{if(!effectors.ready)return;await settleShutdown(()=>browserSandbox.close());await settleShutdown(()=>realChrome.close());});
const liveRoot=fileURLToPath(new URL('../../../',import.meta.url)),agentWorkspace=await realpath(await ensureWorkspace(config.home));
const upgrade=new UpgradeService({liveRoot,privateDir:await realpath(config.privateDir),workspaceRoot:agentWorkspace,spawnRunner:detachedRunner(liveRoot,config.home)});
// The upgrade service, its runner, restart hooks, Discord approval cards and the swapped web files stay core. Proposals (agentos_upgrade,
// /api/upgrade/:id/approve|reject) and /api/source-dev* are the dev-only agent-upgrade plugin (plugins/agent-upgrade); release tags and
// the routes to follow and undo an upgrade (/api/upgrade, /:id, /:id/revert, /releases*) are the agent-update plugin, on every source
// install with or without development mode (production is updated only by tags, docs/release.md).
serveSwappedWebFiles(app,join(liveRoot,'apps/web/dist'));
pluginServices['host-bridge:agent-upgrade']={upgrade,sourceDev,
 agentAction:async(input:Parameters<UpgradeService['agentAction']>[0],context:{sessionId:string;runId:string})=>{const result=await upgrade.agentAction(input);if(input.action==='propose')approvals.proposed(result,context);return result;}};
// Stable release tags (vX.Y.Z) of the install's git origin are watched and applied through the same runner (agent-update plugin).
// AGENTOS_RELEASE_REMOTE overrides the remote and AGENTOS_RELEASE_INTERVAL_HOURS the period (default 6 h); upgrade.autoRelease=false (stored on a new install) only reports.
const releaseInterval=Number(process.env.AGENTOS_RELEASE_INTERVAL_HOURS);
let releases:ReleaseWatcher|null=null;
pluginServices['host-bridge:release-update']={upgrade,onReleases:(watcher:ReleaseWatcher|null)=>{releases=watcher;},
 releases:{liveRoot,home:config.home,privateDir:await realpath(config.privateDir),git:systemGit(homedir()),extract:systemTar(homedir()),remote:process.env.AGENTOS_RELEASE_REMOTE||null,
  ...Number.isFinite(releaseInterval)&&releaseInterval>=0.25&&releaseInterval<=24*7?{intervalHours:releaseInterval}:{},onError:(error:unknown)=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Release check failed')}};
// npm installs: the daily update check is the agent-update plugin (plugins/agent-update), applied only by the owner (`agentos update`).
// Feeds (plugins/feeds): the agent for summaries and the owner notice path (automations' notify, created later: read at call time).
pluginServices['host-bridge:feeds']={summarize:(system:string,content:string,signal:AbortSignal)=>nativeAgent?backgroundSummary(nativeAgent,system,content,signal):Promise.resolve(''),notify:(text:string)=>automations.notifyOwner(text)};
pluginServices['host-bridge:package-update']={home:config.home,store:hostPrivate,onError:(error:unknown)=>app.log.warn({err:error},'npm update check failed')};
// Owner approvals (upgrade proposals) are also asked in Discord: in the conversation whose run proposed, else the owner's DM.
const approvals=new DiscordApprovals(hostPrivate,upgrade,{publicUrl:config.publicUrl,sessionChannel:async id=>{const session=await nativeAgent.getSession(id).catch(()=>null);return session?.channel==='discord'&&!isMessengerRef(session.externalRef)?session.externalRef??null:null;},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Discord approvals reported a problem')});
let arenaNotice=async()=>{};
const arena=new ModelArena({store:{get:name=>hostPrivate.get(name),set:(name,value)=>hostPrivate.setAtomic(name,value)},leader:()=>effectors.ready&&effectors.alone&&isLeaderProcess(),connections:()=>models.arenaConnections(),notify:()=>arenaNotice(),onError:()=>app.log.warn('Arena 데이터 확인 실패: 기존 표와 스냅샷을 유지합니다.')});
const arenaRecorder=new ArenaRecorder(db,arena);
const nativeAgent=new NativeAgentService(db,{arenaObserve:input=>arenaRecorder.start(input),memoryPressure:async()=>(await readHostMemory()).level!==1,home:config.home,workspaceRoot:agentWorkspace,memory:memoryFacade,protectedRoots:[await realpath(config.privateDir)],environment:await detectEnvironmentKind(),models,store:hostPrivate,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},browser:(input,signal)=>{effectors.assert();return realChrome.agentAction(input,signal);},...generation?{generation}:{},onError:error=>app.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Native agent could not record an event')});
nativeAgent.delivery=new ChannelDelivery(db,()=>app.log.warn('Chat final delivery pending or unconfirmed'));
// Plugins start once every service they get exists, before the agent takes runs (memory provider, plugin tools), so a run continued
// after an upgrade restart already has agentos_upgrade. Their tools and prompt guides (agentos_upgrade in dev mode, agentos_update everywhere).
await plugins.start();installPluginAgent(nativeAgent,plugins);
await nativeAgent.start();registerNativeAgentRoutes(app,{agent:nativeAgent,auth:ownerAuth});void sweepVoiceFolders();const nativeVoice=new NativeVoice({store:settings.store,root:join(config.home,'native-agent','voice'),keys:connectionKeys(join(config.privateDir,'model-providers'),()=>settings.store.get('openai-api-key')),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Voice backend reported a problem')});nativeAgent.voice=nativeVoice;registerNativeVoiceRoutes(app,{voice:nativeVoice,db,auth:ownerAuth});const voiceLive=new VoiceLive({voice:nativeVoice,store:settings.store,privateRoot:join(config.privateDir,'model-providers')});registerVoiceLiveRoutes(app,{live:voiceLive,agent:nativeAgent,auth:ownerAuth});setAnswerKeys(connectionAnswerKeys(join(config.privateDir,'model-providers')));registerWebSearchRoutes(app,{auth:ownerAuth,store:hostPrivate});configureSecretRefs({protectedRoots:[config.privateDir]});registerSecretRefRoutes(app,{auth:ownerAuth});operator.add({pause:()=>nativeAgent.pauseForOperator(),resume:()=>nativeAgent.resume()});nativeAgent.operatorMaintenance=()=>operator.maintenance();nativeAgent.recoverOperatorAdmission=()=>operator.retryRecovery();operator.onAdmissionOpened=()=>{void nativeAgent.resume();};
// Voice calls (docs/voice-calls.md): off until the owner switches them on; the paid Realtime engine only with a connection the owner chose.
const voiceCalls=new VoiceCalls({store:settings.store,voice:nativeVoice,connections:openAiApiConnections(join(config.privateDir,'model-providers')),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Voice calls reported a problem')});registerVoiceCallRoutes(app,{calls:voiceCalls,auth});
const channelPairing=new ChannelPairing(hostPrivate,{onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Channel pairing reported a problem')});
// Generation mode: the chat channels connect on the leader generation only (started and stopped with the lease, below).
// Channel, category and server names as Discord has them now (chat-place-names.ts): sessions show them, the web reads again on a rename.
const discordPlaces=new DiscordPlaceNames(hostPrivate);await discordPlaces.load();nativeAgent.placeNames=discordPlaces;
const discord=new DiscordChannelService(hostPrivate,nativeAgent,{tables:new ChromeTableRenderer({onError:reason=>app.log.warn({reason},'Discord tables are sent as text')}),voice:nativeVoice,voiceSessions:voiceCalls,pairing:channelPairing,places:discordPlaces,onNamesChanged:()=>{void appendEvent(db.sql,{type:'messenger.names_changed',payload:{platform:'discord'}}).catch(()=>undefined);},startStopped:!!generation,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Discord channel reported a problem')});registerDiscordChannelRoutes(app,{discord,auth:ownerAuth});if(!generation)await discord.start();
// Telegram as a second chat channel (telegram-channel.ts): long polling, no public URL needed.
// Pairing codes for people who are not allowed yet (Telegram and Slack, channel-pairing.ts).
const telegram=new TelegramChannelService(hostPrivate,nativeAgent,{pairing:channelPairing,startStopped:!!generation,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Telegram channel reported a problem')});registerTelegramChannelRoutes(app,{telegram,auth:ownerAuth});if(!generation)await telegram.start();
// Slack as a third chat channel (slack-channel.ts): Socket Mode, no public URL needed; its routes also carry the pairing approvals.
const slack=new SlackChannelService(hostPrivate,nativeAgent,{pairing:channelPairing,startStopped:!!generation,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Slack channel reported a problem')});registerSlackRoutes(app,{slack,pairing:channelPairing,auth:ownerAuth});if(!generation)await slack.start();
// Google Chat (google-chat-channel.ts): Google calls the public events route; separate from Google Meet.
const googleChat=new GoogleChatChannelService(hostPrivate,db,nativeAgent,{startStopped:!!generation,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Google Chat channel reported a problem')});await registerGoogleChatRoutes(app,{googleChat,auth:ownerAuth});if(!generation)await googleChat.start();
// Upgrades tidy up the agent's work before the restart (drain) and continue it afterwards, once the upgrade has finished (or rolled back).
upgrade.restartHooks={drain:async(info,progress)=>(await nativeAgent.drainForRestart(info,{progress})).text,cancel:id=>nativeAgent.cancelDrain(id)};
// Forced restarts (agentos-restart.ts): `agentos restart` prepares through /api/operator/restart; the web button and `/restart confirm`
// start that command detached. The work a restart stopped is continued below like an upgrade's, sub-agents included.
const restart=new RestartService({agent:nativeAgent,db,store:hostPrivate,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},spawnRunner:detachedRestartRunner(liveRoot,config.home,config.privateDir),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Restart reported a problem')});
nativeAgent.restartCommand=input=>restart.command(input);
registerRestartRoutes(app,{restart,auth,store:hostPrivate});
{
 const stopped=nativeAgent.pendingUpgrade();
 // Once everything is installed (projects for their workers, plugins' tools), not before: Fastify's onReady, never awaited by listen.
 // Background jobs of the Controls before (native-durable-jobs.ts); after a restart's or upgrade's continuations.
 if(!stopped)app.addHook('onReady',async()=>{void nativeAgent.recoverJobs();});
 else if(stopped.kind==='restart')app.addHook('onReady',async()=>{void nativeAgent.resumeAfterRestart('restart').then(resumed=>restart.resumed(stopped.upgradeId,resumed.length)).catch(error=>app.log.error({reason:error instanceof Error?error.message:'unknown'},'Could not continue the work stopped for the restart'));});
 else if(stopped)void (async()=>{
  let state:string|null=null;
  for(let waited=0;waited<300_000;waited+=3_000){
   const item=(await upgrade.list().catch(()=>[])).find(entry=>entry.id===stopped.upgradeId);
   state=item?.state??null;
   if(!item||!['approved','running'].includes(item.state))break;
   await new Promise(resolve=>setTimeout(resolve,3_000).unref());
  }
  await nativeAgent.resumeAfterRestart(state);
 })().catch(error=>app.log.error({reason:error instanceof Error?error.message:'unknown'},'Could not continue the work stopped for the upgrade'));
}
// Automations (cron jobs and hooks, automation-setup.ts); set up before Discord approvals connect so results can be posted there.
// Report routes (report-routes.ts): an automation's (or its project's) reports go to a Discord channel/thread, Telegram chat or Slack channel instead of the DM.
const connectorReports=reportRoutes({discord,telegram,slack});
const destinations=contentDestinations({
 sessions:{list:async()=>(await nativeAgent.listSessions()).items,get:id=>nativeAgent.getSession(id),append:(id,key,text)=>nativeAgent.appendForwardedContent(id,key,text)},
 connectorTargets:async()=>(await readMessageSettings(hostPrivate)).targets,
 checkConnector:target=>connectorReports.checkConnector(target),
 sendConnector:(target,text,authorize)=>connectorReports.sendConnector(target,text,authorize),
 claim:async key=>!!(await nativeAgent.db.sql`INSERT INTO automation_forward_claims(id,created_at) VALUES(${key},${new Date().toISOString()}) ON CONFLICT DO NOTHING RETURNING id`)[0],
});
const historySources=[discord.history,telegram.history,slack.history];
const automations=await startAutomations({app,auth:ownerAuth,store:hostPrivate,liveRoot,agent:nativeAgent,upgrade,approvals,publicUrl:config.publicUrl,reports:connectorReports,destinations,checkContext:async value=>{await checkAutomationContext(historySources,value);}});
models.setReauthenticationNotice(text=>automations.notifyOwner(text));
const arenaDiscord=new DiscordModelArena(arena,id=>discord.isManager(id),config.publicUrl?`${config.publicUrl.replace(/\/$/,'')}/agent-settings/model-arena`:undefined);
discord.connectCards(arenaDiscord);
arenaNotice=async()=>{if(!await arenaDiscord.send())await automations.notifyOwner('작업별 모델 표 제안이 있습니다. 설정 › 모델 › 작업별 모델 표에서 확인하세요. 지금은 기록만 합니다.');};
let arenaTimer:ReturnType<typeof setInterval>|undefined;
app.addHook('onReady',async()=>{void arena.collect();arenaTimer=setInterval(()=>void arena.collect(),5*60_000);arenaTimer.unref();});
app.addHook('preClose',async()=>{clearInterval(arenaTimer);await arena.abort();});

// MCP servers the owner connects (mcp-servers.ts): owner-only routes, and their tools in every native run.
const mcpServers=await installMcpServers(nativeAgent,{approval:{decision:({id,runId,sessionId,server,tool,answer,actor,at})=>recordPipelineDecision(db.sql,
 {id:'mcp:'+id,runId,sessionId,at,actor,question:server+' / '+tool+' MCP 호출을 허용할까요?',options:['한 번 허용','이 세션 동안 허용','거절'],answer},safety.knownSecrets())},app,auth:ownerAuth,store:hostPrivate,origin:config.origin,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'MCP servers reported a problem')});
const meetConnectors=mcpServers.connectors!;
const meetCalendar=new MeetCalendar({command:()=>meetConnectors.meetGog(),run:(file,args,options)=>meetConnectors.meetGogRun(file,args,options),connectors:()=>meetConnectors.meetCalendarConnections(),approvals:mcpServers.approvals!,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}});
registerMeetRoutes(app,{auth,calendar:meetCalendar});
const connectedTools=nativeAgent.mcpTools;
nativeAgent.mcpTools=async run=>{const current=await connectedTools(run);return {...current,tools:[...current.tools,...meetTools(meetCalendar,run)]};};
const meetHistory=new MeetRetention({get:key=>hostPrivate.get(key),set:(key,value)=>hostPrivate.setAtomic(key,value)});
await meetHistory.sweep().catch(()=>app.log.warn('Meet transcript retention could not be applied'));
const meetListening=new MeetListening({retention:meetHistory,voice:nativeVoice,realtime:()=>meetRealtimeFor(voiceLive),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}});
registerMeetListenRoutes(app,{auth,listening:meetListening,questions:new MeetQuestions(nativeAgent)});
registerMeetHistoryRoutes(app,{auth,history:meetHistory,minutes:new MeetMinutes(nativeAgent),calendar:meetCalendar});
app.addHook('onClose',async()=>meetHistory.close());
// 'Approval required' MCP calls: cards with buttons in the Discord/Telegram conversation the run came from (else the managers' DM).
if(mcpServers.approvals){
 const stopInbox=mcpServers.approvals.onChange(()=>nativeAgent.inboxChanged());
 app.addHook('preClose',async()=>{stopInbox();});
 const mcpSessionRef=async(id:string)=>(await nativeAgent.getSession(id).catch(()=>null))?.externalRef??null;
 const discordMcpApprovals=new DiscordMcpApprovals(mcpServers.approvals,{isManager:id=>discord.isManager(id),sessionChannel:async id=>{const ref=await mcpSessionRef(id);return ref&&!isMessengerRef(ref)?ref.split('#')[0]!:null;},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Discord MCP approvals reported a problem')});
 discord.connectMcpApprovals(discordMcpApprovals);
 const telegramMcpApprovals=new TelegramMcpApprovals(mcpServers.approvals,{isManager:id=>telegram.isManager(id),sessionChat:async id=>/^telegram:(-?\d+)/.exec(await mcpSessionRef(id)??'')?.[1]??null,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Telegram MCP approvals reported a problem')});
 telegram.connectMcpApprovals(telegramMcpApprovals);
 app.addHook('preClose',async()=>{await settleShutdown(()=>discordMcpApprovals.close());await settleShutdown(()=>telegramMcpApprovals.close());});
}
// CLI-run agents (cli-agents.ts): the official Antigravity / Muse Code CLIs as spawn_agent engines, owner-only status and test routes.
const cliAgents=installCliAgents(nativeAgent,{app,auth:ownerAuth,store:hostPrivate,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}});
// Settings that only the web had (settings-everywhere.ts): limits, host policy, CLI agents, environment now; activity and tools below.
const everywhere=everywhereSources({db,settings,cliAgents,env:()=>({platform:process.platform,home:config.home,origin:config.origin,edition:currentEdition(),installMethod:currentInstallMethod()})});
// 먼저 쓰기 and 5시간 창 미리 열기 (quota-control.ts, window-opener.ts, docs/quota-control.md): the owner's controls over sign-in quota. The opener is
// off for every account until the owner switches one on, and only the leader generation sends.
const quotaWarn=(error:unknown)=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Quota controls reported a problem');
const quotaControl=new QuotaControlService({balancer:nativeAgent.balancer,models,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:quotaWarn,
 opener:new WindowOpener({store:hostPrivate,models,claims:windowClaims(db),record:windowOpenRecorder(db,quotaWarn),notifyOwner:text=>automations.notifyOwner(text),onError:quotaWarn}).start()});
nativeAgent.quotaControl=quotaControl;app.addHook('preClose',async()=>{quotaControl.opener.close();});
// The agent reads and (for a manager's request) changes AgentOS settings through the same services the owner's routes use (agentos-settings.ts).
// releases: the agent-update plugin's watcher while it runs (source installs, dev mode or not), read each time the catalogue lists.
const diskScanDiagnostics=new DiskScanDiagnostics(message=>app.log.warn(message));
const diskScanRuntime={implementation:()=>readDiskScanImpl(hostPrivate),onFallback:diskScanDiagnostics.fallback,onNativeSuccess:diskScanDiagnostics.success};
const diskScanStatus=()=>diskScanDiagnostics.status(hostPrivate);
// Switches and network scopes of the external agent connections (below, with their routes); made here because `mcp.taskOAuth` is a setting.
const externalAccess=new ExternalAgentAccess({store:hostPrivate,oauthForced:process.env.AGENTOS_MCP_AGENT_OAUTH==='1',origins:()=>remoteAccess.origins(),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'External agent access reported a problem')});
const agentosSettings=installAgentOSSettings(nativeAgent,{sharedDesktop,diskScanDiagnostics,agent:nativeAgent,discord,telegram,slack,googlechat:googleChat,automations,get releases(){return releases??undefined;},browser:realChrome,remote:remoteAccess,remoteVms,everywhere,quotaControl,mcpOAuth:externalAccess,store:hostPrivate,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'AgentOS settings change failed')});
// Chat history (chat-history.ts): the agent reads earlier messages of its Discord/Telegram/Slack chat and their attachments; after installAgentOSSettings, which replaces runTools/extraGuide.
installChatHistory(nativeAgent,{sources:historySources,automationContext:(runId,sessionId,id)=>automations.contextFor(runId,sessionId,id),attachments:nativeAgent.attachments,getSession:id=>nativeAgent.getSession(id)});
// Skill workshop (skill-workshop.ts): drafts reusable skills from long successful runs; the owner approves them in the Library.
const skillWorkshop=new SkillWorkshop({db,store:hostPrivate,agent:nativeAgent,library:workshopLibrary,home:homedir(),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Skill workshop reported a problem')});
installSkillWorkshop(nativeAgent,skillWorkshop);registerSkillWorkshopRoutes(app,{workshop:skillWorkshop,auth:ownerAuth});await skillWorkshop.start();
// Next-input suggestions (next-input.ts): a small model proposes three short follow-ups for the owner's web conversation.
const nextInput=new NextInputService({agent:nativeAgent,store:hostPrivate,home:homedir()});registerNextInputRoutes(app,{service:nextInput,auth:ownerAuth});
// The chat's start screen (chat-start.ts): a conversation's harness, and recommendations while agent.suggestions is on.
registerChatStartRoutes(app,{service:new ChatStartService({db,agent:nativeAgent,cliAgents,store:hostPrivate,projectDefaults:id=>nativeAgent.projectRunDefaults?.(id),suggestions:()=>nextInput.enabled(),knownSecrets:()=>safety.knownSecrets()}),auth:ownerAuth});
// Agent terminals (agent-terminals.ts): herdr-core terminals the owner watches in the 에이전트 터미널 app and agents drive with the terminal tool.
const agentTerminals=new AgentTerminals({root:liveRoot});registerAgentTerminalRoutes(app,{terminals:agentTerminals,auth:ownerAuth});installAgentTerminals(nativeAgent,agentTerminals,hostPrivate);installScreenOverlay(nativeAgent,screenOverlay);
// Projects (projects.ts, docs/orchestrators.md O1): resident task orchestrators, the main agent's project tool, the 프로젝트 app's routes.
const projects=new ProjectService({db,agent:nativeAgent,store:hostPrivate,workspace:async()=>{const status=await nativeAgent.status();return {root:status.environment.workspaceRoot,restricted:status.config.restrictToWorkspace};},protectedRoots:[await realpath(config.privateDir)],
 audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},notifyOwner:text=>automations.notifyOwner(text),checkReportRoute:route=>automations.checkRoute(route),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Projects reported a problem')});
await projects.start();
nativeAgent.projectRunDefaults=id=>projects.runDefaultsFor(id);
// Workspace project spine (workspace-projects.ts, docs/workspace-projects.md): which project a folder or chat channel is, a project's conversations.
const controlHostId=()=>localHostId();
const workspaceProjects=new WorkspaceProjectService({db,hostId:controlHostId,home:canonicalHome,projects:{create:input=>projects.create(input,{requester:{kind:'owner'},role:'owner'})},
 protectedRoots:[await realpath(config.privateDir)],worktreeRoot:join(config.home,'worktrees','projects'),webGit:{ensureWorktree:async plan=>{await nativeAgent.checkProjectSessionFolder(plan.path,false);return ensureWorkspaceProjectWorktree(plan);}},checkWebFolder:folder=>nativeAgent.checkProjectSessionFolder(folder),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}});
nativeAgent.projectSessionFolder=id=>workspaceProjects.webSessionFolder(id);
const messengerProjects=new MessengerProjects(db,projects);
nativeAgent.messengerProjects=messengerProjects;
discord.connectMessengerProjects(messengerProjects);slack.connectMessengerProjects(messengerProjects);telegram.connectMessengerProjects(messengerProjects);
// A project's report route is the default of the automations that belong to it (automation.ts routeOf).
automations.connectProjects({find:ref=>projects.reportOf(ref)});
// A project's main conversation in a Discord channel, and older category and task forum links (docs/orchestrators.md §14).
const projectDiscord=new ProjectDiscordLinks({db,projects,store:hostPrivate,publicUrl:config.publicUrl,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Project Discord channels reported a problem')});
await projectDiscord.start();discord.connectProjects(projectDiscord);nativeAgent.projectWorkerDone=item=>projectDiscord.workerDone(item);
installProjects(nativeAgent,projects,projectDiscord,new ProjectConversations({db,sessionRole:id=>nativeAgent.conversationRole(id),claimPrivate:id=>nativeAgent.markPrivateProjectContext(id)}));registerProjectRoutes(app,{projects,auth:ownerAuth,discord:projectDiscord,sidebar:new ProjectSidebarGroups(db),workspaces:workspaceProjects,messenger:messengerProjects});
// Folders the owner sends from their own computer (project-imports.ts, docs/project-import.md); staging and journal are private to Control. A problem here leaves the feature off (503), not Control.
const projectImports=new ProjectImportService({targetRoot:join(agentWorkspace,'project-imports'),stagingRoot:join(config.privateDir,'project-imports','staging'),journalDir:join(config.privateDir,'project-imports','journal'),
 protectedRoots:[config.privateDir],project:importProjectFolder(db),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Project import reported a problem')});
await projectImports.start().catch(error=>app.log.error({reason:error instanceof Error?error.message:'unknown'},'Project import is off'));
registerProjectImportRoutes(app,{imports:projectImports,auth:ownerAuth});app.addHook('preClose',async()=>{await projectImports.close();});
// Periodic checks and the daily cost notice (project-check.ts, docs/orchestrators.md §15, steps O3/O4): scheduled on the leader generation only.
const projectChecks=new ProjectChecks({db,projects,agent:nativeAgent,notifyOwner:text=>automations.notifyOwner(text),notifyProject:(projectId,text)=>automations.notifyProject(projectId,text),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Project checks reported a problem')});
projectChecks.start();
app.addHook('preClose',async()=>{projectChecks.close();projects.close();});
// 활동 (activity*.ts): 로컬 전용·옵트인 수집기, 소유자 전용 라우트, 에이전트 요약 도구(activity.agentAccess).
const activity=new ActivityService({spans:new ActivitySpans(db.sql),store:hostPrivate,probe:createActivityProbe(),get journal(){return memoryFacade.available?(entry:{slug:string;title:string;content:string})=>memoryFacade.record(entry):undefined;},audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Activity tracking reported a problem')});registerActivityRoutes(app,{activity,auth:ownerAuth});everywhere.activity=activity;installActivity(nativeAgent,activity);if(remoteVms)installRemoteVm(nativeAgent,remoteVms);if(remoteAgents)installRemoteAgents(nativeAgent,remoteAgents);await activity.start();app.addHook('preClose',async()=>{activity.close();});
// 파일·디스크 탐색기 (disk-explorer*.ts, disk-scan*.ts): 소유자 전용 목록·미리보기·크기 스캔(작업 스레드, 메모리 캐시)·휴지통 이동.
const privateReal=await realpath(config.privateDir).catch(()=>config.privateDir),protectedRoots=[...new Set([config.privateDir,privateReal])];
const diskScans=new DiskScans({...diskScanRuntime,protectedRoots});
const explorer=new DiskExplorer({home:homedir(),privateRoots:[config.privateDir],keepRoots:[join(config.home,'current'),join(config.home,'releases'),join(config.home,'runtime')],workspace:agentWorkspace,scans:diskScans});
registerDiskExplorerRoutes(app,{implementation:diskScanRuntime.implementation,explorer,auth:ownerAuth});app.addHook('preClose',async()=>{diskScans.close();});
// 개발 컴퓨터 (dev-hosts*.ts, docs/sandboxes.md): Mac minis and SSH servers the owner switched on; agents use exec host, dev_hosts and dev_sync.
const devHosts=await new DevHostService({store:hostPrivate,privateDir:config.privateDir,identityFile:async()=>{const own=new AgentSshIdentity(config.privateDir);return await own.status()?own.identityFile():null;},notifyOwner:text=>automations.notifyOwner(text),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Development computers reported a problem')}).load();
registerDevHostRoutes(app,{devHosts,auth:ownerAuth});devHosts.watch();
// SSH 연결 (ssh-connections.ts, docs/dev-hosts.md): both registries as one list with one switch each, and the check of agents' own ssh commands.
const sshConnections=sshServers?new SshConnectionService(devHosts,sshServers):undefined;
if(sshConnections)registerSshConnectionRoutes(app,{connections:sshConnections,auth:ownerAuth});
installDevHosts(nativeAgent,devHosts,sshConnections?.guard);if(sshConnections)automations.refuseCommand=command=>sshConnections.guard.refuse(command);
// Git 소스 (git-sources*.ts, git-relay.ts, docs/git-sources.md): the owner's GitHub/GitLab/Gitea… credentials; agents' git authenticates through the relay.
const gitSources=await new GitSourceService({store:hostPrivate,privateDir:config.privateDir,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Git sources reported a problem')}).load();
// 보안 점검 (security-check.ts, docs/security-check.md): nothing is checked until the owner picks a folder; read-only.
const security=new SecurityCheck({db,home:homedir(),protectedRoots:[await realpath(config.privateDir)],checkFolder:folder=>nativeAgent.checkProjectSessionFolder(folder),projects:async()=>(await projects.list()).items.map(item=>({id:item.id,name:item.name,workDir:item.workDir})),
 repositoryApi:remote=>gitSources.repositoryApi(remote),notifyOwner:text=>automations.notifyOwner(text),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message.slice(0,200):'unknown'},'Security check reported a problem')});
const securityReviews=new SecurityReviews(security,nativeAgent),securityFixes=new SecurityFixes(security,nativeAgent,{worktreeRoot:join(config.home,'worktrees','security'),repositoryApi:remote=>gitSources.repositoryApi(remote),gitSession:()=>relaySession(gitSources)}),securitySchedule=new SecuritySchedule(security,securityFixes,{automations,home:config.home,notifyOwner:text=>automations.notifyOwner(text)});
registerSecurityRoutes(app,{security,reviews:securityReviews,fixes:securityFixes,schedule:securitySchedule,auth});{const before=nativeAgent.runTools;nativeAgent.runTools=run=>[...before(run),...run.role==='main'?[securityTool(security,run),securityFixTool(securityFixes,run)]:[...securityReviews.tools(run),...securityFixes.tools(run)]];}
const remoteWatch=await new RemoteWatch({
 store:{get:name=>hostPrivate.get(name),set:(name,value)=>hostPrivate.setAtomic(name,value)},
 leader:()=>effectors.ready&&effectors.alone&&isLeaderProcess(),api:remote=>gitSources.repositoryApi(remote,['github','gitlab']),
 discover:async()=>{
  const roots=await db.sql`SELECT work_dir AS root FROM projects WHERE state!='archived'
   UNION SELECT w.root FROM project_workspaces w JOIN projects p ON p.id=w.project_id WHERE w.on_control=1 AND p.state!='archived'
   UNION SELECT s.worktree_path AS root FROM project_sessions s JOIN project_workspaces w ON w.id=s.workspace_id JOIN projects p ON p.id=s.project_id
    WHERE w.on_control=1 AND s.worktree_state='ready' AND s.worktree_path IS NOT NULL AND p.state!='archived'`;
  return discoverRemotes(agentWorkspace,roots.map(row=>String(row.root)));
 },
 timeline:poll=>recordPipelinePoll(db,poll,safety.knownSecrets()),
 wake:(sessionId,key,text)=>nativeAgent.wakeForRemoteGit(sessionId,key,text),
 onError:()=>app.log.warn('Git 원격 감시 상태 확인 또는 알림 실패'),
}).start();
app.addHook('preClose',async()=>remoteWatch.close());
const pipelineForks=new DevPipelineForks(db,nativeAgent,()=>app.log.warn('개발 타임라인 Git 분기에 실패했습니다.'));
registerDevPipelineRoutes(app,db,auth,pipelineForks);
registerGitSourceRoutes(app,{gitSources,remoteWatch,auth:ownerAuth});installGitSources(nativeAgent,gitSources,devHosts);
// 저장소를 프로젝트로 열기 (remote-git-*.ts, docs/git-sources.md): clones of the owner's GitHub/GitLab repositories as projects, and their PR/MR.
const remoteGit=await new RemoteGitWorkspaces({sources:gitSources,workspaceRoot:agentWorkspace,scratchRoot:join(config.privateDir,'remote-git'),projects:remoteGitProjects(db,projects,workspaceProjects),requestCreated:async(host,repository,provider,number,sessionId,head)=>{
 await recordPipelineRequest(db,{host,repository,provider},number,sessionId,safety.knownSecrets(),undefined,head).catch(()=>app.log.warn('개발 타임라인 PR 기록 실패'));
 await remoteWatch.bind(host,repository,provider,number,sessionId);
},audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}}).start();
registerRemoteGitRoutes(app,{remoteGit,auth:ownerAuth});
// 초기화권 (reset-passes.ts, docs/reset-passes.md): the subscriptions' limit reset passes — shown, told about, and used by the owner's mode.
const resetPasses=new ResetPassService({store:hostPrivate,models,notifyOwner:text=>automations.notifyOwner(text),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Reset passes reported a problem')}).start();
const cliAccounts=new CliAccountRegistry(hostPrivate);
registerCliAccountRoutes(app,{registry:cliAccounts,auth:ownerAuth});
// Profiles live in the private folder, which agents' commands cannot read.
registerCliAccountPaneRoutes(app,{panes:new CliAccountTaskPanes({registry:cliAccounts,store:hostPrivate,profileRoot:join(config.privateDir,'cli-accounts'),hc:()=>AgentTerminals.findHc()}),auth:ownerAuth});
registerQuotaControlRoutes(app,{quotaControl,auth:ownerAuth});registerResetPassRoutes(app,{resetPasses,auth:ownerAuth});installResetPasses(nativeAgent,resetPasses);app.addHook('preClose',async()=>{resetPasses.close();});
// 저장소 (git-repos*.ts): the chat sidebar's read-only git status of the folders AgentOS works in, on this computer and on development computers.
registerGitRepoRoutes(app,{agent:nativeAgent,auth:ownerAuth,devHosts});
// Artifacts (studio-*.ts, docs/artifacts.md): the owner's routes with the sandboxed frame, and the agent's artifact_* tools.
// Sharing by link with viewer accounts of its own (studio-shares.ts): locked while the frame isolation is not verified in every browser.
const studioShares=new StudioShares({db,origin:config.origin,secret:config.authSecret,passwords:ownerAuth.passwords!,audit:async(type,payload,transaction)=>{await appendEvent(transaction??db.sql,{type,payload});}});
const studio=new StudioStore(db,{audit:async(type,payload)=>{if(type==='studio.deleted')await studioShares.changed();await appendEvent(db.sql,{type,payload});}});
registerStudioShareRoutes(app,{shares:studioShares,auth:ownerAuth,publicOrigin:()=>config.publicUrl?config.origin:null});registerStudioViewerRoutes(app,{shares:studioShares,origin:config.origin,webRoot:webDir});app.addHook('preClose',async()=>{studioShares.close();});
registerStudioRoutes(app,{studio,auth:ownerAuth});installStudio(nativeAgent,{store:studio,origin:config.origin,knownSecrets:()=>safety.knownSecrets()});
// Memory tidying (agent-vault-dream.ts) runs inside the Agent Vault plugin (its timer and routes stop with it).
app.addHook('preClose',async()=>{await settleShutdown(()=>skillWorkshop.close());});
// 도구·스킬 app: skills the owner writes, uploads or imports from a folder (skill-import.ts, kept by the workshop registry), and the
// agent's tool catalogue with the built-in tools the owner switched off (agent-tools.ts; read when each native run starts).
registerSkillRoutes(app,{workshop:skillWorkshop,auth:ownerAuth,protectedRoots:[await realpath(config.privateDir)],home:homedir()});
// OpenClaw · Hermes settings migration (agent-migration.ts): owner-only scan/apply through the services above; source folders are only read.
registerAgentMigrationRoutes(app,{migration:new AgentMigrationService({store:hostPrivate,protectedRoots:[await realpath(config.privateDir)],home:homedir(),models,discord,telegram,slack,automations,skills:skillWorkshop,get vault(){return agentVaultHandles()?.vault;},mcp:mcpServers,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}}),auth:ownerAuth});
const agentToolSettings=await installAgentTools(nativeAgent,{app,auth:ownerAuth,store:hostPrivate,mcp:mcpServers,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Agent tool settings reported a problem')});
const housekeeping=createHousekeeping({store:hostPrivate,db,automations,skills:skillWorkshop,mcp:mcpServers,hooks:nativeAgent.hooks,hostAliases:configuredHostAliases,catalog:()=>nativeAgent.toolCatalog(),library:workshopLibrary,accounts:async()=>(await models.connections()).items.map(c=>c.id),onError:error=>app.log.warn({err:error},'Housekeeping inspection failed')});
agentosSettings.deps.housekeeping=housekeeping;
registerHousekeepingRoutes(app,{service:housekeeping,auth:ownerAuth});
const storageClean=new StorageCleaner({home:await realpath(config.home),
 tempExecs:async()=>{
  const rows=await db.sql`SELECT s.session_id AS session,s.created_at AS started,r.created_at AS ended,
   json_extract(s.payload,'$.input.command') AS command,json_extract(r.payload,'$.summary') AS summary
   FROM native_events s JOIN native_events r ON r.session_id=s.session_id AND r.run_id=s.run_id AND r.seq>s.seq
     AND json_extract(r.payload,'$.toolCallId')=json_extract(s.payload,'$.toolCallId')
   WHERE s.type='tool.start' AND json_extract(s.payload,'$.name')='exec' AND json_extract(s.payload,'$.input.command') LIKE '%/tmp/%'
     AND (json_extract(s.payload,'$.input.command') LIKE 'mkdir %/tmp/%' OR json_extract(s.payload,'$.input.command') LIKE 'mktemp -d %/tmp/%'
      OR json_extract(s.payload,'$.input.command') LIKE 'cp %/tmp/%' OR json_extract(s.payload,'$.input.command') LIKE 'git clone %/tmp/%'
      OR json_extract(s.payload,'$.input.command') LIKE 'git worktree add %/tmp/%')
     AND coalesce(json_extract(s.payload,'$.input.host'),'local')='local'
     AND r.type='tool.result' AND json_extract(r.payload,'$.name')='exec' AND json_extract(r.payload,'$.exitCode')=0
     AND json_extract(r.payload,'$.isError')=0 AND json_extract(r.payload,'$.permissionRefused')=0
     AND coalesce(json_extract(r.payload,'$.devHost'),'local')='local' ORDER BY s.seq DESC LIMIT 500`;
  return rows.map(row=>({session:String(row.session),command:String(row.command),summary:String(row.summary),started:Date.parse(String(row.started)),ended:Date.parse(String(row.ended))}));
 },
 scratchFinished:async session=>{
  const [run]=await db.sql`SELECT MAX(finished_at) AS ended,SUM(CASE WHEN finished_at IS NULL OR state IN ('queued','running') THEN 1 ELSE 0 END) AS pending FROM native_runs WHERE session_id=${session}`;
  const [job]=await db.sql`SELECT MAX(finished_at) AS ended,SUM(CASE WHEN finished_at IS NULL OR state='running' THEN 1 ELSE 0 END) AS pending FROM native_background_jobs WHERE session_id=${session}`;
  const at=Date.parse(String(run?.ended));
  return Number.isFinite(at)&&!Number(run?.pending)&&!Number(job?.pending)?Math.max(at,job?.ended?Date.parse(String(job.ended)):0):null;
 },
 leader:()=>operator.isAccepting()&&effectors.ready&&effectors.alone&&isLeaderProcess(),
 idle:async()=>{
  const owned=await nativeAgent.ownedWork();if(owned.running||owned.queued)return false;
  const active=await db.sql`SELECT id FROM native_runs WHERE state IN ('queued','running') UNION ALL SELECT id FROM runs WHERE state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
  return !active.length;
 },
 protectedPaths:async()=>{
  const roots=await db.sql`SELECT work_dir AS path FROM projects UNION SELECT root AS path FROM project_workspaces WHERE on_control=1`;
  return [liveRoot,config.privateDir,...roots.flatMap(row=>typeof row.path==='string'&&row.path?[row.path]:[])];
 },
 runActive:async record=>{
  if(!record.sessionId||!record.parentSessionId)return true;
  // A conversation that is never quiet must not keep what its sub-agents finished days ago: then only the sub-agent's own runs count.
  const old=Date.now()-Date.parse(record.finishedAt??'')>=3*24*3600_000,parent=old?record.sessionId:record.parentSessionId;
  const owned=await db.sql`SELECT id FROM native_runs WHERE session_id IN (${record.sessionId},${parent}) AND state IN ('queued','running') LIMIT 1`;
  if(owned.length)return true;
  const [last]=await db.sql`SELECT state FROM native_runs WHERE session_id=${record.sessionId} ORDER BY created_at DESC,rowid DESC LIMIT 1`;
  return last?.state!=='succeeded';
 },
 worktrees:{
  limit:()=>readWorktreePool(hostPrivate),setLimit:limit=>writeWorktreePool(hostPrivate,limit),sweep:low=>nativeAgent.sweepWorktrees(low),
  overview:async()=>nativeAgent.worktrees.overview({near:(await gitRepoSources(nativeAgent).dirs()).map(source=>source.path),temp:[process.platform==='darwin'?'/private/tmp':'/tmp']}),
 },
 notify:text=>automations.notifyOwner(text),
 onError:error=>app.log.warn({errorName:error instanceof Error?error.name:'UnknownError'},'Storage housekeeping failed')});
registerStorageCleanRoutes(app,{service:storageClean,auth});
registerStorageOperatorRoutes(app,{service:storageClean,store:settings.store,accepting:()=>operator.isAccepting()});
storageClean.start();app.addHook('preClose',()=>storageClean.close());
const beforeHousekeeping=nativeAgent.runTools;nativeAgent.runTools=run=>[...beforeHousekeeping(run),...run.role==='main'?[housekeepingTool(housekeeping)]:[]];
housekeeping.start();app.addHook('preClose',()=>housekeeping.close());

// OpenClaw's built-in tools as AgentOS tools (native-tools-openclaw/): the tool profile and allow/deny rules (agent.toolProfile, agent.toolsAllow,
// agent.toolsDeny, GET/PUT /api/tools/profile) and the run tools added for parity (message, sessions_*, progress_card, theme, secrets, tts, image_generate), off until allowed.
const openClawRules=await installToolRules(nativeAgent,{app,auth:ownerAuth,store:hostPrivate});
installOpenClawRunTools(nativeAgent,{store:hostPrivate,rules:openClawRules,workspaceRoot:agentWorkspace,reports:connectorReports,destinations,
 artifactDelivery:{store:studio,shares:studioShares,publicOrigin:()=>config.publicUrl?config.origin:null},
 sessions:sessionNavigationTools(db,nativeAgent),
 placeholder:(sessionId,value)=>nativeAgent.secretPlaceholder(sessionId,value),voice:nativeVoice,openaiKey:()=>nativeVoice.options.keys.openai()});
// The installation owner's local terminal client (`agentos` CLI/TUI): loopback-only routes behind a private-dir token (cli-routes.ts).
everywhere.useTools(agentToolSettings,()=>new Set(nativeAgent.toolCatalog().map(tool=>tool.name)));
// External agents through MCP and A2A (mcp-agent.ts, a2a-agent.ts, docs/mcp-server.md): two separate connections, each with its own switch,
// network scope and tokens (external-agent-access.ts; private/mcp-clients.json, a2a-clients.json). Loaded now so the run policy knows each client's trust.
const taskOAuthResource=config.origin+'/mcp/agent';
const mcpClients=new McpClientService({store:hostPrivate,oauthResource:taskOAuthResource,oauthEnabled:()=>externalAccess.oauthEnabled(),access:externalAccess,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'MCP clients reported a problem')});
const a2aClients=new McpClientService({kind:'a2a',store:hostPrivate,access:externalAccess,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'A2A clients reported a problem')});
await mcpClients.load().catch(error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'MCP clients could not be read'));
await a2aClients.load().catch(error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'A2A clients could not be read'));
nativeAgent.mcpRoster=externalRoster(mcpClients,a2aClients);
const externalTester=new ExternalAgentTester(externalAccess);
const externalOwners={mcp:externalAgentOwner(mcpClients,externalAccess,externalTester),a2a:externalAgentOwner(a2aClients,externalAccess,externalTester)};
// Non-interactive runs (`agentos exec`, POST /api/cli/exec and /v1/agentos/exec; native-exec.ts). A token's conversations are its own (apiTokens, made below; read on use).
const nativeExec=new NativeExecService({agent:nativeAgent,store:hostPrivate,tokens:{ownsSession:(id,sessionId)=>apiTokens.ownsSession(id,sessionId),rememberSession:(id,sessionId)=>apiTokens.rememberSession(id,sessionId)},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'agentos exec reported a problem')});
const ownVersion=generationIdentity?.version??sourceVersion;
const kubernetes=new KubernetesService();
const remoteClone=new RemoteCloneService({db,sessions:nativeAgent.sessionClones,home:config.home,hostId:controlHostId,models,git:gitSources,mcp:mcpServers,channels:{discord,telegram,slack,googlechat:googleChat},store:hostPrivate,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}});
await registerCliRoutes(app,{pipelineForks,remoteClone,diskScanStatus,mcpServers,meetCalendar,mcpCallbackOrigin:config.origin,kubernetes,quotaControl,remoteWatch,gitSources:()=>gitSources,security:()=>({security,reviews:securityReviews,fixes:securityFixes,schedule:securitySchedule}),exec:nativeExec,external:externalOwners,questions:nativeAgent.questionQueue,sharedToken:!!generation,agent:nativeAgent,settings:agentosSettings,discord,upgrade,get releases(){return releases??undefined;},models,store:hostPrivate,controlPort:config.controlPort,projects,projectDiscord,workspaces:{workspaces:workspaceProjects,hostId:controlHostId},
 ollama,
 fast:{explorer,protectedRoots,diskScan:diskScanRuntime,metrics:()=>metrics.status(),status:async()=>{
  const [state,release,stored,runs]=await Promise.all([readUpdateState(config.home),releases?.status(),hostPrivate.get('native-agent.json'),db.sql`SELECT count(*) AS n FROM native_runs WHERE state='running'`]);
  const agent=readStoredConfig(stored,undefined);
  return {version:ownVersion,model:agent.model,memory:memoryFacade.available?memoryFacade.status().state:'off',edition:currentEdition(),latest:state?.latest?.version??release?.latestTag??null,lastUpdate:state?.last?.outcome??null,...nativeAgent.questions.counts(),running:Number(runs[0]?.n??0),agent:agent.enabled,discord:discord.status().state};
 }},
 packageUpdate:async()=>{const state=UpdateState.parse(JSON.parse(await readFile(join(config.home,'update','state.json'),'utf8')));return {current:state.current,last:state.last};}});
registerRemoteAccessRoutes(app,{remote:remoteAccess,auth:ownerAuth,settings:agentosSettings});
registerModelArenaRoutes(app,{arena,recorder:arenaRecorder,auth});
registerAgentOSSettingsRoutes(app,{settings:agentosSettings,auth:ownerAuth});
// Scoped API tokens and the OpenAI-compatible API (/v1/chat/completions, /v1/models): owner-issued bearer tokens only (api-tokens.ts, openai-compat-routes.ts).
const apiTokens=new ApiTokenService({store:hostPrivate,aroundExposure:(next,commit)=>externalAccess.aroundApiExposure(next,commit),audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'API tokens reported a problem')});
registerApiTokenRoutes(app,{tokens:apiTokens,auth:ownerAuth});
registerOpenAiBillingRoutes(app,{store:hostPrivate,auth:ownerAuth});
registerAnthropicBillingRoutes(app,{store:hostPrivate,auth:ownerAuth});
registerGeminiBillingRoutes(app,{store:hostPrivate,auth:ownerAuth});
registerOllamaCloudReportingRoutes(app,{store:hostPrivate,auth:ownerAuth});
registerOpenAiCompatRoutes(app,{tokens:apiTokens,agent:nativeAgent,models,exec:nativeExec});
// Decides the MCP scope once when this is the first start with one of its own, then never looks at the API tokens' switches again.
await externalAccess.start({enabled:()=>mcpClients.olderEnabled(),setEnabled:value=>mcpClients.setOlderEnabled(value),exposure:()=>apiTokens.exposure()})
 .catch(error=>app.log.error({reason:error instanceof Error?error.message:'unknown'},'External agent access could not be read: MCP and A2A stay closed'));
let mcpTasks:McpAgentTasks|undefined;
mcpTasks=new McpAgentTasks({agent:nativeAgent,clients:mcpClients,otherTaskIds:()=>a2aClients.allTaskIds(),projects,changed:mcpTaskChanged(()=>mcpTasks),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'MCP agent tools reported a problem')});
const a2aTasks=new McpAgentTasks({agent:nativeAgent,clients:a2aClients,otherTaskIds:()=>mcpClients.allTaskIds(),projects,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'A2A tasks reported a problem')});
registerMcpAgentRoutes(app,{clients:mcpClients,tasks:mcpTasks,access:externalAccess,oauthOwner:ownerAuth,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'MCP agent endpoint reported a problem')});
registerA2aRoutes(app,{clients:a2aClients,tasks:a2aTasks,access:externalAccess,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'A2A endpoint reported a problem')});
registerExternalAgentOwnerRoutes(app,{owners:externalOwners,auth:ownerAuth});
// OpenClaw-compatible inbound hooks (POST /hooks/wake, /hooks/agent, /hooks/<mapped>; hooks-gateway.ts) and their owner routes (/api/hooks-gateway*).
// Results go to the owner or to destinations the owner listed (hooks.deliveryTargets); the network scope is the API tokens' exposure switches.
const hooks=new HooksGateway({store:hostPrivate,agent:nativeAgent,exposure:()=>apiTokens.exposure(),notify:text=>automations.notifyOwner(text),
 delivery:{send:async(channel,to,text)=>{
  if(channel==='discord'){await automations.notifyOwner(text,{channelId:to});return;}
  const target={chatId:to,ref:channel+':'+to,dm:false};
  if(channel==='telegram')await telegram.send(target,text);else await slack.send(target,text);
 }},
 audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Webhook gateway reported a problem')});
await hooks.start();everywhere.hooks=hooks;
registerHooksRoutes(app,{hooks,auth:ownerAuth});await registerHooksIngressRoutes(app,hooks);app.addHook('preClose',async()=>{await hooks.close();});
discord.connectApprovals(approvals);approvals.start();app.addHook('preClose',async()=>{await settleShutdown(()=>approvals.close());});
// Remote agent plans and agent VM host keys are decided on Discord cards too (Discord managers only), in the run's Discord conversation, else the managers' DMs.
{const sessionChannel=async(id:string)=>{const session=await nativeAgent.getSession(id).catch(()=>null);return session?.channel==='discord'&&!isMessengerRef(session.externalRef)?session.externalRef??null:null;},onError=(error:unknown)=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Discord owner-decision cards reported a problem');
 const cards=[...remoteAgents?[new DiscordRemoteApprovals(hostPrivate,remoteAgents,{isManager:id=>discord.isManager(id),sessionChannel,onError})]:[],...remoteVms?[new DiscordVmHostKeys(hostPrivate,remoteVms,{isManager:id=>discord.isManager(id),sessionChannel,onError})]:[]];
 for(const item of cards)discord.connectCards(item);app.addHook('preClose',async()=>{for(const item of cards)await settleShutdown(()=>item.close());});}
app.addHook('preClose',async()=>{await settleShutdown(()=>googleChat.close());await settleShutdown(()=>slack.close());await settleShutdown(()=>telegram.close());await settleShutdown(()=>discord.close());await settleShutdown(()=>nativeAgent.close());});
 const compute=new ComputeBudgetService(db,{runtime,shellScreen});
 const metrics=new SystemMetricsService(config,compute);registerSystemMetricsRoutes(app,{metrics,auth});
 // 작업 관리자 (task-manager.ts): owner-only processes, signals, launch, resources and connections; every route is denied to agents.
 registerTaskManagerRoutes(app,{taskManager:new TaskManagerService({home:config.home,processSnapshot:()=>metrics.processSnapshot,audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}}),auth});
 // Prometheus /metrics and OTLP export (metrics-export.ts): owner session, a metrics token, or a direct loopback scrape.
 const metricsStatusbar=new NativeStatusbarService({db,stats:query=>nativeAgent.stats(query),usages:()=>nativeAgent.meteredUsages()});
 // Kubernetes/k3s console (kubernetes.ts): kubectl with an explicit context; nothing runs until someone asks.
 registerKubernetesRoutes(app,{kubernetes,auth});installKubernetesTool(nativeAgent,kubernetes);
 // Metrics history (metrics-history.ts): a SQLite file of its own under <home>/metrics, recorded every 15 s, shown in 사용량 통계 > 기록.
 const metricsHistory=createMetricsHistory({home:config.home,settings:hostPrivate,db,stats:nativeAgent,statusbar:metricsStatusbar,system:metrics,extra:async()=>[...await voiceLive.usage.families(),...await voiceCalls.families(),...await kubernetes.metrics()],projects:()=>projects.metrics()});
 metricsHistory.service.start();registerMetricsHistoryRoutes(app,{auth:ownerAuth,history:metricsHistory.service});
 registerMetricsRoutes(app,{auth:ownerAuth,store:hostPrivate,origin:config.origin,sources:metricsHistory.sources});
 // Background collector (prometheus-service.ts): Prometheus + node_exporter on loopback, run by the leader generation, read by the 작업 관리자.
 const collector=new PrometheusCollector({home:config.home,controlPort:config.controlPort,store:hostPrivate,onError:error=>app.log.warn({reason:error instanceof Error?error.message.slice(0,200):'unknown'},'Metrics collector reported a problem')});
 collectorHooks.poke=()=>collector.poke();collector.start();registerPrometheusRoutes(app,{collector,auth});
 app.addHook('preClose',async()=>{collectorHooks.poke=()=>{};await settleShutdown(()=>collector.close());});
 // AgentOS's own state for the agent (agentos-status.ts, the optional tool agentos_status) and the tracking of its updates: the leader
 // journals and publishes `agentos.updated` and tells the working main runs; a draining generation tells its runs which version took over.
 {
  const warnStatus=(error:unknown)=>app.log.warn({reason:error instanceof Error?error.message.slice(0,200):'unknown'},'AgentOS status tracking reported a problem');
  const agentosStatus=new AgentOSStatus({latency:()=>latency.summary(),storageBudget:()=>storageClean.budget(),version:ownVersion,root:ownRoot,home:config.home,store:hostPrivate,db,startedAt:Date.now()-process.uptime()*1000,
   installMethod:()=>currentEdition()==='os'?'os':currentInstallMethod(),edition:()=>describeEdition(),
   generation:()=>generation?{id:generation.id,state:generation.state,leader:generation.gate.leader}:null,
   releases:async()=>releases?await releases.status():null,
   upgrades:async()=>(await upgrade.list()).map(item=>({id:item.id,state:item.state,summary:item.summary,createdAt:item.createdAt,proposer:item.proposer,version:item.version})),
   channels:()=>({discord:discord.status(),telegram:telegram.status(),slack:slack.status(),googlechat:googleChat.status()}),
   agent:{liveRuns:()=>nativeAgent.liveRunCount(),openQuestions:()=>nativeAgent.questions.counts(),toolRules:async()=>(await nativeAgent.toolRules.list()).length,fullAccess:()=>nativeAgent.fullAccessCount()},
   collector:async()=>{const status=await collector.status();return {enabled:status.enabled,phase:status.phase,running:status.processes.some(item=>item.kind==='prometheus'&&item.running)};}});
  installAgentOSStatus(nativeAgent,agentosStatus);
  const tracker=new AgentOSVersionTracker({version:ownVersion,store:hostPrivate,readUpdateState:()=>readUpdateState(config.home),
   record:async(type,payload)=>{await appendEvent(db.sql,{type,payload});},publish:(event,data)=>publishAutomationEvent(event,data),
   notify:text=>nativeAgent.noticeLiveRuns(text),isLeader:isLeaderProcess,mode:()=>othersAlive>0?'zero_downtime':'restart',generation:()=>generation?.id??null,onError:warnStatus});
  await tracker.started().catch(warnStatus);tracker.start();app.addHook('preClose',async()=>{tracker.close();});
  if(generation)generation.onDrain=async activeId=>{const row=await generation.registry.get(activeId);nativeAgent.noticeLiveRuns(drainNote(ownVersion,row?.version??null));};
 }
 app.addHook('preClose',async()=>{if(effectors.ready)await settleShutdown(()=>vzSandbox.close());});
 if(effectors.ready)await vzSandbox.initialize();
 agents.dependencies.vz=vzSandbox;
 operator.add({pause:()=>vzSandbox.pause(),resume:()=>vzSandbox.resume()},{effector:true});
 const standaloneControl=new StandaloneControlService(new PrivateStore(config.privateDir),shell,metrics,{revokeVmActor,afterAuthorityRevoke:invalidateControlEvidence,computer:screenOverlay.observeScreen(()=>({kind:'screen',id:'external'}),(authority,input,signal)=>shellScreen.externalComputer(authority,input,signal)),macosVm:(authority,input,signal)=>vzSandbox.agentAction(input,{kind:'agent',...authority},signal),browser:(authority,input,signal)=>{realChrome.assertAgentControl();realChrome.useLiveEngine('sandbox');return browserSandbox.agentAction(authority,input,signal);},subagents:(authority,input,signal)=>agents.orchestration.main(authority,input,signal),remote:{sshHosts:()=>sshHosts.agentHosts(),sshExec:(authority,input,signal)=>sshHosts.agentExec(authority,input,signal),candidates:()=>remoteProposals.candidates(),propose:(authority,input)=>remoteProposals.propose(authority,input)},memory:(authority,input)=>mainMemoryAction(knowledge,db,authority,input),source:(authority,input,signal)=>sourceDev.agentAction(authority,input,signal)});registerStandaloneControlRoutes(app,{control:standaloneControl,controlPort:config.controlPort,auth});
 const systemMemory=registerSystemMemoryRoutes(app,{auth,origin:config.origin,db,privateDir:config.privateDir});
 registerVzSandboxRoutes(app, {service: vzSandbox, auth:ownerAuth,agentPrincipals});
 operator.add(systemMemory,{effector:true});
 operator.add({pause:()=>shellScreen.pause(),resume:()=>shellScreen.resume()},{effector:true});
 app.addHook('preClose',async()=>{if(effectors.ready)await settleShutdown(()=>shellScreen.close());});
 operator.add({pause:()=>agents.pause(),resume:()=>agents.resume()},{effector:true});operator.setCancellation(async id=>{const [owner]=await db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;if(!owner?.user_id)throw new AppError('unauthorized','Owner must be configured',401);return agents.cancel({id:'owner:'+owner.user_id,kind:'owner',permissions:['*'],prefixes:[]},id);});
 routines=new AgentRoutineService(db,hostPrivate,agents.orchestration,{models,onError:error=>app.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Routine scheduler could not confirm dispatch; durable occurrence remains fenced')});
 if(effectors.ready)await routines.recover();registerAgentRoutineRoutes(app,{routines,auth:ownerAuth});operator.add(routines,{effector:true});
 app.post('/api/providers/compatible',async request=>configureCompatibleProvider(settings,await auth.requireOwnerMutation(requestHeaders(request)),request.body));
 app.get('/health/ready',async(_request,reply)=>{const ready=operator.isAccepting();return reply.code(ready?200:503).send({ready});});
 const authRoute=async(request:FastifyRequest,reply:FastifyReply)=>{
  const headers=requestHeaders(request);
  for(const name of ['content-length','connection','transfer-encoding'])headers.delete(name);
  const body=['GET','HEAD'].includes(request.method)?undefined:typeof request.body==='string'?request.body:JSON.stringify(request.body);
  const response=await auth.handler(new Request(new URL(request.url,config.origin),{method:request.method,headers,body}),authAddresses(request));
  if(response.ok&&request.url.split('?')[0]==='/api/owner/bootstrap'){const [owner]=await db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;if(owner?.user_id){const principal={id:'owner:'+owner.user_id,kind:'owner' as const,permissions:['*'],prefixes:[]};await library.seedDefaults(principal);await db.sql`UPDATE owner_settings SET setup_complete=true WHERE singleton AND user_id=${owner.user_id}`;}}
  reply.code(response.status);response.headers.forEach((value:string,key:string)=>{if(key!=='set-cookie')reply.header(key,value);});
  const cookies=response.headers.getSetCookie();if(cookies.length)reply.header('set-cookie',cookies);
  return reply.send(Buffer.from(await response.arrayBuffer()));
 };
 const memberShares=new CollaborationShares(db,nativeAgent.shares,hostPrivate);
 app.addHook('preClose',async()=>{memberShares.disconnect();});
 registerCollaborationAccountRoutes(app,{auth:ownerAuth,handler:authRoute,onDisable:id=>memberShares.disconnect(id)});
 registerCollaborationShareRoutes(app,{auth:ownerAuth,shares:memberShares});
 const memberProjects=new CollaborationProjects(db,nativeAgent.shares);
 registerCollaborationProjectRoutes(app,ownerAuth,memberProjects);
 registerCollaborationDeviceRoutes(app,(ownerAuth).members,new CollaborationDevices(db),memberProjects);
 app.get('/member',memberAccess,async(_request,reply)=>reply.header('referrer-policy','no-referrer').type('text/html').send(await readFile(join(webDir,'index.html'))));
 app.route({method:['GET','POST','PUT','PATCH','DELETE','OPTIONS'],url:'/api/auth/*',handler:authRoute});
 app.route({method:['GET','POST','DELETE'],url:'/api/owner/*',handler:authRoute});
 app.route({method:['GET','POST','OPTIONS'],url:'/.well-known/*',handler:authRoute});
 app.route({method:['GET','POST','OPTIONS'],url:'/mcp/.well-known/*',handler:authRoute});
 app.get('/api/setup/status',async(_request,reply)=>{reply.header('cache-control','no-store');const [row]=await db.sql`SELECT user_id,setup_complete FROM owner_settings WHERE singleton=true`;return {edition:currentEdition(),installMethod:currentInstallMethod(),ownerConfigured:Boolean(row?.user_id),setupComplete:Boolean(row?.setup_complete),localSetupUrl:'http://127.0.0.1:'+config.controlPort+'/sign-in',signInUrl:config.origin+'/sign-in'};});
 app.get('/api/health',async()=>({status:'ok',service:'agent-os',platform:process.platform,arch:process.arch,edition:currentEdition()}));
 app.get('/api/me',async request=>auth.ownerPrincipal(new Headers(request.headers as Record<string,string>)));
 if(await stat(webDir).then(s=>s.isDirectory()).catch(()=>false)){await app.register(staticFiles,{root:webDir,prefix:'/',wildcard:false});const staleAssets=staleAssetFinder(webDir);app.setNotFoundHandler(async(request,reply)=>{const path=request.url.split('?')[0]!;if(path.startsWith('/assets/')&&(request.method==='GET'||request.method==='HEAD')){let name=path.slice(8);try{name=decodeURIComponent(name);}catch{name='';}const file=name&&!name.includes('/')&&!name.includes('\\')?await staleAssets.find(name):null;if(file)return reply.header('cache-control','public, max-age=31536000, immutable').type(assetContentTypes[name.slice(name.lastIndexOf('.')+1)]??'application/octet-stream').send(createReadStream(file));}if(path==='/main'||path.startsWith('/main/')||request.url.startsWith('/api/')||path==='/hooks'||path.startsWith('/hooks/')||request.url.startsWith('/computer/')||request.url.startsWith('/mcp')||request.url.includes('/.well-known/')||path.startsWith('/assets/')||path==='/favicon.ico'||path==='/robots.txt'||path==='/apple-touch-icon.png')return reply.code(404).send({error:{code:'not_found',message:'Route not found',retryable:false}});return reply.sendFile('index.html');});}
 // Without the sandbox gateway (any host but Apple Silicon macOS) there is no sandbox capacity to admit; native agents do not use it.
 if(effectors.ready)try{await compute.start();await compute.reconcile();}catch(error){if(!gatewaySupport().supported)app.log.info({reason:gatewaySupport().reason},'Sandbox compute admission is not available on this host');else app.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Compute admission remains closed until fresh capacity and owned reservations are confirmed');}
 // Fence and settle every actual owned effector even when durable owner maintenance holds admission.
 try{await operator.quiesce();}catch(error){app.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Owned effector or legacy runtime physical settlement remains fenced');}
 if(!await activeMaintenanceMarker(settings.store))try{await operator.resume();}catch(error){app.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Owned effectors or legacy runtime settlement holds admission');}
 if(generation){
  // Leader services: the chat channels (one gateway / poller / socket per bot). onLead also takes over the cron schedule and follows
  // chat runs another generation still works on, so their answers are posted by this generation's channels.
  for(const [name,service] of [['discord',discord],['telegram',telegram],['slack',slack],['googlechat',googleChat]] as const)generation.gate.add({name,start:()=>service.start(),stop:()=>service.close()});
  generation.gate.add({name:'automation-writes',start:()=>automations.takeOver(),stop:()=>automations.releaseWriter()});
  generation.gate.onLead=async()=>{await nativeAgent.followForeignChannelRuns();};
  generation.agent=nativeAgent;
  await registerGenerationRoutes(app,{generation,store:hostPrivate});
  // The clean-up skipped above (another generation used the effectors) runs once this generation is the only live one and the leader.
  const openHostEffectors=async()=>{
   const warn=(what:string)=>(error:unknown)=>app.log.error({errorName:error instanceof Error?error.name:'UnknownError',reason:error instanceof Error?error.message:'unknown'},what);
   await sourceDev.recover().catch(warn('Source development recovery failed'));
   await shellScreen.initialize().catch(warn('Optional AgentOS screen recovery remains fenced'));
   await browserSandbox.initialize().catch(warn('AgentOS browser could not confirm a clean state'));
   await vzSandbox.initialize().catch(warn('Computer service could not start'));
   await routines!.recover().catch(warn('Routine recovery failed'));
   try{await compute.start();await compute.reconcile();}catch(error){if(gatewaySupport().supported)warn('Compute admission remains closed until fresh capacity and owned reservations are confirmed')(error);}
   effectors.open();
   await operator.openEffectors().catch(warn('Owned effectors hold admission'));
   app.log.info({generation:generation.id},'Host effectors are this generation\'s now (the other generation ended)');
  };
  let opening=false;
  const watch=setInterval(()=>{if(opening)return;opening=true;void (async()=>{
   const others=[...await generation.registry.alive()].filter(id=>id!==generation.id);
   effectors.alone=others.length===0;
   if(!effectors.ready&&effectors.alone&&generation.gate.leader)await openHostEffectors();
  })().catch(error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Generation watch failed')).finally(()=>{opening=false;});},2_000);watch.unref();
  // Last preClose: the services above are closed; the lease goes back and the row says retired (or failed on an error exit).
  app.addHook('preClose',async()=>{clearInterval(watch);await settleShutdown(()=>generation.close(process.exitCode?'failed':'retired'));});
  await generation.start();
 }
 app.addHook('onClose',async()=>{for(const close of [...effectors.ready?[()=>agents.shutdown(),()=>compute.close()]:[],()=>models.close(),()=>knowledge.stop(),()=>db.close()])await settleShutdown(close);if(shutdownFailures.length)throw new AggregateError(shutdownFailures,'Control shutdown joined cleanup but encountered unconfirmed operations');});return {app,db,auth,config,agentPrincipals,shell,shellScreen,...generation?{generation}:{},prepareExit:()=>nativeAgent.prepareExit(),close:()=>app.close()};
 }catch(error){await app.close().catch(()=>{});await db.close().catch(()=>{});throw error;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){if(process.env.AGENTOS_DEMO_MODE==='1')throw new Error('Use pnpm demo for public demo mode');const host=controlListenHost();const control=await createControl(await loadConfig());await control.app.listen({host,port:control.generation?.identity.port??control.config.controlPort});void import('../../../scripts/agentos-cli/rescue-ready.ts').then(({watchRescueInstall})=>watchRescueInstall(control.config.home,fileURLToPath(new URL('../../../',import.meta.url)),control.config.controlPort)).catch(()=>{});let closing=false;for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>{if(closing)return;closing=true;control.prepareExit();void control.close().then(()=>process.exit(0),()=>{console.error('Control cleanup failed; owned process shutdown is unconfirmed');closing=false;process.exitCode=1;});});}
