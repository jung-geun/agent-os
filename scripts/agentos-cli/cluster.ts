import {lstatSync, readFileSync} from 'node:fs';
import {X509Certificate} from 'node:crypto';
import {approve, Ledger} from '../../apps/control/src/cluster/ledger.ts';
import {clusterDir, createIdentity, digest, digestPattern, fingerprint, parseManifest} from '../../apps/control/src/cluster/membership.ts';
import {readClusterStatus, startCluster} from '../../apps/control/src/cluster/runtime.ts';

export const clusterUsage = 'cluster <identity DNS PORT|inspect MANIFEST|approve MANIFEST SHA256|revoke NODE_ID|serve|status> [--home PATH]';
const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));
function readManifest(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.size > 100_000) throw new Error('Manifest must be a local regular JSON file of at most 100 KB');
  return parseManifest(JSON.parse(readFileSync(path, 'utf8')));
}

export async function clusterCommand(home: string, [command, ...args]: string[]) {
  const dir = clusterDir(home);
  if (command === 'identity' && args.length === 2 && /^\d+$/.test(args[1])) {
    output(createIdentity(dir, args[0], Number(args[1])));
  } else if (command === 'inspect' && args.length === 1) {
    const config = readManifest(args[0]);
    output({clusterId: config.clusterId, digest: digest(config), members: config.members.map(({cert, ...member}) =>
      ({...member, fingerprint: fingerprint(new X509Certificate(cert))}))});
  } else if (command === 'approve' && args.length === 2 && digestPattern.test(args[1])) {
    output(approve(dir, readManifest(args[0]), args[1]));
  } else if (command === 'revoke' && args.length === 1) {
    const ledger = new Ledger(dir);
    try { ledger.revoke(args[0]); output({revoked: args[0], scope: 'local', election: 'halted'}); }
    finally { ledger.close(); }
  } else if (command === 'status' && args.length === 0) {
    output(readClusterStatus(dir));
  } else if (command === 'serve' && args.length === 0) {
    const runtime = await startCluster(dir);
    await new Promise<void>(resolve => {
      const stop = () => { process.off('SIGTERM', stop); process.off('SIGINT', stop); resolve(); };
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
    });
    await runtime.close();
  } else throw new Error(clusterUsage);
}
