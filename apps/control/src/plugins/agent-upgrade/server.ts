import type {FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {UpgradeAction} from '@agent-os/contracts/upgrade';
import {definePlugin,type PluginContext} from '../../plugin-host.ts';
import type {UpgradeService} from '../../upgrade.ts';
import type {SourceDevService} from '../../source-dev.ts';
import {upgradeTool} from '../../native-agent-tools.ts';

/*
 * agent-upgrade plugin (docs/plugins.md §11 W9, dev:true: it loads only in a development environment, see dev-mode.ts).
 * It wraps the existing modules and moves nothing out of them:
 *  - proposals: the agent tool agentos_upgrade with its prompt guide, and the owner's decision on a proposal
 *    (/api/upgrade/:id/approve|reject, manifest legacyRoutes, policy deny) over UpgradeService;
 *  - /api/source-dev* over SourceDevService.
 * NOT here:
 *  - release tags (ReleaseWatcher) and the routes to follow and undo an upgrade (/api/upgrade, /:id, /:id/revert, /releases*): they are
 *    the agent-update plugin (plugins/agent-update/releases.ts), so a production checkout without `.agentos-dev` is still updated by tags;
 *  - UpgradeService and its detached runner, restartHooks (drain/resume), DiscordApprovals (apv: cards), automations, the CLI routes and
 *    serveSwappedWebFiles: they stay in Control so a plugin that fails to load can never block a running upgrade, restart or rollback.
 * Control builds them and hands the service in as `host-bridge:agent-upgrade`.
 */
export const bridgeCapability='host-bridge:agent-upgrade';

export interface AgentUpgradeBridge {
 upgrade:Pick<UpgradeService,'approve'|'reject'>;
 /** Runs the agent action and, for "propose", asks for the owner's Discord approval (main.ts: upgrade.agentAction + approvals.proposed). */
 agentAction:(input:UpgradeAction,context:{sessionId:string;runId:string})=>Promise<unknown>;
 /** The source-patch service; Control keeps it (standalone source:develop agents use it too). */
 sourceDev?:Pick<SourceDevService,'rootView'|'registerRoot'|'clearRoot'|'list'|'detail'|'decide'|'rollback'>;
}

const Id=z.object({id:z.uuid()});
/**
 * The one line the main agent's system prompt gets: the development flow itself (docs/release.md: working copy → staging Mac →
 * dev branch → release tag) is in the agentos_upgrade description, which the agent reads when it loads the tool.
 */
export const upgradeGuide='To change AgentOS itself never edit the running install or restart its service: load agentos_upgrade (enable_tools) and follow its flow.';

export default definePlugin({
 activate(ctx:PluginContext){
  const bridge=ctx.service<AgentUpgradeBridge>(bridgeCapability);
  const {upgrade}=bridge;
  const read=(request:FastifyRequest)=>ctx.owner(request);
  const change=(request:FastifyRequest)=>ctx.owner(request,{mutation:true});
  const id=(request:FastifyRequest)=>Id.parse(request.params).id;

  const r=ctx.routes;
  r.post('/api/upgrade/:id/approve',async request=>{await change(request);return upgrade.approve(id(request),request.body);});
  r.post('/api/upgrade/:id/reject',async request=>{await change(request);return upgrade.reject(id(request));});

  const sourceDev=()=>{if(!bridge.sourceDev)throw new AppError('not_found','소스 개발을 쓸 수 없습니다.',404);return bridge.sourceDev;};
  r.get('/api/source-dev/root',async request=>{const p=await read(request);return sourceDev().rootView(p);});
  r.put('/api/source-dev/root',async request=>{const p=await change(request);return sourceDev().registerRoot(p,request.body);});
  r.delete('/api/source-dev/root',async request=>{const p=await change(request);return sourceDev().clearRoot(p);});
  r.get('/api/source-dev/patches',async request=>{const p=await read(request);return sourceDev().list(p,request.query);});
  r.get('/api/source-dev/patches/:id',async request=>{const p=await read(request);return sourceDev().detail(p,id(request));});
  r.post('/api/source-dev/patches/:id/decision',async request=>{const p=await change(request);return sourceDev().decide(p,id(request),request.body);});
  r.post('/api/source-dev/patches/:id/rollback',async request=>{const p=await change(request);return sourceDev().rollback(p,id(request),request.body);});

  ctx.agent.addTools(run=>run.role==='main'?[upgradeTool(input=>bridge.agentAction(input,{sessionId:run.sessionId,runId:run.runId}))]:[]);
  ctx.agent.addGuide(role=>role==='main'?upgradeGuide:'');
 }
});
