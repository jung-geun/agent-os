import {once} from 'node:events';
import {readFileSync, renameSync, writeFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {X509Certificate} from 'node:crypto';
import {z} from 'zod';
import {Election, heartbeatMs, leaderLeaseMs} from './election.ts';
import {Ledger, ledgerPath, lockRuntime} from './ledger.ts';
import {certificateCurrent, digest, privatePath, readIdentity, readPublicIdentity} from './membership.ts';
import {makeTransport} from './transport.ts';

const statusPath = (dir: string) => join(dir, 'status.json');
const bootId = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
// Linux boot time includes suspend, unlike CLOCK_MONOTONIC on Linux. Never use wall time for a lease.
export function bootTimeMs() {
  const value = Number(readFileSync('/proc/uptime', 'utf8').split(' ', 1)[0]) * 1000;
  if (!Number.isFinite(value) || value < 0) throw new Error('Boot clock unavailable');
  return value;
}
const observation = z.object({config: z.string(), boot: z.uuid(), at: z.number().nonnegative(),
  state: z.enum(['warming-up', 'leader', 'no-local-lease', 'halted']), token: z.number().int().positive().nullable(),
  leaseRemainingMs: z.number().int().min(0).max(leaderLeaseMs), reachable: z.array(z.uuid()).max(9)});

export function readClusterStatus(dir: string) {
  try { privatePath(dir, true); privatePath(ledgerPath(dir)); }
  catch (error) { return {state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'disabled' : 'unavailable'} as const; }
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(dir, true);
    const node = readPublicIdentity(dir);
    const config = ledger.config;
    const revoked = ledger.revoked();
    const base = {clusterId: config.clusterId, nodeId: node.id, members: config.members.map(n => ({id: n.id, weight: n.weight})), revoked};
    if (revoked.length) return {...base, state: 'halted' as const};
    try {
      const value = observation.parse(JSON.parse(readFileSync(privatePath(statusPath(dir)), 'utf8')));
      const age = bootTimeMs() - value.at;
      if (value.config === digest(config) && value.boot === bootId() && age >= 0 && age < 3 * heartbeatMs) {
        const remaining = Math.max(0, Math.floor(value.leaseRemainingMs - age));
        const leader = value.state === 'leader' && remaining > 0;
        return {...base, state: value.state === 'leader' && !leader ? 'no-local-lease' as const : value.state,
          token: leader ? value.token : null, leaseRemainingMs: leader ? remaining : 0, reachable: value.reachable};
      }
    } catch { /* No recent observation; never show a stale lease. */ }
    return {...base, state: 'offline' as const};
  } catch { return {state: 'unavailable'} as const; }
  finally { ledger?.close(); }
}

/** Explicitly started sidecar. Neither Control nor the existing supervisor starts it. */
export async function startCluster(dir: string) {
  if (process.platform !== 'linux') throw new Error('Stage 1 cluster serving requires Linux boot time');
  privatePath(dir, true);
  const unlock = lockRuntime(dir);
  let ledger: Ledger | undefined;
  let network: ReturnType<typeof makeTransport> | undefined;
  try {
    const active = ledger = new Ledger(dir);
    const {node, key} = readIdentity(dir);
    const config = active.config;
    const self = config.members.find(n => n.id === node.id && n.cert === node.cert && n.host === node.host && n.port === node.port);
    if (!self || active.revoked().length) throw new Error('Local membership absent or revoked configuration');
    const cert = new X509Certificate(self.cert);
    if (!certificateCurrent(cert)) throw new Error('Local certificate is expired or not yet valid');
    const configHash = digest(config), boot = bootId();
    const wire = network = makeTransport(config, self, key, {
      revoked: () => active.revoked(), heartbeat: () => election.heartbeat(), vote: (id, term) => election.vote(id, term),
    });
    const election = new Election(self, config.members, active, wire.transport, bootTimeMs,
      () => !active.revoked().length && certificateCurrent(cert));
    const path = statusPath(dir), pending = `${path}.new`;
    const publish = () => {
      const at = bootTimeMs();
      const status = election.status();
      if (status.state === 'halted') wire.disconnect();
      // Account for time spent sampling status; the observation must not extend the lease.
      const elapsed = bootTimeMs() - at;
      writeFileSync(pending, JSON.stringify({...status, leaseRemainingMs: Math.max(0, Math.floor(status.leaseRemainingMs - elapsed)),
        config: configHash, boot, at}), {mode: 0o600, flag: 'wx'});
      renameSync(pending, path);
    };
    rmSync(pending, {force: true});
    rmSync(path, {force: true});
    wire.server.listen(self.port, self.host);
    await once(wire.server, 'listening');
    publish();
    let busy: Promise<void> | undefined;
    let closed = false;
    const timer = setInterval(() => {
      if (busy || closed) return;
      busy = election.tick().then(() => { if (!closed) publish(); }).catch(() => {
        election.stop(); wire.disconnect();
      }).finally(() => { busy = undefined; });
    }, heartbeatMs);
    // A server-level error stops participation; diagnostics are never authorization.
    wire.server.on('error', () => { election.stop(); wire.disconnect(); });
    return {close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      election.stop();
      try {
        const ending = new Promise<void>(resolve => wire.server.close(() => resolve()));
        wire.disconnect();
        await ending;
        await busy;
        rmSync(path, {force: true});
      } finally { try { active.close(); } finally { unlock(); } }
    }};
  } catch (error) {
    network?.server.close();
    network?.disconnect();
    try { ledger?.close(); } finally { unlock(); }
    throw error;
  }
}
