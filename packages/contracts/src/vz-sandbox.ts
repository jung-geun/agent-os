import { z } from 'zod';

const gib = 1024 ** 3;
export const VzVmState = z.enum(['stopped', 'starting', 'running', 'stopping', 'error']);
export type VzVmState = z.infer<typeof VzVmState>;
/** Owner/agent creation always clones the host's single default base computer. */
export const VzSandboxSpec = z.object({
  id: z.string().uuid(), name: z.string().trim().min(1).max(100),
}).strict();
export type VzSandboxSpec = z.infer<typeof VzSandboxSpec>;
export const VzCapacity = z.object({
  hostSupported: z.boolean(), runtimeAvailable: z.boolean(), pressureLevel: z.union([z.literal(1), z.literal(2), z.literal(4)]).nullable(),
  freeMemoryBytes: z.number().int().nonnegative(), freeDiskBytes: z.number().int().nonnegative(),
  requestedMemoryBytes: z.number().int().nonnegative(), requiredMemoryBytes: z.number().int().nonnegative(),
  activeSlots: z.number().int().nonnegative(), maxSlots: z.number().int().positive(), admitted: z.boolean(), reason: z.string().optional(),
}).strict();
export type VzCapacity = z.infer<typeof VzCapacity>;
export const VzBaseImage = z.object({id: z.string().uuid(), name: z.string(), platform: z.enum(['macos', 'linux']).optional(), cpuCount: z.number().int(), memoryBytes: z.number().int().min(2 * gib), diskSizeBytes: z.number().int(), createdAt: z.string().datetime()}).strict().superRefine((image, context) => {
  if (image.platform !== 'linux' && image.memoryBytes < 4 * gib) context.addIssue({code: 'custom', path: ['memoryBytes'], message: 'macOS base computers require at least 4 GiB'});
});
export type VzBaseImage = z.infer<typeof VzBaseImage>;
/** One-time stock macOS base preparation. Phases are observed facts, never forecasts. */
export const VzBaseSetupPhase = z.enum(['downloading', 'installing', 'first_boot', 'attesting', 'bootstrapping', 'finalizing', 'ready', 'failed', 'cancelled']);
export type VzBaseSetupPhase = z.infer<typeof VzBaseSetupPhase>;
export const VzFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
export const VzBaseSetup = z.object({
  id: z.string().uuid(), phase: VzBaseSetupPhase, requestedBy: z.enum(['owner', 'agent']),
  progress: z.number().min(0).max(1).nullable(), buildVersion: z.string().nullable(),
  screen: z.boolean(), error: z.string().nullable(), startedAt: z.string().datetime(), updatedAt: z.string().datetime(),
}).strict();
export type VzBaseSetup = z.infer<typeof VzBaseSetup>;
export const VzBaseStatus = z.object({
  state: z.enum(['ready', 'absent', 'preparing']), image: VzBaseImage.nullable(), setup: VzBaseSetup.nullable(),
  /** False when the platform base is supplied by the host operator (Linux image), not AgentOS. */
  setupSupported: z.boolean(),
  /** Exact current reason a new setup or computer cannot start; null only when nothing is known to block it. */
  blocker: z.string().nullable(),
}).strict();
export type VzBaseStatus = z.infer<typeof VzBaseStatus>;
export const VzSandboxStatus = z.object({
  id: z.string().uuid(), name: z.string(), baseImage: z.string().uuid(), state: VzVmState,
  platform: z.enum(['macos', 'linux']).optional(), runtimeKind: z.enum(['vz', 'container']).optional(),
  cpuCount: z.number().int(), memoryBytes: z.number().int(), diskSizeBytes: z.number().int(),
  ipAddress: z.string().nullable(), sshPort: z.number().int().nullable(),
  startedAt: z.string().datetime().nullable(), error: z.string().nullable(),
}).strict();
export type VzSandboxStatus = z.infer<typeof VzSandboxStatus>;
export const VzSandboxList = z.object({platform: z.enum(['macos', 'linux']).optional(), runtimeKind: z.enum(['vz', 'container']).optional(), capacity: VzCapacity, items: z.array(VzSandboxStatus), base: VzBaseStatus}).strict();
export type VzSandboxList = z.infer<typeof VzSandboxList>;
export const VzSandboxAction = z.object({action: z.enum(['start', 'stop', 'restart']), leaseId: z.string().uuid().optional(), expectedEpoch: z.number().int().nonnegative().optional()}).strict();
export type VzSandboxAction = z.infer<typeof VzSandboxAction>;
export const VzLeaseApproval = z.object({
  actor: z.object({kind: z.enum(['main', 'subagent']), id: z.string().min(1).max(1024)}).strict(),
  // exec includes full guest administration and assigned start/stop/restart.
  // Screenshot/input-only assignments never authorize guest lifecycle changes.
  // Explicit null persists until owner/source revocation; omission retains the finite API default.
  permissions: z.array(z.enum(['exec', 'screenshot', 'input'])).min(1).max(3), ttlSeconds: z.number().int().min(1).max(3600).nullable().default(300),
}).strict();
export type VzLeaseApproval = z.infer<typeof VzLeaseApproval>;
export const VzLease = z.object({id: z.string().uuid(), sandboxId: z.string().uuid(), actor: VzLeaseApproval.shape.actor, permissions: VzLeaseApproval.shape.permissions, expiresAt: z.string().datetime().nullable(), revokedAt: z.string().datetime().nullable()}).strict();
export type VzLease = z.infer<typeof VzLease>;
export const VzController = z.enum(['agent', 'owner', 'transition']);
export const VzControlRequest = z.object({action: z.enum(['takeover', 'release']), expectedEpoch: z.number().int().nonnegative()}).strict();
const VzImage = z.object({mimeType: z.literal('image/png'), data: z.string(), width: z.number().int().positive(), height: z.number().int().positive(), capturedAt: z.string().datetime()}).strict();
export const VzMonitor = z.object({
  sandbox: VzSandboxStatus, platform: z.enum(['macos', 'linux']), runtimeKind: z.enum(['vz', 'container']),
  logicalWidth: z.literal(1280), logicalHeight: z.literal(800),
  control: z.object({mode: VzController, epoch: z.number().int().nonnegative()}).strict(),
  image: VzImage.nullable(),
}).strict();
export type VzMonitor = z.infer<typeof VzMonitor>;
export const VzExecRequest = z.object({leaseId: z.string().uuid().optional(), expectedEpoch: z.number().int().nonnegative().optional(), command: z.string().min(1).max(65536), timeoutMs: z.number().int().min(1).max(120000).default(30000)}).strict();
export type VzExecRequest = z.infer<typeof VzExecRequest>;
export const VzExecResult = z.object({operationId: z.string().uuid(), stdout: z.string(), stderr: z.string(), exitCode: z.number().int().nullable(), signal: z.string().nullable()}).strict();
export type VzExecResult = z.infer<typeof VzExecResult>;
export const VzScreenshotRequest = z.object({leaseId: z.string().uuid().optional(), expectedEpoch: z.number().int().nonnegative().optional()}).strict();
export const VzScreenshotResult = z.object({mimeType: z.literal('image/png'), data: z.string().max(24 * 1024 * 1024)}).strict();
const point = {x: z.number().finite().min(0).lt(1280), y: z.number().finite().min(0).lt(800)};
const VzClickInput = z.object({kind: z.literal('click'), ...point, button: z.enum(['left', 'right']).optional(), clicks: z.union([z.literal(1), z.literal(2)]).optional()}).strict();
const VzMoveInput = z.object({kind: z.literal('move'), ...point}).strict();
const VzDragInput = z.object({kind: z.literal('drag'), start: z.object(point).strict(), ...point}).strict();
const VzKeyInput = z.object({kind: z.literal('key'), key: z.enum(['enter', 'tab', 'escape', 'backspace', 'cmd+a', 'cmd+c', 'cmd+v', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'delete', 'home', 'end', 'pageup', 'pagedown', 'cmd+space', 'cmd+l', 'cmd+w', 'cmd+q', 'cmd+tab', 'ctrl+c', 'shift+tab'])}).strict();
const VzScrollInput = z.object({kind: z.literal('scroll'), deltaY: z.number().finite().min(-1000).max(1000)}).strict();
export const VzInput = z.discriminatedUnion('kind', [VzClickInput, VzMoveInput, VzDragInput, z.object({kind: z.literal('type'), text: z.string().min(1).max(4096)}).strict(), VzKeyInput, VzScrollInput]);
export const VzInputRequest = z.object({leaseId: z.string().uuid().optional(), expectedEpoch: z.number().int().nonnegative().optional(), input: VzInput}).strict();
export type VzInputRequest = z.infer<typeof VzInputRequest>;
/** One step of an agent input batch: a guest input, or a wait handled by Control (computer-batch.ts). */
export const VzInputStep = z.discriminatedUnion('kind', [...VzInput.options, z.object({kind: z.literal('wait'), ms: z.number().int().min(1).max(10000)}).strict()]);
export type VzInputStep = z.infer<typeof VzInputStep>;
export const maxVzInputSteps = 20;
export const VzBaseSetupRequest = z.discriminatedUnion('action', [
  z.object({action: z.literal('start')}).strict(),
  z.object({action: z.literal('cancel'), setupId: z.string().uuid()}).strict(),
]);
export type VzBaseSetupRequest = z.infer<typeof VzBaseSetupRequest>;
export const VzBaseScreen = z.object({setupId: z.string().uuid(), image: VzImage.nullable()}).strict();
export type VzBaseScreen = z.infer<typeof VzBaseScreen>;
export const VzProvisionRequest = z.object({name: z.string().trim().min(1).max(100).optional()}).strict();
export const VzProvisionResult = z.discriminatedUnion('status', [
  z.object({status: z.literal('ready'), sandbox: VzSandboxStatus, lease: VzLease}).strict(),
  // Nothing was allocated. setup reports the real one-time preparation progress, if any.
  z.object({status: z.literal('needs_base_setup'), base: VzBaseStatus, message: z.string()}).strict(),
]);
export type VzProvisionResult = z.infer<typeof VzProvisionResult>;
export const VzAgentAction = z.discriminatedUnion('action', [
  z.object({action: z.literal('list')}).strict(),
  VzProvisionRequest.extend({action: z.literal('provision')}),
  z.object({action: z.literal('status'), id: z.string().uuid()}).strict(),
  z.object({action: z.literal('start'), id: z.string().uuid(), leaseId: z.string().uuid()}).strict(),
  z.object({action: z.literal('stop'), id: z.string().uuid(), leaseId: z.string().uuid()}).strict(),
  z.object({action: z.literal('restart'), id: z.string().uuid(), leaseId: z.string().uuid()}).strict(),
  VzExecRequest.omit({expectedEpoch: true}).extend({action: z.literal('exec'), id: z.string().uuid(), leaseId: z.string().uuid()}),
  VzScreenshotRequest.omit({expectedEpoch: true}).extend({action: z.literal('screenshot'), id: z.string().uuid(), leaseId: z.string().uuid()}),
  // One input, or a batch of up to maxVzInputSteps (actions); exactly one of the two.
  z.object({action: z.literal('input'), id: z.string().uuid(), leaseId: z.string().uuid(), input: VzInput.optional(), actions: z.array(VzInputStep).min(1).max(maxVzInputSteps).optional()}).strict()
    .refine(value => (value.input === undefined) !== (value.actions === undefined), 'Send either input or actions'),
]);
export type VzAgentAction = z.infer<typeof VzAgentAction>;
