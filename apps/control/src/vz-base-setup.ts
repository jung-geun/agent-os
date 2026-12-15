import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform, type Writable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { AppError, VzBaseSetup, VzFingerprint, type VzBaseScreen } from '@agent-os/contracts';
import { VZ_MIN_FREE_DISK_BYTES, VZ_MIN_MEMORY_BYTES, type VzAdmissionCheck } from './vz-admission.ts';

const execute = promisify(execFile);
const env = {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', LC_ALL: 'C'};
const gib = 1024 ** 3;
/** Declared install allowance for a stock macOS system; the 30 GiB reserve is re-measured after install. */
export const VZ_BASE_INSTALL_ALLOWANCE_BYTES = 24 * gib;
export const VZ_BASE_GUEST_USER = 'agentos';
export const VZ_HOST_KEY_ATTESTATION_FILE = 'host_key.pub';
const VZ_HOST_KEY_ATTESTATION_COPY_COMMAND = "/bin/cp /etc/ssh/ssh_host_ed25519_key.pub '/Volumes/My Shared Files/host_key.pending' && /bin/mv -f '/Volumes/My Shared Files/host_key.pending' '/Volumes/My Shared Files/host_key.pub'";
const VZ_SETUP_FINDER_DOCK_POINT = {x: 57, y: 755};
const VZ_SETUP_FIRST_BOOT_UI_SETTLE_MS = 90_000;
const terminal: Partial<Record<VzBaseSetup['phase'], true>> = {ready: true, failed: true, cancelled: true};
const running: Partial<Record<VzBaseSetup['phase'], true>> = {first_boot: true, attesting: true, bootstrapping: true};
const Identity = z.object({pid: z.number().int().positive(), uid: z.number().int().nonnegative(), start: z.string().min(1), command: z.string().min(1)});
export type ProcessIdentity = z.infer<typeof Identity>;
const Receipt = z.object({version: z.literal(1), id: z.string().uuid(), bundleId: z.string().uuid(), identity: Identity.nullable(), args: z.array(z.string()).nullable(), createdAt: z.string()}).strict();
type Receipt = z.infer<typeof Receipt>;
const unavailable = (message: string) => new AppError('runtime_unavailable', message, 503);
const failed = (message: string) => new AppError('base_setup_failed', message, 503);
const size = (bytes: number) => (bytes / gib).toFixed(1) + ' GiB';
const sleep = (ms: number, signal?: AbortSignal) => delay(ms, undefined, {signal}).catch(error => {throw signal?.aborted ? cancelled() : error;});
const cancelled = () => new AppError('operation_cancelled', 'macOS 기본 컴퓨터 준비가 취소되었습니다.', 409);
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const sameIdentity = (a: ProcessIdentity, b: ProcessIdentity) => a.pid === b.pid && a.uid === b.uid && a.start === b.start && a.command === b.command;

/** Locale-independent process identity (LANG/LC_ALL=C); null means the PID is absent. */
export async function readProcessIdentity(pid: number): Promise<ProcessIdentity | null> {
  try {
    const {stdout} = await execute('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=', '-o', 'lstart=', '-o', 'command='], {timeout: 3000, maxBuffer: 65536, env});
    const match = /^\s*(\d+)\s+((?:\S+\s+){4}\S+)\s+(.+)\s*$/.exec(stdout.trim());
    if (!match) throw unavailable('Cannot verify VZ process identity');
    return {pid, uid: Number(match[1]), start: match[2]!.trim().replace(/\s+/g, ' '), command: match[3]!.trim()};
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return null;
    throw error;
  }
}
/** OpenSSH SHA256 fingerprint of one public host key line ("type base64"). */
export function sshFingerprint(hostKey: string): string {
  const blob = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,3})$/.exec(hostKey.trim())?.[1];
  if (!blob) throw failed('게스트 SSH 호스트키 형식이 올바르지 않습니다.');
  return VzFingerprint.parse('SHA256:' + createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, ''));
}
function guestBootstrapFailure(stderr: string, code: number | null, expectedHostKey: string): AppError {
  const output = stderr.toLowerCase();
  const expectedFingerprint = sshFingerprint(expectedHostKey), actualFingerprint = /server host key: ssh-ed25519 (SHA256:[A-Za-z0-9+/=]+)/i.exec(stderr)?.[1];
  if (output.includes('agentos guest mac identity mismatch')) return failed('게스트 MAC 신원 검증에 실패했습니다.');
  if (output.includes('offending ed25519 key') || output.includes('remote host identification has changed')) return failed('SSH 서버 키가 attested guest host key와 달라졌습니다.');
  if (actualFingerprint && actualFingerprint !== expectedFingerprint) return failed('SSH가 attested guest host key와 다른 키를 제시했습니다.');
  if (output.includes('no ed25519 host key is known')) {
    const lookup = /no ed25519 host key is known for ([^\s]+)/i.exec(stderr)?.[1];
    return failed(`SSH known_hosts에서 ${lookup ?? '확인된 호스트'} 항목을 찾지 못했습니다.`);
  }
  if (output.includes('host key verification failed')) return failed('SSH 호스트키 검증에 실패했습니다.');
  if (output.includes('permission denied')) return failed('게스트 SSH 비밀번호 인증이 거부되었습니다.');
  if (output.includes('sudo:') || output.includes('not in the sudoers')) return failed('게스트 관리자 권한 부트스트랩이 거부되었습니다.');
  if (output.includes('connection refused') || output.includes('operation timed out') || output.includes('connection timed out')) return failed('게스트 SSH 연결이 실패했습니다.');
  return failed('게스트 키·관리자 권한 부트스트랩이 확인되지 않았습니다. 종료 코드: ' + (code ?? 'unknown') + '.');
}
const SetupInput = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('key'), key: z.enum(['cmd+space', 'enter', 'escape', 'cmd+shift+u', 'cmd+o'])}).strict(),
  z.object({kind: z.literal('click'), x: z.number().int().min(0).max(1279), y: z.number().int().min(0).max(799), clicks: z.literal(2).optional()}).strict(),
  z.object({kind: z.literal('text'), text: z.string().regex(/^[\x20-\x7e\n]{1,256}$/)}).strict(),
]);
type SetupInput = z.infer<typeof SetupInput>;

