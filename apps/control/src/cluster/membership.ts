import {execFileSync} from 'node:child_process';
import {createHash, randomUUID, X509Certificate} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';

export const digestPattern = /^[a-f0-9]{64}$/;
const dnsLabel = '[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?';
const hostname = z.string().max(253).regex(new RegExp(`^(?:${dnsLabel}\\.)*[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`));
const port = z.number().int().min(1024).max(65535);
const counter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const identity = z.strictObject({id: z.uuid().refine(id => id === id.toLowerCase()), host: hostname, port, cert: z.string().max(8192)});
const member = identity.extend({weight: z.number().int().min(1).max(100), joined: counter, failures: counter, performance: counter, boot: counter});
const manifest = z.strictObject({version: z.literal(1), clusterId: z.uuid(), members: z.array(member).min(2).max(9)});
export type Member = z.infer<typeof member>;
export type Manifest = z.infer<typeof manifest>;
export type Identity = z.infer<typeof identity>;

export const clusterDir = (home: string) => join(home, 'cluster-stage1');
export const fingerprint = (cert: X509Certificate) => createHash('sha256').update(cert.raw).digest('hex');
export const digest = (m: Manifest) => createHash('sha256').update(JSON.stringify(m)).digest('hex');
export const certificateCurrent = (cert: X509Certificate) => cert.validFromDate.getTime() <= Date.now() && Date.now() < cert.validToDate.getTime();

function normalize<T extends Identity>(node: T): T {
  const cert = new X509Certificate(node.cert);
  const host = node.host.toLowerCase();
  if (cert.subject !== `CN=${node.id}` || !cert.checkHost(host, {subject: 'never', wildcards: false}) ||
      cert.issuer !== cert.subject || !cert.verify(cert.publicKey) || cert.ca) throw new Error('Invalid node identity certificate');
  return {...node, host, cert: cert.toString()};
}

export function parseManifest(input: unknown): Manifest {
  const m = manifest.parse(input);
  const members = m.members.map(normalize).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const certificates = members.map(n => new X509Certificate(n.cert));
  const publicKeys = certificates.map(cert => cert.publicKey.export({type: 'spki', format: 'der'}).toString('base64'));
  for (const keys of [members.map(n => n.id), members.map(n => `${n.host}:${n.port}`), publicKeys]) {
    if (new Set(keys).size !== members.length) throw new Error('Duplicate voter identity, endpoint or public key');
  }
  // One installation must never be its own quorum, including in a two-node partition.
  const total = members.reduce((sum, n) => sum + n.weight, 0);
  if (members.some(n => n.weight * 2 > total)) throw new Error('A single voter cannot hold a majority');
  return {...m, clusterId: m.clusterId.toLowerCase(), members};
}

export function privatePath(path: string, dir = false) {
  const info = lstatSync(path);
  if (!(dir ? info.isDirectory() : info.isFile()) || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('Cluster data must be owner-only regular files/directories');
  }
  return path;
}

export function readPublicIdentity(dir: string): Identity {
  const root = privatePath(join(dir, 'identity'), true);
  return normalize(identity.parse(JSON.parse(readFileSync(privatePath(join(root, 'node.json')), 'utf8'))));
}

export function readIdentity(dir: string) {
  const root = privatePath(join(dir, 'identity'), true);
  return {node: readPublicIdentity(dir), key: readFileSync(privatePath(join(root, 'key.pem')))};
}

/** The private key never leaves the joiner's machine. Export only the public enrollment request. */
export function createIdentity(dir: string, host: string, listenPort: number): Identity {
  const id = randomUUID();
  const name = hostname.parse(host).toLowerCase();
  port.parse(listenPort);
  mkdirSync(dir, {recursive: true, mode: 0o700});
  privatePath(dir, true);
  const temp = mkdtempSync(join(dir, '.identity-'));
  try {
    const keyPath = join(temp, 'key.pem');
    const certPath = join(temp, 'cert.pem');
    execFileSync('openssl', ['req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '90', '-sha256', '-subj', `/CN=${id}`, '-keyout', keyPath, '-out', certPath,
      '-addext', `subjectAltName=DNS:${name}`, '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', 'keyUsage=critical,digitalSignature', '-addext', 'extendedKeyUsage=serverAuth,clientAuth'],
    {stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000});
    chmodSync(keyPath, 0o600);
    const node = normalize({id, host: name, port: listenPort, cert: readFileSync(certPath, 'utf8')});
    rmSync(certPath);
    writeFileSync(join(temp, 'node.json'), JSON.stringify(node), {mode: 0o600});
    // Moving a populated directory onto an already-created identity fails, including concurrent calls.
    renameSync(temp, join(dir, 'identity'));
    return node;
  } finally { rmSync(temp, {recursive: true, force: true}); }
}
