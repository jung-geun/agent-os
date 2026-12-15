import {createHash} from 'node:crypto';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {
  SHARED_DESKTOP_PRESENCE_TTL_MS,
  SharedDesktopDocument,
  SharedDesktopOperationRequest,
  SharedDesktopPresencePost,
  applySharedOperations,
  assertScreenSharedOperations,
  defaultSharedDesktopDocument,
  normalizeSharedPresentation,
  type SharedDesktopPresence,
  type SharedDesktopSnapshot,
} from '@agent-os/contracts/shared-desktop';
import type {Database} from '@agent-os/db';

const SETTINGS_KEY = 'shared-desktop';
/** Serializes every shared-display mutation, including the first insert. */
const LOCK_ID = 43100060;
const MAX_RECENT_OPERATIONS = 128;
const MAX_PEERS = 64;

const RecentOperation = z.object({id: z.uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const StoredValue = z
  .object({document: SharedDesktopDocument, recent: z.array(RecentOperation).max(MAX_RECENT_OPERATIONS)})
  .strict();
type StoredValue = z.infer<typeof StoredValue>;

export type SharedDesktopPeerKind = 'owner' | 'screen';
export interface SharedDesktopIdentity {
  kind: SharedDesktopPeerKind;
  id: string;
}
interface Peer {
  clientId: string;
  identity: string;
  kind: SharedDesktopPeerKind;
  cursor: {x: number; y: number} | null;
  updatedAt: number;
  token: symbol;
  send: (event: SharedDesktopEventName, data: unknown) => void;
  disconnect: () => void;
}
/** `overlay` and `agent-signal` are ephemeral screen-overlay events (screen-overlay.ts); they are never stored. */
export type SharedDesktopEventName = 'snapshot' | 'presence' | 'overlay' | 'agent-signal';

function peer0(peer: Peer | undefined, event: SharedDesktopEventName, data: unknown): void {
  try {
    peer?.send(event, data);
  } catch {
    peer?.disconnect();
  }
}
const identityKey = (identity: SharedDesktopIdentity) => identity.kind + ':' + identity.id;

/**
 * Server authority for the single shared AgentOS display. The canonical
 * document lives in settings; mutations are transactional absolute operations
 * with idempotent operation ids. Forward migrations normalize retired apps.
 * Connected peers are ephemeral and exist only while their SSE stream does.
 */
export class SharedDesktopService {
  private readonly peers = new Map<string, Peer>();
  private readonly syncSources: Array<() => Array<[Exclude<SharedDesktopEventName, 'snapshot' | 'presence'>, unknown]>> = [];
  private readonly sweep: NodeJS.Timeout;
  private closed = false;
  private lastOwnerActivity = 0;
  constructor(
    private readonly db: Database,
    private readonly presenceTtlMs = SHARED_DESKTOP_PRESENCE_TTL_MS,
  ) {
    this.sweep = setInterval(() => this.expireCursors(), Math.max(250, Math.min(5000, Math.floor(presenceTtlMs / 3))));
    this.sweep.unref();
  }

  async load(): Promise<SharedDesktopSnapshot> {
    const [row] = await this.db.sql`SELECT value, revision FROM settings WHERE key=${SETTINGS_KEY}`;
    if (!row) return {revision: 0, document: defaultSharedDesktopDocument()};
    return {revision: Number(row.revision), document: this.decode(row.value).document};
  }

  async applyOperations(identity: SharedDesktopIdentity, input: unknown): Promise<SharedDesktopSnapshot> {
    this.assertOpen();
    const request = SharedDesktopOperationRequest.parse(input);
    const peer = this.peers.get(request.clientId);
    if (peer && peer.identity !== identityKey(identity)) {
      throw new AppError('forbidden', 'This shared-display client belongs to another principal', 403);
    }
    if (identity.kind === 'screen') assertScreenSharedOperations(request.operations);
    else this.lastOwnerActivity = Date.now();
    const hash = createHash('sha256').update(JSON.stringify(request.operations)).digest('hex');
    const outcome = await this.db.tx(async (sql) => {
      await sql`SELECT pg_advisory_xact_lock(${LOCK_ID})`;
      const [row] = await sql`SELECT value, revision FROM settings WHERE key=${SETTINGS_KEY} FOR UPDATE`;
      const stored: StoredValue = row ? this.decode(row.value) : {document: defaultSharedDesktopDocument(), recent: []};
      const revision = Number(row?.revision ?? 0);
      const prior = stored.recent.find((entry) => entry.id === request.operationId);
      if (prior) {
        if (prior.hash !== hash) throw new AppError('idempotency_conflict', 'Operation id was already used for different operations', 409);
        return {changed: false, snapshot: {revision, document: stored.document}};
      }
      const document = applySharedOperations(stored.document, request.operations, row === undefined);
      const changed = JSON.stringify(document) !== JSON.stringify(stored.document);
      const next: StoredValue = {document, recent: [{id: request.operationId, hash}, ...stored.recent].slice(0, MAX_RECENT_OPERATIONS)};
      if (row === undefined) {
        // Record the id even for a no-op so a lost-response retry cannot apply twice.
        await sql`INSERT INTO settings(key, value) VALUES(${SETTINGS_KEY}, ${sql.json(next)})`;
        return {changed: true, snapshot: {revision: 1, document}};
      }
      if (!changed) {
        await sql`UPDATE settings SET value=${sql.json(next)}, updated_at=now() WHERE key=${SETTINGS_KEY}`;
        return {changed: false, snapshot: {revision, document}};
      }
      const [updated] = await sql`UPDATE settings SET value=${sql.json(next)}, revision=revision+1, updated_at=now() WHERE key=${SETTINGS_KEY} RETURNING revision`;
      return {changed: true, snapshot: {revision: Number(updated!.revision), document}};
    });
    if (outcome.changed) this.broadcast('snapshot', outcome.snapshot);
    return outcome.snapshot;
  }

  /** Register one SSE stream as a peer. A reconnect by the same principal replaces its older stream. */
  join(
    clientId: string,
    identity: SharedDesktopIdentity,
    send: (event: SharedDesktopEventName, data: unknown) => void,
    disconnect: () => void,
  ): () => void {
    this.assertOpen();
    z.uuid().parse(clientId);
    const key = identityKey(identity);
    const existing = this.peers.get(clientId);
    if (existing && existing.identity !== key) throw new AppError('forbidden', 'This shared-display client belongs to another principal', 403);
    if (!existing && this.peers.size >= MAX_PEERS) throw new AppError('capacity_exceeded', 'Too many shared-display connections', 429, true);
    const token = Symbol(clientId);
    this.peers.set(clientId, {clientId, identity: key, kind: identity.kind, cursor: null, updatedAt: Date.now(), token, send, disconnect});
    existing?.disconnect();
    if (identity.kind === 'owner') for (const source of this.syncSources) for (const [name, data] of source()) peer0(this.peers.get(clientId), name, data);
    this.broadcastPresence();
    return () => {
      if (this.peers.get(clientId)?.token !== token) return;
      this.peers.delete(clientId);
      this.broadcastPresence();
    };
  }

  setPresence(identity: SharedDesktopIdentity, input: unknown): SharedDesktopPresence[] {
    this.assertOpen();
    const {clientId, cursor} = SharedDesktopPresencePost.parse(input);
    const peer = this.peers.get(clientId);
    if (!peer || peer.identity !== identityKey(identity)) {
      throw new AppError('stale_execution_epoch', 'Presence requires an active shared-display connection', 409);
    }
    const changed = peer.cursor?.x !== cursor?.x || peer.cursor?.y !== cursor?.y;
    if (changed && cursor !== null && peer.kind === 'owner') this.lastOwnerActivity = Date.now();
    peer.cursor = cursor;
    peer.updatedAt = Date.now();
    if (changed) this.broadcastPresence();
    return this.presence();
  }

  /** When a person last moved their pointer on, or changed, the shared desktop (ms; 0 = never). An agent batch pauses for it. */
  ownerActivityAt(): number {
    return this.lastOwnerActivity;
  }

  presence(): SharedDesktopPresence[] {
    return [...this.peers.values()].map((peer) => ({
      clientId: peer.clientId,
      kind: peer.kind,
      cursor: peer.cursor,
      updatedAt: new Date(peer.updatedAt).toISOString(),
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweep);
    const peers = [...this.peers.values()];
    this.peers.clear();
    for (const peer of peers) peer.disconnect();
  }

  private expireCursors(): void {
    const now = Date.now();
    let changed = false;
    for (const peer of this.peers.values()) {
      if (peer.cursor !== null && now - peer.updatedAt > this.presenceTtlMs) {
        peer.cursor = null;
        changed = true;
      }
    }
    if (changed) this.broadcastPresence();
  }

  private broadcastPresence(): void {
    this.broadcast('presence', {peers: this.presence()});
  }

  /** Ephemeral events for owner connections (overlay layer); screen principals never receive them. */
  emit(event: Exclude<SharedDesktopEventName, 'snapshot' | 'presence'>, data: unknown): void {
    this.broadcast(event, data, true);
  }

  /** Events a newly joined owner connection receives once (the overlay layer's still-visible drawings). */
  addSyncSource(source: () => Array<[Exclude<SharedDesktopEventName, 'snapshot' | 'presence'>, unknown]>): void {
    this.syncSources.push(source);
  }

  private broadcast(event: SharedDesktopEventName, data: unknown, ownersOnly = false): void {
    for (const peer of [...this.peers.values()]) {
      if (ownersOnly && peer.kind !== 'owner') continue;
      try {
        peer.send(event, data);
      } catch {
        // A stalled or dead stream is disconnected; its client reconnects to a fresh snapshot.
        peer.disconnect();
      }
    }
  }

  private decode(value: unknown): StoredValue {
    const candidate = value && typeof value === 'object' && !Array.isArray(value) && 'document' in value ? {...value, document: normalizeSharedPresentation(value.document)} : value;
    const stored = StoredValue.safeParse(candidate);
    if (!stored.success) throw new AppError('internal', 'Shared desktop document is corrupt', 500);
    return stored.data;
  }

  private assertOpen(): void {
    if (this.closed) throw new AppError('service_unavailable', 'Shared desktop service is closed', 503);
  }
}
