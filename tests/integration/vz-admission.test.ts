import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { AppError, VzBaseImage, VzBaseSetupRequest, VzSandboxSpec, VzSandboxList, VzInputRequest, VzLeaseApproval, VzLease } from '@agent-os/contracts';
import { evaluateVzAdmission, parseDarwinHostMemory, readVzFreeDisk, VZ_MAX_CONCURRENT_SLOTS, VZ_MIN_MEMORY_BYTES, VZ_HOST_RESERVE_MEMORY_BYTES, VZ_MIN_FREE_DISK_BYTES } from '../../apps/control/src/vz-admission.ts';
import { registerVzSandboxRoutes } from '../../apps/control/src/vz-sandbox-routes.ts';
import { VzSandboxService, vzGuestCommand, type VzSandboxAccess } from '../../apps/control/src/vz-sandbox-service.ts';
import type { AuthService } from '../../apps/control/src/auth.ts';
import type { AgentPrincipalService, AgentAuthority } from '../../apps/control/src/agent-principal.ts';
import {integrationFixture, seedAgent, type IntegrationFixture} from './fixtures.ts';

const gib = 1024 ** 3;
const sample = (free = 1000, speculative = 200, files = 3000, purgeable = 100) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${free}.\nPages speculative: ${speculative}.\nFile-backed pages: ${files}.\nPages purgeable: ${purgeable}.\n`;
const admission = (overrides: Partial<Parameters<typeof evaluateVzAdmission>[0]> = {}) => evaluateVzAdmission({hostSupported: true, memory: {level: 1, totalBytes: 64 * gib, availableBytes: 16 * gib}, freeDiskBytes: 100 * gib, activeSlots: 0, requestedMemoryBytes: 4 * gib, ...overrides});
const id = '10b34d75-c6f2-4fd4-8bf2-58c7da2df117';
const leaseId = '06f257dd-94c5-4ff1-b49b-11c6049675e5';
const owner = {id: 'owner:one', kind: 'owner' as const, permissions: ['*'], prefixes: ['']};
const authority: AgentAuthority = {actor: {kind: 'subagent', id: 'fixture-agent'}, purpose: 'tools', tokenHash: 'fixture-only', expiresAt: new Date(Date.now() + 60000).toISOString()};
const directories: string[] = [];
afterEach(async () => {for (const path of directories.splice(0)) await rm(path, {recursive: true, force: true});});

describe('Measured Apple VZ admission', () => {
  it('computes non-overlapping measured memory even at normal pressure', () => {
    const parsed = parseDarwinHostMemory('1\n17179869184\n', sample());
    expect(parsed.availableBytes).toBe((1000 - 200 + 3000 + 100) * 16384);
    expect(parsed.availableBytes).not.toBe(parsed.totalBytes);
    expect(parseDarwinHostMemory('2\n17179869184\n', sample()).availableBytes).toBe(parsed.availableBytes);
    expect(parseDarwinHostMemory('4\n17179869184\n', sample()).level).toBe(4);
  });
  it('fails closed for missing, duplicate, malformed or inconsistent memory samples', () => {
    expect(() => parseDarwinHostMemory('1\n17179869184', sample().replace('Pages free: 1000.\n', ''))).toThrow();
    expect(() => parseDarwinHostMemory('1\n17179869184', sample() + 'Pages free: 1000.\n')).toThrow();
    expect(() => parseDarwinHostMemory('3\n17179869184', sample())).toThrow();
    expect(() => parseDarwinHostMemory('1\n17179869184', sample(1, 2))).toThrow();
    expect(() => parseDarwinHostMemory('1\n4096', sample())).toThrow();
    expect(() => parseDarwinHostMemory('1\n17179869184', sample().replace('16384', '0'))).toThrow();
  });
  it('reserves requested guest memory plus exactly one GiB host buffer', () => {
    expect(admission().requiredMemoryBytes).toBe(5 * gib);
    expect(admission({memory: {level: 1, totalBytes: 8 * gib, availableBytes: 5 * gib - 1}}).admitted).toBe(false);
    expect(admission({memory: {level: 1, totalBytes: 8 * gib, availableBytes: 5 * gib}}).admitted).toBe(true);
    expect(admission({requestedMemoryBytes: Number.MAX_SAFE_INTEGER}).admitted).toBe(false);
  });
  it('rejects critical pressure, unavailable telemetry, unsupported hosts and full durable slots', () => {
    expect(admission({memory: {level: 4, totalBytes: 64 * gib, availableBytes: 32 * gib}}).admitted).toBe(false);
    expect(admission({memory: null}).admitted).toBe(false);
    expect(admission({hostSupported: false}).admitted).toBe(false);
    expect(admission({activeSlots: 2}).reason).toContain('Maximum concurrent');
    expect(admission({activeSlots: 3}).admitted).toBe(false);
    expect(admission({activeSlots: -1}).admitted).toBe(false);
    expect(admission({freeDiskBytes: 30 * gib - 1}).admitted).toBe(false);
    expect(admission({freeDiskBytes: 30 * gib}).admitted).toBe(true);
  });
  it('measures the actual nearest existing destination ancestor', async () => {
    const path = await mkdtemp(join(tmpdir(), 'aos-vz-admission-')); directories.push(path);
    expect(Math.abs(await readVzFreeDisk(join(path, 'absent', 'vm')) - await readVzFreeDisk(path))).toBeLessThan(gib);
    await symlink('loop', join(path, 'loop'));
    await expect(readVzFreeDisk(join(path, 'loop'))).rejects.toThrow();
  });
  it('keeps real framework capacity thresholds explicit', () => {
    expect([VZ_MAX_CONCURRENT_SLOTS, VZ_MIN_MEMORY_BYTES, VZ_HOST_RESERVE_MEMORY_BYTES, VZ_MIN_FREE_DISK_BYTES]).toEqual([2, 4 * gib, gib, 30 * gib]);
  });
});

describe('VZ contracts never synthesize allocation or trust implicit SSH identity', () => {
  it('uses capacity and empty items, never a zero-UUID synthetic VM', () => {
    const result = VzSandboxList.parse({capacity: {...admission(), runtimeAvailable: false}, items: [], base: {state: 'absent', image: null, setup: null, setupSupported: true, blocker: 'Insufficient disk space on the VM destination filesystem.'}});
    expect(result.items).toEqual([]);
  });
  it('clones only the default base and rejects image selection or resource overrides', () => {
    expect(VzSandboxSpec.parse({id, name: 'Guest'})).toEqual({id, name: 'Guest'});
    expect(() => VzSandboxSpec.parse({id, name: 'Guest', goldenImage: leaseId})).toThrow();
    expect(() => VzSandboxSpec.parse({id, name: 'Guest', memoryBytes: 4 * gib})).toThrow();
  });
  it('accepts only owner setup start/cancel requests without host credentials', () => {
    expect(VzBaseSetupRequest.parse({action: 'start'})).toEqual({action: 'start'});
    expect(VzBaseSetupRequest.parse({action: 'cancel', setupId: id})).toEqual({action: 'cancel', setupId: id});
    expect(() => VzBaseSetupRequest.parse({action: 'start', bundlePath: '/host/bundle'})).toThrow();
    expect(() => VzBaseSetupRequest.parse({action: 'start', password: 'never'})).toThrow();
    expect(() => VzBaseSetupRequest.parse({action: 'confirm', setupId: id, fingerprint: 'SHA256:x'})).toThrow();
  });
  it('permits 2 GiB only for explicitly Linux images and retains the 4 GiB macOS minimum', () => {
    const image = {id, name: 'Platform image metadata fixture', cpuCount: 2, memoryBytes: 2 * gib, diskSizeBytes: 0, createdAt: new Date().toISOString()};
    expect(VzBaseImage.parse({...image, platform: 'linux'}).memoryBytes).toBe(2 * gib);
    expect(() => VzBaseImage.parse({...image, platform: 'linux', memoryBytes: 2 * gib - 1})).toThrow();
    expect(() => VzBaseImage.parse(image)).toThrow();
    expect(() => VzBaseImage.parse({...image, platform: 'macos'})).toThrow();
    expect(VzBaseImage.parse({...image, memoryBytes: 4 * gib}).memoryBytes).toBe(4 * gib);
    expect(VzBaseImage.parse({...image, platform: 'macos', memoryBytes: 4 * gib}).memoryBytes).toBe(4 * gib);
  });
  it('bounds native input and carries no host-side event or arbitrary keycode primitive', () => {
    expect(VzInputRequest.parse({leaseId, input: {kind: 'click', x: 12, y: 34}}).input.kind).toBe('click');
    expect(() => VzInputRequest.parse({input: {kind: 'click', x: -1, y: 0}})).toThrow();
    expect(() => VzInputRequest.parse({input: {kind: 'type', text: 'a'.repeat(4097)}})).toThrow();
    expect(() => VzInputRequest.parse({input: {kind: 'key', key: 'host-exec'}})).toThrow();
  });
  it('represents persistent owner approval as null while retaining the finite compatibility default', () => {
    const input = {actor: authority.actor, permissions: ['exec']};
    expect(VzLeaseApproval.parse(input).ttlSeconds).toBe(300);
    expect(VzLeaseApproval.parse({...input, ttlSeconds: null}).ttlSeconds).toBeNull();
    expect(VzLease.parse({id: leaseId, sandboxId: id, ...input, expiresAt: null, revokedAt: null}).expiresAt).toBeNull();
    expect(() => VzLeaseApproval.parse({...input, ttlSeconds: 0})).toThrow();
    expect(() => VzLeaseApproval.parse({...input, ttlSeconds: 3601})).toThrow();
  });
  it('cannot mutate an uninitialized or nonpersistent runtime', async () => {
    const service = new VzSandboxService('/private/unused-vz-fixture');
    await expect(service.create({id, name: 'Guest'})).rejects.toThrow('not initialized');
  });
  it('checks the configured guest MAC before any arbitrary guest command and rejects injected MACs', () => {
    const command = vzGuestCommand('02:AB:CD:EF:12:34', 'printf actual-command');
    expect(command).toContain("!= '02:ab:cd:ef:12:34'");
    expect(command.indexOf('exit 125')).toBeLessThan(command.indexOf('printf actual-command'));
    expect(command).toContain('/sbin/ifconfig en0');
    expect(() => vzGuestCommand("02:ab:cd:ef:12:34'; touch /tmp/escape", 'id')).toThrow();
  });
});

async function routes(agent?: AgentAuthority) {
  const requireOwnerMutation = vi.fn(async (headers: Headers) => {if (headers.get('x-agent-os-csrf') !== 'fixture-csrf') throw new AppError('forbidden', 'CSRF required', 403); return owner;});
  const ownerPrincipal = vi.fn(async () => owner);
  // Deliberately minimal boundary doubles: no real guest, credential or owner session is minted.
  const auth = {ownerPrincipal, requireOwnerMutation} as unknown as AuthService;
  const resolve = vi.fn(async () => agent);
  const principals = {resolve} as unknown as AgentPrincipalService;
  const service = {list: vi.fn(async () => ({items: []})), get: vi.fn(), baseSetupAction: vi.fn(async () => ({})), baseScreen: vi.fn(), create: vi.fn(async () => ({id})), action: vi.fn(), delete: vi.fn(), leases: vi.fn(async () => []), approveLease: vi.fn(), revokeLease: vi.fn(), exec: vi.fn(async (_id: string, _body: unknown, access: {assertCurrent: () => Promise<void>}) => {await access.assertCurrent(); return {stdout: 'fixture'};}), screenshot: vi.fn(), input: vi.fn()};
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {if (error instanceof AppError) return reply.code(error.status).send({error: error.code}); return reply.code(500).send({error: 'unexpected'});});
  registerVzSandboxRoutes(app, {service: service as unknown as VzSandboxService, auth, agentPrincipals: principals});
  return {app, service, requireOwnerMutation, ownerPrincipal, resolve};
}

describe('VZ human lifecycle and agent tool route boundaries', () => {
  it('rejects delegated owner projections and bearers for lifecycle decisions', async () => {
    const {app, service, requireOwnerMutation} = await routes(authority);
    try {
      const response = await app.inject({method: 'POST', url: '/api/vm/sandboxes', headers: {cookie: 'fixture=owner', 'x-agent-os-csrf': 'fixture-csrf'}, payload: {id, name: 'Guest'}});
      expect(response.statusCode).toBe(403); expect(service.create).not.toHaveBeenCalled(); expect(requireOwnerMutation).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('requires real owner cookie plus CSRF, even when a principal has owner shape', async () => {
    const {app, service} = await routes();
    try {
      const payload = {id, name: 'Guest'};
      expect((await app.inject({method: 'POST', url: '/api/vm/sandboxes', payload})).statusCode).toBe(403);
      expect((await app.inject({method: 'POST', url: '/api/vm/sandboxes', headers: {cookie: 'fixture=owner'}, payload})).statusCode).toBe(403);
      expect((await app.inject({method: 'POST', url: '/api/vm/sandboxes', headers: {cookie: 'fixture=owner', 'x-agent-os-csrf': 'fixture-csrf'}, payload})).statusCode).toBe(201);
      expect(service.create).toHaveBeenCalledTimes(1);
    } finally {await app.close();}
  });
  it('passes tools authority and a revalidation callback without projecting it into owner auth', async () => {
    const {app, service, requireOwnerMutation, resolve} = await routes(authority);
    try {
      const response = await app.inject({method: 'POST', url: `/api/vm/sandboxes/${id}/exec`, headers: {authorization: 'Bearer fixture'}, payload: {leaseId, command: 'printf fixture'}});
      expect(response.statusCode).toBe(200); expect(service.exec).toHaveBeenCalled(); expect(requireOwnerMutation).not.toHaveBeenCalled(); expect(resolve).toHaveBeenCalledTimes(2);
    } finally {await app.close();}
  });
  it('refuses screen credentials for guest execution', async () => {
    const {app, service} = await routes({...authority, purpose: 'screen'});
    try {
      expect((await app.inject({method: 'POST', url: `/api/vm/sandboxes/${id}/exec`, payload: {leaseId, command: 'id'}})).statusCode).toBe(403);
      expect(service.exec).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('keeps monitor and controller changes owner-only and requires exact assigned lifecycle leases', async () => {
    const {app, service} = await routes(authority);
    try {
      const headers = {authorization: 'Bearer fixture'};
      expect((await app.inject({method: 'GET', url: `/api/vm/sandboxes/${id}/monitor`, headers})).statusCode).toBe(403);
      expect((await app.inject({method: 'POST', url: `/api/vm/sandboxes/${id}/control`, headers, payload: {action: 'takeover', expectedEpoch: 0}})).statusCode).toBe(403);
      expect((await app.inject({method: 'POST', url: `/api/vm/sandboxes/${id}/actions`, headers, payload: {action: 'start'}})).statusCode).toBe(403);
      expect(service.action).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('keeps one-time base setup and its read-only screen owner-only', async () => {
    const setupId = '5f9f1c64-3b5f-4ac1-9c1d-0f7c2d6f3a10', delegated = await routes(authority);
    try {
      const headers = {authorization: 'Bearer fixture', cookie: 'fixture=owner', 'x-agent-os-csrf': 'fixture-csrf'};
      expect((await delegated.app.inject({method: 'POST', url: '/api/vm/base-setup', headers, payload: {action: 'start'}})).statusCode).toBe(403);
      expect((await delegated.app.inject({method: 'GET', url: `/api/vm/base-setup/screen?setupId=${setupId}`, headers})).statusCode).toBe(403);
      expect((await delegated.app.inject({method: 'POST', url: '/api/vm/base-setup/input', headers, payload: {setupId, input: {kind: 'key', key: 'enter'}}})).statusCode).toBe(404);
      expect(delegated.service.baseSetupAction).not.toHaveBeenCalled();
      expect(delegated.service.baseScreen).not.toHaveBeenCalled();
    } finally {await delegated.app.close();}
    const owner = await routes();
    try {
      expect((await owner.app.inject({method: 'POST', url: '/api/vm/base-setup', headers: {cookie: 'fixture=owner'}, payload: {action: 'start'}})).statusCode).toBe(403);
      expect((await owner.app.inject({method: 'POST', url: '/api/vm/base-setup', headers: {cookie: 'fixture=owner', 'x-agent-os-csrf': 'fixture-csrf'}, payload: {action: 'start'}})).statusCode).toBe(200);
      expect(owner.service.baseSetupAction).toHaveBeenCalledWith({action: 'start'});
    } finally {await owner.app.close();}
  });
});

describe('Persistent VZ registry and lease isolation', () => {
  let fixture: IntegrationFixture, service: VzSandboxService;
  beforeEach(async () => {
    fixture = await integrationFixture();
    authority.actor.id = (await seedAgent(fixture)).id;
    await fixture.db.sql`UPDATE agent_access SET permissions=${['vm:use']} WHERE agent_id=${authority.actor.id}`;
    service = new VzSandboxService(join(fixture.root, 'vz'), join(fixture.root, 'absent-native-runner'), fixture.db.sql);
    await service.initialize();
    const metadata = {id: leaseId, name: 'Synthetic golden metadata only', cpuCount: 2, memoryBytes: 4 * gib, diskSizeBytes: 64 * gib, createdAt: new Date().toISOString(), ssh: {username: 'fixture', port: 22, hostPublicKey: 'ssh-ed25519 AAAA'}};
    await fixture.db.sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${leaseId},${fixture.db.sql.json(metadata)})`;
    await fixture.db.sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) VALUES(${id},${leaseId},${fixture.db.sql.json({id,name:'Persistent record fixture',goldenImage:leaseId,cpuCount:2,memoryBytes:4*gib,diskSizeBytes:64*gib})},'stopped')`;
  });
  afterEach(async () => {try {await service?.close();} finally {await fixture?.close();}});
  it('retains persisted stopped identities across service restart with no helper or synthetic VM', async () => {
    await service.close();
    service = new VzSandboxService(join(fixture.root, 'vz'), join(fixture.root, 'absent-native-runner'), fixture.db.sql);
    await service.initialize();
    const list = await service.list();
    expect(list.items.map(item => item.id)).toEqual([id]);
    expect(list.items[0]?.state).toBe('stopped'); expect(list.items[0]?.ipAddress).toBeNull();
    expect(list.capacity.runtimeAvailable).toBe(false); expect(list.capacity.admitted).toBe(false);
    expect(list.base.state).toBe('ready'); expect(list.base.image?.id).toBe(leaseId); expect(list.base.image).not.toHaveProperty('ssh');
    await expect(service.action(id, 'start')).rejects.toThrow();
    expect((await fixture.db.sql`SELECT slot_reserved FROM vz_sandboxes WHERE id=${id}`)[0]?.slot_reserved).toBe(false);
  });
  it('never treats a pending base receipt as the default base and refuses to clone or start setup without a runtime', async () => {
    const pendingId = 'c1b7a6f4-1f0e-4b77-9a51-3c1c0f6f0f3e';
    await fixture.db.sql`DELETE FROM vz_sandboxes WHERE id=${id}`; await fixture.db.sql`DELETE FROM vz_golden_images WHERE id=${leaseId}`;
    await fixture.db.sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${pendingId},${fixture.db.sql.json({id: pendingId, name: 'macOS pending fixture', createdAt: new Date().toISOString(), pending: true})})`;
    const list = await service.list();
    expect(list.base).toMatchObject({state: 'absent', image: null, setup: null, setupSupported: true}); expect(list.base.blocker).toBeTruthy();
    await expect(service.create({id, name: 'Guest'})).rejects.toMatchObject({code: 'base_setup_required'});
    expect(await fixture.db.sql`SELECT id FROM vz_sandboxes`).toHaveLength(0);
    await expect(service.baseSetupAction({action: 'start'})).rejects.toMatchObject({code: 'runtime_unavailable'});
    await expect(readFile(join(fixture.root, 'vz', 'base-setup.json'))).rejects.toThrow();
  });
  it('rejects another controller for the same private storage without affecting the owner', async () => {
    const second = new VzSandboxService(join(fixture.root, 'vz'), undefined, fixture.db.sql);
    await expect(second.initialize()).rejects.toThrow();
    await second.close();
    expect((await service.get(id)).state).toBe('stopped');
  });
  it('filters agent listings and authorizes exact actor, instance and permission, not owner projection', async () => {
    expect((await service.list(authority)).items).toEqual([]);
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['screenshot'], ttlSeconds: 60});
    expect((await service.list(authority)).items.map(item => item.id)).toEqual([id]);
    const access: VzSandboxAccess = {kind: 'agent', actor: authority.actor, assertCurrent: async () => {}};
    await expect(service.exec(id, {leaseId: lease.id, command: 'id', timeoutMs: 1000}, access)).rejects.toMatchObject({status: 403});
    await expect(service.screenshot(id, lease.id, {kind: 'agent', actor: {...authority.actor, id: 'another-agent'}, assertCurrent: async () => {}})).rejects.toMatchObject({status: 403});
    await service.revokeLease(id, lease.id);
    expect((await service.leases(id))[0]?.revokedAt).not.toBeNull();
    expect((await service.list(authority)).items).toEqual([]);
    await expect(service.screenshot(id, lease.id, access)).rejects.toMatchObject({status: 403});
    expect((await service.approvedLeases(access)).items).toEqual([]);
  });
  it('retains null-expiry assignments across restart and later calls without retaining completed-run authority', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['input', 'screenshot'], ttlSeconds: null});
    expect(lease.expiresAt).toBeNull();
    expect((await fixture.db.sql`SELECT expires_at FROM vz_sandbox_leases WHERE id=${lease.id}`)[0]?.expires_at).toBeNull();
    await service.close();
    service = new VzSandboxService(join(fixture.root, 'vz'), join(fixture.root, 'absent-native-runner'), fixture.db.sql);
    await service.initialize();
    expect((await service.leases(id))[0]?.expiresAt).toBeNull();
    expect((await service.list(authority)).items.map(item => item.id)).toEqual([id]);
    expect((await service.get(id, authority)).id).toBe(id);
    const firstAccess = {kind: 'agent' as const, actor: authority.actor, assertCurrent: vi.fn(async () => {})};
    expect((await service.approvedLeases(firstAccess)).items[0]?.leases[0]?.expiresAt).toBeNull();
    // Native display boundary double; no synthetic VM allocation or real guest input is claimed.
    const boundary = service as unknown as {runners: Map<string, unknown>; operations: Map<string, unknown>; expireOperations(): Promise<void>; stop(id: string): Promise<void>};
    const inputs = new Map<string, {resolve: () => void}>(), screenshots = new Map<string, {resolve: (png: string) => void}>();
    const write = vi.fn((line: string) => {
      const request = JSON.parse(line);
      if (request.action === 'input') inputs.get(request.requestId)?.resolve();
      else screenshots.get(request.requestId)?.resolve('fixture-frame');
    });
    boundary.runners.set(id, {child: {stdin: {write}}, inputs, screenshots});
    await fixture.db.sql`UPDATE vz_sandboxes SET state='running' WHERE id=${id}`;
    const stop = vi.spyOn(boundary, 'stop');
    try {
      await expect(service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'enter'}}, firstAccess)).resolves.toEqual({delivered: true});
      expect(boundary.operations.size).toBe(0);
      const firstCalls = firstAccess.assertCurrent.mock.calls.length;
      firstAccess.assertCurrent.mockRejectedValue(new AppError('unauthorized', 'Previous run completed', 401));
      await boundary.expireOperations();
      const nextAccess = {kind: 'agent' as const, actor: authority.actor, assertCurrent: vi.fn(async () => {})};
      await expect(service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'tab'}}, nextAccess)).resolves.toEqual({delivered: true});
      await expect(service.screenshot(id, lease.id, nextAccess)).resolves.toEqual({mimeType: 'image/png', data: 'fixture-frame'});
      expect(firstAccess.assertCurrent).toHaveBeenCalledTimes(firstCalls);
      expect(stop).not.toHaveBeenCalled();
      expect(boundary.operations.size).toBe(0);
      expect((await service.leases(id))[0]).toMatchObject({expiresAt: null, revokedAt: null});
      const [{used_at, drained_at}] = await fixture.db.sql`SELECT used_at,drained_at FROM vz_sandbox_leases WHERE id=${lease.id}`;
      expect(used_at).not.toBeNull(); expect(drained_at).toBeNull();
      nextAccess.assertCurrent.mockRejectedValue(new AppError('unauthorized', 'Source permission removed', 401));
      await expect(service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'enter'}}, nextAccess)).rejects.toMatchObject({status: 401});
      expect(write).toHaveBeenCalledTimes(3);
    } finally {
      boundary.runners.delete(id); stop.mockRestore();
      await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;
    }
  });
  it('revokes and joins screenshot-only actor calls without stopping unused assignments', async () => {
    const screenshot = await service.approveLease(id, {actor: authority.actor, permissions: ['screenshot'], ttlSeconds: null});
    const unused = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: null});
    const boundary = service as unknown as {runners: Map<string, unknown>; operations: Map<string, unknown>; expireOperations(): Promise<void>; stop(id: string): Promise<void>};
    const sent = Promise.withResolvers<void>(), stop = vi.spyOn(boundary, 'stop');
    boundary.runners.set(id, {child: {stdin: {write: () => sent.resolve()}}, screenshots: new Map(), inputs: new Map()});
    await fixture.db.sql`UPDATE vz_sandboxes SET state='running' WHERE id=${id}`;
    try {
      const response = service.screenshot(id, screenshot.id, {kind: 'agent', actor: authority.actor, assertCurrent: async () => {}});
      void response.catch(() => {});
      await sent.promise;
      await boundary.expireOperations();
      expect(boundary.operations.size).toBe(1);
      await service.revokeActor(authority.actor);
      await expect(response).rejects.toMatchObject({code: 'operation_cancelled'});
      expect(boundary.operations.size).toBe(0);
      expect(stop).not.toHaveBeenCalled();
      const leases = await service.leases(id);
      expect(leases.filter(lease => [screenshot.id, unused.id].includes(lease.id)).every(lease => lease.revokedAt !== null)).toBe(true);
    } finally {
      boundary.runners.delete(id); stop.mockRestore();
      await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;
    }
  });
  it('drains used actor effects once per guest while preserving unrelated actor approvals', async () => {
    const otherId = '82bc0864-789d-402b-a6ea-70f46082a2a5';
    await fixture.db.sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) SELECT ${otherId},golden_id,spec,'stopped' FROM vz_sandboxes WHERE id=${id}`;
    const used = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: null});
    const input = await service.approveLease(id, {actor: authority.actor, permissions: ['input'], ttlSeconds: null});
    const otherGuest = await service.approveLease(otherId, {actor: authority.actor, permissions: ['input'], ttlSeconds: null});
    const foreignActor = {kind: 'subagent' as const, id: (await seedAgent(fixture)).id};
    const foreign = await service.approveLease(id, {actor: foreignActor, permissions: ['exec'], ttlSeconds: null});
    await fixture.db.sql`UPDATE vz_sandbox_leases SET used_at=now() WHERE id IN (${used.id},${input.id},${otherGuest.id})`;
    const boundary = service as unknown as {stop(id: string): Promise<void>};
    const stop = vi.spyOn(boundary, 'stop');
    try {
      await service.revokeActor(authority.actor);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(stop).toHaveBeenCalledWith(id); expect(stop).toHaveBeenCalledWith(otherId);
      expect((await fixture.db.sql`SELECT id FROM vz_sandbox_leases WHERE actor=${fixture.db.sql.json(authority.actor)} AND (revoked_at IS NULL OR drained_at IS NULL)`)).toEqual([]);
      expect((await service.leases(id)).find(lease => lease.id === foreign.id)?.revokedAt).toBeNull();
      expect((await service.get(id, {actor: foreignActor})).id).toBe(id);
      await service.revokeActor(authority.actor);
      expect(stop).toHaveBeenCalledTimes(2);
      await expect(service.get(id, authority)).rejects.toMatchObject({status: 403});
    } finally {stop.mockRestore();}
  });
  it('revokes every actor lease before drain failures and retries only undrained effects', async () => {
    const otherId = 'eafc78f5-590e-49de-b235-b7d74d300a60';
    await fixture.db.sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) SELECT ${otherId},golden_id,spec,'stopped' FROM vz_sandboxes WHERE id=${id}`;
    const first = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: null});
    const second = await service.approveLease(otherId, {actor: authority.actor, permissions: ['input'], ttlSeconds: null});
    await fixture.db.sql`UPDATE vz_sandbox_leases SET used_at=now() WHERE id IN (${first.id},${second.id})`;
    const boundary = service as unknown as {stop(id: string): Promise<void>};
    const original = boundary.stop.bind(service);
    let fail = true;
    const stop = vi.spyOn(boundary, 'stop').mockImplementation(async sandboxId => {
      expect((await fixture.db.sql`SELECT id FROM vz_sandbox_leases WHERE actor=${fixture.db.sql.json(authority.actor)} AND revoked_at IS NULL`)).toEqual([]);
      if (sandboxId === id && fail) throw new Error('Explicit drain boundary failure');
      await original(sandboxId);
    });
    try {
      await expect(service.revokeActor(authority.actor)).rejects.toThrow('some VM effects could not be drained');
      expect(stop).toHaveBeenCalledTimes(2);
      expect((await fixture.db.sql`SELECT drained_at FROM vz_sandbox_leases WHERE id=${first.id}`)[0]?.drained_at).toBeNull();
      expect((await fixture.db.sql`SELECT drained_at FROM vz_sandbox_leases WHERE id=${second.id}`)[0]?.drained_at).not.toBeNull();
      fail = false;
      await service.revokeActor(authority.actor);
      expect(stop).toHaveBeenCalledTimes(3);
      expect((await fixture.db.sql`SELECT id FROM vz_sandbox_leases WHERE actor=${fixture.db.sql.json(authority.actor)} AND drained_at IS NULL`)).toEqual([]);
    } finally {stop.mockRestore();}
  });
  it('durably revokes without a storage controller and drains persisted effects after recovery', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: null});
    await fixture.db.sql`UPDATE vz_sandbox_leases SET used_at=now() WHERE id=${lease.id}`;
    await service.close();
    await expect(service.revokeActor(authority.actor)).rejects.toThrow('revoked durably');
    expect((await service.leases(id))[0]?.revokedAt).not.toBeNull();
    expect((await fixture.db.sql`SELECT drained_at FROM vz_sandbox_leases WHERE id=${lease.id}`)[0]?.drained_at).toBeNull();
    service = new VzSandboxService(join(fixture.root, 'vz'), join(fixture.root, 'absent-native-runner'), fixture.db.sql);
    await service.initialize();
    const boundary = service as unknown as {expireOperations(): Promise<void>};
    await boundary.expireOperations();
    expect((await fixture.db.sql`SELECT drained_at FROM vz_sandbox_leases WHERE id=${lease.id}`)[0]?.drained_at).not.toBeNull();
  });
  it('accepts durable lease revocation while paused without draining an unused grant', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: 60});
    await service.pause();
    const boundary = service as unknown as {stop(id: string): Promise<void>};
    const stop = vi.spyOn(boundary, 'stop');
    try {
      await service.revokeLease(id, lease.id);
      expect((await service.leases(id))[0]?.revokedAt).not.toBeNull();
      expect(stop).not.toHaveBeenCalled();
    } finally {stop.mockRestore();}
  });
  it('rejects nonexistent and noncanonical actors without adopting identities', async () => {
    await expect(service.approveLease(id, {actor: {kind: 'subagent', id: leaseId}, permissions: ['exec'], ttlSeconds: null})).rejects.toMatchObject({status: 404});
    await expect(service.approveLease(id, {actor: {kind: 'main', id: authority.actor.id}, permissions: ['exec'], ttlSeconds: null})).rejects.toMatchObject({status: 403});
    await expect(service.approveLease(id, {actor: {kind: 'main', id: 'external:' + leaseId}, permissions: ['exec'], ttlSeconds: null})).rejects.toMatchObject({status: 403});
    expect(await service.leases(id)).toEqual([]);
  });
  it('allows assigned lifecycle only and keeps durable assignment across stop and restart', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: null});
    const access: VzSandboxAccess = {kind: 'agent', actor: authority.actor, approvalBinding:'controlled-lifecycle-source', assertCurrent: async () => {}};
    for (const permissions of [['screenshot'] as const, ['input'] as const]) {
      const observer = await service.approveLease(id, {actor: authority.actor, permissions: [...permissions], ttlSeconds: null});
      for (const action of ['start', 'stop', 'restart'] as const) await expect(service.agentAction({action, id, leaseId: observer.id}, access)).rejects.toMatchObject({status: 403});
    }
    const sibling = await seedAgent(fixture);
    await fixture.db.sql`UPDATE agent_access SET permissions=${['vm:use']} WHERE agent_id=${sibling.id}`;
    await fixture.db.sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) SELECT ${leaseId},golden_id,spec,'stopped' FROM vz_sandboxes WHERE id=${id}`;
    // Explicit native lifecycle seam, not a real guest readiness claim.
    const boundary = service as unknown as {start(id: string, assertCurrent?: () => Promise<void>): Promise<void>; stop(id: string): Promise<void>};
    const start = vi.spyOn(boundary, 'start').mockImplementation(async (vmId, assertCurrent) => {
      await assertCurrent?.();
      await fixture.db.sql`UPDATE vz_sandboxes SET state='running' WHERE id=${vmId}`;
    });
    const originalStop = boundary.stop.bind(service);
    const stop = vi.spyOn(boundary, 'stop').mockImplementation(async vmId => {
      await originalStop(vmId);
      await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${vmId}`;
    });
    const approvedAction = async (action:'start'|'stop'|'restart') => {
      const request = {action,id,leaseId:lease.id};
      await expect(service.agentAction(request,access)).rejects.toMatchObject({code:'computer_owner_approval_required'});
      const [pending] = await fixture.db.sql`SELECT id FROM agent_host_approvals WHERE actor=${fixture.db.sql.json(authority.actor)} AND execution_kind='computer-retry' AND body->>'action'=${action} AND state='pending' ORDER BY created_at DESC LIMIT 1`;
      // Explicit synthetic owner decision; native lifecycle remains the boundary double.
      await fixture.db.sql`UPDATE agent_host_approvals SET state='approved',resolved_by=${fixture.owner.id},resolved_at=now() WHERE id=${pending!.id}`;
      return service.agentAction(request,access);
    };
    try {
      expect(await approvedAction('start')).toMatchObject({state: 'running'});
      expect(await approvedAction('restart')).toMatchObject({state: 'running'});
      expect(start).toHaveBeenCalledTimes(2);
      expect((await fixture.db.sql`SELECT drained_at FROM vz_sandbox_leases WHERE id=${lease.id}`)[0]?.drained_at).toBeNull();
      expect(await approvedAction('stop')).toMatchObject({state: 'stopped'});
      expect((await service.leases(id)).find(item => item.id === lease.id)).toMatchObject({id: lease.id, expiresAt: null, revokedAt: null});
      await expect(service.agentAction({action: 'start', id, leaseId: lease.id}, {...access, actor: {kind: 'subagent', id: sibling.id}})).rejects.toMatchObject({status: 403});
      await expect(service.agentAction({action: 'start', id: leaseId, leaseId: lease.id}, access)).rejects.toMatchObject({status: 403});
    } finally {start.mockRestore(); stop.mockRestore(); await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;}
  });
  it('discards a captured frame when its durable controller epoch changes during capture', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=';
    await fixture.db.sql`UPDATE vz_sandboxes SET state='running' WHERE id=${id}`;
    // Explicit screenshot boundary: this tests metadata fencing, not live pixels.
    const screenshot = vi.spyOn(service, 'screenshot').mockImplementation(async () => {
      await fixture.db.sql`UPDATE vz_sandboxes SET controller='owner',controller_epoch=1 WHERE id=${id}`;
      return {mimeType: 'image/png', data: png};
    });
    try {
      const result = await service.monitor(id, {kind: 'owner', assertCurrent: async () => {}});
      expect(result).toMatchObject({control: {mode: 'owner', epoch: 1}, image: null});
    } finally {screenshot.mockRestore(); await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;}
  });
  it('keeps idle guests running during takeover and fences stale owner and agent epochs until explicit release', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['screenshot', 'input'], ttlSeconds: null});
    const human: VzSandboxAccess = {kind: 'owner', assertCurrent: async () => {}};
    const agent: VzSandboxAccess = {kind: 'agent', actor: authority.actor, assertCurrent: async () => {}};
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=';
    const boundary = service as unknown as {runners: Map<string, unknown>; stop(id: string): Promise<void>};
    const screenshots = new Map<string, {resolve(png: string): void}>(), inputs = new Map<string, {resolve(): void}>();
    const write = vi.fn((line: string) => {const request = JSON.parse(line); if (request.action === 'screenshot') screenshots.get(request.requestId)?.resolve(png); else inputs.get(request.requestId)?.resolve();});
    boundary.runners.set(id, {child: {stdin: {write}}, screenshots, inputs});
    await fixture.db.sql`UPDATE vz_sandboxes SET state='running' WHERE id=${id}`;
    const stop = vi.spyOn(boundary, 'stop');
    try {
      const taken = await service.control(id, 'takeover', 0, human);
      expect(taken).toMatchObject({control: {mode: 'owner', epoch: 1}, logicalWidth: 1280, logicalHeight: 800, sandbox: {state: 'running'}, image: {width: 1, height: 1}});
      expect(stop).not.toHaveBeenCalled();
      await expect(service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'enter'}}, agent)).rejects.toMatchObject({status: 409});
      await expect(service.input(id, {expectedEpoch: 0, input: {kind: 'key', key: 'enter'}}, human)).rejects.toMatchObject({status: 409});
      await expect(service.control(id, 'takeover', 0, human)).rejects.toMatchObject({status: 409});
      await expect(service.screenshot(id, lease.id, agent)).resolves.toMatchObject({data: png});
      await expect(service.input(id, {expectedEpoch: 1, input: {kind: 'key', key: 'arrowleft'}}, human)).resolves.toEqual({delivered: true});
      expect((await service.control(id, 'release', 1, human)).control).toEqual({mode: 'agent', epoch: 2});
      await expect(service.input(id, {expectedEpoch: 1, input: {kind: 'key', key: 'enter'}}, human)).rejects.toMatchObject({status: 409});
      await expect(service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'enter'}}, {...agent, expectedEpoch: 0})).rejects.toMatchObject({status: 409});
      await expect(service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'enter'}}, agent)).resolves.toEqual({delivered: true});
      expect((await service.leases(id))[0]?.revokedAt).toBeNull();
    } finally {boundary.runners.delete(id); stop.mockRestore(); await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;}
  });
  it('durably fences a pre-dispatch agent call across takeover and release without replay', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['input'], ttlSeconds: null});
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const access: VzSandboxAccess = {kind: 'agent', actor: authority.actor, assertCurrent: async () => {entered.resolve(); await resume.promise;}};
    const pending = service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'enter'}}, access);
    void pending.catch(() => {});
    await entered.promise;
    const human: VzSandboxAccess = {kind: 'owner', assertCurrent: async () => {}};
    await service.control(id, 'takeover', 0, human);
    await service.control(id, 'release', 1, human);
    resume.resolve();
    await expect(pending).rejects.toMatchObject({status: 409});
    expect((await service.leases(id))[0]?.revokedAt).toBeNull();
  });
  it('joins already-dispatched agent input before completing takeover and reports its safety stop honestly', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['input'], ttlSeconds: null});
    const entered = Promise.withResolvers<void>(), agent: VzSandboxAccess = {kind: 'agent', actor: authority.actor, assertCurrent: async () => {}};
    const boundary = service as unknown as {runners: Map<string, unknown>; operations: Map<string, unknown>; stop(id: string): Promise<void>};
    boundary.runners.set(id, {child: {stdin: {write: () => entered.resolve()}}, screenshots: new Map(), inputs: new Map()});
    await fixture.db.sql`UPDATE vz_sandboxes SET state='running' WHERE id=${id}`;
    // Native stop seam deliberately records stopped, never synthesizes a frame.
    const stop = vi.spyOn(boundary, 'stop').mockImplementation(async vmId => {
      await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${vmId}`;
    });
    const pending = service.input(id, {leaseId: lease.id, input: {kind: 'key', key: 'enter'}}, agent), rejected = expect(pending).rejects.toMatchObject({code: 'operation_cancelled'});
    try {
      await entered.promise;
      const result = await service.control(id, 'takeover', 0, {kind: 'owner', assertCurrent: async () => {}});
      await rejected;
      expect(result).toMatchObject({control: {mode: 'owner', epoch: 1}, sandbox: {state: 'stopped'}, image: null});
      expect(boundary.operations.size).toBe(0); expect(stop).toHaveBeenCalledTimes(1);
      expect((await service.leases(id))[0]?.revokedAt).toBeNull();
    } finally {boundary.runners.delete(id); stop.mockRestore(); await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;}
  });
  it('preserves controller epochs after restart and revokes used source effects while paused', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: null});
    const human: VzSandboxAccess = {kind: 'owner', assertCurrent: async () => {}};
    await service.control(id, 'takeover', 0, human);
    await service.close();
    service = new VzSandboxService(join(fixture.root, 'vz'), join(fixture.root, 'absent-native-runner'), fixture.db.sql);
    await service.initialize();
    expect((await service.monitor(id, human)).control).toEqual({mode: 'owner', epoch: 1});
    await service.pause();
    await fixture.db.sql`UPDATE vz_sandbox_leases SET used_at=now(),drained_at=NULL WHERE id=${lease.id}`;
    await service.revokeActor(authority.actor);
    expect((await service.leases(id))[0]?.revokedAt).not.toBeNull();
    expect((await fixture.db.sql`SELECT drained_at FROM vz_sandbox_leases WHERE id=${lease.id}`)[0]?.drained_at).not.toBeNull();
  });
  it('expires screenshot-only grants without stopping the guest, but drains durable used effects', async () => {
    const lease = await service.approveLease(id, {actor: authority.actor, permissions: ['screenshot'], ttlSeconds: 60});
    await fixture.db.sql`UPDATE vz_sandbox_leases SET expires_at=now()-interval '1 second' WHERE id=${lease.id}`;
    const boundary = service as unknown as {expireOperations(): Promise<void>; stop(id: string): Promise<void>};
    const stop = vi.spyOn(boundary, 'stop');
    try {
      await boundary.expireOperations();
      expect(stop).not.toHaveBeenCalled();
      expect((await service.leases(id))[0]?.revokedAt).not.toBeNull();
      const used = await service.approveLease(id, {actor: authority.actor, permissions: ['exec'], ttlSeconds: 60});
      await fixture.db.sql`UPDATE vz_sandbox_leases SET used_at=now(),revoked_at=now() WHERE id=${used.id}`;
      await boundary.expireOperations();
      expect(stop).toHaveBeenCalledWith(id);
      expect((await fixture.db.sql`SELECT drained_at FROM vz_sandbox_leases WHERE id=${used.id}`)[0]?.drained_at).not.toBeNull();
    } finally {stop.mockRestore();}
  });
  it('drops an aborted read-only screenshot request without shutting down its native display', async () => {
    // Explicit native-display boundary double: this proves cancellation routing, not a real VM frame.
    const boundary = service as unknown as {runners: Map<string, unknown>; stop(id: string): Promise<void>};
    const sent = Promise.withResolvers<void>(), stop = vi.spyOn(boundary, 'stop').mockResolvedValue(undefined);
    boundary.runners.set(id, {child: {stdin: {write: () => sent.resolve()}}, screenshots: new Map(), inputs: new Map()});
    await fixture.db.sql`UPDATE vz_sandboxes SET state='running' WHERE id=${id}`;
    try {
      const abort = new AbortController();
      const response = service.screenshot(id, undefined, {kind: 'owner', assertCurrent: async () => {}}, abort.signal);
      void response.catch(() => {});
      await sent.promise; abort.abort();
      await expect(response).rejects.toMatchObject({code: 'operation_cancelled'});
      expect(stop).not.toHaveBeenCalled();
    } finally {
      boundary.runners.delete(id); stop.mockRestore();
      await fixture.db.sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;
    }
  });
  it('refuses symlink bundle deletion without touching any external directory or dropping its durable row', async () => {
    const foreign = join(fixture.root, 'unrelated');
    await mkdir(foreign, {mode: 0o700}); await writeFile(join(foreign, 'keep'), 'unrelated');
    await symlink(foreign, join(fixture.root, 'vz', 'instances', id));
    await expect(service.delete(id)).rejects.toThrow();
    expect(await readFile(join(foreign, 'keep'), 'utf8')).toBe('unrelated');
    expect((await service.get(id)).id).toBe(id);
  });
  it('does not signal a reused PID when reconciling stale persistent runner identity', async () => {
    await service.close();
    const signal = vi.spyOn(process, 'kill');
    try {
      await fixture.db.sql`UPDATE vz_sandboxes SET state='running',slot_reserved=true,process_identity=${fixture.db.sql.json({pid:process.pid,uid:process.getuid?.()??0,start:'obsolete start identity',command:'obsolete runner command'})} WHERE id=${id}`;
      service = new VzSandboxService(join(fixture.root, 'vz'), join(fixture.root, 'absent-native-runner'), fixture.db.sql);
      await service.initialize();
      expect(signal).not.toHaveBeenCalled();
      expect((await service.get(id)).state).toBe('error');
      expect((await fixture.db.sql`SELECT slot_reserved FROM vz_sandboxes WHERE id=${id}`)[0]?.slot_reserved).toBe(false);
    } finally {signal.mockRestore();}
  });
});
