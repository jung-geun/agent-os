import {X509Certificate} from 'node:crypto';
import {createServer, request} from 'node:https';
import {checkServerIdentity, TLSSocket} from 'node:tls';
import {z} from 'zod';
import {rpcTimeoutMs, type ElectionTransport, type Heartbeat} from './election.ts';
import {certificateCurrent, digest, fingerprint, type Manifest, type Member} from './membership.ts';

const configHeader = 'x-agentos-cluster-config';
const heartbeat = z.strictObject({term: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), ready: z.boolean()});
const vote = z.strictObject({granted: z.boolean()});

export function makeTransport(config: Manifest, self: Member, key: Buffer, handlers: {
  revoked: () => readonly string[];
  heartbeat: () => Heartbeat;
  vote: (candidate: string, term: number) => boolean;
}) {
  const configHash = digest(config);
  const members = new Map(config.members.map(n => [n.id, n]));
  const certificates = new Map(config.members.map(n => [n.id, new X509Certificate(n.cert)]));
  const pins = new Map(config.members.map(n => [fingerprint(certificates.get(n.id)!), n.id]));
  const credentials = {cert: self.cert, key, minVersion: 'TLSv1.3' as const, rejectUnauthorized: true as const};
  const sockets = new Set<TLSSocket>();
  const server = createServer({...credentials, ca: config.members.map(n => n.cert), requestCert: true,
    handshakeTimeout: rpcTimeoutMs, headersTimeout: rpcTimeoutMs, requestTimeout: rpcTimeoutMs, maxHeaderSize: 4096},
  (req, res) => {
    res.setHeader('connection', 'close');
    res.setHeader('cache-control', 'no-store');
    res.setHeader(configHeader, configHash);
    const socket = req.socket as TLSSocket;
    const raw = socket.getPeerCertificate().raw;
    try {
      const id = raw && pins.get(fingerprint(new X509Certificate(raw)));
      if (!socket.authorized || !id || id === self.id || req.headers[configHeader] !== configHash ||
          !certificateCurrent(certificates.get(id)!) || !certificateCurrent(certificates.get(self.id)!) || handlers.revoked().length) {
        res.writeHead(403).end(); return;
      }
      if (req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) {
        res.writeHead(400).end(); return;
      }
      const match = /^\/v1\/vote\/([1-9][0-9]{0,15})$/.exec(req.url ?? '');
      let data: unknown;
      if (req.method === 'GET' && req.url === '/v1/heartbeat') data = handlers.heartbeat();
      else if (req.method === 'POST' && match && Number.isSafeInteger(Number(match[1]))) data = {granted: handlers.vote(id, Number(match[1]))};
      else { res.writeHead(404).end(); return; }
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(data));
    } catch { res.writeHead(503).end(); }
  });
  server.maxConnections = 64;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(rpcTimeoutMs, socket => socket.destroy());
  // Bound even clients which send just enough input to defeat an idle timeout.
  server.on('secureConnection', socket => {
    sockets.add(socket);
    const timeout = setTimeout(() => socket.destroy(), rpcTimeoutMs);
    timeout.unref();
    socket.once('close', () => { sockets.delete(socket); clearTimeout(timeout); });
  });

  function rpc(id: string, method: string, path: string): Promise<unknown> {
    const peer = members.get(id);
    if (!peer || peer.id === self.id || handlers.revoked().length) return Promise.reject(new Error('Peer unavailable'));
    return new Promise((resolve, reject) => {
      const req = request({hostname: peer.host, port: peer.port, method, path, ...credentials, ca: peer.cert, agent: false,
        headers: {[configHeader]: configHash, connection: 'close'}, signal: AbortSignal.timeout(rpcTimeoutMs),
        checkServerIdentity: (host, cert) => checkServerIdentity(host, cert) ??
          (fingerprint(new X509Certificate(cert.raw)) === fingerprint(certificates.get(id)!) ? undefined : new Error('Unexpected node certificate'))},
      res => {
        res.on('error', reject);
        if (res.statusCode !== 200 || res.headers[configHeader] !== configHash) {
          res.destroy(); reject(new Error('Cluster request rejected')); return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          body += chunk;
          if (body.length > 1024) { res.destroy(); reject(new Error('Invalid cluster response size')); }
        });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
      });
      req.on('error', reject);
      req.end();
    });
  }
  const transport: ElectionTransport = {
    heartbeat: async peer => heartbeat.parse(await rpc(peer.id, 'GET', '/v1/heartbeat')),
    vote: async (peer, term) => vote.parse(await rpc(peer.id, 'POST', `/v1/vote/${term}`)).granted,
  };
  return {server, transport, disconnect: () => { for (const socket of sockets) socket.destroy(); }};
}
