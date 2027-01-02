import {withPipelineAnswerChannel} from './dev-pipeline.ts';
import type {DevPipelineForks} from './dev-pipeline-fork.ts';
import {registerDevPipelineCli} from './dev-pipeline-routes.ts';
import {continuePipeline,listPipeline} from './native-task-pipeline.ts';
import {registerMeetCliRoutes} from './meet-cli-routes.ts';
import type {MeetCalendar} from './meet-calendar.ts';
import {CloudLedger} from './cloud-resources.ts';
import {resourceView} from './cloud-resource-monitor.ts';
import type {McpServerService} from './mcp-servers.ts';
import {mcpOAuthCallbackPath} from '@agent-os/contracts/mcp-connectors';
import {NativeDashboardUsage} from './native-dashboard-usage.ts';
import {registerCliModelRoutes} from './cli-model-routes.ts';
import type {RemoteWatch} from './remote-watch.ts';
import type {GitSourceService} from './git-sources.ts';
import {registerGitSourceCliRoutes} from './git-sources-routes.ts';
import {registerQuotaControlCliRoutes} from './quota-control-routes.ts';
import type {QuotaControlService} from './quota-control.ts';
import {registerCliComposerRoutes} from './cli-composer-routes.ts';
import {registerCliTaskRoutes,type CliTaskDeps} from './cli-task-routes.ts';
import {registerCliWorkspaceRoutes,type CliWorkspaceDeps} from './cli-workspace-routes.ts';
import {registerRemoteCloneRoutes,type RemoteCloneService} from './remote-clone.ts';
import {registerCliFastRoutes,type FastViews} from './cli-fast-routes.ts';
import {registerOllamaCliRoutes,type OllamaConnectionService} from './ollama-connections.ts';
import {randomBytes} from 'node:crypto';
import {registerCliQuestionRoutes,type CliQuestionDeps} from './cli-question-routes.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {constantTimeEqual} from '@agent-os/contracts/security';
import {SessionListQuery,type NativeEvent} from '@agent-os/contracts/native-agent';
import {withoutStored} from '@agent-os/contracts/stored-quota';
import {CliSettingChange,cliTokenFile,cliTokenPrefix,type CliOverview} from '@agent-os/contracts/local-cli';
import {currentAgentAuthority} from './agent-principal.ts';
import {currentEditionInfo,describeEdition} from './edition.ts';
import {detectExecIsolation} from './native-agent-tools.ts';
import {execSandboxStatus,sandboxHint} from './native-exec-sandbox.ts';
import type {AgentOSSettings} from './agentos-settings.ts';
import type {ExternalAgentOwner} from './mcp-agent.ts';
import type {NativeAgentService} from './native-agent.ts';
import type {DiscordChannelService} from './discord-channel.ts';
import type {UpgradeService} from './upgrade.ts';
import type {ReleaseWatcher} from './upgrade-releases.ts';
import type {ModelConnectionService} from './model-connections.ts';
import {agentVaultHandles} from './plugins/agent-vault/deps.ts';
import {AgentVaultUpdateRequest} from '@agent-os/contracts/agent-vault-update';
import {ProjectTodoFilter} from '@agent-os/contracts/project-todos';
import type {ProjectService} from './projects.ts';
import type {ProjectDiscordLinks} from './project-discord.ts';
import {ProjectDiscordLink,ProjectDiscordThread} from '@agent-os/contracts/projects';
import {serveExec,type NativeExecService} from './native-exec.ts';
import {registerAutoModeRoutes} from './auto-mode-routes.ts';
import {registerSecurityCliRoutes,type SecurityServices} from './security-routes.ts';
import {registerKubernetesEndpoints} from './kubernetes-routes.ts';
import type {KubernetesService} from './kubernetes.ts';

