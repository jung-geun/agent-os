import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '@agent-os/contracts';
import type { Database } from '@agent-os/db';
import type { AuthService } from './auth.ts';
import { requestHeaders } from './settings.ts';
import {previewDiskCleanup,applyDiskCleanup,secureCacheCleanupBinary,legacyCleanupBlock,cleanupCustodyRecord,CleanupCustodyRecord,type DiskCleanupPlan,type DiskCleanupPreview,type DiskCleanupResult} from './system-memory-cleanup.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {shellScopeAllowed} from '@agent-os/contracts/host-approvals';
import {hostPolicy} from './host-approval-policy.ts';
import {payloadHash} from '@agent-os/contracts/security';

export type SystemMemoryAction = 'sync' | 'purge' | 'cleanup';
export type SystemMemoryOutcome = 'completed' | 'declined' | 'failed' | 'uncertain';
export interface SystemMemoryOperation {
  id: string;
  action: SystemMemoryAction;
  state: 'running' | SystemMemoryOutcome;
  startedAt: string;
  finishedAt?: string;
  acknowledgedAt?: string;
  message: string;
  disk?: DiskCleanupResult;
  selection?: {previewId:string;path:string;selectedFiles:number;selectedBytes:number;quarantinePath?:string;recoveryUrl?:string};
}
export interface SystemMemoryStatus {
  platform: string;
  scope: 'control-host';
  busy: boolean;
  legacyCleanupBlock?: string|null;
  actions: { action: SystemMemoryAction; available: boolean; requiresHostAdministrator: boolean; unavailableReason: string | null }[];
  operation: SystemMemoryOperation | null;
}
interface CommandSpec {
  file: string;
  args: readonly string[];
  timeout: number;
}
interface CommandResult { outcome: SystemMemoryOutcome }
const commands: Record<Exclude<SystemMemoryAction,'cleanup'>, CommandSpec> = {
  sync: { file: '/bin/sync', args: [], timeout: 30_000 },
  purge: {
    file: '/usr/bin/sudo',
    args: ['-n', '/usr/sbin/purge'],
    timeout: 50_000,
  },
};
const RequestBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('sync'), confirmation: z.literal('SYNC_MAC_HOST') }).strict(),
  z.object({ action: z.literal('purge'), confirmation: z.literal('PURGE_MAC_HOST') }).strict(),
  z.object({ action: z.literal('cleanup'), previewId: z.uuid(), confirmation: z.literal('DELETE_SELECTED_MAC_CACHE') }).strict(),
]);
const AcknowledgeBody = z.object({ operationId: z.uuid(), confirmation: z.literal('ACKNOWLEDGE_UNCERTAIN_MAC_HOST') }).strict();
const StoredOperation = z.object({
  id: z.uuid(), observerId: z.uuid(), action: z.enum(['sync', 'purge', 'cleanup']),
  state: z.enum(['running', 'completed', 'declined', 'failed', 'uncertain']),
  startedAt: z.iso.datetime(), finishedAt: z.iso.datetime().optional(),
  acknowledgedAt: z.iso.datetime().optional(),
  disk: z.object({selectedFiles:z.number(),selectedBytes:z.number(),removedFiles:z.number(),removedAllocatedBytes:z.number(),skippedFiles:z.number(),failedFiles:z.number(),retainedFiles:z.number().int().nonnegative().optional(),quarantinePath:z.string().nullable().optional(),retainedEntries:z.array(z.object({entry:z.string(),originalRelativePath:z.string()}).strict()).optional(),immediateAvailableBeforeBytes:z.number(),immediateAvailableAfterBytes:z.number(),observedAvailableDeltaBytes:z.number(),note:z.string()}).strict().optional(),
  selection:z.object({previewId:z.uuid(),path:z.string(),selectedFiles:z.number().int().nonnegative(),selectedBytes:z.number().nonnegative(),quarantinePath:z.string().optional(),recoveryUrl:z.string().optional()}).strict().optional(),
}).strict();
type StoredOperation = z.infer<typeof StoredOperation>;
const journalKey = 'system-memory-host-operation';
const messages: Record<SystemMemoryOutcome, string> = {
  completed: 'The host command completed. This does not guarantee that RAM was freed; refresh the actual host metrics.',
  declined: 'The host administrator declined or cancelled a prior macOS authorization dialog.',
  failed: 'The host command failed. Purge requires pre-authorized noninteractive host privileges; no password dialog is opened and no amount of freed memory is claimed.',
  uncertain: 'The host command outcome is unknown. Stopping the observer does not prove privileged purge stopped. Further actions remain blocked across Control restarts; the host operator must establish the actual command outcome before any journal reconciliation.',
};
function executable(file: string): boolean {
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
}
/** Only these immutable host commands reach execFile; request data is never a subprocess argument. */
export function executeSystemMemoryCommand(action: SystemMemoryAction, onFailure?: (diagnostic: { code: string | number | null; signal: string | null; stderr: string }) => void): Promise<CommandResult> {
  if(action==='cleanup') throw new AppError('invalid_input','Disk cleanup requires a retained confirmed preview',422);
  const command = commands[action];
  const { promise, resolve } = Promise.withResolvers<CommandResult>();
  execFile(command.file, [...command.args], {
    timeout: command.timeout, killSignal: 'SIGKILL', maxBuffer: 8192,
    encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
  }, (error, _stdout, stderr) => {
    if (!error) { resolve({ outcome: 'completed' }); return; }
    // Optional host-operator diagnostics never enter HTTP responses or notifications.
    try { onFailure?.({ code: error.code ?? null, signal: error.signal ?? null, stderr: String(stderr).slice(0, 8192) }); } catch { /* A diagnostic observer cannot change command settlement. */ }
    // A timed-out privileged command may outlive its observer; never claim it stopped.
    if (error.killed || error.signal || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      resolve({ outcome: 'uncertain' }); return;
    }
    resolve({ outcome: 'failed' });
  });
  return promise;
}

