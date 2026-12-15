import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AppError } from '@agent-os/contracts';
import { createServer } from 'node:net';
import { resolveLocalDockerEndpoint } from './docker-context.ts';

const exec = promisify(execFile);
export const GATEWAY_VERSION = '0.1.6';
const ASSET = 'openshell-gateway-aarch64-apple-darwin.tar.gz';
const CHECKSUMS = 'openshell-gateway-checksums-sha256.txt';
const ARCHIVE_SHA256 = '8313480f7d00264fc6c8eaad6e522736b20be97bed6a8f309c08fcb10e3c617b';
const CHECKSUMS_SHA256 = '01ad2724a742a3f4d3e43949668e91ae735233975b0aad6048d9894272df6548';
const RELEASE = `https://github.com/NVIDIA/OpenShell/releases/download/v${GATEWAY_VERSION}/`;
const HostGatewayIp = z.ipv4().refine(value => { const [a = 0, b = 0] = value.split('.').map(Number); return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168); }, 'Host gateway must be a private IPv4 address');
const Config = z.object({ home: z.string().refine(isAbsolute), privateDir: z.string().refine(isAbsolute).optional(), port: z.number().int().min(1).max(65535), bindHost: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'), dockerContext: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).optional(), callbackEndpoint: z.string().optional(), hostGatewayIp: HostGatewayIp.optional() }).refine(value => value.callbackEndpoint === undefined || value.callbackEndpoint === 'https://host.docker.internal:' + value.port, 'Gateway callback must be https://host.docker.internal:<port>');
export interface GatewayConfig { home: string; privateDir?: string; port: number; bindHost?: '127.0.0.1' | '0.0.0.0'; dockerContext?: string; callbackEndpoint?: string; hostGatewayIp?: string }
export interface GatewayPaths { root: string; binary: string; config: string; tlsDir: string; caCert: string; clientCert: string; clientKey: string; xdgConfig: string; xdgState: string; pidFile: string; logFile: string }
/** `unavailable`: this host has no supported gateway build (Linux, Intel macOS). Nothing runs and nothing needs stopping; the
 * features that need the gateway (Main sandbox execution, the old Docker agents) answer runtime_unavailable with `reason`. */
export interface GatewayStatus { state: 'stopped' | 'running' | 'unavailable'; pid?: number; paths: GatewayPaths; reason?: string }
export interface GatewayReadiness { verifyReady: (paths: GatewayPaths) => Promise<void>; timeoutMs?: number }
export interface GatewaySupport { supported: boolean; reason: string | null }
/**
 * The pinned gateway release is used only where AgentOS ships it: Apple Silicon macOS. On every other host (Linux included) the
 * supervisor and Control run without it and the gateway features are switched off with this reason. The upstream checksum list
 * also names Linux builds; adopting them is a separate, reviewed change (pinned hashes, kernel qualification of the workload).
 */
/** AGENT_OS_SANDBOX_GATEWAY=off: run this home without the OpenShell gateway, as on Linux (a second, throwaway AgentOS on a Mac that
 * already runs one — e.g. checking an npm package install — must not start a gateway beside the real one). */
export const gatewayDisabledEnv = 'AGENT_OS_SANDBOX_GATEWAY';
export function gatewaySupport(platform: NodeJS.Platform = process.platform, arch: string = process.arch, env: NodeJS.ProcessEnv = process.env): GatewaySupport {
 if (env[gatewayDisabledEnv] === 'off') return { supported: false, reason: gatewayDisabledEnv + '=off: 이 홈은 샌드박스 게이트웨이(OpenShell) 없이 실행합니다 (Main 샌드박스 실행과 옛 Docker 런타임 기능은 꺼짐).' };
 if (platform === 'darwin' && arch === 'arm64') return { supported: true, reason: null };
 return { supported: false, reason: 'AgentOS 샌드박스 게이트웨이(OpenShell)는 Apple Silicon macOS에서만 제공됩니다. 이 기기(' + platform + '/' + arch + ')에서는 Main 샌드박스 실행과 옛 Docker 에이전트를 사용할 수 없습니다.' };
}
export function gatewayUnavailableError(support: GatewaySupport = gatewaySupport()): AppError {
 return new AppError('runtime_unavailable', support.reason ?? 'AgentOS gateway is unavailable', 503);
}
const ProcessRecord = z.object({ pid: z.number().int().positive(), started: z.string().min(1), binary: z.string(), config: z.string() }).strict();

export function gatewayPaths(config: GatewayConfig): GatewayPaths {
 const c = Config.parse(config), root = join(resolve(c.home), 'runtime', 'openshell', GATEWAY_VERSION);
 const privateRoot = join(c.privateDir ?? join(c.home, 'private'), 'openshell', GATEWAY_VERSION), tlsDir = join(privateRoot, 'tls');
 return { root, binary: join(root, 'openshell-gateway'), config: join(privateRoot, 'gateway.toml'), tlsDir, caCert: join(tlsDir, 'ca.crt'), clientCert: join(tlsDir, 'client', 'tls.crt'), clientKey: join(tlsDir, 'client', 'tls.key'), xdgConfig: join(privateRoot, 'xdg-config'), xdgState: join(privateRoot, 'xdg-state'), pidFile: join(privateRoot, 'gateway-process.json'), logFile: join(privateRoot, 'gateway.log') };
}
/** Never inherit another OpenShell installation's configuration or database. */
export function gatewayEnvironment(config: GatewayConfig): NodeJS.ProcessEnv {
 const paths = gatewayPaths(config), env: NodeJS.ProcessEnv = {};
 for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('OPENSHELL_') && !/(?:^|_)DATABASE_URL$/.test(key) && key !== 'XDG_CONFIG_HOME' && key !== 'XDG_STATE_HOME') env[key] = value;
 if (config.dockerContext) { env.DOCKER_CONTEXT = config.dockerContext; delete env.DOCKER_HOST; }
 return { ...env, XDG_CONFIG_HOME: paths.xdgConfig, XDG_STATE_HOME: paths.xdgState, OPENSHELL_LOCAL_TLS_DIR: paths.tlsDir };
}
async function privateDirectory(path: string): Promise<void> {
 await mkdir(path, { recursive: true, mode: 0o700 });
 const stat = await lstat(path);
 if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new AppError('forbidden', 'Gateway directory must be an owner-owned real directory', 403);
 await chmod(path, 0o700);
}
async function hashFile(path: string): Promise<string> { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex'); }
async function regularFile(path: string): Promise<boolean> {
 try { const stat = await lstat(path); if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new AppError('forbidden', 'Gateway file must be an owner-owned regular file', 403); return true; }
 catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function download(url: string, path: string): Promise<void> {
 const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
 if (!response.ok || !response.body) throw new AppError('runtime_unavailable', 'Official gateway download failed', 503);
 await pipeline(response.body, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
}
async function writePrivate(path: string, content: string): Promise<void> {
 const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
 try { const stat = await file.stat(); if (!stat.isFile() || stat.uid !== process.getuid?.()) throw new AppError('forbidden', 'Gateway configuration must be an owner-owned file', 403); await file.chmod(0o600); await file.writeFile(content); await file.sync(); } finally { await file.close(); }
}
export async function installGateway(config: GatewayConfig): Promise<GatewayPaths> {
 const support = gatewaySupport();
 if (!support.supported) throw gatewayUnavailableError(support);
 const paths = gatewayPaths(config); await privateDirectory(paths.root);
 const archive = join(paths.root, ASSET), checksums = join(paths.root, CHECKSUMS);
 for (const [name, expected] of [[ASSET, ARCHIVE_SHA256], [CHECKSUMS, CHECKSUMS_SHA256]] as const) {
  const target = join(paths.root, name);
  if (!(await regularFile(target))) {
   const staging = await mkdtemp(join(paths.root, '.download-'));
   try { const part = join(staging, name); await download(RELEASE + name, part); if (await hashFile(part) !== expected) throw new AppError('runtime_unavailable', 'Official gateway asset checksum mismatch', 503); await rename(part, target); } finally { await rm(staging, { recursive: true, force: true }); }
  }
  if (await hashFile(target) !== expected) throw new AppError('runtime_unavailable', 'Installed gateway archive checksum mismatch; file preserved', 503);
 }
 const declared = (await readFile(checksums, 'utf8')).split('\n').some(line => new RegExp(`^${ARCHIVE_SHA256}\\s+\\*?${ASSET.replaceAll('.', '\\.')}\\s*$`).test(line));
 if (!declared) throw new AppError('runtime_unavailable', 'Official checksum list does not match pinned gateway', 503);
 const staging = await mkdtemp(join(paths.root, '.extract-'));
 try {
  await exec('/usr/bin/tar', ['-xzf', archive, '-C', staging, 'openshell-gateway']);
  const extracted = join(staging, 'openshell-gateway');
  if (!(await regularFile(extracted))) throw new AppError('runtime_unavailable', 'Gateway release binary missing', 503);
  if (await regularFile(paths.binary)) { if (await hashFile(paths.binary) !== await hashFile(extracted)) throw new AppError('runtime_unavailable', 'Installed gateway binary differs from verified release; file preserved', 503); }
  else { await chmod(extracted, 0o700); await rename(extracted, paths.binary); }
 } finally { await rm(staging, { recursive: true, force: true }); }
 return paths;
}
async function gatewayToml(config: GatewayConfig): Promise<string> {
 const c = Config.parse(config), p = gatewayPaths(config), q = JSON.stringify;
 // Resolve the same endpoint as Docker CLI even when context selection is inherited.
 // The pinned Rust driver does not read DOCKER_CONTEXT itself.
 const selected = await resolveLocalDockerEndpoint(c.dockerContext);
 let socket = 'socket_path = ' + q(selected.socketPath) + '\n';
 if (c.hostGatewayIp) socket += 'host_gateway_ip = ' + q(c.hostGatewayIp) + '\n';
 return `[openshell]\nversion = 2\n\n[openshell.gateway]\nname = "agent-os"\nbind_address = ${q(c.bindHost + ':' + c.port)}\ncompute_driver = "docker"\npolicy_validation_failure_mode = "fail_closed"\ndisable_tls = false\nenable_loopback_service_http = false\nenable_websocket_tunnel = false\n\n[openshell.gateway.tls]\ncert_path = ${q(join(p.tlsDir, 'server/tls.crt'))}\nkey_path = ${q(join(p.tlsDir, 'server/tls.key'))}\nclient_ca_path = ${q(p.caCert)}\n\n[openshell.gateway.auth]\nallow_unauthenticated_users = false\n\n[openshell.gateway.mtls_auth]\nenabled = true\noperator_enabled = false\n\n[openshell.gateway.gateway_jwt]\nsigning_key_path = ${q(join(p.tlsDir, 'jwt/signing.pem'))}\npublic_key_path = ${q(join(p.tlsDir, 'jwt/public.pem'))}\nkid_path = ${q(join(p.tlsDir, 'jwt/kid'))}\ngateway_id = "agent-os"\n\n[openshell.drivers.docker]\n${socket}${c.callbackEndpoint ? 'grpc_endpoint = ' + q(c.callbackEndpoint) + '\n' : ''}sandbox_label = "agent-os"\nsupervisor_network_mode = "bridge"\nallow_driver_config = true\nenable_bind_mounts = false\n\n[openshell.drivers.docker.resource_admission]\nenabled = true\n\n[openshell.drivers.docker.resource_admission.required_labels]\n"openshell.ai/sandbox-attachable" = "true"\n"openshell.ai/sandbox-attachable-workspace" = "default"\n`;
}
async function restrictTree(path: string): Promise<void> {
 const stat = await lstat(path);
 if (stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new AppError('forbidden', 'Unsafe gateway credential path', 403);
 await chmod(path, stat.isDirectory() ? 0o700 : 0o600);
 if (stat.isDirectory()) for (const entry of await readdir(path)) await restrictTree(join(path, entry));
}
/** On a host without a supported gateway build this only validates the configuration and returns its paths: setup and the
 * supervisor continue, and inspectGateway reports `unavailable`. */
export async function prepareGateway(config: GatewayConfig): Promise<GatewayPaths> {
 if (!gatewaySupport().supported) return gatewayPaths(config);
 const paths = await installGateway(config);
 for (const path of [join(config.privateDir ?? join(config.home, 'private'), 'openshell'), join(paths.tlsDir, '..'), paths.tlsDir, paths.xdgConfig, paths.xdgState]) await privateDirectory(path);
 const env = gatewayEnvironment(config);
 // Upstream generator preserves complete identities and rejects partial PKI. Never use --dry-run.
 try { await exec(paths.binary, ['generate-certs', '--output-dir', paths.tlsDir], { env, timeout: 60_000, maxBuffer: 1024 * 1024 }); }
 catch { throw new AppError('runtime_unavailable', 'Dedicated gateway certificate generation failed; existing PKI preserved', 503); }
 for (const path of [paths.tlsDir, paths.xdgConfig, paths.xdgState]) await restrictTree(path);
 const toml = await gatewayToml(config);
 if ((await inspectGateway(config)).state === 'running') {
  if (await readFile(paths.config, 'utf8') !== toml) throw new AppError('invalid_state', 'Stop the dedicated gateway before changing its configuration', 409);
 } else await writePrivate(paths.config, toml);
 await preflightGateway(config);
 return paths;
}
export async function preflightGateway(config: GatewayConfig): Promise<void> {
 const paths = gatewayPaths(config);
 try { await exec(paths.binary, ['config', 'preflight', '--path', paths.config], { env: gatewayEnvironment(config), timeout: 60_000, maxBuffer: 1024 * 1024 }); }
 catch (error) { throw new AppError('runtime_unavailable', 'Dedicated gateway configuration preflight failed: ' + (error instanceof Error ? error.message : 'unknown error'), 503); }
}
async function processIdentity(pid: number): Promise<{ started: string; command: string } | undefined> {
 const env = { ...process.env, LANG: 'C', LC_ALL: 'C' };
 try { const [start, command] = await Promise.all([exec('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { env }), exec('/bin/ps', ['-p', String(pid), '-o', 'command='], { env })]); return { started: start.stdout.trim(), command: command.stdout.trim() }; } catch { return undefined; }
}
export async function inspectGateway(config: GatewayConfig): Promise<GatewayStatus> {
 const paths = gatewayPaths(config), support = gatewaySupport();
 if (!support.supported) return { state: 'unavailable', paths, reason: support.reason ?? undefined };
 if (!(await regularFile(paths.pidFile))) return { state: 'stopped', paths };
 const record = ProcessRecord.parse(JSON.parse(await readFile(paths.pidFile, 'utf8')) as unknown), identity = await processIdentity(record.pid);
 if (!identity || identity.started !== record.started || record.binary !== paths.binary || record.config !== paths.config || !identity.command.startsWith(paths.binary + ' --config ' + paths.config + ' ')) return { state: 'stopped', paths };
 return { state: 'running', pid: record.pid, paths };
}
/** verifyReady MUST check SDK health and an authorized sandbox list, not just TCP. */
export async function startGateway(config: GatewayConfig, readiness: GatewayReadiness): Promise<GatewayStatus> {
 const paths = gatewayPaths(config), current = await inspectGateway(config);
 // No gateway on this host: nothing is started and readiness is not awaited; the caller keeps supervising without it.
 if (current.state === 'unavailable') return current;
 if (current.state === 'running') { await readiness.verifyReady(paths); return current; }
 await preflightGateway(config);
 const portCheck = Promise.withResolvers<void>(), listener = createServer(), c = Config.parse(config);
 listener.once('error', () => portCheck.reject(new AppError('port_conflict', 'Dedicated gateway port is occupied; change config, never terminate its owner', 409)));
 listener.listen(c.port, c.bindHost, () => listener.close(error => error ? portCheck.reject(error) : portCheck.resolve()));
 await portCheck.promise;
 const log = await open(paths.logFile, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
 try {
  const logStat = await log.stat();
  if (!logStat.isFile() || logStat.uid !== process.getuid?.()) throw new AppError('forbidden', 'Gateway log must be an owner-owned regular file', 403);
  await log.chmod(0o600);
  const child = spawn(paths.binary, ['--config', paths.config, '--health-port', '0', '--metrics-port', '0'], { env: gatewayEnvironment(config), detached: true, stdio: ['ignore', log.fd, log.fd] });
  const spawned = Promise.withResolvers<void>();
  child.once('spawn', () => spawned.resolve()); child.once('error', spawned.reject);
  await spawned.promise;
  if (!child.pid) throw new AppError('runtime_unavailable', 'Dedicated gateway process did not start', 503);
  const identity = await processIdentity(child.pid);
  if (!identity) throw new AppError('runtime_unavailable', 'Dedicated gateway exited during startup; inspect private gateway.log', 503);
  await writePrivate(paths.pidFile, JSON.stringify({ pid: child.pid, started: identity.started, binary: paths.binary, config: paths.config })); child.unref();
 } finally { await log.close(); }
 const deadline = Date.now() + (readiness.timeoutMs ?? 60_000);
 while (Date.now() < deadline) {
  const status = await inspectGateway(config);
  if (status.state !== 'running') throw new AppError('runtime_unavailable', 'Dedicated gateway exited before readiness; inspect private gateway.log', 503);
  try { await readiness.verifyReady(paths); return status; } catch { await delay(250); }
 }
 // Leave the identified process available for diagnosis; never kill another port owner.
 throw new AppError('runtime_unavailable', 'Gateway SDK health/authorized-list readiness timed out', 503);
}
export async function stopGateway(config: GatewayConfig): Promise<GatewayStatus> {
 const status = await inspectGateway(config);
 if (status.state !== 'running' || !status.pid) return status;
 process.kill(status.pid, 'SIGTERM');
 const deadline = Date.now() + 15_000;
 while (Date.now() < deadline) { const next = await inspectGateway(config); if (next.state === 'stopped') return next; await delay(100); }
 throw new AppError('runtime_unavailable', 'Dedicated gateway did not stop gracefully; no unrelated process was killed', 503);
}
