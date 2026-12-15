import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import { AppError, type Principal } from '@agent-os/contracts';
import { executeSystemMemoryCommand, registerSystemMemoryRoutes, SystemMemoryService, type SystemMemoryAction, type SystemMemoryOutcome } from '../../apps/control/src/system-memory.ts';
import { integrationFixture, type IntegrationFixture } from './fixtures.ts';
import { OperatorService } from '../../apps/control/src/operator.ts';
import type {DiskCleanupPlan,DiskCleanupResult} from '../../apps/control/src/system-memory-cleanup.ts';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
const apps: FastifyInstance[] = [];
let fixture: IntegrationFixture | undefined;
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); await fixture?.close(); fixture = undefined; vi.resetAllMocks(); });
const origin = 'https://memory.example.invalid';
const owner: Principal = { id: 'owner:memory-fixture', kind: 'owner', permissions: ['*'], prefixes: [] };
const headers = { host: new URL(origin).host, origin, cookie: 'owner=fixture', 'x-agent-os-csrf': 'fixture-token' };
function setup(execute: (action: SystemMemoryAction) => Promise<{ outcome: SystemMemoryOutcome }> = vi.fn(async () => ({ outcome: 'completed' as const })), platform = 'darwin') {
  const service = new SystemMemoryService({ db: fixture!.db, platform, hasExecutable: () => true, execute });
  const app = Fastify(); apps.push(app);
  const auth = {
    ownerPrincipal: vi.fn(async (input: Headers) => {
      if (input.get('cookie') !== 'owner=fixture') throw new AppError('unauthorized', 'Fixture owner required', 401);
      return owner;
    }),
    requireOwnerMutation: vi.fn(async (input: Headers) => {
      if (input.get('cookie') !== 'owner=fixture') throw new AppError('unauthorized', 'Fixture owner required', 401);
      if (input.get('origin') !== origin || input.get('x-agent-os-csrf') !== 'fixture-token') throw new AppError('forbidden', 'Fixture CSRF required', 403);
      return owner;
    }),
  };
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    return reply.code(error instanceof z.ZodError ? 422 : 500).send({ error: { code: 'invalid_input' } });
  });
  registerSystemMemoryRoutes(app, { auth, origin, db: fixture!.db, privateDir:fixture!.config.privateDir,service });
  return { app, service, execute, auth };
}
const body = { action: 'sync', confirmation: 'SYNC_MAC_HOST' };

