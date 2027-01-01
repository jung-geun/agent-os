import {withPipelineAnswerChannel} from './dev-pipeline.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {isNativeImage,nativeAttachmentLimits,SessionListQuery} from '@agent-os/contracts/native-agent';
import {withoutStored} from '@agent-os/contracts/stored-quota';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {NativeAgentService} from './native-agent.ts';
import {exportConversation,exportFormats} from './native-export.ts';
import {hookEvents,hookLimits} from './lifecycle-hooks.ts';
import {NativeDashboardService} from './native-dashboard.ts';
import {collectUsagePage,NativeDashboardUsage} from './native-dashboard-usage.ts';
import {NativeStatusbarService} from './native-statusbar.ts';
import {requestHeaders} from './settings.ts';
import {parseTrustedSites,safety,trustedSiteLimits} from './safety-runtime.ts';
import {createNeonAdvisory} from './neon-advisory.ts';
import {registerAutoModeRoutes} from './auto-mode-routes.ts';

import {continuePipeline,listPipeline} from './native-task-pipeline.ts';

const Id=z.object({id:z.uuid()});
const After=z.object({after:z.coerce.number().int().nonnegative().default(0)});

export function registerNativeAgentRoutes(app:FastifyInstance,{agent,auth}:{agent:NativeAgentService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  // The agent is driven only by the real owner session: agent credentials and delegated principals never reach it.
  const denied=()=>new AppError('forbidden','소유자만 에이전트를 사용할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/native-agent'))reply.header('cache-control','no-store');return payload;});
 // A private, manual planning phase. Never accepts a session ID or hands its reply to a run.
 let neon:ReturnType<typeof createNeonAdvisory>|undefined;
 app.post('/api/native-agent/neon-advisory',{bodyLimit:32*1024},async(request,reply)=>{
  const assertCurrent=()=>owner(request,true);
  await assertCurrent();
  neon??=createNeonAdvisory(agent.options);
  const controller=new AbortController();
  const disconnected=()=>{if(!reply.raw.writableEnded)controller.abort();};
  reply.raw.once('close',disconnected);
  try{return await neon(request.body,{signal:controller.signal,assertCurrent});}
  finally{reply.raw.off('close',disconnected);}
 });
 app.post('/api/owner/admission/retry',async request=>{await owner(request,true);await agent.recoverOperatorAdmission?.();return {maintenance:agent.maintenance()};});
 app.get('/api/native-agent/tasks',async request=>{await owner(request);return listPipeline(agent.db,request.query??{});});
 app.post('/api/native-agent/tasks/continue',async(request,reply)=>{await owner(request,true);return reply.code(202).send(await continuePipeline(agent,request.body));});
 app.get('/api/native-agent',async request=>{await owner(request);const {sessionId}=z.object({sessionId:z.uuid().optional()}).parse(request.query??{});return agent.status(sessionId);});
 app.put('/api/native-agent/sessions/:id/model',async request=>{await owner(request,true);return agent.setSessionModel(Id.parse(request.params).id,request.body,'picker');});
 // Takes back a model chosen while the conversation works that still waits for the run's next turn (native-model-switch.ts).
 app.put('/api/native-agent/sessions/:id/model/cancel',async request=>{await owner(request,true);return agent.cancelPendingModel(Id.parse(request.params).id);});
 // The conversation's tool permission mode (native-permission-mode.ts), and the owner's default for a conversation not created yet.
 app.put('/api/native-agent/sessions/:id/permission-mode',async request=>{await owner(request,true);return agent.setSessionPermissionMode(Id.parse(request.params).id,request.body);});
 app.get('/api/native-agent/sessions/:id/permission-mode',async request=>{await owner(request);const {id}=Id.parse(request.params);await agent.getSession(id);return agent.permissionMode(id);});
 // Neon plans (neon-plans.ts): the conversation's switch and its plan card. A plan is made in the background; the card says when it is done.
 const neonOf=async(request:FastifyRequest,mutation=false)=>{
  await owner(request,mutation);
  const session=await agent.getSession(Id.parse(request.params).id);
  if(session.parentSessionId!==null)throw new AppError('subsession_read_only','하위 세션에서는 쓸 수 없습니다. 상위 대화에서 쓰세요.',409);
  return session.id;
 };
 const byOwner={kind:'owner' as const};
 app.get('/api/native-agent/sessions/:id/neon',async request=>agent.neon.view(await neonOf(request)));
 app.put('/api/native-agent/sessions/:id/neon',async request=>agent.neon.setEnabled(await neonOf(request,true),request.body,byOwner));
 app.post('/api/native-agent/sessions/:id/neon/plan',{bodyLimit:32*1024},async(request,reply)=>{const id=await neonOf(request,true);await agent.neon.start(id,request.body,byOwner);return reply.code(202).send(await agent.neon.view(id));});
 app.put('/api/native-agent/sessions/:id/neon/plan',{bodyLimit:256*1024},async request=>{const id=await neonOf(request,true);return withPipelineAnswerChannel('web',()=>agent.neon.edit(id,request.body,byOwner));});
 app.post('/api/native-agent/sessions/:id/neon/plan/run',async(request,reply)=>{const id=await neonOf(request,true);return reply.code(202).send(await withPipelineAnswerChannel('web',()=>agent.neon.run(id,request.body,byOwner)));});
 app.post('/api/native-agent/sessions/:id/neon/plan/discard',async request=>{const id=await neonOf(request,true);return withPipelineAnswerChannel('web',()=>agent.neon.discard(id,request.body,byOwner));});
 // User-defined commands, prompt templates and skills for the input box's "/" list (custom-commands.ts); read-only.
 app.get('/api/native-agent/commands',async request=>{await owner(request);return agent.customCommands();});
 app.get('/api/native-agent/permission-mode',async request=>{await owner(request);return {mode:await agent.defaultPermissionMode(),own:false};});
 // Saved presets (model + effort + permission mode; native-model-roles.ts), applied like /preset.
 app.put('/api/native-agent/sessions/:id/preset',async request=>{await owner(request,true);return agent.applyPreset(Id.parse(request.params).id,z.object({name:z.string()}).parse(request.body).name);});
 app.get('/api/native-agent/presets',async request=>{await owner(request);return agent.getPresets();});
 // Tool permission rules (tool-permission-store.ts): the owner's "항상 허용 / 항상 거절" list, edited in the console and by the CLI.
 const RuleId=z.object({id:z.string().regex(/^tr-[0-9a-f]{10}$/)});
 const rulesView=async()=>{await safety.ready();return {rules:await agent.toolRules.list(),readOnlyCommands:safety.state().readOnlyCommands};};
 app.get('/api/tool-permissions',async request=>{await owner(request);return rulesView();});
 app.post('/api/tool-permissions',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await agent.toolRules.add(request.body,'소유자 (설정)'));});
 app.put('/api/tool-permissions/:id',async request=>{await owner(request,true);return agent.toolRules.update(RuleId.parse(request.params).id,request.body);});
 app.delete('/api/tool-permissions/:id',async request=>{await owner(request,true);return agent.toolRules.remove(RuleId.parse(request.params).id);});
 // Auto mode classifier (auto-mode.ts, docs/auto-mode.md): the lists, the switch, 최근 차단 and the setup draft. The owner's alone
 // (agent-route-policy 'deny'): an agent must never widen what is let through without a card.
 registerAutoModeRoutes(app,'/api/auto-mode',{auto:agent.autoMode,by:'소유자 (설정)',cwd:()=>agent.options.workspaceRoot,guard:async(request,mutation)=>{await owner(request,mutation);}});
 // Lifecycle hooks (lifecycle-hooks.ts, docs/hooks.md): the list, approving a project file's exact content, switching hooks off. The
 // owner's alone (agent-route-policy 'deny'): an agent must never approve a hook file it may have written itself.
 const HookTrust=z.object({path:z.string().min(1).max(4096),hash:z.string().regex(/^[0-9a-f]{64}$/),trusted:z.boolean().default(true)});
 app.get('/api/agent-hooks',async request=>{await owner(request);const {cwd}=z.object({cwd:z.string().min(1).max(4096).optional()}).parse(request.query??{});return agent.hooks.listing(cwd);});
 app.put('/api/agent-hooks/trust',async request=>{
  await owner(request,true);const body=HookTrust.parse(request.body);
  try{return await agent.hooks.trust(body.path,body.hash,body.trusted);}
  catch(error){if((error as {code?:unknown}).code==='hook_changed')throw new AppError('conflict',(error as Error).message,409);throw error;}
 });
 // Sub-agent definitions (agent-definitions.ts, docs/subagents.md): the list, and approving a project file's exact content. The owner's
 // alone (agent-route-policy 'deny'): an agent must never approve a definition it may have written itself.
 const DefinitionTrust=z.object({path:z.string().min(1).max(4096),hash:z.string().regex(/^[0-9a-f]{64}$/),trusted:z.boolean().default(true)});
 app.get('/api/agent-definitions',async request=>{await owner(request);const {cwd}=z.object({cwd:z.string().min(1).max(4096).optional()}).parse(request.query??{});return agent.agentDefinitions.listing(cwd);});
 app.put('/api/agent-definitions/trust',async request=>{
  await owner(request,true);const body=DefinitionTrust.parse(request.body);
  try{await agent.agentDefinitions.trust(body.path,body.hash,body.trusted);}
  catch(error){const code=(error as {code?:unknown}).code;if(code==='definition_changed')throw new AppError('conflict',(error as Error).message,409);if(code==='definition_missing')throw new AppError('not_found',(error as Error).message,404);throw error;}
  return agent.agentDefinitions.listing();
 });
 // The conversation's changed files (write_file/edit_file, from the checkpoints) as diffs and the repository's git diff, for the changes panel.
 app.get('/api/native-agent/sessions/:id/changes',async request=>{await owner(request);const {repo}=z.object({repo:z.string().min(1).max(4096).optional()}).parse(request.query??{});return agent.changes(Id.parse(request.params).id,repo);});
 app.put('/api/agent-hooks/state',async request=>{await owner(request,true);const {off}=z.object({off:z.boolean()}).parse(request.body);await agent.hooks.setOff(off);return agent.hooks.listing();});
 // Adding to and removing from the global file (<home>/hooks.json): the owner's own commands, applied without a further approval.
 const HookAdd=z.object({event:z.enum(hookEvents),matcher:z.string().max(500).default(''),command:z.string().trim().min(1).max(4000).optional(),/** Another type, or a command with more fields: the entry as it goes into the file (readHookHandler checks it). */handler:z.record(z.string().max(60),z.unknown()).refine(value=>JSON.stringify(value).length<=8000,'훅이 너무 깁니다.').optional(),timeoutSec:z.number().int().min(1).max(hookLimits.maxTimeoutSec).optional()}).refine(value=>(value.command===undefined)!==(value.handler===undefined),'command와 handler 가운데 하나만 보내세요.');
 const hookFileError=(error:unknown)=>{const code=(error as {code?:unknown}).code;if(code==='hook_refused')return new AppError('conflict',(error as Error).message,409);if(code==='hook_invalid')return new AppError('invalid_input',(error as Error).message,422);if(code==='hook_missing')return new AppError('not_found',(error as Error).message,404);return error;};
 app.post('/api/agent-hooks/hooks',async request=>{
  await owner(request,true);const body=HookAdd.parse(request.body);
  if(body.matcher.trim()&&body.matcher.trim()!=='*'){try{new RegExp(body.matcher);}catch{throw new AppError('invalid_input','matcher가 올바른 정규식이 아닙니다.',422);}}
  try{await agent.hooks.addGlobal({event:body.event,matcher:body.matcher,...body.command?{command:body.command}:{},...body.handler?{handler:body.handler}:{},...body.timeoutSec?{timeoutSec:body.timeoutSec}:{}});}catch(error){throw hookFileError(error);}
  return agent.hooks.listing();
 });
 app.post('/api/agent-hooks/hooks/:id/test',async request=>{
  await owner(request,true);const {id}=z.object({id:z.string().regex(/^hk-[0-9a-f]{12}$/)}).parse(request.params);
  try{return await agent.hooks.test(id,agent.options.workspaceRoot);}catch(error){throw hookFileError(error);}
 });
 app.delete('/api/agent-hooks/hooks/:id',async request=>{
  await owner(request,true);const {id}=z.object({id:z.string().regex(/^hk-[0-9a-f]{12}$/)}).parse(request.params);
  try{await agent.hooks.removeGlobal(id);}catch(error){throw hookFileError(error);}
  return agent.hooks.listing();
 });
 app.put('/api/agent-hooks/hooks/:id',async request=>{await owner(request,true);const {id}=z.object({id:z.string().regex(/^hk-[0-9a-f]{12}$/)}).parse(request.params);const {disabled}=z.object({disabled:z.boolean()}).parse(request.body);await agent.hooks.setDisabled(id,disabled);return agent.hooks.listing();});
 // Trusted sites (safety-runtime.ts trustedSites): what web_fetch reads from them over https does not taint a run. The owner's alone, in
 // the web console: agent credentials and delegated principals are refused here (owner) and the agentos_settings row is read-only.
 const trustedView=async()=>{await safety.ready();return {sites:safety.state().trustedSites,max:trustedSiteLimits.max};};
 app.get('/api/safety/trusted-sites',async request=>{await owner(request);return trustedView();});
 app.put('/api/safety/trusted-sites',async request=>{
  await owner(request,true);
  const sites=parseTrustedSites(z.object({sites:z.array(z.string().max(300)).max(trustedSiteLimits.max*2)}).strict().parse(request.body).sites);
  await safety.ready();
  const old=safety.state().trustedSites;
  await safety.update(state=>({...state,trustedSites:sites}));
  await agent.options.audit('safety.trusted_sites',{actor:'웹 콘솔 소유자',old,new:sites});
  return trustedView();
 });
 app.put('/api/native-agent/config',async request=>{await owner(request,true);return agent.updateConfig(request.body);});
 // The default model's failover chain as runs would use it now (native-failover.ts), for the settings preview.
 app.get('/api/native-agent/fallbacks',async request=>{await owner(request);return agent.fallbackChain();});
 // The question queue (native-question-queue.ts): every question waiting for an answer, answered or closed in one go. The owner's alone.
 const queueReply=(reply:{code:(status:number)=>unknown},results:{status:number;ok:boolean}[])=>{
  // Every item refused as too late (409): the whole request says so; otherwise 200 with a result per item.
  if(results.length&&results.every(item=>!item.ok&&item.status===409))reply.code(409);
  return {results};
 };
 app.get('/api/native-agent/questions',async request=>{await owner(request);return agent.questionQueue.list((request.query as {scope?:string}|undefined)?.scope);});
 app.post('/api/native-agent/questions/answer',async(request,reply)=>{await owner(request,true);return queueReply(reply,await withPipelineAnswerChannel('web',()=>agent.questionQueue.answer(request.body)));});
 app.post('/api/native-agent/questions/dismiss',async(request,reply)=>{await owner(request,true);return queueReply(reply,await agent.questionQueue.dismiss(request.body));});
 // The 닫기 of question cards in one conversation (the given ones, or every open one): closed without an answer, the agent told so.
 app.post('/api/native-agent/sessions/:id/questions/close',async(request,reply)=>{await owner(request,true);return queueReply(reply,await agent.questionQueue.closeIn(Id.parse(request.params).id,request.body));});
 app.get('/api/native-agent/sessions',async request=>{await owner(request);const query=SessionListQuery.parse(request.query??{});return agent.listSessions(query.archived,{background:query.background==='1',projects:query.projects==='1'});});
 // Work the conversation started that still runs after its last run (native-background.ts); the open conversation polls it while there is any.
 app.get('/api/native-agent/sessions/:id/background',async request=>{await owner(request);return agent.sessionBackground(Id.parse(request.params).id);});
 // What it runs or waits for right now, with the end of each command's output (session-activity.ts): the chat's 진행 상황 panel. Read-only.
 app.get('/api/native-agent/sessions/:id/activity',async request=>{await owner(request);return agent.sessionActivity(Id.parse(request.params).id);});
 // Its task graphs (native-task-graph.ts): the 태스크 panel shows every task with its state, dependencies and sub-agent.
 app.post('/api/native-agent/sessions/:id/background/stop',async request=>{await owner(request,true);return agent.stopJob(Id.parse(request.params).id,request.body);});
 app.post('/api/native-agent/sessions/:id/child-message',{bodyLimit:64*1024},async(request,reply)=>{await owner(request,true);return reply.code(202).send(await agent.ownerChildMessage(Id.parse(request.params).id,request.body));});
 app.get('/api/native-agent/sessions/:id/task-graphs',async request=>{await owner(request);return agent.taskGraphs(Id.parse(request.params).id);});
 app.get('/api/native-agent/sessions/:id/task-boards',async request=>{await owner(request);return agent.taskBoards(Id.parse(request.params).id);});
 app.get('/api/native-agent/execution-hosts',async request=>{await owner(request);return agent.executionHosts();});
 app.post('/api/native-agent/sessions',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await agent.createSession(request.body));});
 app.get('/api/native-agent/sessions/:id',async request=>{
  await owner(request);
  const {id}=Id.parse(request.params),{waitReasons,history,before,include}=z.object({waitReasons:z.string().optional(),history:z.string().optional(),before:z.string().min(1).max(24_000).optional(),include:z.string().max(2400).optional()}).parse(request.query??{});
  return history==='1'?agent.historyPage(id,{...before?{before}:{},waitReasons:waitReasons==='1',include:include?z.array(z.uuid()).max(64).parse(include.split(',')):[]}):agent.detail(id,waitReasons==='1');
 });
 // The chat's side panel: what the next request carries part by part (estimated), the compaction setting, tools and workspace.
 app.get('/api/native-agent/context',async request=>{await owner(request);return agent.context();});
 app.get('/api/native-agent/sessions/:id/context',async request=>{await owner(request);return agent.context(Id.parse(request.params).id);});
 // Session management (native-session-admin.ts, migration 0054): pin, archive, delete (confirmed; refused while work is in flight) and
 // import of Claude Code / Codex session files (read only; the web may import from their own session folders).
 app.put('/api/native-agent/sessions/:id/pin',async request=>{await owner(request,true);return agent.sessionAdmin.setPinned(Id.parse(request.params).id,request.body);});
 app.put('/api/native-agent/sessions/:id/archive',async request=>{await owner(request,true);return agent.sessionAdmin.setArchived(Id.parse(request.params).id,request.body);});
 app.delete('/api/native-agent/sessions/:id',async request=>{await owner(request,true);const {confirm}=z.object({confirm:z.enum(['1','true']).optional()}).parse(request.query??{});return agent.sessionAdmin.delete(Id.parse(request.params).id,{confirm:confirm!==undefined});});
 app.get('/api/native-agent/import/candidates',async request=>{await owner(request);return {items:await agent.sessionAdmin.candidates()};});
 app.post('/api/native-agent/import',async request=>{await owner(request,true);return agent.sessionAdmin.importFrom(request.body);});
 // Sharing (native-share.ts): a redacted Markdown/HTML export for the owner to save, and read-only links (off until agent.shareLinks is on).
 app.get('/api/native-agent/sessions/:id/share/export',async(request,reply)=>{
  await owner(request);
  const {format}=z.object({format:z.enum(['md','html']).default('html')}).parse(request.query??{});
  const {body,contentType,filename}=await agent.sharedExport(Id.parse(request.params).id,format);
  return reply.header('content-type',contentType).header('content-disposition',`attachment; filename="chat.${format}"; filename*=UTF-8''${encodeURIComponent(filename)}`).send(body);
 });
 app.get('/api/native-agent/sessions/:id/share',async request=>{await owner(request);return agent.shares.status(Id.parse(request.params).id);});
 app.post('/api/native-agent/sessions/:id/share',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await agent.shares.create(Id.parse(request.params).id,request.body));});
 app.delete('/api/native-agent/sessions/:id/share/:linkId',async request=>{await owner(request,true);const {id,linkId}=z.object({id:z.uuid(),linkId:z.uuid()}).parse(request.params);return agent.shares.revoke(id,linkId);});
 // The link itself: no login (the unguessable token is the credential), read-only, never indexed or cached, no script runs in the page.
 app.get('/api/native-agent/shared/:token',async(request,reply)=>{
  const {token}=z.object({token:z.string().max(200)}).parse(request.params),page=await agent.shares.read(token,request.socket.remoteAddress??'');
  return reply.header('content-type',page.contentType).header('content-security-policy',"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'").header('x-robots-tag','noindex, nofollow').header('referrer-policy','no-referrer').header('x-content-type-options','nosniff').send(page.body);
 });
 app.get('/api/native-agent/sessions/:id/export',async(request,reply)=>{
  await owner(request);
  const {format}=z.object({format:z.enum(exportFormats)}).parse(request.query??{});
  const {body,contentType,filename}=await exportConversation(await agent.transcript(Id.parse(request.params).id),format);
  return reply.header('content-type',contentType).header('content-disposition',`attachment; filename="chat.${format}"; filename*=UTF-8''${encodeURIComponent(filename)}`).send(body);
 });
 app.post('/api/native-agent/sessions/:id/messages',async(request,reply)=>{await owner(request,true);const {id}=Id.parse(request.params);agent.ownerTyped(id,request.body);return reply.code(202).send(await withPipelineAnswerChannel('web',()=>agent.submit(id,request.body)));});
 // A picture or file sent to the agent, for the conversation view. Only the owner reads it. Pictures are served as the image type they were checked
 // to be; any other file only as a download (plain text as text, everything else as opaque bytes), never as something a browser would run.
 app.get('/api/native-agent/attachments/:id',async(request,reply)=>{
  await owner(request);
  const {item,data}=await agent.attachments.read(Id.parse(request.params).id);
  const image=isNativeImage(item.mimeType),audio=item.mimeType.startsWith('audio/');
  return reply.header('content-type',image||audio?item.mimeType:item.mimeType==='text/plain'?'text/plain; charset=utf-8':'application/octet-stream').header('x-content-type-options','nosniff').header('content-security-policy',"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'")
   .header('content-disposition',`${image||audio?'inline':'attachment'}; filename="${image?'image':audio?'audio':'file'}"; filename*=UTF-8''${encodeURIComponent(item.name)}`).send(data);
 });
 app.post('/api/native-agent/attachments',{bodyLimit:Math.ceil(nativeAttachmentLimits.fileBytes/3)*4+4096},async(request,reply)=>{await owner(request,true);return reply.code(201).send(await agent.uploadAttachment(request.body));});
 // A side command ("btw"): answered beside the conversation, never recorded in it.
 /** `storedQuota=1`: the client reads NativeUsageAccount.stored (stored-quota.ts); an older one refuses the whole answer for it. */
 const readsStored=(query:unknown)=>z.object({storedQuota:z.string().optional()}).parse(query??{}).storedQuota==='1';
 app.post('/api/native-agent/side',async request=>{await owner(request,true);const answer=await agent.sideCommand(request.body,undefined,true);return answer.usages&&!readsStored(request.query)?{...answer,usages:withoutStored(answer.usages,Date.now())}:answer;});
 // Tokens and API-equivalent cost per model, provider, account and source over a time range (사용량 통계).
 app.get('/api/native-agent/stats',async request=>{await owner(request);return agent.stats(request.query??{});});
 /** Adds how many conversations have only background work left, for a client that asked (older ones refuse an unknown field). */
 const withBackground=async<T extends object>(query:unknown,answer:T)=>z.object({background:z.string().optional()}).parse(query??{}).background==='1'?{...answer,background:await agent.backgroundConversations()}:answer;
 // The desktop's top status bar: work in progress, today's activity, the tightest subscription quota and tokens (native-statusbar.ts).
 const statusbar=new NativeStatusbarService({db:agent.db,waitingReason:id=>agent.waitingReason(id),stats:query=>agent.stats(query),tokenPeriods:(now,offset,since)=>agent.statusbarTokens(now,offset,since),usages:async()=>(await agent.sideCommand({message:'/usages'})).usages});
 app.get('/api/native-agent/statusbar',async request=>{
  await owner(request);
  const bar=await statusbar.read(request.query??{});
  return withBackground(request.query,bar.quota.usages&&!readsStored(request.query)?{...bar,quota:{...bar.quota,usages:withoutStored(bar.quota.usages,Date.now())}}:bar);
 });
 // The agent chat's 대시보드: what each run is doing, today's endings, questions waiting, newest errors, per channel (native-dashboard.ts).
 const dashboard=new NativeDashboardService({db:agent.db});
 const dashboardUsage=new NativeDashboardUsage(agent.db);
 let usageTimer:NodeJS.Timeout|undefined,usageClosed=false;
 const tickUsage=(delay=100)=>{
  if(usageClosed)return;
  usageTimer=setTimeout(async()=>{
   try{tickUsage(await collectUsagePage(agent.db)?100:5000);}
   catch(error){app.log.warn({err:error},'Dashboard usage collection paused');tickUsage(5000);}
  },delay).unref();
 };
 app.addHook('onReady',async()=>{tickUsage();});
 app.addHook('onClose',async()=>{usageClosed=true;clearTimeout(usageTimer);});
 // Owner-only invalidation stream. No conversation data or event replay.
 const inboxStreams=new Set<()=>void>();
 app.addHook('preClose',async()=>{for(const close of inboxStreams)close();});
 app.get('/api/native-agent/dashboard/inbox-events',async(request,reply)=>{
  await owner(request);
  if(inboxStreams.size>=32)throw new AppError('rate_limited','대시보드 연결이 너무 많습니다.',429);
  const stream=reply.raw;
  reply.hijack();
  stream.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no'});
  const close=()=>stream.destroy();
  const send=()=>{if(stream.writableNeedDrain)close();else if(!stream.destroyed)stream.write('event: changed\ndata: {}\n\n');};
  inboxStreams.add(close);
  const off=agent.onInboxChange(send),heartbeat=setInterval(()=>{if(!stream.writableNeedDrain&&!stream.destroyed)stream.write(': keepalive\n\n');},15_000).unref();
  stream.once('close',()=>{off();clearInterval(heartbeat);inboxStreams.delete(close);});
  send();
 });
 app.get('/api/native-agent/dashboard/plans',async request=>{
  await owner(request);
  const items=await agent.neon.pendingPlans();
  return {items:(await Promise.all(items.map(async item=>{
   const session=await agent.getSession(item.sessionId).catch(()=>null);
   return session?{...item,title:session.title}:null;
  }))).filter(item=>item!==null)};
 });
 app.get('/api/native-agent/dashboard/usage',async request=>{await owner(request);return dashboardUsage.read(request.query??{});});
 app.get('/api/native-agent/dashboard',async request=>{await owner(request);return withBackground(request.query,await dashboard.read(request.query??{}));});
 // Agent sessions as panes (native-panes.ts): the tree the pane tool shows, for the owner's dashboard (guests' conversations marked).
 const PanesQuery=z.object({state:z.enum(['working','queued','blocked','idle','done','failed']).optional(),offset:z.coerce.number().int().min(0).max(10_000).optional(),limit:z.coerce.number().int().min(1).max(200).optional()});
 app.get('/api/native-agent/panes',async(request,reply)=>{await owner(request);reply.header('cache-control','no-store');const query=PanesQuery.parse(request.query??{});return agent.panes({state:query.state,offset:query.offset,limit:query.limit});});
 // The conversation's message queue (native-queue-mode.ts): waiting messages to cancel, edit or reorder before they start. The owner's alone.
 const QueueItem=z.object({id:z.uuid(),item:z.string().min(1).max(80)});
 app.get('/api/native-agent/sessions/:id/queue',async request=>{await owner(request);return agent.queue(Id.parse(request.params).id);});
 app.put('/api/native-agent/sessions/:id/queue/order',async request=>{await owner(request,true);return agent.reorderQueue(Id.parse(request.params).id,request.body);});
 app.put('/api/native-agent/sessions/:id/queue/:item',async request=>{await owner(request,true);const {id,item}=QueueItem.parse(request.params);return agent.editQueued(id,item,request.body);});
 app.delete('/api/native-agent/sessions/:id/queue/:item',async request=>{await owner(request,true);const {id,item}=QueueItem.parse(request.params);return agent.cancelQueued(id,item);});
 app.delete('/api/native-agent/sessions/:id/queue',async request=>{await owner(request,true);return agent.clearQueue(Id.parse(request.params).id);});
 app.post('/api/native-agent/runs/:id/cancel',async request=>{await owner(request,true);return agent.cancel(Id.parse(request.params).id);});
 // "이어서 진행": continues a conversation or a sub-agent (its sub-session) whose newest run ended without finishing (native-resume.ts).
 app.post('/api/native-agent/sessions/:id/resume',async(request,reply)=>{await owner(request,true);return reply.code(202).send(await agent.resumeSession(Id.parse(request.params).id,request.body??{},{kind:'owner'}));});
 // Conversation branches (native-branch.ts): the tree, fork ("여기서 분기"), rewind (conversation / files / both), switching between
 // edit-and-resend branches ("< 1/2 >") and edit-and-resend itself. Rewind, switch and edit are refused while work is in flight.
 app.get('/api/native-agent/sessions/:id/branches',async request=>{await owner(request);return agent.branchTree(Id.parse(request.params).id);});
 app.post('/api/native-agent/sessions/:id/fork',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await agent.forkSession(Id.parse(request.params).id,request.body??{}));});
 app.post('/api/native-agent/sessions/:id/rewind',async request=>{await owner(request,true);return agent.rewindSession(Id.parse(request.params).id,request.body);});
 app.post('/api/native-agent/sessions/:id/branch',async request=>{await owner(request,true);return agent.switchBranch(Id.parse(request.params).id,request.body);});
 app.post('/api/native-agent/sessions/:id/edit',async(request,reply)=>{await owner(request,true);return reply.code(202).send(await agent.editMessage(Id.parse(request.params).id,request.body));});
 app.get('/api/native-agent/sessions/:id/events',async(request,reply)=>{
  await owner(request);
  const {id}=Id.parse(request.params),{after,history}=After.extend({history:z.string().optional()}).parse(request.query);
  // Existence and ownership are checked before the stream is hijacked, so a bad id is a normal 404.
  await agent.getSession(id);
  const stream=reply.raw;
  reply.hijack();
  stream.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no'});
  let cursor=after,closed=false,replaying=true,dirty=false;
  const write=(event:Parameters<Parameters<NativeAgentService['subscribe']>[1]>[0])=>{
   if(closed||event.seq<=cursor)return;
   cursor=event.seq;
   // The cap guards a slow live consumer. A replay is bounded by the stored history and is paced by drain() between pages instead.
   if(!replaying&&stream.writableLength>1024*1024){closed=true;stream.destroy();return;}
   stream.write('event: native\ndata: '+JSON.stringify(event)+'\n\n');
  };
  // Resolves once the socket buffer has emptied or the client is gone, so a long replay yields to the event loop instead of filling memory.
  const drain=()=>{
   if(closed||stream.destroyed||!stream.writableNeedDrain)return Promise.resolve();
   const {promise,resolve}=Promise.withResolvers<void>();
   const done=()=>{stream.off('drain',done);stream.off('close',done);resolve();};
   stream.once('drain',done);stream.once('close',done);
   return promise;
  };
  // Subscribing before the replay read means no event can fall between the two.
  const unsubscribe=agent.subscribe(id,event=>{if(replaying)dirty=true;else write(event);},history==='1');
  const heartbeat=setInterval(()=>{if(!closed&&!stream.writableNeedDrain)stream.write(': keepalive\n\n');},10_000);
  heartbeat.unref();
  stream.once('close',()=>{closed=true;clearInterval(heartbeat);unsubscribe();});
  try{
   stream.write('event: ready\ndata: '+JSON.stringify({lastSeq:await agent.lastSeq(id,history==='1')})+'\n\n');
   // The journal *is* the backlog. A blocked socket keeps one bounded page and a dirty bit,
   // not every live payload since it connected. Move past unknown newer-generation types too.
   while(!closed&&!stream.destroyed){
    dirty=false;
    const page=await agent.replayPage(id,cursor,32,history==='1');
    for(const event of page.events){if(closed)break;write(event);if(stream.writableNeedDrain)await drain();}
    cursor=page.cursor;
    if(!page.full&&!dirty)break;
   }
   replaying=false;
  }catch{stream.destroy();}
 });
}