export interface VzRestoreImage {url: string; buildVersion: string; memoryBytes: number; bytes: number}
export interface VzSetupGuest {
  /** First native MAC-bound DHCP observation for this guest. */
  address: Promise<string>;
  /** Settles when the native runner exits, for any reason. */
  exited: Promise<number | null>;
  /** Wait for the first-boot desktop before injecting GUI input. */
  waitForFirstBootUI(signal?: AbortSignal): Promise<void>;
  screenshot(signal?: AbortSignal): Promise<string>;
  input(input: SetupInput, signal?: AbortSignal): Promise<void>;
  /** Joined native stop; rejects (custody retained) if the runner cannot be joined. */
  stop(): Promise<number | null>;
}
export type VzSetupCustody = (identity: ProcessIdentity | null, args: string[] | null) => Promise<void>;
export interface VzBaseBootstrap {address: string; username: string; password: string; privateKey: string; publicKey: string; hostKey: string; hostKeyAlias: string; bundle: string; staging: string}
/** Quote an OpenSSH config path value; `-o` parses config syntax even when argv preserves spaces. */
export function sshUserKnownHostsFileOption(path: string): string {
  const escaped = path.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `UserKnownHostsFile="${escaped}"`;
}
/** Strictly pin bootstrap SSH to a one-run alias, not transient guest IP/port spelling. */
export function vzBootstrapSshArgs(knownHosts: string, hostKeyAlias: string): string[] {
  return ['-F', '/dev/null', '-T', '-o', 'StrictHostKeyChecking=yes', '-o', `HostKeyAlias=${hostKeyAlias}`, '-o', 'CheckHostIP=no', '-o', sshUserKnownHostsFileOption(knownHosts), '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no', '-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=10', '-p', '22'];
}
/** Native boundary. Production uses the signed runner; tests substitute a controlled seam. */
export interface VzBaseSetupNative {
  admission(memoryBytes: number): Promise<VzAdmissionCheck>;
  freeDisk(): Promise<number>;
  latest(signal: AbortSignal): Promise<VzRestoreImage>;
  download(image: VzRestoreImage, path: string, progress: (fraction: number) => void, signal: AbortSignal): Promise<void>;
  install(ipsw: string, bundle: string, progress: (fraction: number) => void, custody: VzSetupCustody, signal: AbortSignal): Promise<void>;
  boot(bundle: string, credentials: {username: string; password: string; setupId: string; attestationDirectory: string}, custody: VzSetupCustody, signal: AbortSignal): Promise<VzSetupGuest>;
  hostKey(address: string, signal: AbortSignal): Promise<string>;
  keypair(staging: string): Promise<{privateKey: string; publicKey: string}>;
  /** One password-authenticated SSH bootstrap of key + guest-only sudo, then key-only uid 0 proof. */
  bootstrap(request: VzBaseBootstrap, signal: AbortSignal): Promise<void>;
  bundle(bundle: string): Promise<{cpuCount: number; memoryBytes: number; diskSizeBytes: number}>;
  remove(bundle: string): Promise<void>;
  /** Join an orphaned runner recorded by an interrupted job, never a broad process match. */
  terminate(identity: ProcessIdentity | null, args: string[] | null): Promise<void>;
}
/** Durable base registry; the pending row is the crash receipt for a partially installed bundle. */
export interface VzBaseRegistry {
  begin(id: string, name: string): Promise<void>;
  complete(id: string, image: {name: string; cpuCount: number; memoryBytes: number; diskSizeBytes: number; ssh: {username: string; port: number; hostPublicKey: string}}): Promise<void>;
  /** True when the row is absent or still pending; a completed base is never discarded. */
  pending(id: string): Promise<boolean>;
  abandon(id: string): Promise<void>;
}
type Job = {snapshot: VzBaseSetup; bundleId: string; abort: AbortController; cancelRequested: boolean; guest?: VzSetupGuest; done: Promise<void>; receipt: Receipt};

/** Single-flight, cancellable one-time preparation of the host's stock macOS base computer.
 * Capacity is admitted before any download/install effect; generated guest credentials live
 * only in this process memory and native pipes, never on disk, in receipts, logs or status. */
