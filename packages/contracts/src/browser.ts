import {z} from 'zod';

/** AgentOS browser: one sandboxed headless Chromium with internet access, independent of any guest computer. */
const tabId = z.string().regex(/^[A-Za-z0-9]{8,64}$/);
const pageUrl = z.string().min(1).max(2048);
const plainText = (max: number) => z.string().min(1).max(max).refine(value => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value), 'Text must be valid Unicode');
const text = plainText(4096);
const coordinate = z.number().finite().min(0).max(16383);
export const BrowserKey = z.enum(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);

/** Agent tool input (`agent_os_browser`, capability `browser:use`). Element numbers come only from the latest snapshot. */
export const BrowserAction = z.discriminatedUnion('action', [
  z.object({action: z.literal('status')}).strict(),
  z.object({action: z.literal('tabs')}).strict(),
  z.object({action: z.literal('open'), url: pageUrl}).strict(),
  z.object({action: z.literal('goto'), url: pageUrl, tab: tabId.optional()}).strict(),
  z.object({action: z.literal('back'), tab: tabId.optional()}).strict(),
  z.object({action: z.literal('forward'), tab: tabId.optional()}).strict(),
  z.object({action: z.literal('reload'), tab: tabId.optional()}).strict(),
  z.object({action: z.literal('snapshot'), tab: tabId.optional(), maxChars: z.number().int().min(0).max(50000).optional()}).strict(),
  z.object({action: z.literal('screenshot'), tab: tabId.optional()}).strict(),
  z.object({action: z.literal('click'), ref: z.number().int().min(1).max(9999), tab: tabId.optional()}).strict(),
  z.object({action: z.literal('type'), ref: z.number().int().min(1).max(9999), text, submit: z.boolean().optional(), tab: tabId.optional()}).strict(),
  z.object({action: z.literal('key'), key: BrowserKey, tab: tabId.optional()}).strict(),
  z.object({action: z.literal('scroll'), direction: z.enum(['up', 'down']), pixels: z.number().int().min(1).max(5000).optional(), tab: tabId.optional()}).strict(),
  z.object({action: z.literal('activate'), tab: tabId}).strict(),
  z.object({action: z.literal('close'), tab: tabId}).strict(),
]);
export type BrowserAction = z.infer<typeof BrowserAction>;
/** Actions that change page or browser state. Observation stays available while the owner has control. */
export const browserMutations = ['open', 'goto', 'back', 'forward', 'reload', 'click', 'type', 'key', 'scroll', 'activate', 'close'] as const;

/**
 * Native agent `browser` tool input: a superset of BrowserAction for the agent-browser engine (real Chrome over CDP).
 * Refs are agent-browser snapshot refs: "@e12", "e12" or the number 12 (= @e12). Tabs are agent-browser ids ("t2") or
 * sandbox tab ids. Every BrowserAction is also a valid AgentBrowserAction.
 */