describe('owner-only explicit macOS host memory management', () => {
  beforeEach(async () => { fixture = await integrationFixture(); });
  it('makes GET no-store and effect-free, including when commands are unavailable', async () => {
    const { app, execute } = setup();
    const response = await app.inject({ method: 'GET', url: '/api/system/memory', headers });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ platform: 'darwin', scope: 'control-host', busy: false, operation: null });
    expect(execute).not.toHaveBeenCalled();
    const unavailable = new SystemMemoryService({ db: fixture!.db, platform: 'linux', hasExecutable: () => true, execute });
    expect((await unavailable.status()).actions.every(action => !action.available)).toBe(true);
    await expect(unavailable.start(body)).rejects.toThrow('unavailable');
    const missing = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: path => path !== '/usr/sbin/purge', execute });
    expect((await missing.status()).actions.find(action => action.action === 'purge')?.available).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });
  it('blocks anonymous, missing CSRF, bearer, foreign origin and foreign host before execution', async () => {
    const { app, execute, auth } = setup();
    for (const badHeaders of [
      { ...headers, cookie: '' }, { ...headers, 'x-agent-os-csrf': '' },
      { ...headers, authorization: 'Bearer fixture' }, { ...headers, origin: 'https://foreign.invalid' },
      { ...headers, host: 'foreign.invalid' }, { ...headers, 'sec-fetch-site': 'cross-site' },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/system/memory', headers: badHeaders, payload: body });
      expect([401, 403]).toContain(response.statusCode);
    }
    expect(auth.requireOwnerMutation).toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    auth.requireOwnerMutation.mockResolvedValueOnce({ ...owner, kind: 'agent' } as Principal);
    expect((await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload: body })).statusCode).toBe(403);
    expect(execute).not.toHaveBeenCalled();
    expect(await fixture!.db.sql`SELECT key FROM settings WHERE key='system-memory-host-operation'`).toHaveLength(0);
  });
  it('requires an exact action-specific host confirmation and rejects commands, paths and query passthrough', async () => {
    const { app, execute } = setup();
    for (const payload of [
      { action: 'sync' }, { action: 'sync', confirmation: true },
      { action: 'purge', confirmation: 'SYNC_MAC_HOST' }, { action: 'sync', confirmation: 'PURGE_MAC_HOST' },
      { ...body, command: 'rm -rf /' }, { ...body, path: '/proc/sys/vm/drop_caches' },
      { action: 'drop_caches', confirmation: 'PURGE_MAC_HOST' },
    ]) expect((await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: '/api/system/memory?path=foreign', headers, payload: body })).statusCode).toBe(422);
    expect(execute).not.toHaveBeenCalled();
  });
  it('serializes actions and preserves operation status after HTTP admission', async () => {
    const gate = Promise.withResolvers<{ outcome: SystemMemoryOutcome }>();
    const execute = vi.fn(() => gate.promise);
    const { app, service } = setup(execute);
    const first = await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload: body });
    expect(first.statusCode).toBe(202);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.json()).toMatchObject({ busy: true, operation: { action: 'sync', state: 'running' } });
    const second = await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload: { action: 'purge', confirmation: 'PURGE_MAC_HOST' } });
    expect(second.statusCode).toBe(409);
    expect(execute).toHaveBeenCalledTimes(1);
    gate.resolve({ outcome: 'completed' });
    await vi.waitFor(async () => expect((await service.status()).operation?.state).toBe('completed'));
    expect((await service.status()).busy).toBe(false);
    expect((await service.status()).operation?.message).toContain('does not guarantee');
    expect(JSON.stringify(await service.status())).not.toContain('bytesFreed');
  });
  it('settles an unapproved noninteractive purge as failed and admits a later action without uncertainty acknowledgment', async () => {
    commandCompletion({ code: 1 }, 'sudo: a password is required');
    const { app, service } = setup(executeSystemMemoryCommand);
    const receipt = await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload: { action: 'purge', confirmation: 'PURGE_MAC_HOST' } });
    expect(receipt.statusCode).toBe(202);
    await vi.waitFor(async () => expect((await service.status()).operation?.state).toBe('failed'));
    const failed = await app.inject({ method: 'GET', url: '/api/system/memory', headers });
    expect(failed.json()).toMatchObject({ busy: false, operation: { id: receipt.json().operation.id, state: 'failed' } });
    commandCompletion(null);
    const next = await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload: body });
    expect(next.statusCode).toBe(202);
    await service.close();
    expect((await service.status()).operation?.state).toBe('completed');
  });
  it('keeps uncertain outcomes locked and never describes them as cancelled', async () => {
    const execute = vi.fn(async () => ({ outcome: 'uncertain' as const }));
    const service = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: () => true, execute });
    await service.start({ action: 'purge', confirmation: 'PURGE_MAC_HOST' });
    await vi.waitFor(async () => expect((await service.status()).operation?.state).toBe('uncertain'));
    expect((await service.status()).busy).toBe(true);
    expect((await service.status()).operation?.message).toContain('does not prove privileged purge stopped');
    await expect(service.start(body)).rejects.toThrow('uncertain');
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it('sanitizes unexpected executor errors as uncertain instead of leaking output or unlocking', async () => {
    const service = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: () => true, execute: async () => { throw new Error('private host diagnostic'); } });
    await service.start(body);
    await vi.waitFor(async () => expect((await service.status()).operation?.state).toBe('uncertain'));
    expect((await service.status()).busy).toBe(true);
    expect(JSON.stringify(await service.status())).not.toContain('private host diagnostic');
  });
  it('joins the running observer on Control close without pretending a privileged timeout stopped', async () => {
    const gate = Promise.withResolvers<{ outcome: SystemMemoryOutcome }>();
    const { app, service } = setup(vi.fn(() => gate.promise));
    await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload: { action: 'purge', confirmation: 'PURGE_MAC_HOST' } });
    let closed = false;
    const closing = app.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    gate.resolve({ outcome: 'uncertain' });
    await closing;
    expect((await service.status()).operation?.state).toBe('uncertain');
    expect((await service.status()).busy).toBe(true);
    await expect(service.start(body)).rejects.toThrow('shutting down');
  });
  it('recovers an unfinished committed claim as uncertain across observers without journal writes on GET', async () => {
    const operation = { id: crypto.randomUUID(), observerId: crypto.randomUUID(), action: 'purge', state: 'running', startedAt: new Date().toISOString() };
    await fixture!.db.sql`INSERT INTO settings(key,value) VALUES('system-memory-host-operation',${fixture!.db.sql.json(operation)})`;
    const { app, execute, service } = setup();
    const first = await app.inject({ method: 'GET', url: '/api/system/memory', headers });
    expect(first.json()).toMatchObject({ busy: true, operation: { id: operation.id, state: 'uncertain' } });
    const [row] = await fixture!.db.sql`SELECT value,revision FROM settings WHERE key='system-memory-host-operation'`;
    expect(row?.value).toEqual(operation);
    const revision = row?.revision;
    await service.status();
    const [unchanged] = await fixture!.db.sql`SELECT revision FROM settings WHERE key='system-memory-host-operation'`;
    expect(unchanged?.revision).toBe(revision);
    expect((await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload: body })).statusCode).toBe(409);
    const restarted = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: () => true, execute });
    expect((await restarted.status()).operation?.state).toBe('uncertain');
    await expect(restarted.start(body)).rejects.toThrow('uncertain');
    expect(execute).not.toHaveBeenCalled();
  });
  it('commits before execution and serializes separate service observers through the DB claim', async () => {
    const gate = Promise.withResolvers<{ outcome: SystemMemoryOutcome }>();
    const execute = vi.fn(async () => {
      const [row] = await fixture!.db.sql`SELECT value FROM settings WHERE key='system-memory-host-operation'`;
      expect(row?.value.state).toBe('running');
      return gate.promise;
    });
    const first = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: () => true, execute });
    const second = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: () => true, execute });
    const admissions = await Promise.allSettled([first.start(body), second.start(body)]);
    expect(admissions.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(admissions.filter(result => result.status === 'rejected')).toHaveLength(1);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    gate.resolve({ outcome: 'completed' });
    await Promise.all([first.close(), second.close()]);
    const third = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: () => true, execute: async () => ({ outcome: 'declined' }) });
    await third.start(body);
    await third.close();
    expect((await third.status()).operation?.state).toBe('declined');
  });
  it('fences a POST admission waiting on the journal lock before maintenance begins', async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const hold = fixture!.db.tx(async sql => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('system-memory-host-operation',0))`;
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const { service, execute } = setup();
    const starting = service.start(body);
    const paused = service.pause();
    release.resolve();
    await hold;
    await expect(starting).rejects.toThrow('paused');
    await paused;
    expect(execute).not.toHaveBeenCalled();
    expect((await service.status()).operation).toBeNull();
    await service.resume();
    await service.start(body);
    await service.close();
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it('joins admitted work during pause and never clears durable uncertainty on resume', async () => {
    const gate = Promise.withResolvers<{ outcome: SystemMemoryOutcome }>();
    const { service } = setup(vi.fn(() => gate.promise));
    await service.start(body);
    const pausing = service.pause();
    await expect(service.start(body)).rejects.toThrow('paused');
    gate.resolve({ outcome: 'uncertain' });
    await expect(pausing).resolves.toBeUndefined();
    await service.resume();
    expect((await service.status()).operation?.state).toBe('uncertain');
    await expect(service.start(body)).rejects.toThrow('uncertain');
    const readStatus = vi.spyOn(service, 'status');
    const closing = service.close();
    await closing;
    const reads = readStatus.mock.calls.length;
    expect(service.close()).toBe(closing);
    await service.close();
    expect(readStatus).toHaveBeenCalledTimes(reads);
  });
  it('lets the real operator quiesce with uncertain or prior-observer running cache work without clearing its memory-action gate', async () => {
    for (const state of ['uncertain', 'running']) {
      const operation = { id: crypto.randomUUID(), observerId: crypto.randomUUID(), action: 'purge', state, startedAt: new Date().toISOString() };
      await fixture!.db.sql`INSERT INTO settings(key,value) VALUES('system-memory-host-operation',${fixture!.db.sql.json(operation)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
      const { app, service, execute } = setup();
      const operator = new OperatorService(fixture!.db);
      operator.add(service);
      await operator.resume();
      expect((await operator.quiesce()).accepting).toBe(false);
      expect((await service.status()).operation?.state).toBe('uncertain');
      await operator.resume();
      for (const payload of [body, { action: 'purge', confirmation: 'PURGE_MAC_HOST' }]) expect((await app.inject({ method: 'POST', url: '/api/system/memory', headers, payload })).statusCode).toBe(409);
      expect(execute).not.toHaveBeenCalled();
    }
  });
  it('requires owner CSRF and exact uncertainty acknowledgment, preserves history, and never claims completion', async () => {
    const operation = { id: crypto.randomUUID(), observerId: crypto.randomUUID(), action: 'purge', state: 'running', startedAt: new Date().toISOString() };
    await fixture!.db.sql`INSERT INTO settings(key,value) VALUES('system-memory-host-operation',${fixture!.db.sql.json(operation)})`;
    const { app, service, execute } = setup();
    const payload = { operationId: operation.id, confirmation: 'ACKNOWLEDGE_UNCERTAIN_MAC_HOST' };
    const url = '/api/system/memory/acknowledge';
    expect((await app.inject({ method: 'POST', url, headers: { ...headers, 'x-agent-os-csrf': '' }, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers, payload: { ...payload, operationId: crypto.randomUUID() } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url, headers, payload: { ...payload, confirmation: true } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url, headers, payload: { ...payload, command: '/usr/sbin/purge' } })).statusCode).toBe(422);
    const acknowledged = await app.inject({ method: 'POST', url, headers, payload });
    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json()).toMatchObject({ busy: false, operation: { id: operation.id, state: 'uncertain', acknowledgedAt: expect.any(String) } });
    expect(acknowledged.json().operation.message).toContain('not proof');
    expect(execute).not.toHaveBeenCalled();
    const restarted = new SystemMemoryService({ db: fixture!.db, platform: 'darwin', hasExecutable: () => true, execute });
    expect((await restarted.status()).busy).toBe(false);
    await restarted.start(body);
    await restarted.close();
    const [history] = await fixture!.db.sql`SELECT value FROM settings WHERE key=${'system-memory-host-history:'+operation.id}`;
    expect(history?.value).toMatchObject({ operation, acknowledgment: { acknowledgedAt: expect.any(String), provesCompletion: false, provesStopped: false } });
    expect((await service.status()).operation?.id).not.toBe(operation.id);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it('never permits acknowledgment to bypass a currently observed running command', async () => {
    const gate = Promise.withResolvers<{ outcome: SystemMemoryOutcome }>();
    const { service } = setup(vi.fn(() => gate.promise));
    const admitted = await service.start(body);
    await expect(service.acknowledge({ operationId: admitted.operation!.id, confirmation: 'ACKNOWLEDGE_UNCERTAIN_MAC_HOST' })).rejects.toThrow('Only the exact uncertain');
    gate.resolve({ outcome: 'completed' });
    await service.close();
  });
  it('requires owner mutation authorization even for a read-only disk preview and rejects arbitrary scope',async()=>{
    const {app,service}=setup(),preview=vi.spyOn(service,'diskPreview').mockResolvedValue({id:crypto.randomUUID(),createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60_000).toISOString(),scope:'mac-host-npm-content-cache',path:'/fixture/.npm/_cacache/content-v2/sha512',selectedFiles:0,selectedBytes:0,selectedLogicalBytes:0,immediateAvailableBytes:100,preserved:[],note:'fixture'});
    const url='/api/system/memory/cleanup/preview';
    for(const bad of [{...headers,'x-agent-os-csrf':''},{...headers,authorization:'Bearer fixture'},{...headers,origin:'https://foreign.invalid'}])expect((await app.inject({method:'POST',url,headers:bad,payload:{}})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url,headers,payload:{path:'/backups',force:true}})).statusCode).toBe(422);
    expect(preview).not.toHaveBeenCalled();
    expect((await app.inject({method:'POST',url,headers,payload:{}})).statusCode).toBe(200);
    expect(preview).toHaveBeenCalledTimes(1);
  });
  it('binds deletion to a fresh retained preview and commits the shared resource journal before deleting',async()=>{
    const id=crypto.randomUUID(),preview={id,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60_000).toISOString(),scope:'mac-host-npm-content-cache' as const,path:'/fixture/.npm/_cacache/content-v2/sha512',selectedFiles:1,selectedBytes:512,selectedLogicalBytes:3,immediateAvailableBytes:100,preserved:['backups'],note:'fixture'};
    const plan:DiskCleanupPlan={preview,files:[{path:preview.path+'/aa/bb/'+'a'.repeat(124),dev:1,ino:2,size:3,mtimeMs:1,ctimeMs:1,allocatedBytes:512}],hostHome:'/fixture',measurementPath:'/fixture',rootIdentity:{dev:1,ino:1}},result:DiskCleanupResult={selectedFiles:1,selectedBytes:512,removedFiles:1,removedAllocatedBytes:512,skippedFiles:0,failedFiles:0,immediateAvailableBeforeBytes:100,immediateAvailableAfterBytes:90,observedAvailableDeltaBytes:-10,note:'not a freed-space guarantee'};
    const previewCleanup=vi.fn(async()=>plan),applyCleanup=vi.fn(async(received:DiskCleanupPlan)=>{
      expect(received).toBe(plan);const [row]=await fixture!.db.sql`SELECT value FROM settings WHERE key='system-memory-host-operation'`;expect(row?.value).toMatchObject({action:'cleanup',state:'running'});
      const [custody]=await fixture!.db.sql`SELECT value FROM settings WHERE key=${'system-memory-host-custody:'+row!.value.id}`;
      expect(custody?.value).toMatchObject({operationId:row!.value.id,quarantineName:'.agentos-cleanup-'+id.replaceAll('-',''),entries:[{entry:'entry-1',originalRelativePath:'aa/bb/'+'a'.repeat(124),ino:2}]});return result;
    });
    const service=new SystemMemoryService({db:fixture!.db,platform:'darwin',hasExecutable:()=>true,previewCleanup,applyCleanup});
    const input={action:'cleanup',previewId:id,confirmation:'DELETE_SELECTED_MAC_CACHE'};
    await expect(service.start(input)).rejects.toThrow('fresh cache preview');
    await service.diskPreview();
    await expect(service.start({...input,previewId:crypto.randomUUID()})).rejects.toThrow('fresh cache preview');
    const admitted=await service.start(input);await service.close();
    expect(applyCleanup).toHaveBeenCalledTimes(1);expect((await service.status()).operation).toMatchObject({action:'cleanup',state:'completed',disk:{removedFiles:1,observedAvailableDeltaBytes:-10}});
    const restarted=new SystemMemoryService({db:fixture!.db,platform:'darwin',hasExecutable:()=>true,previewCleanup,applyCleanup,execute:async()=>({outcome:'completed'})});
    await expect(restarted.start(input)).rejects.toThrow('fresh cache preview');expect(applyCleanup).toHaveBeenCalledTimes(1);
    const recovery=await restarted.cleanupRecovery(admitted.operation!.id);expect(recovery.entries[0]?.originalRelativePath).toBe('aa/bb/'+'a'.repeat(124));expect(recovery.quarantinePath).toBe(admitted.operation!.selection?.quarantinePath);
    await restarted.start(body);await restarted.close();
    expect(await restarted.cleanupRecovery(admitted.operation!.id)).toEqual(recovery);
  });
  it('blocks cache preview on prior running, uncertain and malformed memory journals without selecting files',async()=>{
    const previewCleanup=vi.fn();
    for(const state of ['running','uncertain','corrupt']){
      const value=state==='corrupt'?{state}:{id:crypto.randomUUID(),observerId:crypto.randomUUID(),action:'purge',state,startedAt:new Date().toISOString()};
      await fixture!.db.sql`INSERT INTO settings(key,value) VALUES('system-memory-host-operation',${fixture!.db.sql.json(value)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
      const service=new SystemMemoryService({db:fixture!.db,platform:'darwin',previewCleanup});await expect(service.diskPreview()).rejects.toThrow();
    }
    expect(previewCleanup).not.toHaveBeenCalled();
  });
  it('retains precommitted custody identity and original names after an interrupted deletion observer',async()=>{
    const id=crypto.randomUUID(),path='/fixture/.npm/_cacache/content-v2/sha512',relative='aa/bb/'+'b'.repeat(124),plan:DiskCleanupPlan={preview:{id,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60_000).toISOString(),scope:'mac-host-npm-content-cache',path,selectedFiles:1,selectedBytes:512,selectedLogicalBytes:3,immediateAvailableBytes:100,preserved:[],note:'fixture'},files:[{path:path+'/'+relative,dev:1,ino:2,size:3,mtimeMs:1,ctimeMs:1,allocatedBytes:512}],hostHome:'/fixture',measurementPath:path,rootIdentity:{dev:1,ino:1}};
    const service=new SystemMemoryService({db:fixture!.db,platform:'darwin',hasExecutable:()=>true,previewCleanup:async()=>plan,applyCleanup:async()=>{throw Error('Native helper interrupted after custody');}});
    await service.diskPreview();const admitted=await service.start({action:'cleanup',previewId:id,confirmation:'DELETE_SELECTED_MAC_CACHE'});await service.close();
    const restarted=new SystemMemoryService({db:fixture!.db,platform:'darwin',hasExecutable:()=>true});
    expect(await restarted.status()).toMatchObject({busy:true,operation:{id:admitted.operation!.id,state:'uncertain',selection:{quarantinePath:path+'/.agentos-cleanup-'+id.replaceAll('-','')}}});
    expect(await restarted.cleanupRecovery(admitted.operation!.id)).toMatchObject({operationId:admitted.operation!.id,quarantineName:'.agentos-cleanup-'+id.replaceAll('-',''),entries:[{entry:'entry-1',originalRelativePath:relative,ino:2}]});
  });
  it('honors old cleanup uncertainty after a completed purge and never clears that receipt on shared-journal acknowledgment',async()=>{
    const execute=vi.fn(async()=>({outcome:'completed' as const})),previewCleanup=vi.fn(),service=new SystemMemoryService({db:fixture!.db,privateDir:fixture!.config.privateDir,platform:'darwin',hasExecutable:()=>true,execute,previewCleanup});
    const old={mode:'apply',state:'uncertain',steps:[{action:'purge',state:'completed'},{action:'npm cache clean',state:'uncertain'}]};
    await fixture!.store.set('resource-cleanup-last.json',JSON.stringify(old));
    expect(await service.status()).toMatchObject({busy:true,legacyCleanupBlock:expect.stringContaining('npm/pnpm')});
    await expect(service.diskPreview()).rejects.toThrow('blocked');await expect(service.start(body)).rejects.toThrow('prior resource cleanup');
    const operation={id:crypto.randomUUID(),observerId:crypto.randomUUID(),action:'purge',state:'uncertain',startedAt:new Date().toISOString()};
    await fixture!.db.sql`INSERT INTO settings(key,value) VALUES('system-memory-host-operation',${fixture!.db.sql.json(operation)})`;
    await service.acknowledge({operationId:operation.id,confirmation:'ACKNOWLEDGE_UNCERTAIN_MAC_HOST'});
    expect((await service.status()).busy).toBe(true);await expect(service.start(body)).rejects.toThrow('prior resource cleanup');
    const restarted=new SystemMemoryService({db:fixture!.db,privateDir:fixture!.config.privateDir,platform:'darwin',hasExecutable:()=>true,execute,previewCleanup});
    expect((await restarted.status()).busy).toBe(true);expect(JSON.parse((await fixture!.store.get('resource-cleanup-last.json'))!)).toEqual(old);
    expect(execute).not.toHaveBeenCalled();expect(previewCleanup).not.toHaveBeenCalled();
    await fixture!.store.set('resource-cleanup-last.json',JSON.stringify({state:'completed',steps:[{state:'completed'}]}));
    expect((await restarted.status()).busy).toBe(false);
    await fixture!.store.set('resource-cleanup.lock',JSON.stringify({pid:123,startedAt:new Date().toISOString()}));
    expect(await restarted.status()).toMatchObject({busy:true,legacyCleanupBlock:expect.stringContaining('lock exists')});
  });
});

function commandCompletion(error: unknown, stderr = '') {
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    const callback = args[3] as (error: unknown, stdout: string, stderr: string) => void;
    callback(error, '', stderr);
    return {};
  }) as typeof execFile);
}
describe('fixed and bounded host commands', () => {
  it('runs only /bin/sync without shell or owner-provided arguments', async () => {
    commandCompletion(null);
    expect(await executeSystemMemoryCommand('sync')).toEqual({ outcome: 'completed' });
    expect(execFile).toHaveBeenCalledWith('/bin/sync', [], expect.objectContaining({ timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 8192, cwd: '/' }), expect.any(Function));
    const options = vi.mocked(execFile).mock.calls[0]?.[2];
    expect(options).not.toHaveProperty('shell');
  });
  it('uses the fixed noninteractive purge command and reports missing permission as failure without exposing diagnostics', async () => {
    commandCompletion({ code: 1 }, 'sudo: a password is required; private detail');
    expect(await executeSystemMemoryCommand('purge')).toEqual({ outcome: 'failed' });
    expect(execFile).toHaveBeenCalledWith('/usr/bin/sudo', ['-n', '/usr/sbin/purge'], expect.objectContaining({ timeout: 50_000, maxBuffer: 8192 }), expect.any(Function));
    commandCompletion(null);
    expect(await executeSystemMemoryCommand('purge')).toEqual({ outcome: 'completed' });
  });
  it('distinguishes timeout, observer signal and excess output from a completed or declined purge', async () => {
    for (const [error, stderr] of [
      [{ killed: true, signal: 'SIGKILL' }, ''],
      [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, ''],
      [{ signal: 'SIGTERM' }, ''],
    ] as const) {
      commandCompletion(error, stderr);
      expect(await executeSystemMemoryCommand('purge')).toEqual({ outcome: 'uncertain' });
    }
  });
});
