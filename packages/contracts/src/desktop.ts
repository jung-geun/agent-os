import { z } from 'zod';

const identity = z.string().min(1).max(1024);
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const clientId = z.uuid();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const DesktopDesired = z.enum(['running', 'stopped']);
export const DesktopObserved = z.enum(['unallocated', 'starting', 'ready', 'stopped', 'reconciling', 'error']);
export const DesktopMode = z.enum(['paused', 'agent', 'owner', 'transition', 'uncertain']);
export const DesktopOperationState = z.enum(['running', 'succeeded', 'failed', 'cancelled', 'uncertain']);
export const DesktopError = z.object({ code: z.string().min(1).max(100), message: z.string().max(2000) }).strict();
export const DesktopStatus = z.object({
  id: z.uuid(), mainId: z.uuid().nullable(), desired: DesktopDesired, observed: DesktopObserved,
  generation: counter, controlEpoch: counter, mode: DesktopMode,
  controllerClientId: clientId.nullable(), nativeSessionKey: identity.nullable(),
  nativeSessionId: identity.nullable(), nativeExecutionRunId: identity.nullable(), lastError: DesktopError.nullable(),
  leaseAgentId: z.uuid().nullable().default(null), leaseGrantedAt: z.iso.datetime().nullable().default(null),
}).strict();
export type DesktopStatus = z.infer<typeof DesktopStatus>;
export const DesktopAction = z.object({ action: z.enum(['start', 'stop']) }).strict();
export const DesktopViewerCreate = z.object({ clientId }).strict();
export const DesktopViewerGrant = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), clientId, desktopId: z.uuid(), generation: counter, controlEpoch: counter,
}).strict();
export type DesktopViewerGrant = z.infer<typeof DesktopViewerGrant>;
export const DesktopViewerIdentity = z.object({
  clientId, desktopId: z.uuid(), generation: counter, controlEpoch: counter, role: z.enum(['viewer', 'controller']),
}).strict();
export type DesktopViewerIdentity = z.infer<typeof DesktopViewerIdentity>;
export const DesktopAutomationGrant = z.object({
  sessionKey: identity, sessionId: identity, controlEpoch: counter, grantedAt: z.iso.datetime(),
}).strict();
export type DesktopAutomationGrant = z.infer<typeof DesktopAutomationGrant>;
export const DesktopControl = z.discriminatedUnion('action', [
  z.object({ action: z.literal('take'), clientId, expectedEpoch: counter }).strict(),
  z.object({ action: z.literal('release'), clientId, expectedEpoch: counter }).strict(),
  z.object({ action: z.literal('grant-agent'), sessionKey: identity, expectedSessionId: identity, expectedEpoch: counter }).strict(),
]);
export const DesktopLease = z.object({agentId:z.uuid().nullable(),expectedEpoch:counter,confirm:z.literal('REVOKE').optional()}).strict();
export const DesktopOperation = z.object({
  requestId: z.uuid(), desktopId: z.uuid(), generation: counter, epoch: counter,
  nativeSessionKey: identity.nullable(), nativeSessionId: identity.nullable(),
  nativeExecutionRunId: identity.nullable(), toolCallId: identity.nullable(),
  action: z.string().min(1).max(100), payloadHash: sha256, state: DesktopOperationState,
  result: z.unknown().nullable(), error: DesktopError.nullable(),
  createdAt: z.iso.datetime(), startedAt: z.iso.datetime(), completedAt: z.iso.datetime().nullable(), updatedAt: z.iso.datetime(),
}).strict();
export type DesktopOperation = z.infer<typeof DesktopOperation>;

export const ComputerRisk = z.enum(['payment', 'external_send', 'destructive_delete', 'production_deploy']);
export const ComputerKey = z.enum([
  'Ctrl', 'Alt', 'Shift', 'Super', 'Return', 'Escape', 'Tab', 'BackSpace', 'Delete', 'Home', 'End',
  'Page_Up', 'Page_Down', 'Up', 'Down', 'Left', 'Right',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);
const coordinate = z.number().int().nonnegative().max(16383);
const point = z.object({ x: coordinate, y: coordinate }).strict();
const mutation = { frameId: z.uuid(), risk: ComputerRisk.optional(), summary: z.string().min(1).max(1000).optional() };
export const ComputerInputText = z.string().min(1).max(4096).refine(value =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
  && new TextEncoder().encode(value).byteLength <= 4096, 'Text must be valid Unicode and at most 4096 UTF-8 bytes');
export const ComputerAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('screenshot') }).strict(),
  z.object({ action: z.literal('click'), ...mutation, x: coordinate, y: coordinate,
    button: z.enum(['left', 'middle', 'right']).default('left'), clicks: z.union([z.literal(1), z.literal(2)]).default(1),
  }).strict().refine(value => value.clicks !== 2 || value.button === 'left', 'Only left-button double-click is supported'),
  z.object({ action: z.literal('move'), ...mutation, x: coordinate, y: coordinate }).strict(),
  z.object({ action: z.literal('type'), ...mutation, text: ComputerInputText }).strict(),
  z.object({ action: z.literal('key'), ...mutation, keys: z.array(ComputerKey).min(1).max(5)
    .refine(keys => new Set(keys).size === keys.length, 'Keys must be unique') }).strict(),
  z.object({ action: z.literal('scroll'), ...mutation, x: coordinate, y: coordinate,
    direction: z.enum(['up', 'down', 'left', 'right']), amount: z.number().int().min(1).max(10),
  }).strict(),
  z.object({ action: z.literal('drag'), ...mutation, start: point, x: coordinate, y: coordinate }).strict(),
]).refine(value => value.action === 'screenshot' || !value.risk || !!value.summary, 'Risk declarations require a summary');
export type ComputerAction = z.infer<typeof ComputerAction>;
export const DesktopFrame = z.object({
  frameId: z.uuid(), width: z.number().int().positive().max(16384), height: z.number().int().positive().max(16384),
  desktopId: z.uuid(), generation: counter, controlEpoch: counter,
}).strict();
export type DesktopFrame = z.infer<typeof DesktopFrame>;