export class SystemMemoryService {
  private operation: StoredOperation | null = null;
  private readonly observerId = randomUUID();
  private closing = false;
  private paused = false;
  private closingTask: Promise<SystemMemoryStatus> | null = null;
  private admission: Promise<void> | null = null;
  private pending: Promise<void> | null = null;
  private readonly db: Database;
  private readonly platform: string;
  private readonly hasExecutable: (path: string) => boolean;
  private readonly execute: (action: SystemMemoryAction) => Promise<CommandResult>;
  private preview: DiskCleanupPlan | null = null;
  private readonly previewCleanup: typeof previewDiskCleanup;
  private readonly applyCleanup: typeof applyDiskCleanup;
  private readonly privateDir?:string;
  constructor(options: {
    db: Database;
    privateDir?:string;
    platform?: string;
    hasExecutable?: (path: string) => boolean;
    execute?: (action: SystemMemoryAction) => Promise<CommandResult>;
    previewCleanup?: typeof previewDiskCleanup;
    applyCleanup?: typeof applyDiskCleanup;
  }) {
    this.db = options.db;
    this.privateDir=options.privateDir;
    this.platform = options.platform ?? process.platform;
    this.hasExecutable = options.hasExecutable ?? executable;
    this.execute = options.execute ?? executeSystemMemoryCommand;
    this.previewCleanup=options.previewCleanup??previewDiskCleanup;this.applyCleanup=options.applyCleanup??applyDiskCleanup;
  }
  private decode(value: unknown): StoredOperation | null {
    if (value === undefined) return null;
    const result = StoredOperation.safeParse(value);
    if (!result.success) throw new AppError('operation_uncertain', 'The durable host memory journal could not be verified; no action is allowed', 503);
    return result.data;
  }
  private snapshot(stored: StoredOperation | null): SystemMemoryStatus {
    // GET never rewrites a running record. A different observer cannot prove its outcome.
    const state = stored?.state === 'running' && (stored.observerId !== this.observerId || this.operation?.state === 'uncertain') ? 'uncertain' : stored?.state;
    const operation: SystemMemoryOperation | null = stored && state ? {
      id: stored.id, action: stored.action, state, startedAt: stored.startedAt,
      ...(stored.finishedAt ? { finishedAt: stored.finishedAt } : {}),
      ...(stored.acknowledgedAt ? { acknowledgedAt: stored.acknowledgedAt } : {}),
      ...(stored.disk ? {disk:stored.disk} : {}),
      ...(stored.selection ? {selection:stored.selection} : {}),
      message: stored.acknowledgedAt ? 'The owner acknowledged the uncertain outcome after checking the host. This is not proof that the operation stopped, completed, or freed resources. The original uncertain operation and acknowledgment remain in durable history.' : stored.action==='cleanup'
        ? state==='running' ? 'Deleting only the exact confirmed npm content-cache files. Closing this window does not cancel the operation.'
          : state==='completed' ? 'Selected cache deletion finished. Consult removed, skipped and failed file counts; allocated bytes are not proof of space actually freed.'
          : state==='uncertain' ? 'Disk cleanup completion could not be recorded. Some selected files may have been removed. Further host actions remain blocked until the owner checks and acknowledges this exact operation; no automatic retry is performed.'
          : 'Selected cache cleanup failed or was refused. Consult any recorded file counts; no broader cleanup or automatic retry is performed.'
        : state === 'running' ? stored.action === 'purge' ? 'Cache cleanup request accepted. The host executes the fixed purge command noninteractively; permission failure is reported later without a password dialog.' : 'Synchronizing host filesystem writes. This is not a RAM-free operation.' : messages[state],
    } : null;
    return {
      platform: this.platform, scope: 'control-host' as const,
      busy: this.closing || this.paused || operation?.state === 'running' || operation?.state === 'uncertain' && !operation.acknowledgedAt,
      actions: (['sync', 'purge', 'cleanup'] as const).map(action => {
        const available = this.platform === 'darwin' && this.hasExecutable(action==='cleanup'?secureCacheCleanupBinary:commands[action].file) && (action !== 'purge' || this.hasExecutable('/usr/sbin/purge'));
        return { action, available, requiresHostAdministrator: action === 'purge', unavailableReason: available ? null : this.platform !== 'darwin' ? 'Only the macOS Control host is supported. No VM or container action is available.' : action==='cleanup'?'Secure native cache helper is unavailable. Install the hash-checked release binary .build/metrics/cache-cleanup; no pathname deletion fallback is allowed.':'The fixed macOS host executable is unavailable.' };
      }),
      operation,
    };
  }
  async status() {
    const [row] = await this.db.sql`SELECT value FROM settings WHERE key=${journalKey}`;
    const current=this.snapshot(this.decode(row?.value)),block=this.privateDir?await legacyCleanupBlock(this.privateDir):null;
    return {...current,busy:current.busy||block!==null,legacyCleanupBlock:block};
  }
  async cleanupRecovery(operationId:string){
    const id=z.uuid().parse(operationId),[row]=await this.db.sql`SELECT value FROM settings WHERE key=${'system-memory-host-custody:'+id}`;
    if(!row)throw new AppError('not_found','No durable cleanup custody record exists for this operation',404);
    const record=CleanupCustodyRecord.parse(row.value);
    if(record.operationId!==id)throw new AppError('operation_uncertain','Cleanup custody identity does not match the requested operation',503);
    return record;
  }
  async diskPreview(): Promise<DiskCleanupPreview> {
    if((await this.status()).busy)throw new AppError('conflict','Host resource actions are blocked; resolve the current operation first',409);
    if(this.platform!=='darwin')throw new AppError('unavailable','Disk cleanup supports only the macOS Control host',503);
    if(!this.snapshot(null).actions.find(item=>item.action==='cleanup')?.available)throw new AppError('cleanup_unavailable','Secure native cache helper is unavailable; install the hash-checked release binary .build/metrics/cache-cleanup',503);
    const plan=await this.previewCleanup();
    if((await this.status()).busy)throw new AppError('conflict','Host resource action admission changed during preview',409);
    this.preview=plan;return plan.preview;
  }
  async start(input: unknown) {
    const parsed = RequestBody.parse(input), {action}=parsed;
    const plan=action==='cleanup'?this.preview:null;
    if(action==='cleanup'&&(!plan||parsed.action!=='cleanup'||parsed.previewId!==plan.preview.id||Date.now()>Date.parse(plan.preview.expiresAt)))throw new AppError('cleanup_expired','Generate and explicitly confirm a fresh cache preview',409);
    if (this.closing) throw new AppError('unavailable', 'Host memory management is shutting down', 503);
    if (this.paused) throw new AppError('unavailable', 'Host memory management is paused for maintenance', 503);
    if (this.admission) throw new AppError('conflict', 'A host memory action is being admitted', 409);
    if (!this.snapshot(null).actions.find(item => item.action === action)?.available) throw new AppError('unavailable', 'This fixed macOS host action is unavailable', 503);
    const admitted = Promise.withResolvers<void>();
    this.admission = admitted.promise;
    try {
      const id=randomUUID(),custody=plan?cleanupCustodyRecord(plan,id):null;
      const operation: StoredOperation = { id, observerId: this.observerId, action, state: 'running', startedAt: new Date().toISOString(),...(plan&&custody?{selection:{previewId:plan.preview.id,path:plan.preview.path,selectedFiles:plan.preview.selectedFiles,selectedBytes:plan.preview.selectedBytes,quarantinePath:custody.quarantinePath,recoveryUrl:'/api/system/memory/cleanup/recovery/'+id}}:{}) };
      await this.db.tx(async sql => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${journalKey},0))`;
        const [row] = await sql`SELECT value FROM settings WHERE key=${journalKey} FOR UPDATE`;
        const prior = this.decode(row?.value);
        if (prior?.state === 'running' || prior?.state === 'uncertain' && !prior.acknowledgedAt) throw new AppError('conflict', 'A durable host memory operation is running or has an uncertain outcome', 409);
        const legacyBlock=this.privateDir?await legacyCleanupBlock(this.privateDir):null;
        if(legacyBlock)throw new AppError('cleanup_legacy_uncertain',legacyBlock,409);
        if (this.closing) throw new AppError('unavailable', 'Host memory management is shutting down', 503);
        if (this.paused) throw new AppError('unavailable', 'Host memory management is paused for maintenance', 503);
        // Immutable recovery identity + every original name commit before any native custody.
        if(custody)await sql`INSERT INTO settings(key,value) VALUES(${'system-memory-host-custody:'+id},${sql.json(custody)})`;
        await sql`INSERT INTO settings(key,value) VALUES(${journalKey},${sql.json(operation)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1,updated_at=now()`;
      });
      // The committed claim always precedes the command, including a crash in this gap.
      this.operation = operation;
      if(action==='cleanup')this.preview=null;
      this.pending = this.observe(operation,plan);
      return this.snapshot(operation);
    } finally { this.admission = null; admitted.resolve(); }
  }
  async acknowledge(input: unknown) {
    const { operationId } = AcknowledgeBody.parse(input);
    if (this.closing || this.paused) throw new AppError('unavailable', 'Host memory management is paused or shutting down', 503);
    if (this.admission) throw new AppError('conflict', 'A host memory action is being admitted', 409);
    const admitted = Promise.withResolvers<void>();
    this.admission = admitted.promise;
    try {
      const acknowledged = await this.db.tx(async sql => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${journalKey},0))`;
        const [row] = await sql`SELECT value FROM settings WHERE key=${journalKey} FOR UPDATE`;
        const prior = this.decode(row?.value);
        if (!prior || prior.id !== operationId || this.snapshot(prior).operation?.state !== 'uncertain') throw new AppError('conflict', 'Only the exact uncertain host memory operation can be acknowledged', 409);
        if (this.closing || this.paused) throw new AppError('unavailable', 'Host memory management is paused or shutting down', 503);
        if (prior.acknowledgedAt) return prior;
        const acknowledgedAt = new Date().toISOString();
        const record: StoredOperation = { ...prior, state: 'uncertain', acknowledgedAt };
        // Preserve original evidence separately before a future command replaces the active slot.
        await sql`INSERT INTO settings(key,value) VALUES(${'system-memory-host-history:'+prior.id},${sql.json({ operation: prior, acknowledgment: { acknowledgedAt, provesCompletion: false, provesStopped: false } })}) ON CONFLICT(key) DO NOTHING`;
        await sql`UPDATE settings SET value=${sql.json(record)},revision=revision+1,updated_at=now() WHERE key=${journalKey}`;
        return record;
      });
      this.operation = acknowledged;
      return this.snapshot(acknowledged);
    } finally { this.admission = null; admitted.resolve(); }
  }
  private async observe(operation: StoredOperation,plan:DiskCleanupPlan|null=null) {
    let outcome: SystemMemoryOutcome,disk:DiskCleanupResult|undefined;
    try {
      if(operation.action==='cleanup'){
        if(!plan)throw Error('Missing retained cleanup preview');
        disk=await this.applyCleanup(plan);outcome=disk.failedFiles?'failed':'completed';
      }else outcome = (await this.execute(operation.action)).outcome;
    } catch(error) { outcome = error instanceof AppError ? 'failed' : 'uncertain'; }
    const finished: StoredOperation = { ...operation, state: outcome, finishedAt: new Date().toISOString(),...(disk?{disk}:{}) };
    try {
      const rows = await this.db.sql`UPDATE settings SET value=${this.db.sql.json(finished)},revision=revision+1,updated_at=now() WHERE key=${journalKey} AND value->>'id'=${operation.id} AND value->>'observerId'=${this.observerId} AND value->>'state'='running' RETURNING key`;
      if (!rows.length) throw new Error('Journal ownership changed');
      this.operation = finished;
    } catch {
      // The durable running claim stays closed if completion cannot be committed.
      this.operation = { ...operation, state: 'uncertain' };
    }
  }
  async pause(): Promise<void> {
    // Fence synchronously before joining any in-flight admission or observer.
    this.paused = true;
    await this.admission;
    await this.pending;
  }
  async resume(): Promise<void> {
    if (this.closing) throw new AppError('unavailable', 'Host memory management is shutting down', 503);
    // Only reopen the maintenance fence; durable running/uncertain claims stay locked.
    this.paused = false;
  }
  /** Join once before DB shutdown; repeat callers use exactly the retained settlement. */
  close() {
    if (this.closingTask) return this.closingTask;
    this.closing = true;
    this.paused = true;
    this.closingTask = (async () => {
      await this.admission;
      await this.pending;
      return this.status();
    })();
    return this.closingTask;
  }
}

