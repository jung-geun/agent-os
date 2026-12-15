import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {StringDecoder} from 'node:string_decoder';
import lockfile from 'proper-lockfile';
import {z} from 'zod';
import {AppError, VzSandboxSpec, VzLeaseApproval, VzExecRequest, VzInputRequest, VzAgentAction, type VzSandboxStatus, type VzSandboxList, type VzBaseImage, type VzBaseScreen, type VzBaseSetup, type VzBaseStatus, type VzBaseSetupRequest, type VzLease, type VzExecResult, type VzMonitor} from '@agent-os/contracts';
import type {Sql} from '@agent-os/db';
import type {AgentAuthority} from './agent-principal.ts';
import type {VzSandboxAccess} from './vz-sandbox-service.ts';
import type {ComputerService} from './computer-service.ts';
import {provisionComputer} from './computer-provision.ts';
import {authorizeComputerOperation,revokeComputerActorApprovals} from './computer-approval.ts';
import {guestInputAction,rememberGuestScreen} from './computer-guest.ts';

const execute = promisify(execFile);
const uuid = z.string().uuid();
const gib = 1024 ** 3, memoryBytes = 2 * gib, cpuCount = 2, diskReserve = 8 * gib;
const imageKey = '09c45a89-992b-4a18-b495-5d176a9a6c43';
const unavailable = (message: string) => new AppError('runtime_unavailable', message, 503);
const conflict = () => new AppError('revision_conflict', '컴퓨터 제어권이 변경되었습니다. 현재 제어권으로 다시 요청하세요.', 409);
const cancelled = () => new AppError('operation_cancelled', 'Linux 컴퓨터 작업이 취소되었습니다. 실행 효과를 정리하기 위해 컨테이너를 중지했습니다.', 409);
const iso = (value: Date | string) => new Date(value).toISOString();
const delay = (ms: number) => {const deferred = Promise.withResolvers<void>();setTimeout(deferred.resolve,ms);return deferred.promise;};
// Stored specs keep their original goldenImage key (the single Linux image identity).
const StoredSpec = VzSandboxSpec.extend({goldenImage: z.string().uuid()});
const Row = z.object({id: uuid, spec: StoredSpec, container_id: z.string().regex(/^[a-f0-9]{64}$/).nullable(), volume_name: z.string(), image_id: z.string().regex(/^sha256:[a-f0-9]{64}$/), state: z.enum(['stopped','starting','running','stopping','error']), runtime_started_at: z.string().nullable(), error: z.string().nullable(), control_mode: z.enum(['agent','owner','transition']), control_epoch: z.number().int().nonnegative()});
const operatorImage = () => new AppError('invalid_input','Linux 컴퓨터의 기본 이미지는 AgentOS가 준비하지 않습니다. 호스트 운영자가 현재 아키텍처용 agent-os-linux-computer 이미지를 빌드해야 합니다.',422);
type Row = z.infer<typeof Row>;
const Labels = z.record(z.string(),z.string());
const Native = z.object({
  Id: z.string().regex(/^[a-f0-9]{64}$/), Config: z.object({Labels,Image: z.string()}),
  State: z.object({Running: z.boolean(),StartedAt: z.string(),Pid: z.number().int()}),
  Mounts: z.array(z.object({Type: z.string(),Name: z.string().optional(),Destination: z.string()})),
  HostConfig: z.object({
    Privileged: z.boolean(),PidMode: z.string(),IpcMode: z.string(),NetworkMode: z.string(),
    Memory: z.number().int().positive(),NanoCpus: z.number().int().nonnegative(),
    Devices: z.array(z.unknown()).nullish(),DeviceRequests: z.array(z.unknown()).nullish(),
    Binds: z.array(z.string()).nullish(),VolumesFrom: z.array(z.string()).nullish(),
    PortBindings: z.record(z.string(),z.unknown()).nullish(),CapAdd: z.array(z.string()).nullish(),
    CapDrop: z.array(z.string()).nullish(),SecurityOpt: z.array(z.string()).nullish(),
  }),
  NetworkSettings: z.object({Networks: z.record(z.string(),z.object({IPAddress: z.string().optional(),NetworkID: z.string().optional()})).optional()}).optional(),
});
type Native = z.infer<typeof Native>;
const Engine = z.object({ID: z.string().min(1),OSType: z.string(),Architecture: z.string(),MemTotal: z.number().int().positive(),NCPU: z.number().int().positive()});
const Image = z.object({Id: z.string(),Os: z.string(),Architecture: z.string(),Created: z.string(),Config: z.object({Labels})});
const Volume = z.object({Name: z.string(),Driver: z.string(),Labels,Options: z.record(z.string(),z.unknown()).nullish()});
const Network = z.object({Id: z.string().regex(/^[a-f0-9]{64}$/),Name: z.string(),Driver: z.string(),Scope: z.string(),Labels,Options: z.record(z.string(),z.string()),Containers: z.record(z.string(),z.unknown()).nullish()});
const Display = z.union([
  z.object({mimeType: z.literal('image/png'),data: z.string().max(24 * 1024 * 1024),width: z.literal(1280),height: z.literal(800),capturedAt: z.number()}),
  z.object({delivered: z.literal(true)}),
]);
type Operation = {id: string; leaseId?: string; mutation: boolean; lifecycle?: boolean; abort: AbortController; done: Promise<void>};
export interface LinuxComputerOptions {dockerContext?: string; image?: string; dockerBinary?: string}

/** Persistent Docker containers, NOT hardware VMs. Guest root is container root only.
 * No host paths, devices, namespace joins, sockets, clipboard or display are mounted.
 * Container IDs + installation/instance labels and a pinned engine identify every effect.
 */
