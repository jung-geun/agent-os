import {randomUUID, X509Certificate} from 'node:crypto';
import {request} from 'node:https';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {approve, Ledger, lockRuntime} from '../../apps/control/src/cluster/ledger.ts';
import {createIdentity, digest, fingerprint, parseManifest, readIdentity, type Identity} from '../../apps/control/src/cluster/membership.ts';
import {makeTransport} from '../../apps/control/src/cluster/transport.ts';
import {readClusterStatus, startCluster} from '../../apps/control/src/cluster/runtime.ts';

const temp: string[] = [];
function dir() { const path = mkdtempSync(join(tmpdir(), 'tarsus-cluster-')); temp.push(path); return path; }
afterEach(() => { for (const path of temp.splice(0)) rmSync(path, {force: true, recursive: true}); });
async function freePort() {
  const probe = createServer().listen(0, 'localhost');
  await once(probe, 'listening');
  const address = probe.address();
  const closed = once(probe, 'close');
  probe.close();
  await closed;
  if (!address || typeof address === 'string') throw Error('No fixture port');
  return address.port;
}
const config = (a: Identity, b: Identity) => parseManifest({version: 1, clusterId: randomUUID(), members: [a, b].map((node, joined) =>
  ({...node, joined, weight: 1, failures: 0, performance: 0, boot: 0}))});