export function registerSystemMemoryRoutes(app: FastifyInstance, { auth, origin, db, privateDir, service = new SystemMemoryService({ db,privateDir }) }: {
  auth: Pick<AuthService, 'ownerPrincipal' | 'requireOwnerMutation'>;
  origin: string;
  db: Database;
  privateDir:string;
  service?: SystemMemoryService;
}): SystemMemoryService {
  const host = new URL(origin).host;
  async function authorize(request: FastifyRequest, mutation: boolean) {
    const headers = requestHeaders(request);
    // This marker is attached only by the server's exact actor/body approval gate, never by a request field.
    const scopedSync=mutation&&Boolean(currentAgentAuthority()?.hostScopeId)&&shellScopeAllowed(request.method,request.url.split('?')[0]!,request.body);
    if (request.headers.host !== host || request.headers['sec-fetch-site'] === 'cross-site' ||
        request.headers.origin !== undefined && request.headers.origin !== origin || headers.has('authorization')&&!scopedSync) {
      throw new AppError('forbidden', 'Same-origin owner host request required', 403);
    }
    const owner = await (mutation ? auth.requireOwnerMutation(headers) : auth.ownerPrincipal(headers));
    if (owner.kind !== 'owner'||mutation&&owner.delegated&&!scopedSync) throw new AppError('forbidden', 'Host memory management requires the owner or an exact preapproved sync scope', 403);
    z.object({}).strict().parse(request.query);
  }
  const options = { bodyLimit: 1024, logLevel: 'silent' as const, onRequest: async (_request: FastifyRequest, reply: { header(name: string, value: string): unknown }) => { reply.header('cache-control', 'no-store'); } };
  app.get('/api/system/memory', options, async request => { await authorize(request, false); return service.status(); });
  app.get('/api/system/memory/cleanup/recovery/:operationId',options,async(request,reply)=>{
    await authorize(request,false);
    const {operationId}=z.object({operationId:z.uuid()}).strict().parse(request.params),record=await service.cleanupRecovery(operationId);
    return reply.header('content-disposition','attachment; filename="cleanup-recovery-'+operationId+'.json"').send(record);
  });
  app.post('/api/system/memory/cleanup/preview', options, async request => {
    await authorize(request,true);z.object({}).strict().parse(request.body);return service.diskPreview();
  });
  app.post('/api/system/memory', options, async (request, reply) => {
    const authority=currentAgentAuthority();
    if(authority?.hostScopeId){const accepted=await db.tx(async sql=>{
      // Hold policy/scope admission through the durable native-command acceptance, so a concurrent
      // owner mode change or revocation cannot race a previously validated agent request.
      const policy=await hostPolicy(sql),[scope]=await sql`SELECT id FROM agent_host_scopes WHERE id=${authority.hostScopeId!} AND actor=${sql.json(authority.actor)} AND input_hash=${payloadHash(request.body)} AND revoked_at IS NULL AND expires_at>now() FOR SHARE`;
      if(policy.mode!=='automatic'||!scope||!shellScopeAllowed(request.method,request.url.split('?')[0]!,request.body))throw new AppError('forbidden','Automatic sync approval expired, changed or was revoked',403);
      await authorize(request,true);
      return service.start(request.body);
    });return reply.code(202).send(accepted);}
    await authorize(request, true);
    return reply.code(202).send(await service.start(request.body));
  });
  app.post('/api/system/memory/acknowledge', options, async (request, reply) => {
    await authorize(request, true);
    return reply.send(await service.acknowledge(request.body));
  });
  app.addHook('preClose', async () => {
    const status = await service.close();
    if (status.operation?.state === 'uncertain') app.log.warn({ operationId: status.operation.id, action: status.operation.action }, 'Host memory command outcome uncertain; privileged work may still be active on the Mac');
  });
  return service;
}
