/** Chat policy for a registry row (web and terminal direct owner edits are separate). */
export type SettingTier={tier:'free'}|{tier:'approval';ownerOnly:boolean}|{tier:'forbidden';reason:string};
const classifications=new Map<string,SettingTier>();
function register(policy:SettingTier,keys:string){
 for(const key of keys.trim().split(/\s+/)){
  if(classifications.has(key))throw new Error('Duplicate settings classification: '+key);
  classifications.set(key,policy);
 }
}
const ownerApproval={tier:'approval',ownerOnly:true} as const;
const approval={tier:'approval',ownerOnly:false} as const;
const forbidden={tier:'forbidden',reason:'직접 소유자 클라이언트에서만 관리하거나 읽을 수 있는 설정입니다.'} as const;
register({tier:'free'},`
 agent.fallbacks agent.effort turns.turns web.search.provider web.search.order web.search.disabled web.search.failover agent.askWaitMinutes agent.compactAt agent.compactFormat agent.compactKeepTurns agent.compactRetryOnOverflow
 agent.chatAnswersQuestions agent.interimMessages agent.maxQueuedPerSession agent.outputStyle agent.queueMode agent.suggestions
 agent.toolOutputLimitKb computer.actionSpeed computer.overlay.color computer.overlay.textBackground computer.overlay.enabled computer.overlay.ttlSeconds
 discord.botProfile discord.catchUp discord.childThreadArchiveMinutes discord.forumTags slack.catchUp telegram.keepHistory
 voice.name ui.wallpaper
 activity.focusMinMinutes activity.idleThresholdSec activity.intervalSec activity.retentionDays
 metrics.history.intervalSec metrics.history.retention metrics.prometheus.scrapeIntervalSec
 projects.costAlertUsd workshop.minToolCalls workshop.staleDays
`);
register(approval,`
 agent.defaultModel agent.enabled agent.fast agent.backgroundModel agent.limits agent.modelEscalation
 agent.modelRoles agent.modelTierEfforts agent.modelTiers agent.presets agent.subagentModels agent.worktreePool
 agent.foregroundBudgetSeconds agent.detachedChildren
 browser.headless discord.enabled telegram.enabled slack.enabled googlechat.enabled
 dream.enabled dream.hour turns.unlimited turns.keepGoing voice.stt voice.tts
 activity.enabled metrics.history.enabled metrics.history.maxMB metrics.prometheus.maxMB metrics.prometheus.memoryLimitMB metrics.prometheus.retentionDays
 models.accountWeights models.balancer projects.enabled projects.maxWorkers projects.checkMinutes projects.todoWake projects.discordTaskForum
 orchestrator.mainTier orchestrator.tier orchestrator.maxProjectRuns workshop.enabled workshop.dailyLimit
 limits.maxRuns limits.maxSandboxes limits.cpu limits.memoryMiB limits.maxDepth limits.maxChildren
 update.keepReleases update.onTui update.periodicCheck update.watchMinutes
`);
register(ownerApproval,`
 agent.restrictToWorkspace agent.blockingGuard agent.paneConfirm agent.permissionMode agent.redactLlm agent.execSandbox agent.execSandboxImage agent.execSandboxNetwork
 agent.eagerTools agent.toolProfile agent.toolsAllow agent.toolsDeny agent.shareLinks agent.channelMirror agent.messageConfirm agent.messageTargets
 agent.instructionFiles agent.userInstructions agent.advisor agent.goal agent.resetPassAccounts agent.resetPassExpiryHours agent.resetPassExpiryMinutes agent.resetPassMode
 agentVault.autoUpdate browser.port browser.engine terminal.agents terminal.autoOpen terminal.viewer activity.agentAccess activity.vaultJournal
 discord.allowedUserIds discord.allowedChannels discord.pairing discord.guestAccess discord.guestCooldownMinutes
 telegram.allowedUserIds telegram.allowedChats telegram.guestAccess telegram.guestCooldownMinutes
 slack.allowedUserIds slack.allowedChannels slack.guestAccess slack.guestCooldownMinutes
 googlechat.allowedUserIds googlechat.allowedSpaces googlechat.appType googlechat.projectNumber googlechat.audience
 safety.autoMode safety.toolRules tools.disabled activity.excludePrivateBrowsing
 activity.collect.apps activity.collect.windowTitles activity.collect.idle activity.collect.browserDomains activity.exclude.apps activity.exclude.domains activity.exclude.titles
 hooks.enabled hooks.allowRequestSessionKey hooks.allowedSessionKeyPrefixes hooks.deliveryTargets hooks.toolAccess hooks.perMinute hooks.mappings
 mcp.taskOAuth
 host.approvalPolicy metrics.otlp.endpoint metrics.prometheus.enabled metrics.prometheus.ports models.accountOptions remote.publicOrigin
 safety.guestChatOnly safety.outputGuard safety.readOnlyCommands safety.taintConfirm safety.trustedSites safety.roles.member safety.roles.guest
 update.auto update.channel upgrade.autoRelease
`);
register(forbidden,`
 discord.managerUserIds telegram.managerUserIds slack.managerUserIds googlechat.managerUserIds
 env.platform env.home env.origin env.edition env.installMethod housekeeping.interval housekeeping.autoDisable impl.diskScan
 models.accountFirst models.windowOpen models.windowOpenHours web.search.status web.search.searxngUrl
 owner.loginMode owner.twoFactor owner.passkeys owner.recoveryCodes owner.sessions owner.apiTokens owner.members
 ui.colorScheme
`);

/** Only use templates for repeated instances of the same setting, not whole namespaces. */
export function settingTier(key:string):SettingTier|undefined{
 return classifications.get(key)??(
  /^automation\.[^.]+\.name$/.test(key)?{tier:'free'}:
  /^(automation\.[^.]+\.(enabled|overlap|schedule)|remoteVm\.[^.]+\.agentManage|cliAgents\.[^.]+\.settings)$/.test(key)?ownerApproval:undefined
 );
}
