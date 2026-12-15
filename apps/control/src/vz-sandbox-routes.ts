import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { AppError, VzSandboxSpec, VzSandboxAction, VzControlRequest, VzBaseSetupRequest, VzLeaseApproval, VzExecRequest, VzScreenshotRequest, VzInputRequest } from '@agent-os/contracts';
import type { VzSandboxAccess } from './vz-sandbox-service.ts';
import type { ComputerService } from './computer-service.ts';
import type { AuthService } from './auth.ts';
import { currentAgentAuthority, type AgentPrincipalService } from './agent-principal.ts';

function requestHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(', '));
  }
  return headers;
}
const Id = z.object({id: z.string().uuid()});

/** auth MUST be the original cookie-backed AuthService, never the delegated owner projection. */
export function registerVzSandboxRoutes(app: FastifyInstance, options: {service: ComputerService; auth: AuthService; agentPrincipals: AgentPrincipalService}): void {
  const {service, auth, agentPrincipals} = options;
  async function requireHuman(request: FastifyRequest, mutation = false) {
    const headers = requestHeaders(request);
    if (currentAgentAuthority() || await agentPrincipals.resolve(headers) || headers.has('authorization') || !headers.has('cookie')) throw new AppError('forbidden', 'A real owner cookie session is required', 403);
    const principal = mutation ? await auth.requireOwnerMutation(headers) : await auth.ownerPrincipal(headers);
    if (principal.kind !== 'owner') throw new AppError('forbidden', 'Owner authentication required', 403);
    return principal;
  }
  async function reader(request: FastifyRequest) {
    const authority = await agentPrincipals.resolve(requestHeaders(request));
    if (!authority) await requireHuman(request);
    return authority;
  }
  async function access(request: FastifyRequest, expectedEpoch?: number): Promise<VzSandboxAccess> {
    const headers = requestHeaders(request), authority = await agentPrincipals.resolve(headers);
    if (!authority) {
      await requireHuman(request, true);
      return {kind: 'owner', expectedEpoch, assertCurrent: async () => {await requireHuman(request, true);}};
    }
    if (authority.purpose !== 'tools') throw new AppError('forbidden', 'VM tools require a tools principal', 403);
    return {kind: 'agent', actor: authority.actor, approvalBinding:'principal:'+authority.tokenHash, expiresAt: authority.expiresAt, assertCurrent: async () => {
      const current = await agentPrincipals.resolve(headers);
      if (!current || current.tokenHash !== authority.tokenHash || current.purpose !== 'tools') throw new AppError('unauthorized', 'Agent authority expired or was revoked', 401);
    }};
  }
  async function operation<T>(request: FastifyRequest, reply: FastifyReply, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const cancel = () => {if (!reply.raw.writableEnded) abort.abort();};
    request.raw.once('aborted', cancel); reply.raw.once('close', cancel);
    try {return await run(abort.signal);} finally {request.raw.off('aborted', cancel); reply.raw.off('close', cancel);}
  }
  app.addHook('onSend', async (request, reply, payload) => {if (request.url.startsWith('/api/vm/')) reply.header('cache-control', 'no-store'); return payload;});
  app.get('/api/vm/sandboxes', async request => service.list(await reader(request)));
  app.get('/api/vm/sandboxes/:id', async request => service.get(Id.parse(request.params).id, await reader(request)));
  // One-time default base preparation is an owner-only cookie-session surface; agents start it only through provision.
  app.post('/api/vm/base-setup', async request => {await requireHuman(request, true); return service.baseSetupAction(VzBaseSetupRequest.parse(request.body));});
  app.get('/api/vm/base-setup/screen', async (request, reply) => {
    await requireHuman(request); const {setupId} = z.object({setupId: z.string().uuid()}).strict().parse(request.query);
    return operation(request, reply, signal => service.baseScreen(setupId, signal));
  });
  app.post('/api/vm/sandboxes', async (request, reply) => {await requireHuman(request, true); const result = await service.create(VzSandboxSpec.parse(request.body)); return reply.code(201).send(result);});
  app.post('/api/vm/sandboxes/:id/actions', async (request, reply) => {
    const body = VzSandboxAction.parse(request.body), authorized = await access(request, body.expectedEpoch), id = Id.parse(request.params).id;
    if (authorized.kind === 'agent') {
      const leaseId = body.leaseId;
      if (!leaseId) throw new AppError('forbidden', 'Lifecycle requires the matching assigned guest lease', 403);
      return operation(request, reply, signal => service.agentAction({action: body.action, id, leaseId}, authorized, signal));
    }
    return service.action(id, body.action, authorized, body.expectedEpoch);
  });
  app.get('/api/vm/sandboxes/:id/monitor', async (request, reply) => {
    await requireHuman(request);
    const owner: VzSandboxAccess = {kind: 'owner', assertCurrent: async () => {await requireHuman(request);}};
    return operation(request, reply, signal => service.monitor(Id.parse(request.params).id, owner, signal));
  });
  app.post('/api/vm/sandboxes/:id/control', async (request, reply) => {
    await requireHuman(request, true);
    const body = VzControlRequest.parse(request.body), owner: VzSandboxAccess = {kind: 'owner', assertCurrent: async () => {await requireHuman(request, true);}};
    return operation(request, reply, signal => service.control(Id.parse(request.params).id, body.action, body.expectedEpoch, owner, signal));
  });
  app.delete('/api/vm/sandboxes/:id', async (request, reply) => {await requireHuman(request, true); await service.delete(Id.parse(request.params).id); return reply.code(204).send();});
  app.get('/api/vm/sandboxes/:id/leases', async request => {await requireHuman(request); return {items: await service.leases(Id.parse(request.params).id)};});
  app.post('/api/vm/sandboxes/:id/leases', async (request, reply) => {await requireHuman(request, true); return reply.code(201).send(await service.approveLease(Id.parse(request.params).id, VzLeaseApproval.parse(request.body)));});
  app.delete('/api/vm/sandboxes/:id/leases/:leaseId', async (request, reply) => {
    await requireHuman(request, true); const params = Id.extend({leaseId: z.string().uuid()}).parse(request.params);
    await service.revokeLease(params.id, params.leaseId); return reply.code(204).send();
  });
  app.post('/api/vm/sandboxes/:id/exec', async (request, reply) => {
    const body = VzExecRequest.parse(request.body), authorized = await access(request, body.expectedEpoch), id = Id.parse(request.params).id;
    return operation(request, reply, signal => service.exec(id, body, authorized, signal));
  });
  app.post('/api/vm/sandboxes/:id/screenshot', async (request, reply) => {
    const body = VzScreenshotRequest.parse(request.body), authorized = await access(request, body.expectedEpoch), id = Id.parse(request.params).id;
    return operation(request, reply, signal => service.screenshot(id, body.leaseId, authorized, signal));
  });
  app.post('/api/vm/sandboxes/:id/input', async (request, reply) => {
    const body = VzInputRequest.parse(request.body), authorized = await access(request, body.expectedEpoch), id = Id.parse(request.params).id;
    return operation(request, reply, signal => service.input(id, body, authorized, signal));
  });
}