/*
 * Routes of the local owner CLI (`agentos`, scripts/agentos.ts): the TUI's home screen, chat and settings.
 *
 * Why a separate local token instead of the web owner session: the web console authenticates with a password session cookie plus a CSRF
 * token bound to the browser origin; a terminal has neither, and the existing local secrets do not fit (the bootstrap/recovery secrets
 * create or reset the owner account; the maintenance token only quiesces and resumes Control). So Control writes a fresh random token on
 * every start to <home>/private/cli-owner-token, and these routes accept it under all of these conditions:
 *  - Reading the file requires the installation owner's OS account: the private directory is 0700 and the file 0600 (PrivateStore refuses
 *    anything else). That account can already read the database, auth-secret and bootstrap secret, so the token grants nothing the
 *    account does not already have. The native agent cannot read it: the private directory is one of its protected roots.
 *  - Only a direct loopback connection (the raw socket peer, never request.ip), with no forwarding headers: the public ingress proxy on
 *    this machine is a loopback peer too, but it always adds X-Forwarded-For, so nothing arriving through it is accepted.
 *  - No browser: a request carrying Origin or Sec-Fetch-* headers is refused, and Host must be a loopback name with Control's port, so a web
 *    page (including a DNS-rebinding one) cannot drive these routes even if it guessed the token.
 *  - Agent credentials never reach a handler: every /api/cli route is `deny` in agent-route-policy.ts (403 from the central gate), and
 *    the handlers check again.
 *  - The token is compared in constant time; a missing or wrong token is 401. It is rotated on every Control start.
 * The routes call the same service methods as the owner's web routes (NativeAgentService, AgentOSSettings.ownerSet, …); requests run
 * as the owner (`requester: owner`), and a settings change is audited as "설치 소유자 (agentos CLI)".
 */

const loopbackPeers=['127.0.0.1','::1','::ffff:127.0.0.1'];
const Id=z.object({id:z.uuid()});
const Key=z.object({key:z.string().trim().min(1).max(120)});
const After=z.object({after:z.coerce.number().int().nonnegative().default(0)});
const Message=z.object({message:z.string().trim().max(32000),idempotencyKey:z.string().min(1).max(200),queueMode:z.enum(['steer','followUp']).optional()}).strict();

export interface CliRouteDeps {
 pipelineForks?:DevPipelineForks;
 diskScanStatus?:()=>Promise<NonNullable<CliOverview['diskScan']>>;
 /** `agentos kube` (kubernetes-routes.ts); the owner CLI token only. */
 kubernetes?:KubernetesService|undefined;
 fast?:FastViews;
 /** Generation mode: also accept the token another generation wrote to the file since this one started. */
 sharedToken?:boolean;
 agent:Pick<NativeAgentService,'sessionAdmin'|'sharedExport'|'status'|'listSessions'|'createSession'|'detail'|'submit'|'cancel'|'stopJob'|'resumeSession'|'getSession'|'subscribe'|'eventsAfter'|'lastSeq'|'sideCommand'|'toolRules'|'queue'|'cancelQueued'|'clearQueue'|'branchTree'|'forkSession'|'rewindSession'|'switchBranch'>&Partial<Pick<NativeAgentService,'cliTierRouting'|'cliUsageStats'|'ownerTyped'|'autoMode'|'options'|'resumePipelineTask'>>;
 settings:Pick<AgentOSSettings,'entries'|'ownerSet'|'history'>;
 discord?:Pick<DiscordChannelService,'status'>|undefined;
 upgrade?:Pick<UpgradeService,'list'>|undefined;
 releases?:Pick<ReleaseWatcher,'status'>|undefined;
 /** Release-bundle installs: <home>/update/state.json (the version installed and the last `agentos update` result). */
 packageUpdate?:()=>Promise<{current:string|null;last:{at:string;from:string|null;to:string|null;outcome:string;error:string|null}|null}|null>;
 models?:Pick<ModelConnectionService,'connections'|'catalog'|'check'>&Partial<Pick<ModelConnectionService,'discover'|'checkModelAccess'>>|undefined;
 ollama?:OllamaConnectionService|undefined;
 store:{set(name:string,value:string):Promise<void>;get?(name:string):Promise<string|undefined>};
 controlPort:number;
 mcpServers?:McpServerService;
 meetCalendar?:MeetCalendar;
 mcpCallbackOrigin?:string|undefined;
 /** `agentos project` (scripts/agentos-cli/project.ts): the projects and their TODO boards, as the owner. */
 projects?:Pick<ProjectService,'list'|'todos'>&Partial<Pick<ProjectService,'runSettings'|'setRunSettings'>>|undefined;
 /** `agentos project discord`: which Discord channel is a project's main conversation. */
 projectDiscord?:Pick<ProjectDiscordLinks,'view'|'link'|'openThread'>|undefined;
 /** The workspace project spine (workspace-projects.ts): which project a folder is, a project's conversations and channels. */
 workspaces?:Pick<CliWorkspaceDeps,'workspaces'|'hostId'>|undefined;
 /** `agentos exec` (native-exec.ts): one non-interactive run as the owner. */
 exec?:NativeExecService|undefined;
 /** `agentos mcp` and `agentos a2a` (mcp-agent.ts): the inbound connections of external agents. */
 external?:Record<'mcp'|'a2a',ExternalAgentOwner>|undefined;
 /** The agent TUI's question and confirmation cards (cli-question-routes.ts): the question queue of the native agent. */
 questions?:CliQuestionDeps['questions']|undefined;
 /** `agentos git` (git-sources.ts): the owner's registered Git hosts (read when a request comes, so a late service is found). */
 remoteWatch?:RemoteWatch;
 gitSources?:(()=>GitSourceService|undefined)|undefined;
 /** `agentos remote` (remote-clone.ts): what may be cloned from and to another installation. */
 remoteClone?:RemoteCloneService|undefined;
 /** `agentos security` (security-check.ts). */
 security?:(()=>SecurityServices|undefined)|undefined;
 /** `agentos quota` (quota-control.ts): 먼저 쓰기 and 5시간 창 미리 열기. */
 quotaControl?:QuotaControlService|undefined;
}

