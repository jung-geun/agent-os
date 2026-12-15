import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, MemoryLocalWrite, type Principal } from '@agent-os/contracts';
import type { AuthService } from './auth.ts';

const AgentId = z.object({ id: z.uuid() }).strict();
const MemoryPath = z.string().regex(/^(MEMORY|[0-9]{4}-[0-9]{2}-[0-9]{2})\.md$/).refine(path => {
  if (path === 'MEMORY.md') return true;
  const date = new Date(path.slice(0, -3) + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === path.slice(0, -3);
}, 'Invalid memory date');
const ReadInput = z.object({ path: MemoryPath.default('MEMORY.md') }).strict();
const Revision = z.string().regex(/^[a-f0-9]{64}$/);
const WriteInput = MemoryLocalWrite.extend({ path: MemoryPath, expected_revision: Revision.nullable() });
const ReadResult = z.object({ path: MemoryPath, content: z.string(), revision: Revision.nullable() }).strict();
const WriteResult = z.object({ path: MemoryPath, revision: Revision, bytes: z.number().int().nonnegative().max(1024 * 1024) }).strict();

export interface LocalMemoryAgent {
  id: string;
}

/**
 * Agent-side private scratch (runner `memory:local`). It is not part of the owner's memory window,
 * which shows only the Main-managed wiki. Implement using authenticated forwarding to this agent's
 * runner, never host filesystem access.
 */
export interface LocalMemoryAgents {
  listForOwner(owner: Principal): Promise<readonly LocalMemoryAgent[]>;
  readLocalMemory(owner: Principal, agentId: string, input: { path: string }): Promise<{ path: string; content: string; revision: string | null }>;
  writeLocalMemory(owner: Principal, agentId: string, input: { path: string; expected_revision: string | null; content: string }): Promise<{ path: string; revision: string; bytes: number }>;
}

function headers(request: FastifyRequest): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) for (const item of value) result.append(name, item);
    else if (value !== undefined) result.set(name, value);
  }
  return result;
}

export function registerLocalMemoryRoutes(app: FastifyInstance, services: {
  auth: Pick<AuthService, 'ownerPrincipal' | 'requireOwnerMutation'>;
  agents: LocalMemoryAgents;
}): void {
  const { auth, agents } = services;
  async function owner(request: FastifyRequest, mutation = false): Promise<Principal> {
    const principal = await (mutation ? auth.requireOwnerMutation(headers(request)) : auth.ownerPrincipal(headers(request)));
    if (principal.kind !== 'owner' || principal.delegated) throw new AppError('forbidden', 'Private memory management requires the owner', 403);
    return principal;
  }
  async function scopedAgent(principal: Principal, id: string): Promise<void> {
    if (!(await agents.listForOwner(principal)).some(agent => agent.id === id)) {
      throw new AppError('not_found', 'Owner-accessible agent not found', 404);
    }
  }
  app.get('/api/agents/:id/memory', async (request, reply) => {
    const principal = await owner(request), { id } = AgentId.parse(request.params), input = ReadInput.parse(request.query);
    await scopedAgent(principal, id);
    const result = ReadResult.parse(await agents.readLocalMemory(principal, id, input));
    if (result.path !== input.path) throw new AppError('runtime_identity_mismatch', 'Runner returned a different private memory path', 503);
    reply.header('cache-control', 'no-store');
    return result;
  });
  app.put('/api/agents/:id/memory', { bodyLimit: 6 * 1024 * 1024 }, async (request, reply) => {
    const principal = await owner(request, true), { id } = AgentId.parse(request.params), input = WriteInput.parse(request.body);
    if (Buffer.byteLength(input.content, 'utf8') > 1024 * 1024) throw new AppError('invalid_input', 'Private memory exceeds 1 MiB');
    await scopedAgent(principal, id);
    // The runner serializes writers and compares this exact raw-byte revision before writing.
    const result = WriteResult.parse(await agents.writeLocalMemory(principal, id, input));
    if (result.path !== input.path) throw new AppError('runtime_identity_mismatch', 'Runner returned a different private memory path', 503);
    reply.header('cache-control', 'no-store');
    return result;
  });
}
