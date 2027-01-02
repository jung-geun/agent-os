import {closeSync, openSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {X509Certificate} from 'node:crypto';
import {certificateCurrent, digest, parseManifest, privatePath, readPublicIdentity, type Manifest} from './membership.ts';
import type {Ballot} from './election.ts';

export const ledgerPath = (dir: string) => join(dir, 'membership.sqlite');

export function approve(dir: string, input: unknown, expectedDigest: string) {
  privatePath(dir, true);
  const config = parseManifest(input);
  if (digest(config) !== expectedDigest) throw new Error('Approval digest does not match this manifest');
  const node = readPublicIdentity(dir);
  if (!config.members.some(n => n.id === node.id && n.cert === node.cert && n.host === node.host && n.port === node.port)) {
    throw new Error('The approved roster must contain the local identity and endpoint');
  }
  if (config.members.some(n => !certificateCurrent(new X509Certificate(n.cert)))) throw new Error('A roster certificate is expired or not yet valid');
  const path = ledgerPath(dir);
  // No reset/replace operation; even interrupted provisioning refuses to reset the term.
  closeSync(openSync(path, 'wx', 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
      CREATE TABLE membership (singleton INTEGER PRIMARY KEY CHECK(singleton=1), manifest TEXT NOT NULL, term INTEGER NOT NULL CHECK(term>=0)) STRICT;
      CREATE TABLE revoked (id TEXT PRIMARY KEY) STRICT;`);
    db.prepare('INSERT INTO membership VALUES (1, ?, 0)').run(JSON.stringify(config));
    db.exec('COMMIT');
  } finally { db.close(); }
  return {clusterId: config.clusterId, digest: expectedDigest};
}

export class Ledger implements Ballot {
  readonly config: Manifest;
  private readonly db: DatabaseSync;

  constructor(dir: string, readOnly = false) {
    privatePath(dir, true);
    this.db = new DatabaseSync(privatePath(ledgerPath(dir)), {readOnly});
    try {
      this.db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=200;');
      if (!readOnly) this.db.exec('PRAGMA synchronous=FULL;');
      const row = this.db.prepare('SELECT manifest FROM membership WHERE singleton=1').get();
      this.config = parseManifest(JSON.parse(String(row?.manifest)));
      this.term();
    } catch (error) { this.close(); throw error; }
  }

  term() {
    const value = this.db.prepare('SELECT term FROM membership WHERE singleton=1').get()?.term;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Missing or invalid durable term');
    return value;
  }

  advance(term: number) {
    return this.db.prepare('UPDATE membership SET term=? WHERE singleton=1 AND term<? AND NOT EXISTS (SELECT 1 FROM revoked)').run(term, term).changes === 1;
  }

  revoked() {
    return this.db.prepare('SELECT id FROM revoked ORDER BY id').all().map(row => String(row.id));
  }

  revoke(id: string) {
    if (!this.config.members.some(n => n.id === id)) throw new Error('Unknown voter');
    this.db.prepare('INSERT OR IGNORE INTO revoked VALUES (?)').run(id);
  }

  close() { this.db.close(); }
}

/** OS-released SQLite lock, separate from the durable ballot so local owner revocation can proceed. */
export function lockRuntime(dir: string) {
  const path = join(dir, 'runtime-lock.sqlite');
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const lock = new DatabaseSync(privatePath(path));
  try { lock.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;'); }
  catch (error) { lock.close(); throw error; }
  return () => lock.close();
}