export class VzBaseSetupController {
  private job?: Job;
  private starting?: Promise<VzBaseSetup>;
  private lastBlocker?: string;
  private recoveryBlocker?: string;
  private unjoined = false;
  private closing = false;
  constructor(readonly rootDir: string, private readonly native: VzBaseSetupNative, private readonly registry: VzBaseRegistry) {}
  private get receiptPath() {return join(this.rootDir, 'base-setup.json');}
  private staging(id: string) {return join(this.rootDir, 'base-setup', id);}
  private bundlePath(id: string) {return join(this.rootDir, 'golden', id);}
  status(): VzBaseSetup | null {return this.job ? {...this.job.snapshot, screen: !!this.job.guest && running[this.job.snapshot.phase] === true} : null;}
  active(): boolean {return !!this.starting || !!this.job && terminal[this.job.snapshot.phase] !== true;}
  blocker(): string | null {return this.recoveryBlocker ?? this.lastBlocker ?? null;}
  private update(job: Job, change: Partial<VzBaseSetup>): void {job.snapshot = VzBaseSetup.parse({...job.snapshot, ...change, updatedAt: new Date().toISOString()});}
  private async persist(receipt: Receipt): Promise<void> {
    const temporary = join(this.rootDir, `base-setup.${randomUUID()}.tmp`);
    try {await writeFile(temporary, JSON.stringify(receipt), {mode: 0o600, flag: 'wx'}); await rename(temporary, this.receiptPath);}
    finally {await rm(temporary, {force: true});}
  }
  private custody(job: Job): VzSetupCustody {return async (identity, args) => {job.receipt = {...job.receipt, identity, args}; await this.persist(job.receipt);};}
  async start(requestedBy: VzBaseSetup['requestedBy'], preconditions: () => Promise<void>): Promise<VzBaseSetup> {
    if (this.job && terminal[this.job.snapshot.phase] !== true) return this.status()!;
    if (this.starting) return this.starting;
    const flight = this.begin(requestedBy, preconditions);
    this.starting = flight;
    try {return await flight;} finally {this.starting = undefined;}
  }
  private async begin(requestedBy: VzBaseSetup['requestedBy'], preconditions: () => Promise<void>): Promise<VzBaseSetup> {
    if (this.closing) throw unavailable('macOS 기본 컴퓨터 준비를 시작할 수 없습니다. Control이 종료 또는 유지보수 중입니다.');
    if (this.recoveryBlocker) throw unavailable(this.recoveryBlocker);
    await preconditions();
    const image = await this.native.latest(AbortSignal.timeout(60_000));
    const memoryBytes = Math.max(VZ_MIN_MEMORY_BYTES, image.memoryBytes);
    // Admission happens before any network download, disk write or native install.
    const admission = await this.native.admission(memoryBytes);
    if (!admission.admitted) {this.lastBlocker = admission.reason ?? 'VZ admission rejected'; throw new AppError('capacity_exceeded', this.lastBlocker, 503);}
    const free = await this.native.freeDisk(), required = VZ_MIN_FREE_DISK_BYTES + image.bytes + VZ_BASE_INSTALL_ALLOWANCE_BYTES;
    if (free < required) {this.lastBlocker = `Insufficient disk space on the VM destination filesystem: ${size(required)} free required (Apple restore image ${size(image.bytes)} + macOS install allowance ${size(VZ_BASE_INSTALL_ALLOWANCE_BYTES)} + ${size(VZ_MIN_FREE_DISK_BYTES)} reserve), ${size(free)} available.`; throw new AppError('capacity_exceeded', this.lastBlocker, 503);}
    this.lastBlocker = undefined;
    await preconditions();
    if (this.closing) throw unavailable('Control이 종료 중이라 준비를 시작하지 않았습니다.');
    const now = new Date().toISOString(), id = randomUUID(), bundleId = randomUUID();
    const receipt: Receipt = {version: 1, id, bundleId, identity: null, args: null, createdAt: now};
    await mkdir(join(this.rootDir, 'base-setup'), {recursive: true, mode: 0o700});
    await this.persist(receipt);
    try {
      await mkdir(this.staging(id), {mode: 0o700});
      await this.registry.begin(bundleId, 'macOS ' + image.buildVersion);
    } catch (error) {
      await rm(this.staging(id), {recursive: true, force: true}); await rm(this.receiptPath, {force: true});
      throw error;
    }
    const job: Job = {bundleId, abort: new AbortController(), cancelRequested: false, receipt, done: Promise.resolve(), snapshot: VzBaseSetup.parse({id, phase: 'downloading', requestedBy, progress: 0, buildVersion: image.buildVersion, screen: false, error: null, startedAt: now, updatedAt: now})};
    this.job = job;
    job.done = this.run(job, image);
    return this.status()!;
  }
  private async run(job: Job, image: VzRestoreImage): Promise<void> {
    const signal = job.abort.signal, staging = this.staging(job.snapshot.id), bundle = this.bundlePath(job.bundleId);
    let credentials: {username: string; password: string} | undefined;
    try {
      const ipsw = join(staging, 'restore.ipsw');
      await this.native.download(image, ipsw, fraction => this.update(job, {progress: Math.max(0, Math.min(1, fraction))}), signal);
      signal.throwIfAborted();
      this.update(job, {phase: 'installing', progress: 0});
      await this.native.install(ipsw, bundle, fraction => this.update(job, {progress: Math.max(0, Math.min(1, fraction))}), this.custody(job), signal);
      await rm(ipsw, {force: true});
      if (await this.native.freeDisk() < VZ_MIN_FREE_DISK_BYTES) throw new AppError('capacity_exceeded', 'Insufficient disk space on the VM destination filesystem: the installed macOS consumed the 30 GiB reserve.', 503);
      signal.throwIfAborted();
      this.update(job, {phase: 'first_boot', progress: null});
      const keys = await this.native.keypair(staging);
      const admission = await this.native.admission(Math.max(VZ_MIN_MEMORY_BYTES, image.memoryBytes));
      if (!admission.admitted) throw new AppError('capacity_exceeded', admission.reason ?? 'VZ admission rejected', 503);
      signal.throwIfAborted();
      credentials = {username: VZ_BASE_GUEST_USER, password: randomBytes(36).toString('base64url')};
      const attestationDirectory = join(staging, 'attestation');
      await mkdir(attestationDirectory, {mode: 0o700});
      const guest = job.guest = await this.native.boot(bundle, {...credentials, setupId: job.snapshot.id, attestationDirectory}, this.custody(job), signal);
      const stopped = guest.exited.then(() => {throw failed('게스트가 준비 도중 종료되었습니다.');});
      void stopped.catch(() => {});
      const address = await this.bounded(Promise.race([guest.address, stopped]), 10 * 60_000, '게스트 네트워크 주소가 관찰되지 않았습니다.', signal);
      const hostKey = await this.bounded(Promise.race([this.native.hostKey(address, signal), stopped]), 10 * 60_000, '게스트 SSH 서버에 연결하지 못했습니다.', signal);
      this.update(job, {phase: 'attesting'});
      const attestationAbort = new AbortController(), abortAttestation = () => attestationAbort.abort();
      signal.addEventListener('abort', abortAttestation, {once: true});
      let attestedHostKey: string;
      try {
        // SSH can be ready before the guest desktop; retry its idempotent host-key copy until auto-login settles.
        attestedHostKey = await this.bounded(Promise.race([this.attestGuestHostKey(guest, attestationDirectory, attestationAbort.signal), stopped]), 30 * 60_000, 'VZ 공유 채널에서 게스트 SSH 호스트키를 확인하지 못했습니다.', signal);
      } finally {
        signal.removeEventListener('abort', abortAttestation);
        attestationAbort.abort();
      }
      if (attestedHostKey !== hostKey) throw failed('VZ 공유 채널과 네트워크의 SSH 호스트키가 일치하지 않습니다. SSH bootstrap 자격 증명은 전송하지 않았습니다.');
      this.update(job, {phase: 'bootstrapping'});
      await this.native.bootstrap({address, ...credentials, privateKey: keys.privateKey, publicKey: keys.publicKey, hostKey, hostKeyAlias: `aos-vz-bootstrap-${job.bundleId}`, bundle, staging}, signal);
      credentials = undefined;
      signal.throwIfAborted();
      this.update(job, {phase: 'finalizing'});
      const code = await guest.stop(); job.guest = undefined; await this.custody(job)(null, null);
      if (code !== 0) throw failed('게스트 종료가 오류로 끝났습니다. 기본 컴퓨터를 등록하지 않았습니다.');
      await copyFile(keys.privateKey, join(bundle, 'ssh-key')); await chmod(join(bundle, 'ssh-key'), 0o600);
      await writeFile(join(bundle, 'known_hosts'), `aos-vz-${job.bundleId} ${hostKey}\n`, {mode: 0o600, flag: 'wx'});
      const config = await this.native.bundle(bundle);
      if (await this.native.freeDisk() < VZ_MIN_FREE_DISK_BYTES) throw new AppError('capacity_exceeded', 'Insufficient disk space on the VM destination filesystem after base preparation.', 503);
      signal.throwIfAborted();
      await this.removeStaging(job.snapshot.id);
      await this.registry.complete(job.bundleId, {name: 'macOS ' + (job.snapshot.buildVersion ?? ''), ...config, ssh: {username: VZ_BASE_GUEST_USER, port: 22, hostPublicKey: hostKey}});
      await rm(this.receiptPath, {force: true});
      this.update(job, {phase: 'ready', progress: 1});
    } catch (error) {
      credentials = undefined;
      await this.abandon(job, error);
    }
  }
  private async bounded<T>(work: Promise<T>, ms: number, message: string, signal: AbortSignal): Promise<T> {
    const deadline = Promise.withResolvers<never>(), timer = setTimeout(() => deadline.reject(failed(message)), ms), abort = () => deadline.reject(cancelled());
    signal.addEventListener('abort', abort, {once: true}); if (signal.aborted) abort();
    try {return await Promise.race([work, deadline.promise]);} finally {clearTimeout(timer); signal.removeEventListener('abort', abort);}
  }
  private async attestGuestHostKey(guest: VzSetupGuest, directory: string, signal: AbortSignal): Promise<string> {
    const path = join(directory, VZ_HOST_KEY_ATTESTATION_FILE);
    const readKey = async (): Promise<string | null> => {
      let file;
      try {file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);}
      catch (error) {if (missing(error)) return null; throw failed('VZ guest host-key attestation file could not be opened safely.');}
      try {
        const before = await file.stat();
        if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 4096) throw failed('VZ guest host-key attestation file is not a bounded regular file.');
        const buffer = Buffer.alloc(4097), {bytesRead} = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 4096) throw failed('VZ guest host-key attestation file exceeds its limit.');
        const after = await file.stat();
        if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw failed('VZ guest host-key attestation changed while being read.');
        const lines = buffer.subarray(0, bytesRead).toString('utf8').trim().split(/\r?\n/);
        if (lines.length !== 1) throw failed('VZ guest host-key attestation must contain one public key.');
        const fields = lines[0]!.trim().split(/\s+/), key = fields.slice(0, 2).join(' ');
        if (fields[0] !== 'ssh-ed25519' || fields.length < 2) throw failed('VZ guest host-key attestation is not one Ed25519 key.');
        sshFingerprint(key);
        return key;
      } finally {await file.close();}
    };
    let terminalLaunched = false;
    const requestKeyCopy = async () => {
      if (!terminalLaunched) {
        await guest.waitForFirstBootUI(signal);
        await guest.input({kind: 'key', key: 'escape'}, signal); await sleep(250, signal);
        // Focus Finder before opening Utilities; the guest may still show first-run System Settings.
        await guest.input({kind: 'click', ...VZ_SETUP_FINDER_DOCK_POINT}, signal); await sleep(750, signal);
        // Open Finder's Utilities folder, then launch Terminal by name.
        await guest.input({kind: 'key', key: 'cmd+shift+u'}, signal); await sleep(2000, signal);
        await guest.input({kind: 'text', text: 'Terminal'}, signal); await sleep(750, signal);
        await guest.input({kind: 'key', key: 'cmd+o'}, signal); await sleep(6000, signal);
        terminalLaunched = true;
      }
      await guest.input({kind: 'text', text: VZ_HOST_KEY_ATTESTATION_COPY_COMMAND + '\n'}, signal);
    };
    try {
      for (;;) {
        signal.throwIfAborted();
        const existing = await readKey();
        if (existing) return existing;
        try {await requestKeyCopy();}
        catch (error) {if (signal.aborted) throw cancelled();}
        const key = await readKey();
        if (key) return key;
        await sleep(2000, signal);
      }
    } catch (error) {
      if (signal.aborted) throw cancelled();
      throw error;
    }
  }
  /** Normalize owner-owned directories written through the private guest attestation share before removing staging. */
  private async normalizeAttestationDirectory(path: string): Promise<void> {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()) throw unavailable('VZ attestation cleanup encountered an unsafe guest directory; staged data was retained');
    if (await realpath(path) !== path) throw unavailable('VZ attestation cleanup encountered a noncanonical guest directory; staged data was retained');
    await chmod(path, 0o700);
    for (const name of await readdir(path)) {
      const child = join(path, name), childInfo = await lstat(child);
      if (childInfo.isSymbolicLink() || childInfo.uid !== process.getuid?.()) throw unavailable('VZ attestation cleanup encountered an unsafe guest entry; staged data was retained');
      if (childInfo.isDirectory()) await this.normalizeAttestationDirectory(child);
      else if (!childInfo.isFile() || childInfo.nlink !== 1) throw unavailable('VZ attestation cleanup encountered a nonregular guest entry; staged data was retained');
    }
  }
  private async removeStaging(id: string): Promise<void> {
    const staging = this.staging(id), attestation = join(staging, 'attestation');
    try {await this.normalizeAttestationDirectory(attestation);}
    catch (error) {if (!missing(error)) throw error;}
    await rm(staging, {recursive: true, force: true});
  }

  /** Removes only artifacts owned by this setup receipt; a completed base bundle is never removed. */
  private async discard(id: string, bundleId: string): Promise<void> {
    await this.removeStaging(id);
    if (await this.registry.pending(bundleId)) {
      try {await lstat(this.bundlePath(bundleId)); await this.native.remove(this.bundlePath(bundleId));} catch (error) {if (!missing(error)) throw error;}
      await this.registry.abandon(bundleId);
    }
    await rm(this.receiptPath, {force: true});
  }
  private async abandon(job: Job, error: unknown): Promise<void> {
    const reason = job.cancelRequested ? null : error instanceof AppError ? error.message : 'macOS 기본 컴퓨터 준비가 완료되지 않았습니다. 원본 오류는 노출하지 않습니다.';
    try {
      if (job.guest) {await job.guest.stop(); job.guest = undefined;}
      await this.discard(job.snapshot.id, job.bundleId);
      this.update(job, {phase: job.cancelRequested ? 'cancelled' : 'failed', progress: null, error: reason});
    } catch {
      this.unjoined = true;
      this.recoveryBlocker = '중단된 macOS 기본 컴퓨터 준비의 정리가 확인되지 않았습니다. 게스트 종료와 부분 번들 정리가 확인될 때까지 새 준비를 시작하지 않습니다. Control을 재시작하면 기록된 작업만 다시 정리합니다.';
      this.update(job, {phase: 'failed', progress: null, error: (reason ?? '준비가 취소되었습니다.') + ' 정리 미확인.'});
    }
  }
  private current(setupId: string): Job {
    if (!this.job || this.job.snapshot.id !== setupId) throw new AppError('not_found', '해당 기본 컴퓨터 준비 작업이 없습니다. 상태를 새로 확인하세요.', 404);
    return this.job;
  }
  async cancel(setupId: string): Promise<VzBaseSetup> {
    const job = this.current(setupId);
    if (terminal[job.snapshot.phase] === true) return this.status()!;
    job.cancelRequested = true; job.abort.abort();
    await job.done;
    return this.status()!;
  }
  private guest(setupId: string): VzSetupGuest {
    const job = this.current(setupId);
    if (running[job.snapshot.phase] !== true || !job.guest) throw new AppError('conflict', '준비 중인 게스트 화면이 지금은 실행 중이 아닙니다.', 409);
    return job.guest;
  }
  async screen(setupId: string, signal?: AbortSignal): Promise<VzBaseScreen> {
    const guest = this.guest(setupId), data = await guest.screenshot(signal);
    const header = Buffer.from(data.slice(0, 44), 'base64');
    if (header.length < 24 || header.toString('ascii', 12, 16) !== 'IHDR') throw unavailable('Native PNG dimensions are unavailable');
    if (this.job?.guest !== guest) return {setupId, image: null};
    return {setupId, image: {mimeType: 'image/png', data, width: header.readUInt32BE(16), height: header.readUInt32BE(20), capturedAt: new Date().toISOString()}};
  }
  /** Startup recovery for a job interrupted by a Control crash: join, then remove only its exact artifacts. */
  async recover(): Promise<void> {
    try {await lstat(join(this.rootDir, 'preparation.json')); this.recoveryBlocker = '이전 터미널 준비 도구의 중단 기록(vz/preparation.json)이 남아 있습니다. 해당 VM 프로세스가 종료되었는지 확인한 뒤 그 기록과 부분 번들을 정리해야 새 준비를 시작합니다.'; return;}
    catch (error) {if (!missing(error)) throw error;}
    let receipt: Receipt;
    try {
      const info = await lstat(this.receiptPath);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw unavailable('unsafe');
      receipt = Receipt.parse(JSON.parse(await readFile(this.receiptPath, 'utf8')));
    } catch (error) {
      if (missing(error)) return;
      this.recoveryBlocker = '기본 컴퓨터 준비 기록(vz/base-setup.json)을 신뢰할 수 없습니다. 아무 프로세스나 파일도 건드리지 않았습니다.'; return;
    }
    try {
      await this.native.terminate(receipt.identity, receipt.args);
      await this.discard(receipt.id, receipt.bundleId);
    } catch {
      this.recoveryBlocker = '중단된 macOS 기본 컴퓨터 준비를 정리하지 못했습니다. 기록된 VM 프로세스 종료나 부분 번들 삭제가 확인되지 않아 새 준비를 시작하지 않습니다.';
    }
  }
  async close(): Promise<void> {
    this.closing = true;
    await this.starting?.catch(() => {});
    if (this.job && terminal[this.job.snapshot.phase] !== true) await this.cancel(this.job.snapshot.id);
    if (this.unjoined) throw unavailable('macOS 기본 컴퓨터 준비 게스트의 종료 또는 정리가 확인되지 않았습니다.');
  }
  /** Maintenance pause cancels an in-flight setup; a later resume may start a fresh one. */
  async pause(): Promise<void> {await this.close(); this.closing = false;}
}