const agentTab = z.string().regex(/^(?:t\d{1,4}|[A-Za-z0-9]{8,64})$/);
export const BrowserRef = z.union([z.number().int().min(1).max(99999), z.string().regex(/^@?e?\d{1,5}$/)]);
export type BrowserRef = z.infer<typeof BrowserRef>;
/** One key or a chord such as Control+a. */
const agentKey = z.string().max(40).regex(/^[A-Za-z0-9]+(?:\+[A-Za-z0-9]+)*$/);
const fillText = z.string().max(4096).refine(value => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value), 'Text must be valid Unicode');
const outputLimit = z.number().int().min(0).max(50000);
export const AgentBrowserAction = z.discriminatedUnion('action', [
  z.object({action: z.literal('status')}).strict(),
  z.object({action: z.literal('tabs')}).strict(),
  z.object({action: z.literal('open'), url: pageUrl}).strict(),
  z.object({action: z.literal('goto'), url: pageUrl, tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('back'), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('forward'), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('reload'), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('snapshot'), tab: agentTab.optional(), maxChars: outputLimit.optional(), interactive: z.boolean().optional(), selector: z.string().min(1).max(300).optional()}).strict(),
  z.object({action: z.literal('screenshot'), tab: agentTab.optional(), full: z.boolean().optional()}).strict(),
  z.object({action: z.literal('click'), ref: BrowserRef, tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('type'), ref: BrowserRef, text, submit: z.boolean().optional(), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('fill'), ref: BrowserRef, text: fillText, submit: z.boolean().optional(), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('select'), ref: BrowserRef, values: z.array(plainText(500)).min(1).max(20), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('hover'), ref: BrowserRef, tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('check'), ref: BrowserRef, tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('uncheck'), ref: BrowserRef, tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('key'), key: agentKey, tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('scroll'), direction: z.enum(['up', 'down', 'left', 'right']), pixels: z.number().int().min(1).max(5000).optional(), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('wait'), ref: BrowserRef.optional(), text: plainText(500).optional(), url: z.string().min(1).max(2048).optional(), ms: z.number().int().min(1).max(20000).optional(), load: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('get'), what: z.enum(['text', 'value', 'html', 'url', 'title']), ref: BrowserRef.optional(), maxChars: outputLimit.optional(), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('read'), url: pageUrl.optional(), maxChars: outputLimit.optional(), tab: agentTab.optional()}).strict(),
  z.object({action: z.literal('activate'), tab: agentTab}).strict(),
  z.object({action: z.literal('close'), tab: agentTab}).strict(),
  z.object({action: z.literal('skills'), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(), full: z.boolean().optional(), maxChars: outputLimit.optional()}).strict(),
]);
export type AgentBrowserAction = z.infer<typeof AgentBrowserAction>;
export const agentBrowserActions = AgentBrowserAction.options.map(option => option.shape.action.value);

/** Owner input from the AgentOS window (real owner session only). */
export const BrowserOwnerInput = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('new'), url: pageUrl.optional()}).strict(),
  z.object({kind: z.literal('navigate'), url: pageUrl}).strict(),
  z.object({kind: z.literal('back')}).strict(),
  z.object({kind: z.literal('forward')}).strict(),
  z.object({kind: z.literal('reload')}).strict(),
  z.object({kind: z.literal('click'), x: coordinate, y: coordinate}).strict(),
  z.object({kind: z.literal('type'), text}).strict(),
  z.object({kind: z.literal('key'), key: BrowserKey}).strict(),
  z.object({kind: z.literal('scroll'), x: coordinate, y: coordinate, deltaY: z.number().finite().min(-5000).max(5000)}).strict(),
  z.object({kind: z.literal('activate'), tab: tabId}).strict(),
  z.object({kind: z.literal('close'), tab: tabId}).strict(),
]);
export type BrowserOwnerInput = z.infer<typeof BrowserOwnerInput>;
export const BrowserControl = z.object({action: z.enum(['start', 'stop', 'takeover', 'release']), expectedEpoch: z.number().int().nonnegative().optional()}).strict();
export type BrowserControl = z.infer<typeof BrowserControl>;
/** Owner input needs the controller epoch returned by the monitor; a stale tab or a released control is refused, never replayed. */
export const BrowserOwnerRequest = z.object({expectedEpoch: z.number().int().nonnegative(), input: BrowserOwnerInput}).strict();
export type BrowserOwnerRequest = z.infer<typeof BrowserOwnerRequest>;

/**
 * Live viewer input over the owner WebSocket (real owner session only). Coordinates are CSS pixels of the streamed page.
 * Every message carries the controller epoch, so input from a stale tab or a released control is refused, never replayed.
 */