/** Throws unless the request is the local owner CLI (see above). Exported for tests. */
export function authorizeCli(request:Pick<FastifyRequest,'headers'>&{raw:{socket:{remoteAddress?:string|undefined}}},token:string|readonly string[],controlPort:number){
 if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','에이전트 자격 증명으로는 CLI 경로를 쓸 수 없습니다.',403);
 if(!loopbackPeers.includes(request.raw.socket.remoteAddress??''))throw new AppError('forbidden','agentos CLI 경로는 이 컴퓨터(루프백)에서만 쓸 수 있습니다.',403);
 const names=Object.keys(request.headers);
 if(names.some(name=>name==='forwarded'||name==='x-real-ip'||name.startsWith('x-forwarded-')))throw new AppError('forbidden','프록시를 거친 요청은 받지 않습니다.',403);
 if(names.some(name=>name==='origin'||name.startsWith('sec-fetch-')))throw new AppError('forbidden','브라우저 요청은 받지 않습니다.',403);
 const host=String(request.headers.host??'');
 if(!['127.0.0.1:'+controlPort,'localhost:'+controlPort,'[::1]:'+controlPort].includes(host))throw new AppError('forbidden','루프백 주소로 직접 연결해야 합니다.',403);
 const given=String(request.headers.authorization??'');
 if(!(typeof token==='string'?[token]:token).some(value=>constantTimeEqual(given,'Bearer '+value)))throw new AppError('unauthorized','agentos CLI 토큰이 없거나 맞지 않습니다.',401);
}