// Cluster serving/identity issuance is explicitly provisioned on Linux with OpenSSL.
describe.skipIf(process.platform !== 'linux')('cluster owner enrollment and dedicated mTLS listener', () => {
  it('requires explicit manifest approval, never replaces identity/ledger, and persists votes and revocation', () => {
    const x = dir(), y = dir();
    expect(readClusterStatus(x)).toEqual({state: 'disabled'});
    const a = createIdentity(x, 'localhost', 32110), b = createIdentity(y, 'localhost', 32111);
    const approved = config(a, b);
    expect(statSync(join(x, 'identity', 'key.pem')).mode & 0o777).toBe(0o600);
    expect(() => createIdentity(x, 'localhost', 32110)).toThrow();
    expect(fingerprint(new X509Certificate(a.cert))).toMatch(/^[a-f0-9]{64}$/);
    expect(digest(parseManifest({...approved, members: [...approved.members].reverse()}))).toBe(digest(approved));
    expect(() => parseManifest({...approved, members: approved.members.map((v, i) => ({...v, weight: i + 1}))})).toThrow(/majority/);
    expect(() => parseManifest({...approved, members: [approved.members[0], approved.members[0]]})).toThrow(/Duplicate/);
    expect(() => approve(x, approved, 'mismatch')).toThrow(/digest/);
    expect(() => approve(dir(), approved, digest(approved))).toThrow();
    expect(approve(x, approved, digest(approved))).toMatchObject({clusterId: approved.clusterId});
    expect(readClusterStatus(x)).toMatchObject({state: 'offline', nodeId: a.id});
    expect(() => approve(x, approved, digest(approved))).toThrow();
    const unlock = lockRuntime(x);
    try { expect(() => lockRuntime(x)).toThrow(); }
    finally { unlock(); }
    const first = new Ledger(x);
    try { expect(first.advance(5)).toBe(true); } finally { first.close(); }
    const second = new Ledger(x);
    try {
      expect(second.term()).toBe(5);
      expect(second.advance(5)).toBe(false);
      second.revoke(b.id);
      expect(second.advance(6)).toBe(false);
    } finally { second.close(); }
    expect(readClusterStatus(x)).toMatchObject({state: 'halted', revoked: [b.id]});
  });

  it('allows only mTLS peers on the same approved roster; blocks a revoked peer without shrinking quorum', async () => {
    const x = dir(), y = dir(), outsider = dir();
    const portA = await freePort();
    let portB = await freePort();
    while (portB === portA) portB = await freePort();
    const a = createIdentity(x, 'localhost', portA), b = createIdentity(y, 'localhost', portB);
    const foreign = createIdentity(outsider, 'localhost', 32112);
    const approved = config(a, b);
    approve(x, approved, digest(approved));
    const nodeA = approved.members.find(n => n.id === a.id)!, nodeB = approved.members.find(n => n.id === b.id)!;
    const runtime = await startCluster(x);
    const client = (manifest = approved) => makeTransport(manifest, nodeB, readIdentity(y).key, {
      revoked: () => [], heartbeat: () => ({ready: true, term: 0}), vote: () => true,
    }).transport;
    try {
      const raw = (cert?: string, key?: Buffer) => new Promise((resolve, reject) => {
        const req = request({hostname: a.host, port: a.port, path: '/v1/heartbeat', ca: a.cert, cert, key, agent: false,
          signal: AbortSignal.timeout(1500), headers: {'x-agentos-cluster-config': digest(approved)}}, res => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject).end();
      });
      await expect(raw()).rejects.toThrow();
      await expect(raw(foreign.cert, readIdentity(outsider).key)).rejects.toThrow();
      await expect(client({...approved, clusterId: randomUUID()}).heartbeat(nodeA)).rejects.toThrow(/rejected/);
      expect(await client().heartbeat(nodeA)).toEqual({term: 0, ready: false});
      expect(await client().vote(nodeA, 1)).toBe(false);
      expect(readClusterStatus(x)).toMatchObject({state: 'warming-up', nodeId: a.id});
      const ledger = new Ledger(x);
      try { ledger.revoke(b.id); } finally { ledger.close(); }
      await expect(client().heartbeat(nodeA)).rejects.toThrow(/rejected/);
      expect(readClusterStatus(x)).toMatchObject({state: 'halted', members: expect.arrayContaining([{id: b.id, weight: 1}])});
    } finally { await runtime.close(); }
    await expect(startCluster(x)).rejects.toThrow(/revoked/);
  });

  it('requires the DNS name even when the server certificate is pinned', async () => {
    const x = dir(), y = dir();
    const p = await freePort(); let q = await freePort(); while (p === q) q = await freePort();
    const a = createIdentity(x, 'node-a.example.invalid', p), b = createIdentity(y, 'localhost', q);
    const approved = config(a, b);
    const server = approved.members.find(n => n.id === a.id)!;
    const client = approved.members.find(n => n.id === b.id)!;
    // Intentionally bypass manifest validation at the transport test boundary only, to simulate a bad endpoint.
    const mismatched = {...server, host: 'localhost'};
    const fixture = {...approved, members: [mismatched, client]};
    const handlers = {revoked: () => [], heartbeat: () => ({ready: false, term: 0}), vote: () => false};
    const wire = makeTransport(fixture, mismatched, readIdentity(x).key, handlers);
    wire.server.listen(p, 'localhost');
    await once(wire.server, 'listening');
    try {
      const {transport} = makeTransport(fixture, client, readIdentity(y).key, handlers);
      await expect(transport.heartbeat(mismatched)).rejects.toMatchObject({code: 'ERR_TLS_CERT_ALTNAME_INVALID'});
    } finally {
      const ending = once(wire.server, 'close');
      wire.server.close(); wire.disconnect(); await ending;
    }
  });

  it('runs two real listeners in one process and drops leadership on losing a peer', async () => {
    const x = dir(), y = dir();
    const p = await freePort(); let q = await freePort(); while (p === q) q = await freePort();
    const a = createIdentity(x, 'localhost', p), b = createIdentity(y, 'localhost', q);
    const approved = config(a, b), hash = digest(approved);
    approve(x, approved, hash); approve(y, approved, hash);
    const left = await startCluster(x);
    try {
      const right = await startCluster(y);
      try {
        await expect.poll(() => readClusterStatus(x), {timeout: 21_000, interval: 100}).toMatchObject({state: 'leader', token: expect.any(Number)});
        expect(readClusterStatus(y)).toMatchObject({state: 'no-local-lease', reachable: expect.arrayContaining([a.id])});
      } finally { await right.close(); }
      await expect.poll(() => readClusterStatus(x), {timeout: 6500, interval: 100}).toMatchObject({state: 'no-local-lease', token: null});
    } finally { await left.close(); }
  }, 30_000);
});