export class LinuxComputerService implements ComputerService {
  validateActor?: (actor: AgentAuthority['actor']) => Promise<void>;
  private releaseLock?: () => Promise<void>;
  private installation = '';
  private engineId = '';
  private architecture = '';
  private queue: Promise<unknown> = Promise.resolve();
  private provisionQueue: Promise<unknown> = Promise.resolve();
  private closing = false;
  private paused = false;
  private initializationError?: string;
  private watch?: NodeJS.Timeout;
  private expiryFlight?: Promise<void>;
  private readonly operations = new Map<string,Operation>();
  private readonly dockerEnv: NodeJS.ProcessEnv;
  private capacitySample?: {at: number;freeMemoryBytes: number;freeDiskBytes: number};
  constructor(readonly rootDir: string, private readonly sql: Sql, readonly options: LinuxComputerOptions = {}) {
    this.dockerEnv = {PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', LC_ALL: 'C', DOCKER_HOST: options.dockerContext ? undefined : process.env.DOCKER_HOST, DOCKER_CONTEXT: options.dockerContext ? undefined : process.env.DOCKER_CONTEXT};
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {const next = this.queue.then(work, work); this.queue = next.catch(() => {}); return next;}
  private available(): void {if (!this.releaseLock || this.initializationError || this.engineUnavailable || this.closing || this.paused) throw unavailable(this.initializationError ?? this.engineUnavailable ?? 'Linux 컴퓨터 런타임이 중지되었거나 유지보수 중입니다.');}
  /** Linux host only: no reachable Docker Engine at start-up and no registered computer to recover. Control still starts; the
   * computer app shows this reason and the engine is probed again (at most every 15 s) when the owner or an agent uses it. */
  private engineUnavailable?: string;
  private engineProbedAt = 0;
  private async engineReachable(): Promise<boolean> {try {await this.engine(); return true;} catch {return false;}}
  private async retryEngine(): Promise<void> {
    if (!this.engineUnavailable || this.closing || Date.now() - this.engineProbedAt < 15000) return;
    this.engineProbedAt = Date.now();
    if (!await this.engineReachable()) return;
    this.engineUnavailable = undefined;
    await this.recover();
  }
  private args(args: string[]): string[] {return [...this.options.dockerContext ? ['--context', this.options.dockerContext] : [], ...args];}
  private async docker(args: string[], timeout = 15000): Promise<string> {
    return (await execute(this.options.dockerBinary ?? 'docker', this.args(args), {env: this.dockerEnv, timeout, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8'})).stdout;
  }
  private async json(args: string[]): Promise<unknown> {return JSON.parse(await this.docker(args));}
  private labels(id: string): Record<string,string> {return {'ai.agent-os.computer.installation': this.installation, 'ai.agent-os.computer.id': id, 'ai.agent-os.computer.kind': 'linux'};}
  private networkName(id: string): string {return `aos-computer-net-${this.installation}-${uuid.parse(id)}`;}
  private assertLabels(labels: Record<string,string> | undefined, id: string): void {if (!labels || Object.entries(this.labels(id)).some(([key,value]) => labels[key] !== value)) throw unavailable('Linux 컴퓨터 소유권 레이블이 일치하지 않습니다. 다른 리소스는 변경하지 않았습니다.');}
  private async engine(): Promise<z.infer<typeof Engine>> {
    const info = Engine.parse(await this.json(['info','--format','{{json .}}']));
    if (info.OSType !== 'linux' || !['aarch64','arm64','x86_64','amd64'].includes(info.Architecture) || typeof info.ID !== 'string') throw unavailable('Linux ARM64 또는 x64 Docker Engine이 필요합니다.');
    if (this.engineId && info.ID !== this.engineId) throw unavailable('선택된 Docker Engine이 변경되었습니다. 기존 컴퓨터는 다른 엔진에 연결하지 않습니다.');
    return info;
  }
  private async row(id: string): Promise<Row> {const [row] = await this.sql`SELECT * FROM linux_computers WHERE id=${uuid.parse(id)}`; if (!row) throw new AppError('not_found','Linux 컴퓨터를 찾을 수 없습니다.',404); return Row.parse(row);}
  private async inspect(row: Row): Promise<Native | null> {
    await this.engine();
    let values: Native[];
    try {values = z.array(Native).parse(await this.json(['container','inspect',row.container_id ?? `aos-computer-${row.id}`]));}
    catch (error) {
      if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' && /No such (?:container|object)/i.test(error.stderr)) return null;
      throw unavailable('Linux 컴퓨터 컨테이너 상태를 확인할 수 없습니다.');
    }
    const value = values[0];
    if (!value || row.container_id && value.Id !== row.container_id || !/^[a-f0-9]{64}$/.test(value.Id)) throw unavailable('Docker 컨테이너의 전체 ID가 변경되었습니다.');
    this.assertLabels(value.Config.Labels,row.id);
    const host = value.HostConfig;
    if (host.Privileged || host.PidMode === 'host' || host.IpcMode === 'host' || host.NetworkMode !== this.networkName(row.id) || host.Devices?.length || host.DeviceRequests?.length || host.Binds?.length || host.VolumesFrom?.length || host.PortBindings && Object.keys(host.PortBindings).length || host.CapAdd?.length || !host.CapDrop?.some(capability => capability.replace(/^CAP_/, '') === 'NET_RAW') || host.SecurityOpt?.some((value: string) => /unconfined|label=disable/.test(value))) throw unavailable('Linux 컴퓨터 격리 설정이 변경되었습니다.');
    const durable = value.Mounts.filter(mount => mount.Type !== 'tmpfs');
    if (durable.length !== 1 || durable[0]!.Type !== 'volume' || durable[0]!.Name !== row.volume_name || durable[0]!.Destination !== '/home/agent') throw unavailable('허용되지 않은 호스트 공유 또는 컴퓨터 볼륨이 감지되었습니다.');
    if (value.Config.Image !== row.image_id) throw unavailable('Linux 컴퓨터 이미지 ID가 변경되었습니다.');
    const network = await this.network(row,false,value.Id),connections = value.NetworkSettings?.Networks;
    const boundNetworkId = network && connections?.[network.Name]?.NetworkID;
    if (!network || !connections || Object.keys(connections).length !== 1 || (boundNetworkId !== network.Id && (value.State.Running || boundNetworkId !== ''))) throw unavailable('Linux 컴퓨터 전용 네트워크 연결이 변경되었습니다.');
    if (!row.container_id) await this.sql`UPDATE linux_computers SET container_id=${value.Id},updated_at=now() WHERE id=${row.id} AND container_id IS NULL`;
    return value;
  }
  private async volume(row: Row,allowMissing = false): Promise<boolean> {
    let volume: z.infer<typeof Volume> | undefined;
    try {[volume] = z.array(Volume).parse(await this.json(['volume','inspect',row.volume_name]));}
    catch (error) {
      if (allowMissing && error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' && /No such volume/i.test(error.stderr)) return false;
      throw error;
    }
    if (!volume || volume.Name !== row.volume_name || volume.Driver !== 'local' || volume.Options && Object.keys(volume.Options).length) throw unavailable('Linux 컴퓨터 볼륨이 로컬 전용 볼륨이 아닙니다.');
    this.assertLabels(volume.Labels,row.id); return true;
  }
  private async network(row: Row,allowMissing = false,containerId = row.container_id): Promise<z.infer<typeof Network> | null> {
    let network: z.infer<typeof Network> | undefined;
    try {[network] = z.array(Network).parse(await this.json(['network','inspect',this.networkName(row.id)]));}
    catch (error) {
      if (allowMissing && error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' && /(?:No such network|network .* not found)/i.test(error.stderr)) return null;
      throw error;
    }
    if (!network || network.Name !== this.networkName(row.id) || network.Driver !== 'bridge' || network.Scope !== 'local' || network.Options['com.docker.network.bridge.enable_icc'] !== 'false' || Object.keys(network.Containers ?? {}).some(id => id !== containerId)) throw unavailable('Linux 컴퓨터 전용 네트워크 소유권 또는 격리가 변경되었습니다.');
    this.assertLabels(network.Labels,row.id);return network;
  }
  private async image(): Promise<z.infer<typeof Image>> {
    const reference = this.options.image ?? z.object({image: z.string().regex(/^.+@sha256:[a-f0-9]{64}$/)}).parse(JSON.parse(await readFile(new URL('../../../infra/image-identities.json',import.meta.url),'utf8'))['linux-computer']).image;
    const info = await this.engine(), [image] = z.array(Image).parse(await this.json(['image','inspect',reference]));
    const architecture = ['aarch64','arm64'].includes(info.Architecture) ? 'arm64' : 'amd64';
    if (!image || image.Os !== 'linux' || image.Architecture !== architecture || image.Config?.Labels?.['ai.agent-os.image-role'] !== 'linux-computer' || !/^sha256:[a-f0-9]{64}$/.test(image.Id)) throw unavailable('현재 Docker Engine 아키텍처용 Linux 컴퓨터 이미지를 빌드하세요. ARM64 이미지는 x64에서 사용할 수 없습니다.');
    return image;
  }
  async initialize(): Promise<void> {
    if (this.releaseLock) return;
    if (!isAbsolute(this.rootDir)) throw unavailable('Linux 컴퓨터 저장소는 절대 경로여야 합니다.');
    await mkdir(this.rootDir,{recursive: true,mode: 0o700});
    const directory = await lstat(this.rootDir);
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || directory.mode & 0o077 || await realpath(this.rootDir) !== this.rootDir) throw unavailable('Linux 컴퓨터 저장소는 현재 사용자의 비공개 실제 경로여야 합니다.');
    this.releaseLock = await lockfile.lock(this.rootDir,{realpath: true,stale: 30000,update: 10000,retries: 0,onCompromised: () => {
      this.initializationError = 'Linux 컴퓨터 저장소 잠금이 손실되었습니다.';
      for (const operation of this.operations.values()) operation.abort.abort();
      // Completed root commands may have left daemons. Fence and drain every
      // positively owned container, not just currently attached exec processes.
      void this.serial(async () => {
        const failures: unknown[] = [];
        for (const row of await this.sql`SELECT id FROM linux_computers`) try {await this.stop(row.id);} catch (error) {failures.push(error);}
        if (failures.length) throw new AggregateError(failures,'Linux 저장소 잠금 손실 후 종료 확인에 실패했습니다.');
      }).catch(() => {this.initializationError = 'Linux 저장소 잠금이 손실되었으며 일부 컴퓨터 종료가 확인되지 않았습니다.';});
    }});
    // macOS keeps failing start-up without an engine (Docker Desktop is part of that installation). A Linux host may run AgentOS
    // without Docker; with nothing registered there is nothing to drain, so the backend is only marked unavailable.
    if (process.platform === 'linux' && !await this.engineReachable() && !(await this.sql`SELECT id FROM linux_computers LIMIT 1`).length) {
      this.engineUnavailable = 'Docker Engine에 연결할 수 없어 이 기기에서 Linux 컴퓨터를 사용할 수 없습니다. Docker(moby-engine)를 설치·실행하고 현재 사용자가 docker 그룹에 속해 있는지 확인하세요.';
      this.engineProbedAt = Date.now();
      return;
    }
    await this.recover();
  }
  /** Engine identity, architecture and draining of exact durable identities (initialize, or the first use after the engine appears). */
  private async recover(): Promise<void> {
    try {
      const path = join(this.rootDir,'engine.json');
      let saved: {installation: string; engineId: string};
      try {
        const file = await lstat(path);
        if (!file.isFile() || file.isSymbolicLink() || file.uid !== process.getuid?.() || file.mode & 0o077) throw unavailable('안전하지 않은 Linux Engine 식별 파일입니다.');
        saved = z.object({installation: uuid,engineId: z.string().min(1)}).parse(JSON.parse(await readFile(path,'utf8')));
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        saved = {installation: randomUUID(),engineId: String((await this.engine()).ID)};
        await writeFile(path,JSON.stringify(saved),{mode: 0o600,flag: 'wx'});
      }
      this.installation = saved.installation; this.engineId = saved.engineId;
      const info = await this.engine(); this.architecture = ['aarch64','arm64'].includes(info.Architecture) ? 'arm64' : 'amd64';
      // Never adopt a running container after Control restarts: drain only exact durable identities.
      for (const record of await this.sql`SELECT * FROM linux_computers`) {
        const row = Row.parse(record), native = await this.inspect(row);
        if (native?.State.Running) await this.stop(row.id);
        else await this.markStopped(row.id,native || !row.container_id ? null : '기록된 컨테이너가 없습니다. 컴퓨터를 삭제하고 다시 만드세요.');
      }
      this.watch = setInterval(() => {if (!this.expiryFlight) this.expiryFlight = this.expire().catch(() => {for (const operation of this.operations.values()) operation.abort.abort();}).finally(() => {this.expiryFlight = undefined;});},1000);
      this.watch.unref();
    } catch (error) {this.initializationError = error instanceof AppError ? error.message : 'Linux 컴퓨터 복구에 실패했습니다.'; throw error;}
  }
  private async status(row: Row): Promise<VzSandboxStatus> {
    const native = await this.inspect(row);
    const running = native?.State.Running === true;
    const network = native?.NetworkSettings?.Networks?.[this.networkName(row.id)];
    return {id: row.id,name: row.spec.name,baseImage: row.spec.goldenImage,platform: 'linux',runtimeKind: 'container',state: running ? row.state === 'starting' ? 'starting' : row.state === 'error' ? 'error' : 'running' : row.state === 'error' ? 'error' : 'stopped',cpuCount: native ? native.HostConfig.NanoCpus / 1e9 : cpuCount,memoryBytes: native?.HostConfig.Memory ?? memoryBytes,diskSizeBytes: 0,ipAddress: running && network?.IPAddress ? network.IPAddress : null,sshPort: null,startedAt: running && native?.State.StartedAt && !native.State.StartedAt.startsWith('0001-') ? native.State.StartedAt : null,error: row.error};
  }
  private async capacity(requestedMemoryBytes = memoryBytes): Promise<VzSandboxList['capacity']> {
    const all = (await this.sql`SELECT * FROM linux_computers`).map(row => Row.parse(row));
    let activeSlots = 0;
    for (const row of all) if ((await this.inspect(row))?.State.Running) activeSlots++;
    const info = await this.engine();
    if (!this.capacitySample || Date.now() - this.capacitySample.at > 10000) {
      const image = await this.image();
      // Measure inside the selected engine, not the macOS filesystem hosting Docker's VM.
      const probe = 'const fs=require("node:fs");const m=/^MemAvailable:\\s+(\\d+) kB/m.exec(fs.readFileSync("/proc/meminfo","utf8"));if(!m)process.exit(1);const d=fs.statfsSync("/");console.log(JSON.stringify({freeMemoryBytes:Number(m[1])*1024,freeDiskBytes:d.bavail*d.bsize}))';
      const raw = JSON.parse(await this.docker(['run','--rm','--user=1000:1000','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=32','--memory=134217728','--label',`ai.agent-os.computer.installation=${this.installation}`,'--label','ai.agent-os.computer.kind=capacity-probe','--entrypoint=/usr/local/bin/node',image.Id,'-e',probe]));
      const measured = z.object({freeMemoryBytes: z.number().int().nonnegative(),freeDiskBytes: z.number().int().nonnegative()}).parse(raw);
      this.capacitySample = {at: Date.now(),...measured};
    }
    const {freeMemoryBytes,freeDiskBytes} = this.capacitySample;
    const admitted = activeSlots < 2 && freeMemoryBytes >= requestedMemoryBytes + gib && freeDiskBytes >= diskReserve && Number(info.NCPU) >= cpuCount;
    return {hostSupported: true,runtimeAvailable: true,pressureLevel: null,freeMemoryBytes,freeDiskBytes,requestedMemoryBytes,requiredMemoryBytes: requestedMemoryBytes + gib,activeSlots,maxSlots: 2,admitted,...admitted ? {} : {reason: 'Linux 컴퓨터를 위한 CPU·메모리·저장소 여유가 부족합니다.'}};
  }
  async list(authority?: Pick<AgentAuthority,'actor'>): Promise<VzSandboxList> {
    if (this.engineUnavailable) await this.serial(() => this.retryEngine()).catch(() => {});
    let capacity: VzSandboxList['capacity'];
    try {this.available(); await this.image(); capacity = await this.capacity();}
    catch (error) {capacity = {hostSupported: true,runtimeAvailable: false,pressureLevel: null,freeMemoryBytes: 0,freeDiskBytes: 0,requestedMemoryBytes: memoryBytes,requiredMemoryBytes: memoryBytes + gib,activeSlots: 0,maxSlots: 2,admitted: false,reason: error instanceof AppError ? error.message : 'Linux Docker Engine 또는 컴퓨터 이미지를 사용할 수 없습니다.'};}
    const all = (await this.sql`SELECT * FROM linux_computers ORDER BY created_at,id`).map(row => Row.parse(row));
    const approved = authority ? await this.sql`SELECT DISTINCT sandbox_id FROM linux_computer_assignments WHERE actor=${this.sql.json(authority.actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())` : null;
    const visible = approved ? all.filter(row => approved.some(lease => lease.sandbox_id === row.id)) : all;
    const items = await Promise.all(visible.map(row => this.status(row)));
    let image: VzBaseImage | null = null;
    if (capacity.runtimeAvailable) {const native = await this.image(); image = {id: imageKey,name: `Linux 컴퓨터 (Docker ${this.architecture})`,platform: 'linux',cpuCount,memoryBytes,diskSizeBytes: 0,createdAt: iso(native.Created)};}
    const base: VzBaseStatus = {state: image ? 'ready' : 'absent',image,setup: null,setupSupported: false,blocker: capacity.admitted ? null : capacity.reason ?? 'Linux 컴퓨터를 시작할 수 없습니다.'};
    return {platform: 'linux',runtimeKind: 'container',capacity,items,base};
  }
  async get(id: string, authority?: Pick<AgentAuthority,'actor'>): Promise<VzSandboxStatus> {
    if (authority && !(await this.sql`SELECT id FROM linux_computer_assignments WHERE sandbox_id=${uuid.parse(id)} AND actor=${this.sql.json(authority.actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`).length) throw new AppError('forbidden','소유자가 승인한 컴퓨터 할당이 필요합니다.',403);
    return this.status(await this.row(id));
  }
  async baseSetupAction(_request: VzBaseSetupRequest): Promise<VzBaseStatus> {throw operatorImage();}
  async beginBaseSetup(_requestedBy: VzBaseSetup['requestedBy'],_assertCurrent?: () => Promise<void>): Promise<VzBaseSetup> {throw operatorImage();}
  async baseScreen(_setupId: string): Promise<VzBaseScreen> {throw operatorImage();}
  async create(input: VzSandboxSpec,assertCurrent?: () => Promise<void>): Promise<VzSandboxStatus> {
    return this.serial(async () => {
      await this.retryEngine().catch(() => {});
      this.available(); const spec = {...VzSandboxSpec.parse(input),goldenImage: imageKey};
      if ((await this.sql`SELECT id FROM linux_computers WHERE id=${spec.id}`).length) throw new AppError('idempotency_conflict','컴퓨터 ID가 이미 있습니다.',409);
      const image = await this.image(), volume = `aos-computer-${this.installation}-${spec.id}`;
      const labelArgs = Object.entries(this.labels(spec.id)).flatMap(([key,value]) => ['--label',`${key}=${value}`]);
      // The DB identity is durable before creating resources; interrupted creation is owner-recoverable.
      await assertCurrent?.();
      await this.sql`INSERT INTO linux_computers(id,spec,volume_name,image_id,state,error) VALUES(${spec.id},${this.sql.json(spec)},${volume},${image.Id},'error','컴퓨터 생성이 완료되지 않았습니다.')`;
      await assertCurrent?.();
      await this.docker(['volume','create',...labelArgs,volume]);
      await assertCurrent?.();
      await this.docker(['network','create','--driver=bridge','--opt','com.docker.network.bridge.enable_icc=false',...labelArgs,this.networkName(spec.id)]);
      const row = await this.row(spec.id); await this.volume(row);
      const seccomp = fileURLToPath(new URL('../../../infra/desktop/chromium-seccomp.json',import.meta.url));
      await assertCurrent?.();
      const containerId = (await this.docker(['create','--name',`aos-computer-${spec.id}`, ...labelArgs,'--init','--restart=no',`--network=${this.networkName(spec.id)}`,'--ipc=private','--cap-drop=NET_RAW','--cpus',String(cpuCount),'--memory',String(memoryBytes),'--memory-swap',String(memoryBytes),'--pids-limit','768','--shm-size','256m','--security-opt',`seccomp=${seccomp}`,'--mount',`type=volume,source=${volume},target=/home/agent`,'--tmpfs','/tmp:rw,nosuid,nodev,size=536870912,mode=1777','--tmpfs','/run:rw,nosuid,nodev,size=67108864,mode=755',image.Id])).trim();
      if (!/^[a-f0-9]{64}$/.test(containerId)) throw unavailable('Docker가 유효한 전체 컨테이너 ID를 반환하지 않았습니다.');
      await this.sql`UPDATE linux_computers SET container_id=${containerId},state='stopped',error=NULL,updated_at=now() WHERE id=${spec.id}`;
      return this.status(await this.row(spec.id));
    });
  }
  private async markStopped(id: string,error: string | null): Promise<void> {
    await this.sql`UPDATE linux_computers SET state=${error ? 'error' : 'stopped'},runtime_started_at=NULL,error=${error},updated_at=now() WHERE id=${id}`;
    await this.sql`UPDATE linux_computer_assignments SET drained_at=now() WHERE sandbox_id=${id} AND used_at IS NOT NULL AND drained_at IS NULL`;
  }
  private async start(id: string,assertCurrent?: () => Promise<void>,signal?: AbortSignal): Promise<void> {
    const row = await this.row(id), native = await this.inspect(row);
    if (!native) throw unavailable('컴퓨터 컨테이너가 없습니다.');
    if (native.State.Running) throw new AppError('conflict','컴퓨터가 이미 실행 중입니다.',409);
    this.capacitySample = undefined;
    const capacity = await this.capacity(native.HostConfig.Memory); if (!capacity.admitted) throw new AppError('capacity_exceeded',capacity.reason!,503);
    await this.volume(row);
    await this.sql`UPDATE linux_computers SET state='starting',error=NULL,updated_at=now() WHERE id=${id}`;
    try {
      await assertCurrent?.();signal?.throwIfAborted();
      await this.docker(['start',native.Id]);
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        await assertCurrent?.();signal?.throwIfAborted();
        const current = await this.inspect(await this.row(id));
        if (!current?.State.Running) throw unavailable('Linux 데스크톱이 준비 전에 종료되었습니다.');
        try {await this.display(row,{kind: 'screenshot'},signal);await assertCurrent?.();signal?.throwIfAborted();await this.sql`UPDATE linux_computers SET state='running',runtime_started_at=${current.State.StartedAt},updated_at=now() WHERE id=${id}`;return;}
        catch {await delay(250);}
      }
      throw unavailable('실제 Linux X11 데스크톱 준비 시간이 초과되었습니다.');
    } catch (error) {await this.stop(id); throw error;}
  }
  private async stop(id: string): Promise<void> {
    for (const operation of this.operations.values()) if (operation.id === id && !operation.lifecycle) operation.abort.abort();
    const row = await this.row(id), native = await this.inspect(row);
    if (native?.State.Running) {
      await this.sql`UPDATE linux_computers SET state='stopping',updated_at=now() WHERE id=${id}`;
      // Exact immutable ID + labels, never PID/name signalling and never docker prune.
      await this.docker(['stop','--time','15',native.Id],25000);
      if ((await this.inspect(row))?.State.Running) throw unavailable('컴퓨터 종료가 확인되지 않았습니다.');
    }
    await this.markStopped(id,null);
  }
  async action(id: string, action: 'start'|'stop'|'restart', access?: VzSandboxAccess, expectedEpoch?: number,signal?: AbortSignal): Promise<VzSandboxStatus> {
    if (!access || access.kind !== 'owner') throw new AppError('forbidden','소유자의 현재 제어권이 필요합니다.',403);
    return this.lifecycle(id,action,undefined,{...access,expectedEpoch},signal);
  }
  private async lifecycle(id: string,action: 'start'|'stop'|'restart',leaseId: string | undefined,access: VzSandboxAccess,signal?: AbortSignal): Promise<VzSandboxStatus> {
    const bound = await this.bind(id,access),abort = new AbortController(),done = Promise.withResolvers<void>(),key = randomUUID();
    await this.authorize(id,leaseId,'lifecycle',bound);
    const approval = bound.kind === 'agent' ? await authorizeComputerOperation(this.sql,{actor:bound.actor,binding:bound.approvalBinding ?? '',action,input:{id,leaseId,controllerEpoch:bound.expectedEpoch}},signal) : undefined;
    const assertCurrent = async () => {await this.authorize(id,leaseId,'lifecycle',bound);await approval?.assertCurrent();abort.signal.throwIfAborted();};
    const onAbort = () => abort.abort();signal?.addEventListener('abort',onAbort,{once: true});if (signal?.aborted) abort.abort();
    this.operations.set(key,{id,leaseId: bound.kind === 'agent' ? leaseId : undefined,mutation: true,lifecycle: true,abort,done: done.promise});
    let dispatched = false;
    try {
      await this.serial(async () => {
        await assertCurrent();
        await this.used(id,leaseId,bound);dispatched = true;
        if (action !== 'start') await this.stop(id);
        if (action !== 'stop') await this.start(id,assertCurrent,abort.signal);
        try {await assertCurrent();}
        catch (error) {await this.stop(id);throw error;}
        if (action !== 'stop') await this.used(id,leaseId,bound);
      });
      return this.status(await this.row(id));
    } catch (error) {abort.abort();throw error;}
    finally {
      signal?.removeEventListener('abort',onAbort);
      try {if (dispatched && abort.signal.aborted) await this.serial(() => this.stop(id));}
      finally {this.operations.delete(key);done.resolve();}
    }
  }
  async delete(id: string): Promise<void> {
    await this.serial(async () => {
      this.available(); await this.stop(id); const row = await this.row(id), native = await this.inspect(row);
      if (native) {await this.docker(['rm',native.Id]);}
      if (await this.volume(row,true)) await this.docker(['volume','rm',row.volume_name]);
      const network = await this.network(row,true);
      if (network) await this.docker(['network','rm',network.Id]);
      await this.sql`DELETE FROM linux_computers WHERE id=${id}`;
      await this.sql`UPDATE computer_provisions SET ready=true WHERE sandbox_id=${id} AND runtime='container'`;
    });
  }
  private async bind(id: string,access: VzSandboxAccess): Promise<VzSandboxAccess> {return access.kind === 'agent' ? {...access,expectedEpoch: (await this.row(id)).control_epoch} : access;}
  private async source(access: VzSandboxAccess): Promise<void> {
    await access.assertCurrent();
    if (access.kind !== 'agent') return;
    if (access.expiresAt !== undefined && !(Date.parse(access.expiresAt) > Date.now())) throw new AppError('forbidden','에이전트 원본 권한이 만료되었습니다.',403);
    if (access.actor.kind === 'main') {
      if (!access.actor.id.startsWith('external:') || !uuid.safeParse(access.actor.id.slice(9)).success || !this.validateActor) throw new AppError('forbidden','등록된 vm:use 연결이 필요합니다.',403);
      await this.validateActor(access.actor);
    } else if (!uuid.safeParse(access.actor.id).success || !(await this.sql`SELECT a.id FROM agents a JOIN agent_access g ON g.agent_id=a.id AND g.principal_id=${'agent:' + access.actor.id} AND g.revoked_at IS NULL WHERE a.id=${access.actor.id} AND a.lifecycle='active' AND 'vm:use'=ANY(g.permissions)`).length) {
      throw new AppError('forbidden','에이전트의 vm:use 권한이 철회되었습니다.',403);
    }
  }
  private async authorize(id: string,leaseId: string | undefined,permission: 'exec'|'input'|'screenshot'|'lifecycle',access: VzSandboxAccess): Promise<void> {
    this.available(); await this.source(access);
    const row = await this.row(id);
    if (permission !== 'screenshot' && (row.control_mode !== access.kind || row.control_epoch !== access.expectedEpoch)) throw conflict();
    if (access.kind === 'owner') return;
    if (!leaseId) throw new AppError('forbidden','유효한 에이전트와 컴퓨터 할당이 필요합니다.',403);
    if (!(await this.sql`SELECT id FROM linux_computer_assignments WHERE id=${uuid.parse(leaseId)} AND sandbox_id=${id} AND actor=${this.sql.json(access.actor)} AND permissions ? ${permission === 'lifecycle' ? 'exec' : permission} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`).length) throw new AppError('forbidden','컴퓨터 할당이 만료 또는 철회되었거나 필요한 실행 권한이 없습니다.',403);
  }
  private async used(id: string,leaseId: string | undefined,access: VzSandboxAccess): Promise<void> {
    if (access.kind !== 'agent') return;
    const updated = await this.sql`UPDATE linux_computer_assignments SET used_at=now(),drained_at=NULL WHERE id=${leaseId!} AND sandbox_id=${id} AND actor=${this.sql.json(access.actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) RETURNING id`;
    if (!updated.length) throw new AppError('forbidden','실행 전에 컴퓨터 할당이 철회되었습니다.',403);
  }
  async approveLease(id: string,input: VzLeaseApproval,assertCurrent?: () => Promise<void>): Promise<VzLease> {
    return this.serial(async () => {
      this.available(); await this.row(id); const parsed = VzLeaseApproval.parse(input);
      if (parsed.actor.kind === 'subagent') {
        if (!uuid.safeParse(parsed.actor.id).success || !(await this.sql`SELECT id FROM agents WHERE id=${parsed.actor.id} AND lifecycle='active'`).length) throw new AppError('not_found','등록된 활성 하위 에이전트가 아닙니다.',404);
      } else {
        if (!parsed.actor.id.startsWith('external:') || !uuid.safeParse(parsed.actor.id.slice(9)).success || !this.validateActor) throw new AppError('forbidden','등록된 주 에이전트 연결 확인이 필요합니다.',403);
        await this.validateActor(parsed.actor);
      }
      const leaseId = randomUUID(),expiresAt = parsed.ttlSeconds === null ? null : new Date(Date.now() + parsed.ttlSeconds * 1000).toISOString();
      await assertCurrent?.();
      await this.sql`INSERT INTO linux_computer_assignments(id,sandbox_id,actor,permissions,expires_at) VALUES(${leaseId},${id},${this.sql.json(parsed.actor)},${this.sql.json(parsed.permissions)},${expiresAt})`;
      return {id: leaseId,sandboxId: id,actor: parsed.actor,permissions: parsed.permissions,expiresAt,revokedAt: null};
    });
  }
  async leases(id: string): Promise<VzLease[]> {await this.row(id); return (await this.sql`SELECT * FROM linux_computer_assignments WHERE sandbox_id=${id} ORDER BY created_at DESC`).map(row => ({id: row.id,sandboxId: id,actor: row.actor,permissions: row.permissions,expiresAt: row.expires_at === null ? null : iso(row.expires_at),revokedAt: row.revoked_at ? iso(row.revoked_at) : null}));}
  private async drainAssignments(rows: Array<Record<string,unknown>>): Promise<void> {
    const ids = new Set(rows.map(row => String(row.id))), pending: Promise<void>[] = [];
    for (const operation of this.operations.values()) if (operation.leaseId && ids.has(operation.leaseId)) {operation.abort.abort(); pending.push(operation.done);}
    const failures: unknown[] = [];
    await this.serial(async () => {for (const id of new Set<string>(rows.filter(row => row.used_at && !row.drained_at).map(row => String(row.sandbox_id)))) try {if (!this.releaseLock) throw unavailable('할당은 철회되었으나 활성 컴퓨터 제어기의 종료 확인이 필요합니다.'); await this.stop(id);} catch (error) {failures.push(error);}});
    await Promise.all(pending);
    if (failures.length) throw new AggregateError(failures,'Linux 컴퓨터 할당은 철회되었으나 종료가 확인되지 않았습니다.');
  }
  async revokeLease(id: string,leaseId: string): Promise<void> {
    await this.row(id);
    const rows = await this.sql`UPDATE linux_computer_assignments SET revoked_at=COALESCE(revoked_at,now()) WHERE id=${uuid.parse(leaseId)} AND sandbox_id=${id} RETURNING *`;
    if (!rows.length) throw new AppError('not_found','컴퓨터 할당이 없습니다.',404);
    await this.drainAssignments(rows);
  }
  async revokeActor(actor: AgentAuthority['actor']): Promise<void> {
    const parsed = VzLeaseApproval.shape.actor.parse(actor);
    await revokeComputerActorApprovals(this.sql,parsed);
    await this.drainAssignments(await this.sql`UPDATE linux_computer_assignments SET revoked_at=COALESCE(revoked_at,now()) WHERE actor=${this.sql.json(parsed)} RETURNING *`);
  }
  private async expire(): Promise<void> {
    const rows = await this.sql`UPDATE linux_computer_assignments SET revoked_at=COALESCE(revoked_at,now()) WHERE (expires_at IS NOT NULL AND expires_at<=now()) OR revoked_at IS NOT NULL AND used_at IS NOT NULL AND drained_at IS NULL RETURNING *`;
    if (rows.length) await this.drainAssignments(rows);
  }
  private async pipe(row: Row,args: string[],input: string,timeoutMs: number,signal?: AbortSignal): Promise<VzExecResult> {
    const native = await this.inspect(row);
    if (!native?.State.Running || row.runtime_started_at && row.runtime_started_at !== native.State.StartedAt) throw unavailable('실제 Linux 컴퓨터 실행 식별자가 변경되었습니다.');
    const operationId = randomUUID(), child = spawn(this.options.dockerBinary ?? 'docker',this.args(['exec','-i',...args,native.Id,...args.includes('--user=1000:1000') ? ['/usr/bin/python3','/opt/agent-os/computer-io.py'] : ['/bin/sh','-s']]),{env: this.dockerEnv,stdio: ['pipe','pipe','pipe']});
    const result = Promise.withResolvers<VzExecResult>(); void result.promise.catch(() => {});
    const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8');
    let stdout = '',stderr = '',bytes = 0;
    const abort = () => {child.kill('SIGKILL');};
    const timer = setTimeout(abort,timeoutMs);
    signal?.addEventListener('abort',abort,{once: true});
    child.on('error',() => result.reject(unavailable('Docker guest exec를 시작할 수 없습니다.')));
    child.on('close',(code,exitSignal) => result.resolve({operationId,stdout: stdout + stdoutDecoder.end(),stderr: stderr + stderrDecoder.end(),exitCode: code,signal: exitSignal}));
    const collect = (chunk: Buffer,stream: 'stdout'|'stderr') => {bytes += chunk.length; if (bytes > (args.includes('--user=1000:1000') ? 24 : 1) * 1024 * 1024) {abort(); return;} if (stream === 'stdout') stdout += stdoutDecoder.write(chunk); else stderr += stderrDecoder.write(chunk);};
    child.stdout.on('data',(chunk: Buffer) => collect(chunk,'stdout')); child.stderr.on('data',(chunk: Buffer) => collect(chunk,'stderr')); child.stdin.on('error',() => {});
    try {signal?.throwIfAborted(); child.stdin.end(input); const value = await result.promise; if (signal?.aborted || value.signal || bytes > (args.includes('--user=1000:1000') ? 24 : 1) * 1024 * 1024) throw cancelled(); return value;}
    finally {clearTimeout(timer);signal?.removeEventListener('abort',abort); if (child.exitCode === null && child.signalCode === null) {child.kill('SIGKILL');await result.promise.catch(() => {});}}
  }
  private async display(row: Row,input: Record<string,unknown>,signal?: AbortSignal): Promise<z.infer<typeof Display>> {
    const value = await this.pipe(row,['--user=1000:1000','--env=HOME=/home/agent','--env=DISPLAY=:99','--env=XAUTHORITY=/run/agent-os/xauth/Xauthority'],JSON.stringify(input),15000,signal);
    if (value.exitCode !== 0) throw unavailable('실제 Linux X11 작업에 실패했습니다.');
    const result = Display.parse(JSON.parse(value.stdout));
    if (input.kind === 'screenshot') {
      if (!('data' in result) || !Buffer.from(result.data,'base64').subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw unavailable('Linux X11 PNG 응답이 올바르지 않습니다.');
    } else if (!('delivered' in result)) throw unavailable('Linux X11 입력 전달이 확인되지 않았습니다.');
    return result;
  }
  private async operation<T>(id: string,leaseId: string | undefined,permission: 'exec'|'input'|'screenshot',access: VzSandboxAccess,work: (row: Row,signal: AbortSignal) => Promise<T>,signal?: AbortSignal): Promise<T> {
    const bound = await this.bind(id,access), mutation = permission !== 'screenshot',abort = new AbortController(),done = Promise.withResolvers<void>(),key = randomUUID();
    const onAbort = () => abort.abort(); signal?.addEventListener('abort',onAbort,{once: true}); if (signal?.aborted) abort.abort();
    this.operations.set(key,{id,leaseId: bound.kind === 'agent' ? leaseId : undefined,mutation,abort,done: done.promise});
    let checking = false,dispatched = false;
    const watch = setInterval(() => {if (!checking) {checking = true; void this.authorize(id,leaseId,permission,bound).catch(onAbort).finally(() => {checking = false;});}},300);
    try {
      const row = await this.serial(async () => {await this.authorize(id,leaseId,permission,bound);abort.signal.throwIfAborted();if (mutation) await this.used(id,leaseId,bound);const row = await this.row(id);if (row.state !== 'running') throw unavailable('Linux 컴퓨터가 실행 중이어야 합니다.');dispatched = true;return row;});
      const result = await work(row,abort.signal);
      await this.authorize(id,leaseId,permission,bound); abort.signal.throwIfAborted(); return result;
    } catch (error) {abort.abort(); throw error;}
    finally {clearInterval(watch);signal?.removeEventListener('abort',onAbort);try {if (mutation && dispatched && abort.signal.aborted) await this.serial(() => this.stop(id));} finally {this.operations.delete(key);done.resolve();}}
  }
  async exec(id: string,input: VzExecRequest,access: VzSandboxAccess,signal?: AbortSignal): Promise<VzExecResult> {const request = VzExecRequest.parse(input); return this.operation(id,request.leaseId,'exec',{...access,expectedEpoch: request.expectedEpoch ?? access.expectedEpoch},(row,inner) => this.pipe(row,['--user=0:0','--env=HOME=/root'],request.command,request.timeoutMs,inner),signal);}
  async screenshot(id: string,leaseId: string | undefined,access: VzSandboxAccess,signal?: AbortSignal): Promise<{mimeType: 'image/png';data: string}> {return this.operation(id,leaseId,'screenshot',access,async (row,inner) => {const value = await this.display(row,{kind: 'screenshot'},inner);if (!('data' in value)) throw unavailable('PNG 화면 응답이 없습니다.');return {mimeType: 'image/png',data: value.data};},signal);}
  async input(id: string,input: VzInputRequest,access: VzSandboxAccess,signal?: AbortSignal): Promise<{delivered: true}> {const request = VzInputRequest.parse(input);return this.operation(id,request.leaseId,'input',{...access,expectedEpoch: request.expectedEpoch ?? access.expectedEpoch},async (row,inner) => {await this.display(row,request.input,inner);return {delivered: true};},signal);}
  async monitor(id: string,access: VzSandboxAccess,signal?: AbortSignal): Promise<VzMonitor> {
    if (access.kind !== 'owner') throw new AppError('forbidden','컴퓨터 모니터는 소유자 전용입니다.',403);
    await access.assertCurrent();const row = await this.row(id), sandbox = await this.status(row);let image: VzMonitor['image'] = null;
    if (sandbox.state === 'running') {const png = await this.screenshot(id,undefined,access,signal);image = {...png,width: 1280,height: 800,capturedAt: new Date().toISOString()};}
    await access.assertCurrent();const current = await this.row(id);
    return {sandbox,platform: 'linux',runtimeKind: 'container',logicalWidth: 1280,logicalHeight: 800,control: {mode: current.control_mode,epoch: current.control_epoch},image};
  }
  async control(id: string,action: 'takeover'|'release',expectedEpoch: number,access: VzSandboxAccess,signal?: AbortSignal): Promise<VzMonitor> {
    if (access.kind !== 'owner') throw new AppError('forbidden','컴퓨터 제어권 변경은 소유자 전용입니다.',403);
    this.available();await access.assertCurrent();signal?.throwIfAborted();
    const pending: Promise<void>[] = [];
    await this.serial(async () => {
      const row = await this.row(id);
      if (row.control_epoch !== expectedEpoch) throw conflict();
      const updated = await this.sql`UPDATE linux_computers SET control_mode='transition',control_epoch=control_epoch+1,updated_at=now() WHERE id=${id} AND control_epoch=${expectedEpoch} RETURNING id`;
      if (!updated.length) throw conflict();
      for (const operation of this.operations.values()) if (operation.id === id && operation.mutation) {operation.abort.abort();pending.push(operation.done);}
    });
    await Promise.all(pending);
    await this.serial(async () => {
      await access.assertCurrent();signal?.throwIfAborted();const row = await this.row(id);
      if (row.control_mode !== 'transition' || row.control_epoch !== expectedEpoch + 1) throw conflict();
      // Handoff changes tool authority, not the shared guest's installed apps or
      // already-completed background work. Aborted in-flight mutations drain in
      // operation(); explicit assignment/source revocation still stops the guest.
      await this.sql`UPDATE linux_computers SET control_mode=${action === 'takeover' ? 'owner' : 'agent'},updated_at=now() WHERE id=${id} AND control_epoch=${expectedEpoch + 1}`;
    });
    return this.monitor(id,access,signal);
  }
  async approvedLeases(access: VzSandboxAccess): Promise<{items: Array<{sandbox: VzSandboxStatus;leases: VzLease[]}>}> {
    this.available(); await this.source(access); if (access.kind !== 'agent') throw new AppError('forbidden','유효한 에이전트 권한이 필요합니다.',403);
    const actor = VzLeaseApproval.shape.actor.parse(access.actor),ids = await this.sql`SELECT DISTINCT sandbox_id FROM linux_computer_assignments WHERE actor=${this.sql.json(actor)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`;
    const items = await Promise.all(ids.map(async row => ({sandbox: await this.get(row.sandbox_id,{actor}),leases: (await this.leases(row.sandbox_id)).filter(lease => lease.actor.kind === actor.kind && lease.actor.id === actor.id && !lease.revokedAt && (lease.expiresAt === null || Date.parse(lease.expiresAt) > Date.now()))})));
    await access.assertCurrent(); return {items};
  }
  /** Who controls the computer's display now (agent, owner or transition). */
  async controlMode(id: string): Promise<VzMonitor['control']['mode']> {const [row] = await this.sql`SELECT control_mode FROM linux_computers WHERE id=${id}`;return row ? Row.shape.control_mode.parse(row.control_mode) : 'agent';}
  async agentAction(input: VzAgentAction,access: VzSandboxAccess,signal?: AbortSignal): Promise<unknown> {
    if (access.kind !== 'agent') throw new AppError('forbidden','실제 에이전트 권한이 필요합니다.',403);
    this.available();await this.source(access);signal?.throwIfAborted();const request = VzAgentAction.parse(input);
    switch (request.action) {
      case 'provision': {
        const next = this.provisionQueue.then(() => provisionComputer(this,this.sql,'container',request,access,() => this.source(access),signal));
        this.provisionQueue = next.catch(() => {});
        return next;
      }
      case 'list': {const listing = await this.list({actor: access.actor}),approved = await this.approvedLeases(access);return {...listing,leases: approved.items.flatMap(item => item.leases)};}
      case 'status': {const status = await this.get(request.id,{actor: access.actor});await access.assertCurrent();return status;}
      case 'start': case 'stop': case 'restart': return this.lifecycle(request.id,request.action,request.leaseId,access,signal);
      case 'exec': return this.exec(request.id,{leaseId: request.leaseId,command: request.command,timeoutMs: request.timeoutMs},access,signal);
      case 'screenshot': {const shot = await this.screenshot(request.id,request.leaseId,access,signal);rememberGuestScreen(request.id,request.leaseId,shot.data);return shot;}
      // One input or a batch, followed by the settled screen (computer-guest.ts); each step is a normal input with its own checks.
      case 'input': return guestInputAction(this,request,access,signal);
    }
  }
  async pause(): Promise<void> {this.paused = true;for (const operation of this.operations.values()) operation.abort.abort();const pending = [...this.operations.values()].map(operation => operation.done);if (this.releaseLock) await this.serial(async () => {for (const row of await this.sql`SELECT id FROM linux_computers`) await this.stop(row.id);});await Promise.all(pending);}
  async resume(): Promise<void> {if (this.closing || this.initializationError) throw unavailable('Linux 컴퓨터 복구가 완료되지 않았습니다.');this.paused = false;}
  async close(): Promise<void> {
    this.closing = true;clearInterval(this.watch);for (const operation of this.operations.values()) operation.abort.abort();const pending = [...this.operations.values()].map(operation => operation.done),failures: unknown[] = [];
    if (this.releaseLock) await this.serial(async () => {for (const row of await this.sql`SELECT id FROM linux_computers`) try {await this.stop(row.id);} catch (error) {failures.push(error);}});
    await Promise.all(pending);await this.expiryFlight;
    if (failures.length) throw new AggregateError(failures,'Linux 컴퓨터 종료가 확인되지 않았습니다.');
    if (this.releaseLock) {await this.releaseLock();this.releaseLock = undefined;}
  }
}