export async function registerCliRoutes(app:FastifyInstance,deps:CliRouteDeps&Pick<CliTaskDeps,'agent'>){
 const token=cliTokenPrefix+randomBytes(32).toString('base64url');
 await deps.store.set(cliTokenFile,token);
 // Generation mode (control-generation.ts): a generation started beside this one rotates the file; this one also accepts the token in
 // the file then (re-read every 2 s), so a CLI that read the new token is not refused by the generation it is still connected to.
 let latest=token;
 const read=deps.store.get?.bind(deps.store);
 if(deps.sharedToken&&read){const timer=setInterval(()=>{void read(cliTokenFile).then(value=>{const next=value?.trim();if(next&&next.startsWith(cliTokenPrefix))latest=next;},()=>undefined);},2_000);timer.unref();app.addHook('onClose',async()=>{clearInterval(timer);});}
 const local=(request:FastifyRequest)=>authorizeCli(request,latest===token?token:[token,latest],deps.controlPort);
 if(deps.meetCalendar)registerMeetCliRoutes(app,local,deps.meetCalendar);
 const mcp=deps.mcpServers,connectors=mcp?.connectors;
 if(mcp&&connectors){
  const base='/api/cli/mcp/connectors';
  const callback=()=>new URL(mcpOAuthCallbackPath,deps.mcpCallbackOrigin??'http://127.0.0.1:'+deps.controlPort).href;
  const id=z.object({id:z.string().max(40)}),sid=z.object({id:z.uuid()});
  app.get(base,async request=>{local(request);return {...await connectors.list(),redirectUri:callback()};});
  app.put(base+'/google-client',async request=>{local(request);return connectors.setGoogleClient(request.body);});
  app.post(base+'/:id/check',async request=>{local(request);return connectors.check(id.parse(request.params).id,request.body??{});});
  app.post(base+'/:id/connect',async request=>{local(request);return connectors.connect(id.parse(request.params).id,request.body??{});});
  app.post(base+'/google-workspace/connect-products',async request=>{local(request);return connectors.connectWorkspace(request.body??{});});
  app.post(base+'/servers/:id/login',async request=>{local(request);return mcp.oauthStart(sid.parse(request.params).id,callback());});
  app.post(base+'/servers/:id/finish',async request=>{local(request);return connectors.finish(sid.parse(request.params).id);});
 }
 app.get('/api/cli/resources',async request=>{local(request);return (await new CloudLedger(deps.agent.db).list()).map(r=>resourceView(r));});
 const dashboardUsage=new NativeDashboardUsage(deps.agent.db);
 app.get('/api/cli/usage',async request=>{local(request);return dashboardUsage.read(request.query??{});});
 registerCliModelRoutes(app,local,deps);
 if(deps.kubernetes)registerKubernetesEndpoints(app,'/api/cli/kubernetes',deps.kubernetes,local);
 if(deps.fast)registerCliFastRoutes(app,local,deps.fast);
 registerGitSourceCliRoutes(app,local,()=>deps.gitSources?.());
 if(deps.remoteWatch)app.get('/api/cli/git-sources/watch',async(request,reply)=>{local(request);reply.header('cache-control','no-store');return deps.remoteWatch!.list();});
 registerRemoteCloneRoutes(app,local,()=>deps.remoteClone);
 registerSecurityCliRoutes(app,local,()=>deps.security?.());
 registerQuotaControlCliRoutes(app,local,()=>deps.quotaControl);
 if(deps.questions)registerCliQuestionRoutes(app,{local,questions:deps.questions});
 if(deps.ollama)registerOllamaCliRoutes(app,local,deps.ollama);
 // What the agent TUI shows around its input: providers, quota, context, model, git branch, work folder (read-only).
 registerCliComposerRoutes(app,{local,agent:deps.agent,models:deps.models});
 // Its panel of sub-agents and background jobs (← ←).
 registerCliTaskRoutes(app,{local,agent:deps.agent});
 registerDevPipelineCli(app,deps.agent.db,local,deps.pipelineForks);
 if(deps.workspaces)registerCliWorkspaceRoutes(app,{local,...deps.workspaces});
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/cli/'))reply.header('cache-control','no-store');return payload;});

 app.get('/api/cli/overview',async(request):Promise<CliOverview>=>{
  local(request);
  const summary=z.object({view:z.literal('summary').optional()}).parse(request.query??{}).view==='summary';
  const status=await deps.agent.status();
  const discord=deps.discord?.status();
  const connections=!summary&&deps.models?await deps.models.connections().then(result=>result.items,()=>[]):[];
  const items=deps.upgrade?await deps.upgrade.list().catch(()=>[]):[];
  const releases=deps.releases?await deps.releases.status().catch(()=>null):null;
  const packageUpdate=deps.packageUpdate?await deps.packageUpdate().catch(()=>null):null;
  const sandbox=summary?null:await execSandboxStatus(detectExecIsolation).catch(()=>null);
  return {
   agent:{enabled:status.config.enabled,connectionId:status.config.connectionId,model:status.config.model,blocker:summary?null:status.blocker,memory:summary?{state:status.memory.state,detail:''}:status.memory},
   discord:discord?{enabled:discord.enabled,tokenSet:discord.tokenSet,state:discord.state,botName:summary?null:discord.botName,error:summary?null:discord.error,warning:summary?null:discord.warning}:null,
   models:connections.map(item=>({id:item.id,label:item.label,providerId:item.providerId,status:item.status,models:item.models.length})),
   ...!summary&&deps.diskScanStatus?{diskScan:await deps.diskScanStatus().catch(()=>undefined)}:{},
   execSandbox:sandbox?{mode:sandbox.mode,active:sandbox.active,summary:sandbox.summary,hint:sandboxHint(sandbox)}:null,
   edition:{...currentEditionInfo(),label:describeEdition()},
   upgrade:{busy:items.some(item=>item.state==='approved'||item.state==='running'),
    items:summary?[]:items.slice(0,5).map(item=>({id:item.id,state:item.state,summary:item.summary,createdAt:item.createdAt,message:item.result?.message??null})),
    package:summary&&packageUpdate?.last?{...packageUpdate,last:{...packageUpdate.last,error:null}}:packageUpdate,
    releases:releases?{auto:releases.auto,installedVersion:releases.installedVersion,latestTag:releases.latestTag,lastCheckAt:releases.lastCheckAt,lastResult:(summary?releases.lastResult?.state:releases.lastResult?.message)??null}:null},
  };
 });

 app.get('/api/cli/task-pipeline',async request=>{local(request);return listPipeline(deps.agent.db,request.query??{});});
 app.post('/api/cli/task-pipeline/continue',async(request,reply)=>{local(request);const resume=deps.agent.resumePipelineTask;if(!resume)throw new AppError('not_found','작업 재개를 사용할 수 없습니다.',404);return reply.code(202).send(await continuePipeline({db:deps.agent.db,resumePipelineTask:resume.bind(deps.agent)},request.body));});
 app.get('/api/cli/sessions',async request=>{local(request);const query=SessionListQuery.parse(request.query??{}),{items}=await deps.agent.listSessions(query.archived,{background:query.background==='1'});return {items:items.filter(item=>item.parentSessionId===null)};});
 app.post('/api/cli/sessions',async(request,reply)=>{local(request);return reply.code(201).send(await deps.agent.createSession(request.body??{}));});
 app.get('/api/cli/sessions/:id',async request=>{local(request);return deps.agent.detail(Id.parse(request.params).id);});
 // Session management (native-session-admin.ts): the CLI may import from any path the owner's account can read.
 app.put('/api/cli/sessions/:id/pin',async request=>{local(request);return deps.agent.sessionAdmin.setPinned(Id.parse(request.params).id,request.body);});
 app.put('/api/cli/sessions/:id/archive',async request=>{local(request);return deps.agent.sessionAdmin.setArchived(Id.parse(request.params).id,request.body);});
 app.delete('/api/cli/sessions/:id',async request=>{local(request);const {confirm}=z.object({confirm:z.enum(['1','true']).optional()}).parse(request.query??{});return deps.agent.sessionAdmin.delete(Id.parse(request.params).id,{confirm:confirm!==undefined});});
 app.post('/api/cli/sessions/import',async request=>{local(request);return deps.agent.sessionAdmin.importFrom(request.body,{anywhere:true});});
 app.get('/api/cli/sessions/:id/export',async request=>{local(request);const {format}=z.object({format:z.enum(['md','html']).default('md')}).parse(request.query??{});const page=await deps.agent.sharedExport(Id.parse(request.params).id,format);return {body:page.body,filename:page.filename};});
 app.post('/api/cli/sessions/:id/messages',async(request,reply)=>{local(request);const body=Message.parse(request.body),{id}=Id.parse(request.params);deps.agent.ownerTyped?.(id,body);return reply.code(202).send(await withPipelineAnswerChannel('cli',()=>deps.agent.submit(id,body,{kind:'owner'})));});
 app.post('/api/cli/sessions/:id/resume',async(request,reply)=>{local(request);return reply.code(202).send(await deps.agent.resumeSession(Id.parse(request.params).id,request.body??{},{kind:'owner'}));});
 // The CLI prints the text; its strict answer schema may be older than NativeUsageAccount.stored, so that field never goes out here.
 app.post('/api/cli/side',async request=>{local(request);const answer=await deps.agent.sideCommand(request.body,undefined,true);return answer.usages?{...answer,usages:withoutStored(answer.usages,Date.now())}:answer;});
 // Conversation branches (native-branch.ts) for `/fork` in the terminal chat; `/rewind` is sent as a chat command (recorded).
 app.get('/api/cli/sessions/:id/branches',async request=>{local(request);return deps.agent.branchTree(Id.parse(request.params).id);});
 app.post('/api/cli/sessions/:id/fork',async(request,reply)=>{local(request);return reply.code(201).send(await deps.agent.forkSession(Id.parse(request.params).id,request.body??{}));});
 app.post('/api/cli/sessions/:id/rewind',async request=>{local(request);return deps.agent.rewindSession(Id.parse(request.params).id,request.body);});
 app.post('/api/cli/sessions/:id/branch',async request=>{local(request);return deps.agent.switchBranch(Id.parse(request.params).id,request.body);});
 // The conversation's waiting messages (agentos chat: /queue): listed, one or all cancelled before they start.
 app.get('/api/cli/sessions/:id/queue',async request=>{local(request);return deps.agent.queue(Id.parse(request.params).id);});
 app.delete('/api/cli/sessions/:id/queue/:item',async request=>{local(request);const {id,item}=z.object({id:z.uuid(),item:z.string().min(1).max(80)}).parse(request.params);return deps.agent.cancelQueued(id,item);});
 app.delete('/api/cli/sessions/:id/queue',async request=>{local(request);return deps.agent.clearQueue(Id.parse(request.params).id);});
 // `agentos exec` / `-p`: one instruction run to its end, the result as JSON or (stream:true) JSON Lines (native-exec.ts serveExec).
 app.post('/api/cli/exec',async(request,reply)=>{local(request);if(!deps.exec)throw new AppError('service_unavailable','이 Control에는 exec 기능이 없습니다.',503);return serveExec(request,reply,deps.exec,{kind:'owner'});});
 app.post('/api/cli/runs/:id/cancel',async request=>{local(request);return deps.agent.cancel(Id.parse(request.params).id);});
 // One background job or monitor of a conversation, as the web's 멈추기 (native-agent-routes.ts background/stop).
 app.post('/api/cli/sessions/:id/background/stop',async request=>{local(request);return deps.agent.stopJob(Id.parse(request.params).id,request.body);});
 // The same replay-then-live stream as the web chat's /api/native-agent/sessions/:id/events (native-agent-routes.ts).
 app.get('/api/cli/sessions/:id/events',async(request,reply)=>{
  local(request);
  const {id}=Id.parse(request.params),{after}=After.parse(request.query);
  await deps.agent.getSession(id);
  const stream=reply.raw;
  reply.hijack();
  stream.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive'});
  let cursor=after,closed=false,replaying=true;
  const buffered:NativeEvent[]=[];
  const write=(event:NativeEvent)=>{
   if(closed||event.seq<=cursor)return;
   cursor=event.seq;
   if(!replaying&&stream.writableLength>1024*1024){closed=true;stream.destroy();return;}
   stream.write('event: native\ndata: '+JSON.stringify(event)+'\n\n');
  };
  const drain=()=>{
   if(closed||stream.destroyed||!stream.writableNeedDrain)return Promise.resolve();
   const {promise,resolve}=Promise.withResolvers<void>();
   const done=()=>{stream.off('drain',done);stream.off('close',done);resolve();};
   stream.once('drain',done);stream.once('close',done);
   return promise;
  };
  const unsubscribe=deps.agent.subscribe(id,event=>{if(replaying)buffered.push(event);else write(event);});
  const heartbeat=setInterval(()=>{if(!closed)stream.write(': keepalive\n\n');},10_000);
  heartbeat.unref();
  stream.once('close',()=>{closed=true;clearInterval(heartbeat);unsubscribe();});
  try{
   stream.write('event: ready\ndata: '+JSON.stringify({lastSeq:await deps.agent.lastSeq(id)})+'\n\n');
   for(;;){
    const page=await deps.agent.eventsAfter(id,cursor);
    for(const event of page)write(event);
    if(closed||stream.destroyed||page.length<500)break;
    await drain();
   }
   replaying=false;
   for(const event of buffered.splice(0))write(event);
  }catch{stream.destroy();}
 });

 app.get('/api/cli/settings',async request=>{local(request);return {...await deps.settings.entries(),history:await deps.settings.history(10)};});
 app.put('/api/cli/settings/:key',async request=>{
  local(request);
  const {key}=Key.parse(request.params),input=CliSettingChange.parse(request.body??{});
  return deps.settings.ownerSet({key,value:input.value,reason:input.reason,confirm:input.confirm});
 });
 // `agentos permissions list|add|rm`: the owner's tool permission rules (tool-permission-store.ts).
 const RuleId=z.object({id:z.string().regex(/^tr-[0-9a-f]{10}$/)});
 // `agentos project list|todo …`: the same service calls as the web 프로젝트 app, as the owner (history: "소유자 (CLI)").
 const projectsOf=()=>{if(!deps.projects)throw new AppError('service_unavailable','이 Control에는 프로젝트 기능이 없습니다.',503);return deps.projects;};
 const ProjectRef=z.object({id:z.string().trim().min(1).max(80)}),TodoRef=z.object({id:z.string().trim().min(1).max(80),todo:z.string().trim().min(1).max(80)});
 // `agentos connect` (scripts/agentos-cli/connect-guide.ts): every connection with its kind (from the catalog's sign-in method), and the live check.
 app.get('/api/cli/model-connections',async request=>{
  local(request);if(!deps.models)throw new AppError('service_unavailable','모델 연결 서비스가 없습니다.',503);
  const [list,catalog]=await Promise.all([deps.models.connections(),deps.models.catalog().catch(()=>({items:[]}))]);
  const kinds=new Map(catalog.items.flatMap(provider=>provider.authMethods.map(method=>[provider.id+'\n'+method.id,method.kind] as const)));
  return {items:list.items.map(item=>({...item,...kinds.get(item.providerId+'\n'+item.methodId)?{methodKind:kinds.get(item.providerId+'\n'+item.methodId)}:{}}))};
 });
 app.post('/api/cli/model-connections/:id/model-access',async request=>{
  local(request);if(!deps.models?.checkModelAccess)throw new AppError('not_found','모델 연결 서비스가 없습니다.',404);
  return deps.models.checkModelAccess(Id.parse(request.params).id,request.body,{assertCurrent:async()=>{local(request);}});
 });
 app.post('/api/cli/model-connections/:id/check',async request=>{
  local(request);if(!deps.models)throw new AppError('service_unavailable','모델 연결 서비스가 없습니다.',503);
  return deps.models.check(Id.parse(request.params).id,{assertCurrent:async()=>{}},request.body??{});
 });
 app.get('/api/cli/projects',async request=>{local(request);return projectsOf().list();});
 app.get('/api/cli/projects/:id/run-settings',async request=>{local(request);const projects=projectsOf();if(!projects.runSettings)throw new AppError('not_found','프로젝트 설정이 없습니다.',404);return projects.runSettings(ProjectRef.parse(request.params).id);});
 app.put('/api/cli/projects/:id/run-settings',async request=>{local(request);const projects=projectsOf();if(!projects.setRunSettings)throw new AppError('not_found','프로젝트 설정이 없습니다.',404);return projects.setRunSettings(ProjectRef.parse(request.params).id,request.body);});
 const cliOwner={requester:{kind:'owner' as const},role:'owner' as const};
 const linksOf=()=>{if(!deps.projectDiscord)throw new AppError('not_found','이 Control에는 Discord 연동이 없습니다.',404);return deps.projectDiscord;};
 app.get('/api/cli/projects/:id/discord',async request=>{local(request);return linksOf().view(ProjectRef.parse(request.params).id);});
 app.post('/api/cli/projects/:id/discord',async request=>{local(request);const result=await linksOf().link(ProjectRef.parse(request.params).id,ProjectDiscordLink.parse(request.body).channel,cliOwner);return {project:result.project,message:result.text};});
 app.post('/api/cli/projects/:id/discord/thread',async request=>{local(request);return linksOf().openThread(ProjectRef.parse(request.params).id,ProjectDiscordThread.parse(request.body).sessionId,cliOwner);});
 app.get('/api/cli/projects/:id/todos',async request=>{local(request);return projectsOf().todos.list(ProjectRef.parse(request.params).id,z.object({filter:ProjectTodoFilter.optional()}).parse(request.query??{}).filter??'open');});
 app.post('/api/cli/projects/:id/todos',async(request,reply)=>{local(request);return reply.code(201).send(await projectsOf().todos.ownerAdd(ProjectRef.parse(request.params).id,request.body,'소유자 (CLI)'));});
 app.get('/api/cli/projects/:id/todos/:todo',async request=>{local(request);const {id,todo}=TodoRef.parse(request.params);return projectsOf().todos.detail(id,todo);});
 app.post('/api/cli/projects/:id/todos/:todo',async request=>{local(request);const {id,todo}=TodoRef.parse(request.params);return projectsOf().todos.ownerChange(id,todo,request.body,'소유자 (CLI)');});
 app.get('/api/cli/tool-permissions',async request=>{local(request);return {rules:await deps.agent.toolRules.list()};});
 // `agentos auto-mode …` (scripts/agentos-cli/auto-mode.ts): the classifier's lists and 최근 차단, as the owner.
 if(deps.agent.autoMode)registerAutoModeRoutes(app,'/api/cli/auto-mode',{auto:deps.agent.autoMode,by:'소유자 (CLI)',cwd:()=>deps.agent.options?.workspaceRoot??'/',guard:async request=>{local(request);}});
 // `agentos mcp` and `agentos a2a` (scripts/agentos-cli/mcp.ts): external agents' connections (mcp-agent.ts), as the owner.
 const ExternalId=z.object({id:z.string().regex(/^[A-Za-z0-9_-]{12}$/)});
 for(const kind of ['mcp','a2a'] as const){
  const of=()=>{if(!deps.external)throw new AppError('not_found','외부 에이전트 연결 기능이 없는 Control입니다.',404);return deps.external[kind];};
  const base='/api/cli/'+kind;
  app.get(base,async request=>{local(request);return of().status();});
  app.put(base+'/settings',async request=>{local(request);return of().setEnabled(request.body);});
  app.put(base+'/scope',async request=>{local(request);return of().setScope(request.body);});
  app.post(base+'/test',async request=>{local(request);return of().test(request.body);});
  app.post(base+'/clients',async(request,reply)=>{local(request);return reply.code(201).send(await of().create(request.body??{}));});
  app.delete(base+'/clients/:id',async request=>{local(request);return {revoked:true,item:await of().revoke(ExternalId.parse(request.params).id)};});
 }
 app.post('/api/cli/tool-permissions',async(request,reply)=>{local(request);return reply.code(201).send(await deps.agent.toolRules.add(request.body,'소유자 (CLI)'));});
 app.put('/api/cli/tool-permissions/:id',async request=>{local(request);return deps.agent.toolRules.update(RuleId.parse(request.params).id,request.body);});
 app.delete('/api/cli/tool-permissions/:id',async request=>{local(request);return deps.agent.toolRules.remove(RuleId.parse(request.params).id);});
 // `agentos vault status|update|rollback` (scripts/agentos-cli/vault.ts): the Agent Vault plugin's updater (agent-vault-updater.ts).
 // An update or rollback starts in the background; the CLI follows it through GET. --from/--archive name local paths (owner's terminal).
 const vaultUpdater=()=>{const updater=agentVaultHandles()?.updater;if(!updater)throw new AppError('agent_vault_plugin_off','Agent Vault 플러그인이 꺼져 있습니다(설정 › 플러그인).',503);return updater;};
 const CliVaultUpdate=AgentVaultUpdateRequest.extend({from:z.string().min(1).max(1000).optional(),archive:z.string().min(1).max(1000).optional()}).strict();
 app.get('/api/cli/agent-vault',async request=>{local(request);const check=(request.query as {check?:unknown}|undefined)?.check==='1';return vaultUpdater().status({check});});
 app.post('/api/cli/agent-vault/update',async request=>{
  local(request);
  const input=CliVaultUpdate.parse(request.body??{});
  if(input.from&&input.archive)throw new AppError('invalid_input','--from과 --archive 중 하나만 쓰세요.',422);
  const updater=vaultUpdater();updater.start('update',input,'cli');return updater.status();
 });
 app.post('/api/cli/agent-vault/rollback',async request=>{local(request);const updater=vaultUpdater();updater.start('rollback',{},'cli');return updater.status();});
}