/** Signed-runner implementation of the native boundary. */
export class RunnerBaseSetupNative implements VzBaseSetupNative {
  constructor(private readonly options: {runnerPath: string; admission: (memoryBytes: number) => Promise<VzAdmissionCheck>; freeDisk: () => Promise<number>; validate: (bundle: string) => Promise<{cpuCount: number; memoryBytes: number; diskSizeBytes: number; macAddress: string}>; remove: (bundle: string) => Promise<void>; guestCommand: (mac: string, command: string) => string}) {}
  admission(memoryBytes: number) {return this.options.admission(memoryBytes);}
  freeDisk() {return this.options.freeDisk();}
  private async json(args: string[], timeout = 60_000): Promise<unknown> {
    try {return JSON.parse((await execute(this.options.runnerPath, args, {timeout, maxBuffer: 1024 * 1024, env})).stdout);}
    catch {throw unavailable(`Native ${args[0]} failed; nothing was assumed`);}
  }
  async latest(signal: AbortSignal): Promise<VzRestoreImage> {
    const probe = z.object({supported: z.literal(true), provisionFd: z.literal(true).optional(), hostKeyAttestation: z.literal(true).optional(), maxCPUCount: z.number().int(), maxMemoryBytes: z.number().int()}).parse(await this.json(['capabilities'], 5000));
    // Older runners can provision an account but cannot authenticate the SSH host key out of band.
    if (probe.provisionFd !== true) throw unavailable('설치된 VZ 러너가 이 AgentOS 버전과 맞지 않습니다(--provision-fd 미지원). 이 호스트에서 pnpm vz:build로 러너를 다시 빌드·서명하세요.');
    if (probe.hostKeyAttestation !== true) throw unavailable('설치된 VZ 러너가 SSH 호스트 키 attestation 공유를 지원하지 않습니다. 이 호스트에서 pnpm vz:build로 다시 빌드·서명하세요.');
    const capabilities = probe;
    const image = z.object({url: z.string().url(), buildVersion: z.string().min(1).max(64), minimumMemoryBytes: z.number().int().positive(), minimumCPUCount: z.number().int().positive()}).parse(await this.json(['fetch-ipsw-url']));
    const url = new URL(image.url);
    if (url.protocol !== 'https:' || !/(^|\.)(apple\.com|cdn-apple\.com)$/.test(url.hostname)) throw unavailable('Apple 복원 이미지 주소가 예상한 Apple HTTPS 도메인이 아닙니다.');
    const memoryBytes = Math.max(VZ_MIN_MEMORY_BYTES, image.minimumMemoryBytes);
    if (memoryBytes > capabilities.maxMemoryBytes || image.minimumCPUCount > capabilities.maxCPUCount) throw new AppError('capacity_exceeded', '최신 macOS 복원 이미지가 이 호스트의 가상화 한도를 넘습니다.', 503);
    const head = await fetch(url, {method: 'HEAD', redirect: 'error', signal});
    const bytes = Number(head.headers.get('content-length'));
    if (!head.ok || !Number.isSafeInteger(bytes) || bytes <= 0) throw unavailable('Apple 복원 이미지 크기를 확인할 수 없어 디스크 여유를 판정하지 않았습니다.');
    return {url: url.href, buildVersion: image.buildVersion, memoryBytes, bytes};
  }
  async download(image: VzRestoreImage, path: string, progress: (fraction: number) => void, signal: AbortSignal): Promise<void> {
    const response = await fetch(image.url, {redirect: 'error', signal});
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) !== image.bytes) throw unavailable('Apple 복원 이미지 다운로드 응답이 확인한 크기와 다릅니다.');
    let received = 0;
    const meter = new Transform({transform(chunk: Buffer, _encoding, callback) {received += chunk.length; if (received > image.bytes) {callback(unavailable('Apple 복원 이미지가 예상보다 큽니다.')); return;} progress(received / image.bytes); callback(null, chunk);}});
    await pipeline(Readable.fromWeb(response.body as WebReadableStream), meter, createWriteStream(path, {flags: 'wx', mode: 0o600}), {signal});
    if (received !== image.bytes) throw unavailable('Apple 복원 이미지 다운로드가 완료되지 않았습니다.');
  }
  private async launch(args: string[], custody: VzSetupCustody, credentials?: {username: string; password: string; setupId: string; attestationDirectory: string}): Promise<{child: ChildProcessWithoutNullStreams; events: AsyncIterable<Record<string, unknown>>; done: Promise<number | null>; stop: () => Promise<number | null>}> {
    await custody(null, args);
    const child = spawn(this.options.runnerPath, args, {env, stdio: credentials ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe']}) as ChildProcessWithoutNullStreams;
    const done = Promise.withResolvers<number | null>(); void done.promise.catch(() => {});
    child.once('error', () => done.reject(unavailable('Signed VZ runner failed to launch')));
    child.once('close', code => done.resolve(code));
    child.stdin.on('error', () => {}); child.stderr.on('data', () => {});
    if (credentials) {
      // Credentials cross only this inherited pipe; they are never written to a file.
      const pipe = child.stdio[3] as Writable;
      pipe.on('error', () => {}); pipe.end(JSON.stringify(credentials));
    }
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return done.promise;
      if (!child.stdin.destroyed) child.stdin.end(JSON.stringify({action: 'stop'}) + '\n'); else child.kill('SIGTERM');
      const deadline = Promise.withResolvers<never>(), timer = setTimeout(() => deadline.reject(unavailable('Native stop was not joined; custody receipt is retained')), 45_000);
      try {return await Promise.race([done.promise, deadline.promise]);} finally {clearTimeout(timer);}
    };
    const lines = createInterface({input: child.stdout});
    async function* events() {for await (const line of lines) {if (line.length > 24 * 1024 * 1024) throw unavailable('Native event exceeded its bound'); try {yield z.record(z.string(), z.unknown()).parse(JSON.parse(line));} catch {throw unavailable('Invalid native VZ protocol response');}}}
    if (!child.pid) {await stop().catch(() => {}); throw unavailable('VZ runner did not receive a process ID');}
    const identity = await readProcessIdentity(child.pid);
    if (!identity || identity.uid !== process.getuid?.() || identity.command !== [this.options.runnerPath, ...args].join(' ')) {await stop(); throw unavailable('VZ runner process ownership could not be verified');}
    await custody(identity, args);
    return {child, events: events(), done: done.promise, stop};
  }
  async install(ipsw: string, bundle: string, progress: (fraction: number) => void, custody: VzSetupCustody, signal: AbortSignal): Promise<void> {
    const run = await this.launch(['install', ipsw, bundle], custody);
    const abort = () => {void run.stop().catch(() => {});};
    signal.addEventListener('abort', abort, {once: true});
    const deadline = setTimeout(abort, 60 * 60_000);
    let installed = false;
    try {
      for await (const event of run.events) {
        if (event.event === 'installed') installed = true;
        if (event.event === 'progress' && typeof event.fraction === 'number' && Number.isFinite(event.fraction)) progress(event.fraction);
      }
      // Native cancellation can exit 0 without an installed event; both are required.
      if (await run.done !== 0 || !installed || signal.aborted) throw signal.aborted ? cancelled() : failed('Apple macOS 설치가 완료되지 않았습니다.');
    } catch (error) {await run.stop(); throw error;}
    finally {clearTimeout(deadline); signal.removeEventListener('abort', abort);}
    await custody(null, null);
    await this.options.validate(bundle);
  }
  async boot(bundle: string, credentials: {username: string; password: string; setupId: string; attestationDirectory: string}, custody: VzSetupCustody, signal: AbortSignal): Promise<VzSetupGuest> {
    signal.throwIfAborted();
    const run = await this.launch(['run', bundle, '--gui', '--provision-fd', '3'], custody, credentials);
    const address = Promise.withResolvers<string>(); void address.promise.catch(() => {});
    const pending = new Map<string, {resolve: (value: string) => void; reject: (error: Error) => void}>();
    void (async () => {
      try {
        for await (const event of run.events) {
          if (event.event === 'ip' && typeof event.ipAddress === 'string' && isIP(event.ipAddress)) address.resolve(event.ipAddress);
          else if ((event.event === 'screenshot' || event.event === 'input' || event.event === 'error') && typeof event.requestId === 'string') {
            const request = pending.get(event.requestId); if (!request) continue; pending.delete(event.requestId);
            if (event.event === 'screenshot' && typeof event.png === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(event.png) && Buffer.from(event.png.slice(0, 16), 'base64').subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) request.resolve(event.png);
            else if (event.event === 'input' && event.delivered === true) request.resolve('');
            else request.reject(unavailable('Native setup console request failed'));
          }
        }
      } catch {/* close settles below */}
      address.reject(failed('게스트가 네트워크 주소 관찰 전에 종료되었습니다.'));
      for (const request of pending.values()) request.reject(unavailable('Setup guest stopped'));
      pending.clear();
    })();
    const exited = run.done;
    const request = (command: Record<string, unknown>, abort?: AbortSignal) => {
      const requestId = randomUUID(), result = Promise.withResolvers<string>(), timer = setTimeout(() => result.reject(unavailable('Native setup console timed out')), 15_000);
      pending.set(requestId, result);
      abort?.addEventListener('abort', () => result.reject(cancelled()), {once: true});
      if (run.child.stdin.destroyed) result.reject(unavailable('Setup guest is not accepting commands'));
      else run.child.stdin.write(JSON.stringify({...command, requestId}) + '\n');
      return result.promise.finally(() => {clearTimeout(timer); pending.delete(requestId);});
    };
    return {address: address.promise, exited, stop: run.stop, waitForFirstBootUI: async abort => {await sleep(VZ_SETUP_FIRST_BOOT_UI_SETTLE_MS, abort);}, screenshot: abort => request({action: 'screenshot'}, abort), input: async (input, abort) => {await request({action: 'input', ...input}, abort);}};
  }
  async hostKey(address: string, signal: AbortSignal): Promise<string> {
    for (;;) {
      signal.throwIfAborted();
      try {
        const {stdout} = await execute('/usr/bin/ssh-keyscan', ['-T', '5', '-t', 'ed25519', '-p', '22', address], {timeout: 7000, maxBuffer: 65536, env, signal});
        const candidates = [...new Set(stdout.split('\n').filter(line => line && !line.startsWith('#')).map(line => line.trim().split(/\s+/).slice(1, 3).join(' ')))];
        if (candidates.length === 1 && /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}$/.test(candidates[0]!)) return candidates[0]!;
      } catch {/* retried until the caller's bound */}
      await sleep(2000, signal);
    }
  }
  async keypair(staging: string): Promise<{privateKey: string; publicKey: string}> {
    const privateKey = join(staging, 'ssh-key');
    await execute('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'agentos-base', '-f', privateKey], {timeout: 15_000, maxBuffer: 65536, env});
    await chmod(privateKey, 0o600);
    return {privateKey, publicKey: (await readFile(privateKey + '.pub', 'utf8')).trim()};
  }
  async bootstrap(request: VzBaseBootstrap, signal: AbortSignal): Promise<void> {
    // The running guest holds the native bundle lock, so read only its persisted MAC identity.
    const mac = z.object({macAddress: z.string()}).parse(JSON.parse(await readFile(join(request.bundle, 'config.json'), 'utf8'))).macAddress;
    const knownHosts = join(request.staging, 'known_hosts'), quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    // OpenSSH's -o parser needs a quoted path containing spaces.
    await writeFile(knownHosts, `${request.hostKeyAlias} ${request.hostKey}\n`, {mode: 0o600, flag: 'wx'});
    const {stdout} = await execute('/usr/bin/ssh-keygen', ['-F', request.hostKeyAlias, '-f', knownHosts], {timeout: 5000, maxBuffer: 65536, env, signal});
    if (!stdout.includes(request.hostKey)) throw failed('Staged VZ known_hosts entry did not match the attested guest host key.');
    const sshArgs = vzBootstrapSshArgs(knownHosts, request.hostKeyAlias);
    const user = request.username, encodedKey = Buffer.from(request.publicKey + '\n').toString('base64');
    const rootScript = `set -eu\nhome=/Users/${user}\ntest -d "$home"\n/usr/bin/install -d -m 700 -o '${user}' -g staff "$home/.ssh"\n/usr/bin/printf '%s' '${encodedKey}' | /usr/bin/base64 -D > "$home/.ssh/authorized_keys"\n/usr/sbin/chown '${user}:staff' "$home/.ssh/authorized_keys"\n/bin/chmod 600 "$home/.ssh/authorized_keys"\n/usr/bin/install -d -m 755 -o root -g wheel /etc/sudoers.d\numask 077\n/usr/bin/printf '%s\\n' '${user} ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/agent-os-guest.pending\n/usr/sbin/visudo -cf /etc/sudoers.d/agent-os-guest.pending\n/usr/bin/install -o root -g wheel -m 440 /etc/sudoers.d/agent-os-guest.pending /etc/sudoers.d/agent-os-guest\n/bin/rm /etc/sudoers.d/agent-os-guest.pending\n/usr/sbin/visudo -c\n`;
    // The askpass helper contains no secret: ssh passes the one-time password to it only
    // through this short-lived process environment; sudo reads it from the SSH stdin.
    const askpass = join(request.staging, 'askpass');
    await writeFile(askpass, '#!/bin/sh\n/usr/bin/printf \'%s\\n\' "$AGENT_OS_VZ_ONE_TIME_SECRET"\n', {mode: 0o700, flag: 'wx'});
    const child = spawn('/usr/bin/ssh', [...sshArgs, '-o', 'LogLevel=DEBUG1', '-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1', `${user}@${request.address}`, '/bin/sh', '-c', quote(this.options.guestCommand(mac, `/usr/bin/sudo -S -p '' /bin/sh -c ${quote(rootScript)}`))], {env: {...env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', AGENT_OS_VZ_ONE_TIME_SECRET: request.password}, stdio: ['pipe', 'ignore', 'pipe']});
    const done = Promise.withResolvers<void>(); let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {if (stderr.length < 8192) stderr += String(chunk).slice(0, 8192 - stderr.length);});
    child.once('error', () => done.reject(failed('게스트 SSH 부트스트랩을 시작하지 못했습니다.')));
    child.once('close', code => code === 0 ? done.resolve() : done.reject(guestBootstrapFailure(stderr, code, request.hostKey)));
    child.stdin.on('error', () => {}); child.stdin.end(request.password + '\n');
    const kill = () => child.kill('SIGKILL'), timer = setTimeout(kill, 30_000);
    signal.addEventListener('abort', kill, {once: true});
    try {await done.promise;} finally {clearTimeout(timer); signal.removeEventListener('abort', kill); await rm(askpass, {force: true});}
    signal.throwIfAborted();
    const proof = await execute('/usr/bin/ssh', [...sshArgs, '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-i', request.privateKey, `${user}@${request.address}`, '/bin/sh', '-c', quote(this.options.guestCommand(mac, '/usr/bin/sudo -n /usr/bin/id -u'))], {timeout: 15_000, maxBuffer: 65536, env, signal});
    if (proof.stdout.trim() !== '0') throw failed('키 전용 SSH와 게스트 전용 관리자 권한 증명에 실패했습니다.');
  }
  async bundle(bundle: string) {const {cpuCount, memoryBytes, diskSizeBytes} = await this.options.validate(bundle); return {cpuCount, memoryBytes, diskSizeBytes};}
  remove(bundle: string) {return this.options.remove(bundle);}
  async terminate(identity: ProcessIdentity | null, args: string[] | null): Promise<void> {
    if (!args) return;
    const expected = [this.options.runnerPath, ...args].join(' ');
    let recorded = identity;
    if (!recorded) {
      // Close the spawn-before-identity crash window using the unique recorded command only.
      const {stdout} = await execute('/bin/ps', ['-ww', '-axo', 'pid=,uid=,lstart=,command='], {timeout: 5000, maxBuffer: 4 * 1024 * 1024, env});
      const matches = stdout.split('\n').flatMap(line => {const match = /^\s*(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(.+)\s*$/.exec(line); return match && Number(match[2]) === process.getuid?.() && match[4]!.trim() === expected ? [{pid: Number(match[1]), uid: Number(match[2]), start: match[3]!.trim().replace(/\s+/g, ' '), command: match[4]!.trim()}] : [];});
      if (matches.length > 1) throw unavailable('Ambiguous native process custody; no process was signalled');
      recorded = matches[0] ?? null;
    }
    if (!recorded) return;
    if (recorded.uid !== process.getuid?.() || recorded.command !== expected) throw unavailable('Recorded runner is not bound to this setup command');
    const current = await readProcessIdentity(recorded.pid);
    if (!current || !sameIdentity(recorded, current)) return;
    process.kill(recorded.pid, 'SIGTERM');
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {const live = await readProcessIdentity(recorded.pid); if (!live || !sameIdentity(recorded, live)) return; await sleep(100);}
    throw unavailable('Interrupted setup runner shutdown remains unconfirmed');
  }
}
