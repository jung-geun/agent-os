import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { AppError, VzBaseImage, VzSandboxSpec, VzVmState, VzLeaseApproval, VzLease, VzExecRequest, VzInputRequest, VzAgentAction, VzBaseSetupRequest, type VzBaseStatus, type VzBaseScreen, type VzBaseSetup, type VzMonitor, type VzSandboxStatus, type VzSandboxList, type VzExecResult } from '@agent-os/contracts';
import type { Sql } from '@agent-os/db';
import type { AgentAuthority } from './agent-principal.ts';
import { checkVzAdmission, assertVzAdmission, readVzFreeDisk, VZ_MIN_FREE_DISK_BYTES } from './vz-admission.ts';
import {provisionComputer} from './computer-provision.ts';
import {authorizeComputerOperation,revokeComputerActorApprovals} from './computer-approval.ts';
import {readProcessIdentity, RunnerBaseSetupNative, sshUserKnownHostsFileOption, VzBaseSetupController, type VzBaseRegistry, type VzBaseSetupNative} from './vz-base-setup.ts';
import {guestInputAction,rememberGuestScreen} from './computer-guest.ts';

const execute = promisify(execFile);
const env = {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', LC_ALL: 'C'};
const activeStates = ['starting', 'running', 'stopping'];
const uuid = z.string().uuid();
const BundleConfig = z.object({cpuCount: z.number().int().min(2), memoryBytes: z.number().int().min(4 * 1024 ** 3), macAddress: z.string().regex(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i)});
const Identity = z.object({pid: z.number().int().positive(), uid: z.number().int().nonnegative(), start: z.string().min(1), command: z.string().min(1)});
type Identity = z.infer<typeof Identity>;
// Storage keeps the original golden table/column names; the product concept is the host's default base computer.
const GoldenMetadata = VzBaseImage.safeExtend({platform: z.literal('macos').optional(), memoryBytes: z.number().int().min(4 * 1024 ** 3), ssh: z.object({username: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/), port: z.number().int().min(1).max(65535), hostPublicKey: z.string()}).strict().optional(), pending: z.boolean().default(false)});
type GoldenMetadata = z.infer<typeof GoldenMetadata>;
const PendingBase = z.object({id: uuid, name: z.string(), createdAt: z.string().datetime(), pending: z.literal(true)}).strict();
const StoredBase = z.union([GoldenMetadata, PendingBase]);
const StoredSpec = VzSandboxSpec.extend({goldenImage: uuid, cpuCount: z.number().int(), memoryBytes: z.number().int(), diskSizeBytes: z.number().int()});
const VmRecord = z.object({id: uuid, golden_id: uuid, spec: StoredSpec, state: VzVmState, slot_reserved: z.boolean(), process_identity: Identity.nullable(), ip_address: z.string().nullable(), started_at: z.union([z.date(), z.string()]).nullable(), error: z.string().nullable()});
type VmRecord = z.infer<typeof VmRecord>;
type Runner = {child: ChildProcessWithoutNullStreams; identity: Identity | null; exited: Promise<void>; screenshots: Map<string, {resolve: (png: string) => void; reject: (error: Error) => void}>; inputs: Map<string, {resolve: () => void; reject: (error: Error) => void}>};
export type VzSandboxAccess =
  | {kind: 'owner'; expectedEpoch?: number; assertCurrent: () => Promise<void>}
  | {kind: 'agent'; actor: AgentAuthority['actor']; expectedEpoch?: number; expiresAt?: string; approvalBinding?: string; assertCurrent: () => Promise<void>};
const unavailable = (message: string) => new AppError('runtime_unavailable', message, 503);
const timestamp = (value: Date | string) => new Date(value).toISOString();
const sameIdentity = (a: Identity, b: Identity) => a.pid === b.pid && a.uid === b.uid && a.start === b.start && a.command === b.command;
const sleep = (ms: number) => {const deferred = Promise.withResolvers<void>(); setTimeout(deferred.resolve, ms); return deferred.promise;};

/** Guards accidental DHCP reuse across clones; this is not cryptographic proof against a root guest. */
export function vzGuestCommand(expectedMac: string, command: string): string {
  const mac = BundleConfig.shape.macAddress.parse(expectedMac).toLowerCase();
  return `aos_mac=$(LC_ALL=C /sbin/ifconfig en0 | /usr/bin/awk '$1 == "ether" { print tolower($2) }')\nif [ "$aos_mac" != '${mac}' ]; then\n  /usr/bin/printf '%s\\n' 'AgentOS guest MAC identity mismatch' >&2\n  exit 125\nfi\nunset aos_mac\n${command}\n`;
}

/** Persistent host VM records; no state, IP or capacity is synthesized. */
export class VzSandboxService {
  private provisionQueue: Promise<unknown> = Promise.resolve();
  private readonly runnerPath: string;
  private readonly runners = new Map<string, Runner>();
  private readonly operations = new Map<string, {vmId: string; leaseId?: string; mutation: boolean; lifecycle?: boolean; abort: AbortController; done: Promise<void>}>();
  validateActor?: (actor: AgentAuthority['actor']) => Promise<void>;
  private releaseLock: (() => Promise<void>) | undefined;
  private initializationError: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private closing = false;
  private paused = false;
  private leaseWatch: NodeJS.Timeout | undefined;
  private expiryFlight: Promise<void> | undefined;
  private readonly baseSetup: VzBaseSetupController;

