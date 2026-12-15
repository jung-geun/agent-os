import {z} from 'zod';

/*
 * Screen overlay ("표시층"): graphics drawn over the AgentOS screen / guest computer viewers of the web console so the owner
 * can follow what the agent does and what it points at. Everything here is presentation only and ephemeral (never stored in the
 * shared desktop document); events travel on the shared desktop SSE bus as `overlay` and `agent-signal` events.
 *
 * Coordinates are pixels of the screenshot the agent looked at. `space` names that screenshot's size; viewers scale to what they show.
 */
export const OVERLAY_MAX_SHAPES = 16;
export const OVERLAY_MAX_TTL_SEC = 60;
export const OVERLAY_DEFAULTS = {enabled: true, ttlSeconds: 6, color: 'auto', textBackground: 'auto'} as const;

const coordinate = z.number().finite().min(0).max(16383);
const size = z.number().finite().positive().max(16383);
const label = z.string().trim().min(1).max(200);

export const OverlayShape = z.discriminatedUnion('type', [
  z.object({type: z.literal('point'), x: coordinate, y: coordinate, label: label.max(60).optional()}).strict(),
  z.object({type: z.literal('circle'), x: coordinate, y: coordinate, r: size.optional(), label: label.max(60).optional()}).strict(),
  z.object({type: z.literal('rect'), x: coordinate, y: coordinate, w: size, h: size, label: label.max(60).optional()}).strict(),
  z.object({type: z.literal('arrow'), x: coordinate, y: coordinate, x2: coordinate, y2: coordinate}).strict(),
  z.object({type: z.literal('text'), x: coordinate, y: coordinate, text: label}).strict(),
]);
export type OverlayShape = z.infer<typeof OverlayShape>;

export const OverlayTarget = z.enum(['screen', 'computer']);
export type OverlayTarget = z.infer<typeof OverlayTarget>;
export const OverlaySpace = z.object({width: size, height: size}).strict();
export type OverlaySpace = z.infer<typeof OverlaySpace>;

/** What the `screen_overlay` tool accepts. `clear` erases this target's drawings first (alone: only erases). */
export const OverlayDrawInput = z.object({
  target: OverlayTarget.default('screen'),
  computerId: z.uuid().optional(),
  width: size.optional(),
  height: size.optional(),
  shapes: z.array(OverlayShape).max(OVERLAY_MAX_SHAPES).default([]),
  pin: z.boolean().optional(),
  ttlSec: z.number().finite().min(1).max(OVERLAY_MAX_TTL_SEC).optional(),
  clear: z.boolean().optional(),
}).strict().refine(value => value.clear === true && value.shapes.length === 0 || (value.width !== undefined && value.height !== undefined && value.shapes.length > 0), 'width·height(스크린샷 크기)와 shapes가 필요합니다. 지우기만 하려면 clear:true');
export type OverlayDrawInput = z.infer<typeof OverlayDrawInput>;

/** Who is operating: a native run, a Pi run (/api/runs/:id/cancel) or an external screen connection (owner screen stop). */
export const OverlayRunRef = z.object({kind: z.enum(['native', 'run', 'screen']), id: z.string().max(200)}).strict();
export type OverlayRunRef = z.infer<typeof OverlayRunRef>;
export const OverlayStyle = z.object({color: z.string().max(16), textBackground: z.string().max(16)}).strict();
export type OverlayStyle = z.infer<typeof OverlayStyle>;

const where = {target: OverlayTarget, computerId: z.string().max(64).optional(), space: OverlaySpace.optional(), run: OverlayRunRef.optional()};
export const OverlayEvent = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('draw'), id: z.string().max(64), ...where, shapes: z.array(OverlayShape).max(OVERLAY_MAX_SHAPES), at: z.number(), expiresAt: z.number().nullable(), style: OverlayStyle}).strict(),
  z.object({kind: z.literal('clear'), id: z.string().max(64), ...where, at: z.number()}).strict(),
  /** The agent just acted at (x, y): cursor and, for clicks, a ripple. Omitted x/y = no pointer (type/key). */
  z.object({kind: z.literal('act'), id: z.string().max(64), ...where, action: z.enum(['click', 'double-click', 'right-click', 'move', 'drag', 'scroll', 'type', 'key']), x: coordinate.optional(), y: coordinate.optional(), x2: coordinate.optional(), y2: coordinate.optional(), at: z.number(), style: OverlayStyle}).strict(),
]);
export type OverlayEvent = z.infer<typeof OverlayEvent>;
export const OverlaySync = z.object({events: z.array(OverlayEvent).max(64)}).strict();

/**
 * `agent-signal` bus event, sent when a person uses a viewer while an agent is operating it. ① (action execution) pauses
 * the agent's next action while `now - at < humanPauseMs` or until it reads a newer `resume`; this layer only sends the signal.
 */
export const OVERLAY_HUMAN_PAUSE_MS = 3000;
export const AgentSignal = z.object({signal: z.literal('pause'), reason: z.literal('human-input'), target: OverlayTarget, computerId: z.string().max(64).optional(), at: z.number(), pauseMs: z.number()}).strict();
export type AgentSignal = z.infer<typeof AgentSignal>;
export const HumanInputPost = z.object({target: OverlayTarget, computerId: z.string().max(64).optional()}).strict();

export function normalizeOverlayColor(value: unknown, fallback = 'auto'): string {
  return typeof value === 'string' && (value === 'auto' || /^#[0-9a-fA-F]{6}$/.test(value)) ? value.toLowerCase() : fallback;
}