const modifiers = z.number().int().min(0).max(15);
const wheelDelta = z.number().finite().min(-5000).max(5000);
export const BrowserStreamInput = z.discriminatedUnion('t', [
  z.object({t: z.literal('m'), type: z.enum(['move', 'down', 'up']), x: coordinate, y: coordinate, button: z.enum(['left', 'middle', 'right', 'none']), buttons: z.number().int().min(0).max(31), clicks: z.number().int().min(0).max(3), mods: modifiers}).strict(),
  z.object({t: z.literal('w'), x: coordinate, y: coordinate, dx: wheelDelta, dy: wheelDelta, mods: modifiers}).strict(),
  z.object({t: z.literal('k'), type: z.enum(['down', 'up']), key: z.string().min(1).max(32), code: z.string().max(32), vk: z.number().int().min(0).max(255), text: plainText(8).optional(), mods: modifiers, commands: z.array(z.enum(['selectAll', 'undo', 'redo'])).max(3).optional()}).strict(),
  z.object({t: z.literal('x'), text}).strict(),
]);
export type BrowserStreamInput = z.infer<typeof BrowserStreamInput>;
export const BrowserStreamMessage = z.object({type: z.literal('input'), epoch: z.number().int().nonnegative(), tab: tabId.optional(), input: BrowserStreamInput}).strict();
export type BrowserStreamMessage = z.infer<typeof BrowserStreamMessage>;

export const LiveBrowserEngine = z.enum(['chrome', 'sandbox']);
export type LiveBrowserEngine = z.infer<typeof LiveBrowserEngine>;

const controlState = z.object({mode: z.enum(['agent', 'owner']), epoch: z.number().int().nonnegative()}).strict();
/** JSON events pushed to the viewer. Frames are separate binary messages: 0x01, u16 BE meta length, meta JSON, JPEG. */
export const BrowserStreamEvent = z.discriminatedUnion('type', [
  z.object({type: z.literal('hello'), control: controlState, running: z.boolean(), engine: LiveBrowserEngine.optional()}).strict(),
  z.object({type: z.literal('control'), control: controlState}).strict(),
  z.object({type: z.literal('tabs'), active: tabId.nullable(), tabs: z.array(z.object({id: tabId, title: z.string().max(2000), url: z.string().max(4096)}).strict()).max(64)}).strict(),
  z.object({type: z.literal('started')}).strict(),
  z.object({type: z.literal('frame_reset')}).strict(),
  z.object({type: z.literal('ended'), reason: z.enum(['stopped', 'failed'])}).strict(),
  z.object({type: z.literal('rejected'), reason: z.enum(['owner_control_required', 'rate_limited'])}).strict(),
]);
export type BrowserStreamEvent = z.infer<typeof BrowserStreamEvent>;
/** Metadata that precedes each JPEG: the page viewport size in CSS pixels, so the viewer maps pointer positions exactly. */
export const BrowserFrameMeta = z.object({tab: tabId, w: z.number().int().positive().max(16384), h: z.number().int().positive().max(16384), seq: z.number().int().nonnegative()}).strict();
export type BrowserFrameMeta = z.infer<typeof BrowserFrameMeta>;

export const BrowserTab = z.object({id: tabId, title: z.string().max(2000), url: z.string().max(4096), foreground: z.boolean()}).strict();
export const BrowserImage = z.object({mimeType: z.literal('image/png'), data: z.string().max(24 * 1024 * 1024), width: z.number().int().positive().max(16384), height: z.number().int().positive().max(16384)}).strict();
export const BrowserMonitor = z.object({
  state: z.enum(['stopped', 'running', 'error']),
  control: z.object({mode: z.enum(['agent', 'owner']), epoch: z.number().int().nonnegative()}).strict(),
  tabs: z.array(BrowserTab).max(64),
  page: z.object({tab: tabId, url: z.string().max(4096), title: z.string().max(2000)}).strict().nullable(),
  image: BrowserImage.nullable(),
  startedAt: z.iso.datetime().nullable(),
  memoryBytes: z.number().int().positive(),
  error: z.string().max(2000).nullable(),
  sampledAt: z.iso.datetime(),
}).strict();
export type BrowserMonitor = z.infer<typeof BrowserMonitor>;