  constructor(readonly rootDir: string, runnerPath?: string, private readonly sql?: Sql, options?: {validateActor?: (actor: AgentAuthority['actor']) => Promise<void>; baseSetupNative?: VzBaseSetupNative}) {
    this.runnerPath = runnerPath ?? fileURLToPath(new URL('../../../.build/vz/vz-sandbox-runner', import.meta.url));
    this.validateActor = options?.validateActor;
    const registry: VzBaseRegistry = {
      begin: async (id, name) => {await this.db()`INSERT INTO vz_golden_images(id,metadata) VALUES(${uuid.parse(id)},${this.db().json(PendingBase.parse({id, name, createdAt: new Date().toISOString(), pending: true}))})`;},
      complete: async (id, image) => {
        const metadata = GoldenMetadata.parse({id, ...image, platform: 'macos', createdAt: new Date().toISOString(), pending: false});
        const updated = await this.db()`UPDATE vz_golden_images SET metadata=${this.db().json(metadata)} WHERE id=${uuid.parse(id)} AND metadata->>'pending'='true' RETURNING id`;
        if (!updated.length) throw unavailable('Pending base computer receipt changed; registration was not applied');
      },
      pending: async id => {const [row] = await this.db()`SELECT metadata FROM vz_golden_images WHERE id=${uuid.parse(id)}`; return !row || StoredBase.parse(row.metadata).pending;},
      abandon: async id => {await this.db()`DELETE FROM vz_golden_images WHERE id=${uuid.parse(id)} AND metadata->>'pending'='true' AND NOT EXISTS(SELECT 1 FROM vz_sandboxes WHERE golden_id=${uuid.parse(id)})`;},
    };
    this.baseSetup = new VzBaseSetupController(rootDir, options?.baseSetupNative ?? new RunnerBaseSetupNative({runnerPath: this.runnerPath, guestCommand: vzGuestCommand, freeDisk: () => readVzFreeDisk(rootDir), validate: path => this.validateBundle(path), remove: async path => {await this.runtimeCapabilities(); await this.nativeCommand('delete', [path]);}, admission: async memoryBytes => checkVzAdmission((await this.db()`SELECT id FROM vz_sandboxes WHERE slot_reserved`).length, memoryBytes, rootDir)}), registry);
  }
  private db(): Sql {if (!this.sql) throw unavailable('Persistent VZ database is not configured'); return this.sql;}
  private async serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn); this.queue = next.catch(() => {}); return next;
  }
  private available(): void {
    if (!this.releaseLock || this.initializationError || this.closing || this.paused) throw unavailable(this.initializationError ?? (this.paused ? 'VZ admission is paused for maintenance' : 'VZ runtime is not initialized'));
  }
  private bundle(kind: 'golden' | 'instances', id: string): string {return join(this.rootDir, kind, uuid.parse(id));}
  private async privateDirectory(path: string, create = false): Promise<void> {
    if (create) await mkdir(path, {recursive: true, mode: 0o700});
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || await realpath(path) !== path) throw unavailable('VZ storage must be a canonical private owner directory');
  }
  private async privateFile(path: string): Promise<void> {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw unavailable('VZ file must be private and owned by this user');
    } catch (error) {if (error instanceof AppError) throw error; throw unavailable('A required private VZ file is unavailable');}
  }
  async initialize(): Promise<void> {
    if (this.releaseLock) return;
    try {
      this.db();
      if (!isAbsolute(this.rootDir)) throw unavailable('VZ storage path must be absolute');
      await this.privateDirectory(this.rootDir, true);
      await this.privateDirectory(join(this.rootDir, 'golden'), true);
      await this.privateDirectory(join(this.rootDir, 'instances'), true);
      this.releaseLock = await lockfile.lock(this.rootDir, {realpath: true, stale: 30000, update: 10000, retries: 0, onCompromised: () => {
        this.initializationError = 'VZ storage ownership lock was lost';
        for (const operation of this.operations.values()) operation.abort.abort();
        for (const runner of this.runners.values()) if (!runner.child.stdin.destroyed) runner.child.stdin.end(JSON.stringify({action: 'stop'}) + '\n');
      }});
      await this.reconcile();
      await this.privateDirectory(join(this.rootDir, 'base-setup'), true);
      await this.baseSetup.recover();
      this.leaseWatch = setInterval(() => {
        if (this.expiryFlight) return;
        this.expiryFlight = this.expireOperations().catch(() => {for (const operation of this.operations.values()) operation.abort.abort();}).finally(() => {this.expiryFlight = undefined;});
      }, 1000);
      this.leaseWatch.unref();
    } catch (error) {
      this.initializationError = error instanceof AppError ? error.message : 'VZ storage initialization failed';
      throw error;
    }
  }
  private async row(id: string): Promise<VmRecord> {
    const [row] = await this.db()`SELECT * FROM vz_sandboxes WHERE id=${uuid.parse(id)}`;
    if (!row) throw new AppError('not_found', 'VZ sandbox not found', 404);
    return VmRecord.parse(row);
  }
  private async reconcile(): Promise<void> {
    for (const row of await this.db()`SELECT * FROM vz_sandboxes WHERE slot_reserved OR state IN ('starting','running','stopping')`) {
      const identity = row.process_identity ? Identity.parse(row.process_identity) : null;
      const current = identity ? await readProcessIdentity(identity.pid) : null;
      if (identity && current && sameIdentity(identity, current)) {
        await this.db()`UPDATE vz_sandboxes SET state='error',error='Runner survived Control restart; owner must stop it before restart',updated_at=now() WHERE id=${row.id}`;
      } else if (current) {
        // A changed identity is never signalled or adopted. No runner remains for this record.
        await this.markStopped(row.id, 'Recorded VZ process identity no longer matches; unrelated process was not touched');
      } else if (!identity) {
        try {await this.validateBundle(this.bundle('instances', row.id)); await this.markStopped(row.id, 'Recovered an interrupted runtime reservation with no live native bundle lock');}
        catch {await this.db()`UPDATE vz_sandboxes SET state='error',error='Interrupted reservation has no recorded process identity; native bundle unlock must be verified before release',updated_at=now() WHERE id=${row.id}`;}
      } else await this.markStopped(row.id, activeStates.includes(row.state) ? 'Control restarted before VM shutdown was confirmed' : row.error);
    }
  }
  private async runtimeCapabilities(): Promise<{supported: boolean; minCPUCount: number; maxCPUCount: number; minMemoryBytes: number; maxMemoryBytes: number}> {
    try {
      if (process.platform !== 'darwin' || process.arch !== 'arm64') throw unavailable('Apple Silicon macOS is required');
      await this.privateFile(this.runnerPath);
      await execute('/usr/bin/codesign', ['--verify', '--strict', this.runnerPath], {timeout: 5000, maxBuffer: 65536, env});
      const entitlements = await execute('/usr/bin/codesign', ['-d', '--entitlements', ':-', this.runnerPath], {timeout: 5000, maxBuffer: 65536, env});
      if (!/<key>com\.apple\.security\.virtualization<\/key>\s*<true\s*\/>/.test(entitlements.stdout)) throw unavailable('Signed VZ runner lacks the Virtualization entitlement');
      const {stdout} = await execute(this.runnerPath, ['capabilities'], {timeout: 5000, maxBuffer: 65536, env});
      const capabilities = z.object({supported: z.boolean(), minCPUCount: z.number().int(), maxCPUCount: z.number().int(), minMemoryBytes: z.number().int(), maxMemoryBytes: z.number().int()}).parse(JSON.parse(stdout));
      if (!capabilities.supported) throw unavailable('Virtualization.framework reports this host unsupported');
      return capabilities;
    } catch (error) {if (error instanceof AppError) throw error; throw unavailable('Signed VZ runner capabilities are unavailable; run pnpm vz:build on this host');}
  }
  private async nativeCommand(command: 'validate' | 'clone' | 'delete', args: string[], timeout = 15000): Promise<void> {
    try {await execute(this.runnerPath, [command, ...args], {timeout, maxBuffer: 65536, env});}
    catch {throw unavailable(`Native VZ ${command} failed; no VM state was fabricated`);}
  }
  private async metadata(id: string): Promise<GoldenMetadata & {ssh: NonNullable<GoldenMetadata['ssh']>}> {
    const [golden] = await this.db()`SELECT metadata FROM vz_golden_images WHERE id=${uuid.parse(id)}`;
    if (!golden) throw new AppError('not_found', 'Base computer record not found', 404);
    const metadata = StoredBase.parse(golden.metadata);
    if (metadata.pending !== false || !metadata.ssh) throw unavailable('macOS 기본 컴퓨터 준비가 아직 완료되지 않았습니다.');
    return {...metadata, ssh: metadata.ssh};
  }
  /** The single default base: the oldest completed record (legacy multi-record hosts keep their first). */
  private async defaultBase(): Promise<(GoldenMetadata & {ssh: NonNullable<GoldenMetadata['ssh']>}) | undefined> {
    for (const row of await this.db()`SELECT metadata FROM vz_golden_images ORDER BY created_at,id`) {
      const metadata = StoredBase.parse(row.metadata);
      if (metadata.pending === false && metadata.ssh) return {...metadata, ssh: metadata.ssh};
    }
    return undefined;
  }
  private async status(row: VmRecord): Promise<VzSandboxStatus> {
    const metadata = await this.metadata(row.golden_id);
    return {id: row.id, name: row.spec.name, platform: 'macos', runtimeKind: 'vz', baseImage: row.golden_id, state: row.state, cpuCount: row.spec.cpuCount, memoryBytes: row.spec.memoryBytes, diskSizeBytes: row.spec.diskSizeBytes, ipAddress: row.ip_address, sshPort: row.ip_address && row.state === 'running' ? metadata.ssh.port : null, startedAt: row.started_at ? timestamp(row.started_at) : null, error: row.error};
  }
  private async baseStatus(view: 'owner' | 'agent', capacity: VzSandboxList['capacity']): Promise<VzBaseStatus> {
    const image = await this.defaultBase(), setup = this.baseSetup.status();
    const capacityBlocker = capacity.admitted ? null : capacity.reason ?? 'VZ admission rejected';
    return {
      state: image ? 'ready' : this.baseSetup.active() ? 'preparing' : 'absent',
      image: image ? {id: image.id, name: image.name, platform: 'macos', cpuCount: image.cpuCount, memoryBytes: image.memoryBytes, diskSizeBytes: image.diskSizeBytes, createdAt: image.createdAt} : null,
      // Agents receive setup progress only; guest screenshots remain owner-only.
      setup: setup && view === 'agent' ? {...setup, screen: false} : setup,
      setupSupported: true, blocker: image ? capacityBlocker : this.baseSetup.blocker() ?? capacityBlocker,
    };
  }
  async list(authority?: Pick<AgentAuthority, 'actor'>): Promise<VzSandboxList> {
    const sql = this.db();
    const all = (await sql`SELECT * FROM vz_sandboxes ORDER BY created_at,id`).map(row => VmRecord.parse(row));
    const slots = all.filter(row => row.slot_reserved).length;
    const measured = await checkVzAdmission(slots, undefined, this.rootDir);
    let runtimeAvailable = false;
    try {this.available(); await this.runtimeCapabilities(); runtimeAvailable = true;} catch {}
    const approved = authority ? await sql`SELECT DISTINCT sandbox_id FROM vz_sandbox_leases WHERE actor=${sql.json(authority.actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())` : null;
    const visible = approved ? all.filter(row => approved.some(lease => lease.sandbox_id === row.id)) : all;
    const capacity = {...measured, runtimeAvailable, admitted: measured.admitted && runtimeAvailable, ...!runtimeAvailable ? {reason: this.initializationError ?? (this.paused ? 'VZ admission is paused for maintenance' : 'Signed VZ runner is unavailable; run pnpm vz:build on this host')} : {}};
    return {platform: 'macos', runtimeKind: 'vz', capacity, items: await Promise.all(visible.map(row => this.status(row))), base: await this.baseStatus(authority ? 'agent' : 'owner', capacity)};
  }
  async get(id: string, authority?: Pick<AgentAuthority, 'actor'>): Promise<VzSandboxStatus> {
    if (authority) {
      const rows = await this.db()`SELECT id FROM vz_sandbox_leases WHERE sandbox_id=${uuid.parse(id)} AND actor=${this.db().json(authority.actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`;
      if (!rows.length) throw new AppError('forbidden', 'No approved lease for this VZ sandbox', 403);
    }
    return this.status(await this.row(id));
  }
  private async validateBundle(path: string): Promise<z.infer<typeof BundleConfig> & {diskSizeBytes: number}> {
    try {
      if (!isAbsolute(path) || await realpath(path) !== path) throw unavailable('VM bundle must use its canonical absolute path');
      const directory = await lstat(path);
      if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o022)) throw unavailable('Unsafe VM bundle directory');
      for (const name of ['disk.img', 'aux.bin', 'machineId.bin', 'hardwareModel.bin', 'config.json']) {
        const info = await lstat(join(path, name));
        if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o022)) throw unavailable('VM bundle contains unsafe or missing VM files');
      }
      const config = BundleConfig.parse(JSON.parse(await readFile(join(path, 'config.json'), 'utf8')));
      const diskSizeBytes = (await lstat(join(path, 'disk.img'))).size;
      const capability = await this.runtimeCapabilities();
      if (config.cpuCount < capability.minCPUCount || config.cpuCount > capability.maxCPUCount || config.memoryBytes < capability.minMemoryBytes || config.memoryBytes > capability.maxMemoryBytes) throw unavailable('VM resources exceed this host Virtualization limits');
      await this.nativeCommand('validate', [path]);
      return {...config, diskSizeBytes};
    } catch (error) {if (error instanceof AppError) throw error; throw unavailable('VZ bundle validation failed or required files are unavailable');}
  }
  async create(input: VzSandboxSpec, assertCurrent?: () => Promise<void>): Promise<VzSandboxStatus> {
    return this.serial(async () => {
      this.available(); const spec = VzSandboxSpec.parse(input), sql = this.db();
      if ((await sql`SELECT id FROM vz_sandboxes WHERE id=${spec.id}`).length) throw new AppError('idempotency_conflict', 'VM ID already exists', 409);
      const golden = await this.defaultBase();
      if (!golden) throw new AppError('base_setup_required', 'macOS 기본 컴퓨터가 아직 준비되지 않았습니다. 기본 컴퓨터 준비를 먼저 완료하세요.', 409);
      const source = this.bundle('golden', golden.id), destination = this.bundle('instances', spec.id);
      await this.validateBundle(source);
      if (await readVzFreeDisk(this.rootDir) < VZ_MIN_FREE_DISK_BYTES) throw new AppError('capacity_exceeded', 'Insufficient destination disk reserve', 503);
      try {await lstat(destination); throw new AppError('idempotency_conflict', 'VM destination already exists without this registry record', 409);}
      catch (error) {if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;}
      const reserved = {...spec, goldenImage: golden.id, cpuCount: golden.cpuCount, memoryBytes: golden.memoryBytes, diskSizeBytes: golden.diskSizeBytes};
      await assertCurrent?.();
      await sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state,error) VALUES(${spec.id},${golden.id},${sql.json(reserved)},'error','Native VM clone has not completed')`;
      try {
        await assertCurrent?.();
        await this.nativeCommand('clone', [source, destination], 120000);
        await chmod(destination, 0o700);
        await assertCurrent?.();
        await copyFile(join(source, 'ssh-key'), join(destination, 'ssh-key')); await chmod(join(destination, 'ssh-key'), 0o600);
        await writeFile(join(destination, 'known_hosts'), `aos-vz-${spec.id} ${golden.ssh.hostPublicKey}\n`, {mode: 0o600, flag: 'wx'});
        const config = await this.validateBundle(destination);
        if (await readVzFreeDisk(destination) < VZ_MIN_FREE_DISK_BYTES) throw new AppError('capacity_exceeded', 'VM clone consumed the destination disk reserve', 503);
        const stored = StoredSpec.parse({...reserved, cpuCount: config.cpuCount, memoryBytes: config.memoryBytes, diskSizeBytes: config.diskSizeBytes});
        await sql`UPDATE vz_sandboxes SET spec=${sql.json(stored)},state='stopped',error=NULL,updated_at=now() WHERE id=${spec.id}`;
      } catch (error) {
        try {await this.removeBundle('instances', spec.id); await sql`DELETE FROM vz_sandboxes WHERE id=${spec.id} AND NOT slot_reserved`;}
        catch {await sql`UPDATE vz_sandboxes SET state='error',error='Incomplete clone cleanup is unconfirmed; owner deletion must verify the native bundle lock',updated_at=now() WHERE id=${spec.id}`;}
        throw error;
      }
      return this.status(await this.row(spec.id));
    });
  }
  async action(id: string, action: 'start' | 'stop' | 'restart', access?: VzSandboxAccess, expectedEpoch?: number, signal?: AbortSignal): Promise<VzSandboxStatus> {
    if (!access || access.kind !== 'owner') throw new AppError('forbidden', 'Current owner controller authority is required', 403);
    return this.agentLifecycle(id, undefined, action, {...access, expectedEpoch}, signal);
  }
  private async agentLifecycle(id: string, leaseId: string | undefined, action: 'start' | 'stop' | 'restart', access: VzSandboxAccess, signal?: AbortSignal): Promise<VzSandboxStatus> {
    access = await this.bindAccess(id, access);
    await this.authorize(id, leaseId, 'lifecycle', access);
    const approval = access.kind === 'agent' ? await authorizeComputerOperation(this.db(),{actor:access.actor,binding:access.approvalBinding ?? '',action,input:{id,leaseId,controllerEpoch:access.expectedEpoch}},signal) : undefined;
    const operationId = randomUUID(), abort = new AbortController(), settled = Promise.withResolvers<void>();
    this.operations.set(operationId, {vmId: id, leaseId, mutation: true, lifecycle: true, abort, done: settled.promise});
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, {once: true});
    if (signal?.aborted) abort.abort();
    const assertCurrent = async () => {
      await this.authorize(id, leaseId, 'lifecycle', access);
      await approval?.assertCurrent();
      if (abort.signal.aborted) throw new AppError('operation_cancelled', 'Guest lifecycle authority changed', 409);
    };
    let started = false;
    try {
      return await this.serial(async () => {
        await assertCurrent();
        await this.markLeaseUsed(id, leaseId, access);
        if (action !== 'start') await this.stop(id);
        if (action !== 'stop') {
          await assertCurrent();
          await this.markLeaseUsed(id, leaseId, access);
          await this.start(id, assertCurrent, abort.signal);
          started = true;
        }
        await assertCurrent();
        return this.status(await this.row(id));
      });
    } catch (error) {
      if (started) await this.serial(() => this.stop(id));
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.operations.delete(operationId); settled.resolve();
    }
  }
  async monitor(id: string, access: VzSandboxAccess, signal?: AbortSignal): Promise<VzMonitor> {
    if (access.kind !== 'owner') throw new AppError('forbidden', 'Owner monitor requires a real owner session', 403);
    await access.assertCurrent();
    const control = await this.controlState(id), sandbox = await this.get(id), runner = this.runners.get(id);
    let image: VzMonitor['image'] = null;
    if (sandbox.state === 'running') {
      const screenshot = await this.screenshot(id, undefined, access, signal);
      const header = Buffer.from(screenshot.data.slice(0, 44), 'base64');
      if (header.length < 24 || header.toString('ascii', 12, 16) !== 'IHDR') throw unavailable('Native PNG dimensions are unavailable');
      image = {...screenshot, width: header.readUInt32BE(16), height: header.readUInt32BE(20), capturedAt: new Date().toISOString()};
    }
    await access.assertCurrent();
    const current = await this.controlState(id), latest = await this.get(id);
    if (current.epoch !== control.epoch || latest.state !== sandbox.state || this.runners.get(id) !== runner) image = null;
    return {sandbox: latest, platform: 'macos', runtimeKind: 'vz', control: current, logicalWidth: 1280, logicalHeight: 800, image};
  }
  async control(id: string, action: 'takeover' | 'release', expectedEpoch: number, access: VzSandboxAccess, signal?: AbortSignal): Promise<VzMonitor> {
    if (access.kind !== 'owner') throw new AppError('forbidden', 'Guest takeover requires a real owner session', 403);
    await access.assertCurrent();
    const epoch = z.number().int().nonnegative().parse(expectedEpoch), mode = action === 'takeover' ? 'owner' : 'agent';
    // Fence before joining runtime work; never hold serial while joining calls.
    const changed = await this.db()`UPDATE vz_sandboxes SET controller='transition',controller_epoch=controller_epoch+1,updated_at=now() WHERE id=${uuid.parse(id)} AND controller_epoch=${epoch} AND (${action}='takeover' OR controller='owner') RETURNING controller_epoch`;
    if (!changed.length) throw new AppError('revision_conflict', 'Guest controller changed; refresh before taking or releasing control', 409);
    const pending = [...this.operations.values()].filter(operation => operation.vmId === id && operation.mutation);
    for (const operation of pending) operation.abort.abort();
    // Active mutation cancellation may stop the VM; idle takeover retains it.
    await Promise.all(pending.map(operation => operation.done));
    await this.serial(async () => {
      await access.assertCurrent();
      const updated = await this.db()`UPDATE vz_sandboxes SET controller=${mode},updated_at=now() WHERE id=${id} AND controller='transition' AND controller_epoch=${epoch + 1} RETURNING id`;
      if (!updated.length) throw new AppError('revision_conflict', 'A newer owner controller superseded this request', 409);
    });
    return this.monitor(id, access, signal);
  }
  private async start(id: string, assertCurrent?: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    const row = await this.row(id);
    if (row.slot_reserved || activeStates.includes(row.state)) throw new AppError('conflict', 'VZ sandbox already holds a runtime reservation', 409);
    const bundle = this.bundle('instances', id); await this.validateBundle(bundle);
    await this.privateFile(join(bundle, 'ssh-key')); await this.privateFile(join(bundle, 'known_hosts'));
    const sql = this.db();
    await sql.begin(async transaction => {
      const tx = transaction as unknown as Sql;
      await tx`SELECT pg_advisory_xact_lock(43100017)`;
      const [{count, pending_memory} = {count: 0, pending_memory: 0}] = await tx`SELECT count(*)::int AS count,COALESCE(sum((spec->>'memoryBytes')::bigint) FILTER(WHERE state='starting'),0)::text AS pending_memory FROM vz_sandboxes WHERE slot_reserved`;
      assertVzAdmission(await checkVzAdmission(Number(count), row.spec.memoryBytes + Number(pending_memory), this.rootDir));
      const updated = await tx`UPDATE vz_sandboxes SET slot_reserved=true,state='starting',error=NULL,ip_address=NULL,started_at=NULL,updated_at=now() WHERE id=${id} AND NOT slot_reserved RETURNING id`;
      if (!updated.length) throw new AppError('conflict', 'VZ runtime reservation changed', 409);
    });
    let runner: Runner | undefined;
    const cancelStart = () => {
      const child = runner?.child;
      if (child && !child.stdin.destroyed) child.stdin.write(JSON.stringify({action: 'stop'}) + '\n');
    };
    signal?.addEventListener('abort', cancelStart, {once: true});
    try {
      await assertCurrent?.();
      if (signal?.aborted) throw new AppError('operation_cancelled', 'Guest startup cancelled before native dispatch', 409);
      const child = spawn(this.runnerPath, ['run', bundle, '--gui'], {env, stdio: ['pipe', 'pipe', 'pipe']});
      const {promise: exited, resolve: resolveExit} = Promise.withResolvers<void>();
      const {promise: started, resolve: resolveStart, reject: rejectStart} = Promise.withResolvers<void>();
      // Attach rejection handling immediately, before asynchronous process identity probes.
      void started.catch(() => {});
      runner = {child, identity: null, exited, screenshots: new Map(), inputs: new Map()};
      this.runners.set(id, runner);
      const owned = runner;
      let buffer = '', exitedOnce = false, nativeRunning = false;
      const recordRunning = async () => {
        if (!nativeRunning || !owned.identity || exitedOnce) return;
        await sql`UPDATE vz_sandboxes SET state='running',started_at=COALESCE(started_at,now()),updated_at=now() WHERE id=${id} AND state='starting' AND process_identity IS NOT NULL`;
        resolveStart();
      };
      const finish = (error?: Error) => {
        if (exitedOnce) return; exitedOnce = true;
        rejectStart(error ?? unavailable('VM stopped before readiness'));
        for (const screenshot of owned.screenshots.values()) screenshot.reject(error ?? unavailable('VM stopped'));
        for (const input of owned.inputs.values()) input.reject(error ?? unavailable('VM stopped'));
        owned.screenshots.clear(); owned.inputs.clear(); this.runners.delete(id);
        for (const operation of this.operations.values()) if (operation.vmId === id && !operation.lifecycle) operation.abort.abort();
        void this.markStopped(id, error?.message ?? null).catch(() => {this.initializationError = 'VZ stopped-state persistence failed; admission is fenced';}).finally(resolveExit);
      };
      child.once('error', () => finish(unavailable('Failed to launch signed VZ runner')));
      child.once('close', (code, signal) => finish(code === 0 ? undefined : unavailable(`VZ runner exited (${signal ?? code ?? 'unknown'})`)));
      child.stdin.on('error', () => {child.kill('SIGTERM');});
      child.stderr.on('data', () => {}); // Native errors are not allowed to leak provisioning or private filesystem data.
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 24 * 1024 * 1024) {rejectStart(unavailable('VZ runner exceeded protocol output limit')); child.kill('SIGTERM'); return;}
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          if (exitedOnce) continue;
          try {
            const event = z.record(z.string(), z.unknown()).parse(JSON.parse(line));
            if (event.event === 'state' && event.state === 'running' || event.event === 'ready') {
              nativeRunning = true;
              void recordRunning().catch(rejectStart);
            } else if (event.event === 'ip' && typeof event.ipAddress === 'string' && isIP(event.ipAddress)) {
              void sql`UPDATE vz_sandboxes SET ip_address=${event.ipAddress},updated_at=now() WHERE id=${id} AND slot_reserved`.catch(() => child.kill('SIGTERM'));
            } else if (event.event === 'screenshot' && typeof event.requestId === 'string') {
              const pending = owned.screenshots.get(event.requestId);
              if (pending) {owned.screenshots.delete(event.requestId); if (typeof event.png === 'string' && event.png.length <= 24 * 1024 * 1024 && /^[A-Za-z0-9+/]*={0,2}$/.test(event.png) && Buffer.from(event.png.slice(0, 16), 'base64').subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) pending.resolve(event.png); else pending.reject(unavailable('Invalid native screenshot response'));}
            } else if (event.event === 'input' && typeof event.requestId === 'string') {
              const pending = owned.inputs.get(event.requestId);
              if (pending) {owned.inputs.delete(event.requestId); if (event.delivered === true) pending.resolve(); else pending.reject(unavailable('Native guest input was not delivered'));}
            } else if (event.event === 'error' && typeof event.requestId === 'string') {
              owned.screenshots.get(event.requestId)?.reject(unavailable('Native screenshot failed'));
              owned.inputs.get(event.requestId)?.reject(unavailable('Native guest input failed'));
              owned.screenshots.delete(event.requestId); owned.inputs.delete(event.requestId);
            } else if (event.event === 'error' || event.event === 'state' && event.state === 'error') {rejectStart(unavailable('Native VZ operation failed')); child.kill('SIGTERM');}
          } catch {rejectStart(unavailable('Invalid native VZ protocol response')); child.kill('SIGTERM');}
        }
      });
      if (!child.pid) throw unavailable('VZ runner did not receive a process ID');
      const identity = await readProcessIdentity(child.pid);
      if (!identity || identity.uid !== process.getuid?.() || identity.command !== `${this.runnerPath} run ${bundle} --gui`) throw unavailable('VZ runner process ownership could not be verified');
      owned.identity = identity;
      await sql`UPDATE vz_sandboxes SET process_identity=${sql.json(identity)},updated_at=now() WHERE id=${id} AND slot_reserved`;
      await recordRunning();
      const deadline = Promise.withResolvers<never>();
      const timer = setTimeout(() => deadline.reject(unavailable('Timed out waiting for native VM startup')), 120000);
      try {await Promise.race([started, deadline.promise]);}
      finally {clearTimeout(timer);}
    } catch (error) {
      if (runner) await this.stop(id); else await this.markStopped(id, 'VZ startup failed before a runner was launched');
      throw error;
    } finally {signal?.removeEventListener('abort', cancelStart);}
  }
  private async markStopped(id: string, error: string | null): Promise<void> {
    await this.db().begin(async transaction => {
      const sql = transaction as unknown as Sql;
      await sql`UPDATE vz_sandboxes SET state=${error ? 'error' : 'stopped'},slot_reserved=false,process_identity=NULL,ip_address=NULL,error=${error},updated_at=now() WHERE id=${id}`;
      await sql`UPDATE vz_sandbox_leases SET drained_at=now() WHERE sandbox_id=${id} AND used_at IS NOT NULL AND drained_at IS NULL`;
    });
  }
  private async stop(id: string): Promise<void> {
    const row = await this.row(id);
    for (const operation of this.operations.values()) if (operation.vmId === id && !operation.lifecycle) operation.abort.abort();
    if (!row.slot_reserved) {await this.db()`UPDATE vz_sandbox_leases SET drained_at=now() WHERE sandbox_id=${id} AND used_at IS NOT NULL AND drained_at IS NULL`; return;}
    const runner = this.runners.get(id);
    const recorded = runner?.identity ?? (row.process_identity ? Identity.parse(row.process_identity) : null);
    if (!recorded) {
      if (runner) {
        if (!runner.child.stdin.destroyed) runner.child.stdin.end(JSON.stringify({action: 'stop'}) + '\n');
        else runner.child.kill('SIGTERM');
        const deadline = Promise.withResolvers<never>();
        const timer = setTimeout(() => deadline.reject(unavailable('Unidentified owned runner did not join shutdown; slot remains reserved')), 45000);
        try {await Promise.race([runner.exited, deadline.promise]);} finally {clearTimeout(timer);}
        return;
      }
      // After a crash before PID persistence, only the native bundle lock can prove no guest remains.
      await this.validateBundle(this.bundle('instances', id));
      await this.markStopped(id, null); return;
    }
    const current = await readProcessIdentity(recorded.pid);
    if (!current || !sameIdentity(recorded, current)) {await this.markStopped(id, current ? 'Recorded PID was reused; unrelated process was not touched' : null); return;}
    await this.db()`UPDATE vz_sandboxes SET state='stopping',updated_at=now() WHERE id=${id}`;
    if (runner && !runner.child.stdin.destroyed) runner.child.stdin.write(JSON.stringify({action: 'stop'}) + '\n');
    else {
      // Recheck after the database await, immediately before signalling a recovered process.
      const verified = await readProcessIdentity(recorded.pid);
      if (!verified || !sameIdentity(recorded, verified)) {await this.markStopped(id, verified ? 'Recorded PID changed before stop; unrelated process was not touched' : null); return;}
      try {process.kill(recorded.pid, 'SIGTERM');}
      catch (error) {if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;}
    }
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const identity = await readProcessIdentity(recorded.pid);
      if (!identity || !sameIdentity(recorded, identity)) {if (runner) await runner.exited; else await this.markStopped(id, null); return;}
      await sleep(100);
    }
    // Never release a slot or remove a live VM's disk after an unconfirmed stop.
    await this.db()`UPDATE vz_sandboxes SET state='error',error='VM stop timed out; runtime slot remains reserved',updated_at=now() WHERE id=${id}`;
    throw unavailable('VM stop could not be joined; runtime reservation is retained');
  }
  private async removeBundle(kind: 'golden' | 'instances', id: string): Promise<void> {
    const parent = join(this.rootDir, kind), path = this.bundle(kind, id);
    await this.privateDirectory(parent);
    try {await this.privateDirectory(path);} catch (error) {if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return; throw error;}
    // Only generated UUID paths; native deletion holds the same flock as run/clone and rejects unknown files.
    await this.runtimeCapabilities();
    await this.nativeCommand('delete', [path]);
  }
  async delete(id: string): Promise<void> {
    await this.serial(async () => {
      this.available();await this.stop(id);const row = await this.row(id);
      if (row.slot_reserved) throw unavailable('VM remains active');
      await this.removeBundle('instances',id);
      await this.db()`DELETE FROM vz_sandboxes WHERE id=${id} AND NOT slot_reserved`;
      await this.db()`UPDATE computer_provisions SET ready=true WHERE sandbox_id=${id} AND runtime='vz'`;
    });
  }
  async approveLease(id: string, input: VzLeaseApproval, assertCurrent?: () => Promise<void>): Promise<VzLease> {
    return this.serial(async () => {
      this.available(); await this.row(id); const parsed = VzLeaseApproval.parse(input), leaseId = randomUUID(), expiresAt = parsed.ttlSeconds === null ? null : new Date(Date.now() + parsed.ttlSeconds * 1000).toISOString(), sql = this.db();
      if (parsed.actor.kind === 'subagent') {
        if (!uuid.safeParse(parsed.actor.id).success || !(await sql`SELECT id FROM agents WHERE id=${parsed.actor.id} AND lifecycle='active'`).length) throw new AppError('not_found', 'Assigned agent does not exist or is inactive', 404);
      } else {
        if (!parsed.actor.id.startsWith('external:') || !uuid.safeParse(parsed.actor.id.slice(9)).success || !this.validateActor) throw new AppError('forbidden', 'A registered vm:use connection is required for a main assignment', 403);
        await this.validateActor(parsed.actor);
      }
      await assertCurrent?.();
      await sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${leaseId},${id},${sql.json(parsed.actor)},${sql.json(parsed.permissions)},${expiresAt})`;
      return {id: leaseId, sandboxId: id, actor: parsed.actor, permissions: parsed.permissions, expiresAt, revokedAt: null};
    });
  }
  async leases(id: string): Promise<VzLease[]> {
    await this.row(id); return (await this.db()`SELECT * FROM vz_sandbox_leases WHERE sandbox_id=${id} ORDER BY created_at DESC`).map(row => ({id: row.id, sandboxId: id, actor: row.actor, permissions: row.permissions, expiresAt: row.expires_at === null ? null : timestamp(row.expires_at), revokedAt: row.revoked_at ? timestamp(row.revoked_at) : null}));
  }
  async revokeLease(id: string, leaseId: string): Promise<void> {
    let pending: Promise<void>[] = [];
    await this.serial(async () => {
      await this.row(id); uuid.parse(leaseId);
      // Revocation is durable even while admission is paused or the optional runtime is fenced.
      const changed = await this.db()`UPDATE vz_sandbox_leases SET revoked_at=COALESCE(revoked_at,now()) WHERE id=${leaseId} AND sandbox_id=${id} RETURNING used_at,drained_at`;
      if (!changed.length) throw new AppError('not_found', 'VZ lease not found', 404);
      pending = [...this.operations.values()].filter(operation => operation.leaseId === leaseId).map(operation => operation.done);
      for (const operation of this.operations.values()) if (operation.leaseId === leaseId) operation.abort.abort();
      if (changed.some(lease => lease.used_at !== null && lease.drained_at === null)) {
        if (!this.releaseLock) throw unavailable('Lease revoked durably; guest drain awaits the active storage controller');
        await this.stop(id);
      }
    });
    await Promise.all(pending);
  }
  /** Explicit source/grant removal revokes assignments; completing a run does not. */
  async revokeActor(actor: AgentAuthority['actor']): Promise<void> {
    const parsed = VzLeaseApproval.shape.actor.parse(actor), sql = this.db();
    await revokeComputerActorApprovals(sql,parsed);
    let pending: Promise<void>[] = [];
    try {
      await this.serial(async () => {
        // Commit every revocation before draining any guest, including retries after a failed stop.
        const leases = await sql`UPDATE vz_sandbox_leases SET revoked_at=COALESCE(revoked_at,now()) WHERE actor=${sql.json(parsed)} RETURNING id,sandbox_id,used_at,drained_at`;
        const leaseIds = new Set(leases.map(lease => String(lease.id)));
        const operations = [...this.operations.values()].filter(operation => operation.leaseId !== undefined && leaseIds.has(operation.leaseId));
        pending = operations.map(operation => operation.done);
        for (const operation of operations) operation.abort.abort();
        const drainIds = new Set<string>(leases.filter(lease => lease.used_at !== null && lease.drained_at === null).map(lease => String(lease.sandbox_id)));
        if (drainIds.size && !this.releaseLock) throw unavailable('Actor leases revoked durably; guest drain awaits the active storage controller');
        const failures: unknown[] = [];
        for (const id of drainIds) try {await this.stop(id);} catch (error) {failures.push(error);}
        if (failures.length) throw new AggregateError(failures, 'Actor leases revoked durably; some VM effects could not be drained');
      });
    } finally {await Promise.all(pending);}
  }
  /** Who controls the guest's display now (agent, owner or transition). */
  async controlMode(id: string): Promise<VzMonitor['control']['mode']> {return (await this.controlState(id)).mode;}
  private async controlState(id: string): Promise<{mode: VzMonitor['control']['mode']; epoch: number}> {
    const [row] = await this.db()`SELECT controller,controller_epoch FROM vz_sandboxes WHERE id=${uuid.parse(id)}`;
    if (!row) throw new AppError('not_found', 'VZ sandbox not found', 404);
    return {mode: row.controller, epoch: z.coerce.number().int().nonnegative().parse(row.controller_epoch)};
  }
  private async bindAccess(id: string, access: VzSandboxAccess): Promise<VzSandboxAccess> {
    if (access.kind === 'owner' || access.expectedEpoch !== undefined) return access;
    const control = await this.controlState(id);
    return {...access, expectedEpoch: control.epoch};
  }
  private async authorize(id: string, leaseId: string | undefined, permission: 'exec' | 'screenshot' | 'input' | 'lifecycle', access: VzSandboxAccess): Promise<void> {
    this.available(); await access.assertCurrent();
    if (permission !== 'screenshot') {
      const control = await this.controlState(id);
      if (control.mode !== access.kind || access.expectedEpoch !== control.epoch) throw new AppError('revision_conflict', 'Guest controller changed; explicit current control is required', 409);
    }
    if (permission === 'screenshot' && access.kind === 'owner' && access.expectedEpoch !== undefined && (await this.controlState(id)).epoch !== access.expectedEpoch) throw new AppError('revision_conflict', 'Owner view epoch changed', 409);
    if (access.kind === 'agent') await this.source(access);
    if (access.kind === 'owner') return;
    if (!leaseId || access.expiresAt !== undefined && !(Date.parse(access.expiresAt) > Date.now())) throw new AppError('forbidden', 'A current agent source and owner-approved instance lease are required', 403);
    const sql = this.db(), requiredPermission = permission === 'lifecycle' ? 'exec' : permission;
    const [lease] = await sql`SELECT id FROM vz_sandbox_leases WHERE id=${uuid.parse(leaseId)} AND sandbox_id=${uuid.parse(id)} AND actor=${sql.json(access.actor)} AND permissions ? ${requiredPermission} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`;
    if (!lease) throw new AppError('forbidden', 'Owner-approved VZ instance lease is missing, expired, or revoked', 403);
  }
  private async source(access: VzSandboxAccess): Promise<void> {
    this.available();await access.assertCurrent();
    if (access.kind !== 'agent') throw new AppError('forbidden','A real agent source is required',403);
    if (access.expiresAt !== undefined && !(Date.parse(access.expiresAt) > Date.now())) throw new AppError('unauthorized','Agent authority expired',401);
    if (access.actor.kind === 'main') {
      if (!access.actor.id.startsWith('external:') || !uuid.safeParse(access.actor.id.slice(9)).success || !this.validateActor) throw new AppError('forbidden','A registered vm:use source is required',403);
      await this.validateActor(access.actor);
    } else {
      const sql = this.db();
      if (!uuid.safeParse(access.actor.id).success || !(await sql`SELECT a.id FROM agents a JOIN agent_access g ON g.agent_id=a.id AND g.principal_id=${'agent:' + access.actor.id} AND g.revoked_at IS NULL WHERE a.id=${access.actor.id} AND a.lifecycle='active' AND 'vm:use'=ANY(g.permissions)`).length) throw new AppError('forbidden','The agent source no longer has vm:use authority',403);
    }
  }
  private async markLeaseUsed(id: string, leaseId: string | undefined, access: VzSandboxAccess): Promise<void> {
    if (access.kind !== 'agent') return;
    if (!leaseId) throw new AppError('forbidden', 'Instance lease required', 403);
    const sql = this.db();
    const used = await sql`UPDATE vz_sandbox_leases SET used_at=now(),drained_at=NULL WHERE id=${leaseId} AND sandbox_id=${id} AND actor=${sql.json(access.actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) RETURNING id`;
    if (!used.length) throw new AppError('forbidden', 'Instance lease expired or was revoked before dispatch', 403);
  }
  private async expireOperations(): Promise<void> {
    const expired = await this.db()`SELECT DISTINCT sandbox_id FROM vz_sandbox_leases WHERE (revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at<=now()) OR (revoked_at IS NOT NULL AND used_at IS NOT NULL AND drained_at IS NULL)`;
    for (const id of new Set<string>(expired.map(row => String(row.sandbox_id)))) {
      await this.serial(async () => {
        await this.db()`UPDATE vz_sandbox_leases SET revoked_at=now() WHERE sandbox_id=${id} AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at<=now()`;
        const pending = await this.db()`SELECT id FROM vz_sandbox_leases WHERE sandbox_id=${id} AND revoked_at IS NOT NULL AND used_at IS NOT NULL AND drained_at IS NULL`;
        for (const operation of this.operations.values()) if (pending.some(lease => lease.id === operation.leaseId)) operation.abort.abort();
        if (pending.length) await this.stop(id);
      });
    }
    for (const operation of this.operations.values()) {
      if (!operation.leaseId) continue;
      const [lease] = await this.db()`SELECT id FROM vz_sandbox_leases WHERE id=${operation.leaseId} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`;
      if (!lease) operation.abort.abort();
    }
  }
  async exec(id: string, input: VzExecRequest, access: VzSandboxAccess, signal?: AbortSignal): Promise<VzExecResult> {
    const request = VzExecRequest.parse(input);
    return this.executeGuest(id, request, {...access, expectedEpoch: request.expectedEpoch ?? access.expectedEpoch}, 'exec', signal);
  }
  private async executeGuest(id: string, request: VzExecRequest, access: VzSandboxAccess, permission: 'exec' | 'input', signal?: AbortSignal): Promise<VzExecResult> {
    access = await this.bindAccess(id, access);
    await this.authorize(id, request.leaseId, permission, access);
    const row = await this.row(id), runner = this.runners.get(id);
    if (row.state !== 'running' || !row.ip_address || !runner) throw unavailable('VM must be running with a native-observed guest address');
    const metadata = await this.metadata(row.golden_id), directory = this.bundle('instances', id);
    await this.privateFile(join(directory, 'ssh-key')); await this.privateFile(join(directory, 'known_hosts'));
    await this.privateFile(join(directory, 'config.json'));
    const config = BundleConfig.parse(JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')));
    this.available();
    const operationId = randomUUID(), abort = new AbortController(), settled = Promise.withResolvers<void>();
    this.operations.set(operationId, {vmId: id, leaseId: access.kind === 'agent' ? request.leaseId : undefined, mutation: true, abort, done: settled.promise});
    const onAbort = () => abort.abort(); signal?.addEventListener('abort', onAbort, {once: true}); if (signal?.aborted) abort.abort();
    let checking = false;
    const watch = setInterval(() => {if (checking) return; checking = true; void this.authorize(id, request.leaseId, permission, access).catch(onAbort).finally(() => {checking = false;});}, 500);
    const timeout = setTimeout(onAbort, request.timeoutMs);
    const child = spawn('/usr/bin/ssh', ['-F', '/dev/null', '-T', '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'StrictHostKeyChecking=yes', '-o', sshUserKnownHostsFileOption(join(directory, 'known_hosts')), '-o', 'GlobalKnownHostsFile=/dev/null', '-o', `HostKeyAlias=aos-vz-${id}`, '-o', 'UpdateHostKeys=no', '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-i', join(directory, 'ssh-key'), '-p', String(metadata.ssh.port), `${metadata.ssh.username}@${row.ip_address}`, '/bin/sh -s'], {env, stdio: ['pipe', 'pipe', 'pipe']});
    const completed = Promise.withResolvers<VzExecResult>();
    void completed.promise.catch(() => {});
    let stdout = '', stderr = '', bytes = 0, dispatched = false;
    const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8');
    child.once('error', () => completed.reject(unavailable('Guest SSH could not start')));
    child.once('close', (code, exitSignal) => {stdout += stdoutDecoder.end(); stderr += stderrDecoder.end(); completed.resolve({operationId, stdout, stderr, exitCode: code, signal: exitSignal});});
    const collect = (chunk: Buffer, stream: 'stdout' | 'stderr') => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) {abort.abort(); return;}
      if (stream === 'stdout') stdout += stdoutDecoder.write(chunk); else stderr += stderrDecoder.write(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, 'stdout')); child.stderr.on('data', (chunk: Buffer) => collect(chunk, 'stderr'));
    child.stdin.on('error', () => {});
    const kill = () => {child.kill('SIGTERM');}; abort.signal.addEventListener('abort', kill, {once: true});
    try {
      await this.serial(async () => {
        if (this.runners.get(id) !== runner || (await this.row(id)).state !== 'running') throw new AppError('operation_cancelled', 'VZ runtime changed', 409);
        await this.authorize(id, request.leaseId, permission, access);
        if (abort.signal.aborted) throw new AppError('operation_cancelled', 'VZ execution authority changed', 409);
        await this.markLeaseUsed(id, request.leaseId, access);
        if (abort.signal.aborted || this.runners.get(id) !== runner) throw new AppError('operation_cancelled', 'VZ execution cancelled before dispatch', 409);
        child.stdin.end(vzGuestCommand(config.macAddress, request.command));
        dispatched = true;
      });
      const value = await completed.promise;
      if (abort.signal.aborted) throw new AppError('operation_cancelled', 'VZ execution cancelled, expired, or exceeded its time/output bound; VM is stopped to drain guest processes', 409);
      try {await this.authorize(id, request.leaseId, permission, access);} catch (error) {abort.abort(); throw error;}
      return value;
    } catch (error) {abort.abort(); throw error;}
    finally {
      clearInterval(watch); clearTimeout(timeout); signal?.removeEventListener('abort', onAbort); abort.signal.removeEventListener('abort', kill);
      try {
        if (abort.signal.aborted || child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          const forceKill = setTimeout(() => {child.kill('SIGKILL');}, 2000);
          try {
            if (dispatched) await this.serial(async () => {if (this.runners.get(id) === runner) await this.stop(id);});
            await completed.promise.catch(() => {});
          } finally {clearTimeout(forceKill);}
        }
      } finally {this.operations.delete(operationId); settled.resolve();}
    }
  }
  private async displayRequest(id: string, leaseId: string | undefined, access: VzSandboxAccess, command: {action: 'screenshot'} | ({action: 'input'} & VzInputRequest['input']), signal?: AbortSignal): Promise<string | void> {
    access = await this.bindAccess(id, access);
    const permission = command.action;
    await this.authorize(id, leaseId, permission, access);
    const runner = this.runners.get(id);
    if (!runner || (await this.row(id)).state !== 'running') throw unavailable('Native VM display is not running');
    this.available();
    const requestId = randomUUID(), abort = new AbortController(), completed = Promise.withResolvers<string | void>(), settled = Promise.withResolvers<void>();
    void completed.promise.catch(() => {});
    this.operations.set(requestId, {vmId: id, leaseId: access.kind === 'agent' ? leaseId : undefined, mutation: command.action === 'input', abort, done: settled.promise});
    const onAbort = () => {abort.abort();};
    signal?.addEventListener('abort', onAbort, {once: true});
    abort.signal.addEventListener('abort', () => completed.reject(new AppError('operation_cancelled', 'VZ display operation cancelled', 409)), {once: true});
    const timer = setTimeout(onAbort, 15000);
    let checking = false, dispatched = false;
    const watch = setInterval(() => {if (checking) return; checking = true; void this.authorize(id, leaseId, permission, access).catch(onAbort).finally(() => {checking = false;});}, 500);
    try {
      await this.serial(async () => {
        if (this.runners.get(id) !== runner || (await this.row(id)).state !== 'running') throw new AppError('operation_cancelled', 'VZ display runtime changed', 409);
        await this.authorize(id, leaseId, permission, access);
        if (signal?.aborted || abort.signal.aborted) throw new AppError('operation_cancelled', 'VZ display authority changed', 409);
        if (command.action === 'input') await this.markLeaseUsed(id, leaseId, access);
        if (signal?.aborted || abort.signal.aborted || this.runners.get(id) !== runner) throw new AppError('operation_cancelled', 'VZ display cancelled before dispatch', 409);
        if (command.action === 'screenshot') runner.screenshots.set(requestId, {resolve: completed.resolve, reject: completed.reject});
        else runner.inputs.set(requestId, {resolve: () => completed.resolve(), reject: completed.reject});
        runner.child.stdin.write(JSON.stringify({...command, requestId}) + '\n');
        dispatched = true;
      });
      const result = await completed.promise;
      try {await this.authorize(id, leaseId, permission, access);} catch (error) {abort.abort(); throw error;}
      return result;
    } finally {
      clearTimeout(timer); clearInterval(watch); signal?.removeEventListener('abort', onAbort);
      runner.screenshots.delete(requestId); runner.inputs.delete(requestId);
      try {if (command.action === 'input' && dispatched && abort.signal.aborted) await this.serial(async () => {if (this.runners.get(id) === runner) await this.stop(id);});}
      finally {this.operations.delete(requestId); settled.resolve();}
    }
  }
  async screenshot(id: string, leaseId: string | undefined, access: VzSandboxAccess, signal?: AbortSignal): Promise<{mimeType: 'image/png'; data: string}> {
    const data = await this.displayRequest(id, leaseId, access, {action: 'screenshot'}, signal);
    if (typeof data !== 'string') throw unavailable('Native screenshot response was missing');
    return {mimeType: 'image/png', data};
  }
  async input(id: string, body: VzInputRequest, access: VzSandboxAccess, signal?: AbortSignal): Promise<{delivered: true}> {
    const request = VzInputRequest.parse(body);
    access = await this.bindAccess(id, {...access, expectedEpoch: request.expectedEpoch ?? access.expectedEpoch});
    if (request.input.kind === 'type') {
      // Transfer UTF-8 only into this guest's clipboard. VZ HID keycodes cannot encode Unicode.
      const encoded = Buffer.from(request.input.text, 'utf8').toString('base64');
      const result = await this.executeGuest(id, {leaseId: request.leaseId, command: `/usr/bin/printf '%s' '${encoded}' | /usr/bin/base64 -D | LC_ALL=en_US.UTF-8 /usr/bin/pbcopy`, timeoutMs: 15000}, access, 'input', signal);
      if (result.exitCode !== 0 || result.signal) throw unavailable('Guest clipboard transfer failed; no native paste was sent');
      await this.displayRequest(id, request.leaseId, access, {action: 'input', kind: 'key', key: 'cmd+v'}, signal);
    } else await this.displayRequest(id, request.leaseId, access, {action: 'input', ...request.input}, signal);
    return {delivered: true};
  }
  async approvedLeases(access: VzSandboxAccess): Promise<{items: Array<{sandbox: VzSandboxStatus; leases: VzLease[]}>}> {
    this.available(); await access.assertCurrent();
    if (access.kind !== 'agent') throw new AppError('forbidden', 'Agent lease discovery requires a current agent source', 403);
    if (access.expiresAt !== undefined && !(Date.parse(access.expiresAt) > Date.now())) throw new AppError('unauthorized', 'Agent authority expired', 401);
    const actor = VzLeaseApproval.shape.actor.parse(access.actor), sql = this.db();
    const leases = (await sql`SELECT * FROM vz_sandbox_leases WHERE actor=${sql.json(actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) ORDER BY created_at,id`).map(row => VzLease.parse({id: row.id, sandboxId: row.sandbox_id, actor: row.actor, permissions: row.permissions, expiresAt: row.expires_at === null ? null : timestamp(row.expires_at), revokedAt: null}));
    const items = await Promise.all([...new Set(leases.map(lease => lease.sandboxId))].map(async id => ({sandbox: await this.get(id, {actor}), leases: leases.filter(lease => lease.sandboxId === id)})));
    await access.assertCurrent();
    return {items};
  }
  async agentAction(input: VzAgentAction, access: VzSandboxAccess, signal?: AbortSignal): Promise<unknown> {
    if (access.kind !== 'agent') throw new AppError('forbidden', 'This adapter requires an actual agent source', 403);
    await this.source(access);
    if (signal?.aborted) throw new AppError('operation_cancelled', 'VM tool call cancelled', 409);
    const request = VzAgentAction.parse(input);
    switch (request.action) {
      case 'provision': {
        const next = this.provisionQueue.then(() => provisionComputer(this,this.db(),'vz',request,access,() => this.source(access),signal));
        this.provisionQueue = next.catch(() => {});
        return next;
      }
      case 'list': {
        const listing = await this.list({actor: access.actor}), approved = await this.approvedLeases(access);
        return {...listing, leases: approved.items.flatMap(item => item.leases)};
      }
      case 'status': {const status = await this.get(request.id, {actor: access.actor}); await access.assertCurrent(); return status;}
      case 'start': case 'stop': case 'restart': return this.agentLifecycle(request.id, request.leaseId, request.action, access, signal);
      case 'exec': return this.exec(request.id, {leaseId: request.leaseId, command: request.command, timeoutMs: request.timeoutMs}, access, signal);
      case 'screenshot': {const shot = await this.screenshot(request.id, request.leaseId, access, signal); rememberGuestScreen(request.id, request.leaseId, shot.data); return shot;}
      // One input or a batch, followed by the settled screen (computer-guest.ts); each step is a normal input with its own checks.
      case 'input': return guestInputAction(this, request, access, signal);
    }
  }
  /** Owner-only control of the one-time default base preparation. */
  async baseSetupAction(request: VzBaseSetupRequest): Promise<VzBaseStatus> {
    const parsed = VzBaseSetupRequest.parse(request);
    if (parsed.action === 'start') await this.beginBaseSetup('owner');
    else await this.baseSetup.cancel(parsed.setupId);
    return (await this.list()).base;
  }
  /** Starts or joins the single-flight setup; rechecks that no base exists and no guest holds a slot. */
  async beginBaseSetup(requestedBy: VzBaseSetup['requestedBy'], assertCurrent?: () => Promise<void>): Promise<VzBaseSetup> {
    return this.baseSetup.start(requestedBy, async () => {
      this.available(); await this.runtimeCapabilities(); await assertCurrent?.();
      if (await this.defaultBase()) throw new AppError('conflict', 'macOS 기본 컴퓨터가 이미 준비되어 있습니다.', 409);
      if ((await this.db()`SELECT id FROM vz_sandboxes WHERE slot_reserved`).length) throw new AppError('conflict', '실행 중인 컴퓨터를 모두 중지한 뒤 기본 컴퓨터를 준비하세요.', 409);
    });
  }
  async baseScreen(setupId: string, signal?: AbortSignal): Promise<VzBaseScreen> {return this.baseSetup.screen(setupId, signal);}
  async pause(): Promise<void> {
    this.paused = true;
    await this.baseSetup.pause();
    if (!this.releaseLock) return;
    const pending = [...this.operations.values()].map(operation => operation.done);
    for (const operation of this.operations.values()) operation.abort.abort();
    await this.serial(async () => {for (const row of await this.db()`SELECT id FROM vz_sandboxes WHERE slot_reserved`) await this.stop(row.id);});
    await Promise.all(pending);
  }
  async resume(): Promise<void> {
    await this.serial(async () => {
      if (this.closing || this.initializationError) throw unavailable('VZ runtime cannot resume until recovery is complete');
      this.paused = false;
    });
  }
  async close(): Promise<void> {
    this.closing = true; clearInterval(this.leaseWatch);
    const failures: unknown[] = [];
    try {await this.baseSetup.close();} catch (error) {failures.push(error);}
    if (!this.releaseLock) return;
    const pending = [...this.operations.values()].map(operation => operation.done);
    for (const operation of this.operations.values()) operation.abort.abort();
    // Native VM shutdown is still attempted when setup cleanup could not be joined.
    await this.serial(async () => {for (const row of await this.db()`SELECT id FROM vz_sandboxes WHERE slot_reserved`) try {await this.stop(row.id);} catch (error) {failures.push(error);}});
    await Promise.all(pending);
    await this.expiryFlight;
    if (!failures.length && this.releaseLock) {await this.releaseLock(); this.releaseLock = undefined;}
    if (failures.length) throw new AggregateError(failures, 'VZ shutdown has unconfirmed live guests');
  }
}
