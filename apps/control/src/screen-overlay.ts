import {randomUUID} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from '@earendil-works/pi-ai';
import {AppError} from '@agent-os/contracts';
import {
  AgentSignal,
  HumanInputPost,
  OVERLAY_DEFAULTS,
  OVERLAY_HUMAN_PAUSE_MS,
  OVERLAY_MAX_SHAPES,
  OVERLAY_MAX_TTL_SEC,
  OverlayDrawInput,
  normalizeOverlayColor,
  type OverlayEvent,
  type OverlayRunRef,
  type OverlayTarget,
} from '@agent-os/contracts/screen-overlay';
import type {NativeRunContext} from './native-requester.ts';

/*
 * Screen overlay service (표시층): the agent's drawing tool, the automatic marks for its clicks/typing, and the human-input
 * pause signal. Presentation only: events go to owner connections of the shared desktop bus (`overlay`, `agent-signal`) and are
 * never stored; drawings that have not faded yet are replayed to a connection that joins late.
 *
 * Contract with the action layer (①): when a person uses a viewer while an agent operates it, the web console POSTs
 * /api/screen-overlay/human-input; this service (a) broadcasts `agent-signal` {signal:'pause',reason:'human-input',target,at,pauseMs}
 * on the shared desktop bus and (b) records it: `humanInputAt(target)` / `onHumanInput(listener)` for in-process consumers.
 * Pausing the agent's next action is the action layer's job; docs/screen-overlay.md describes the contract.
 */
export interface OverlayBus {
  emit(event: 'overlay' | 'agent-signal', data: unknown): void;
  addSyncSource(source: () => Array<['overlay' | 'agent-signal', unknown]>): void;
}
type Store = {get(name: string): Promise<string | undefined>; set(name: string, value: string): Promise<void>};
export interface OverlaySettings {enabled: boolean; ttlSeconds: number; color: string; textBackground: string}

const settingsFile = 'computer-overlay.json';
const MAX_LIVE = 32;
const ACT_FADE_MS = 4000;

export async function readOverlaySettings(store: Pick<Store, 'get'>): Promise<OverlaySettings> {
  try {
    const value = JSON.parse((await store.get(settingsFile)) ?? '{}') as Partial<Record<keyof OverlaySettings, unknown>>;
    const ttl = typeof value.ttlSeconds === 'number' && Number.isFinite(value.ttlSeconds) ? Math.min(OVERLAY_MAX_TTL_SEC, Math.max(1, value.ttlSeconds)) : OVERLAY_DEFAULTS.ttlSeconds;
    return {
      enabled: value.enabled !== false,
      ttlSeconds: ttl,
      color: normalizeOverlayColor(value.color),
      textBackground: normalizeOverlayColor(value.textBackground),
    };
  } catch {
    return {...OVERLAY_DEFAULTS};
  }
}
async function writeOverlaySetting(store: Store, patch: Partial<OverlaySettings>): Promise<void> {
  await store.set(settingsFile, JSON.stringify({...(await readOverlaySettings(store)), ...patch}));
}

const colorRow = (store: Store, key: 'color' | 'textBackground', description: string) => ({
  key: 'computer.overlay.' + key,
  group: '컴퓨터 화면',
  description,
  values: 'auto(테마 색, 기본) | #rrggbb',
  who: 'manager' as const,
  read: async () => (await readOverlaySettings(store))[key],
  parse: (input: unknown) => {
    const value = normalizeOverlayColor(typeof input === 'string' ? input.trim() : input, '');
    if (!value) throw new AppError('invalid_input', 'auto 또는 #rrggbb 형식이어야 합니다.', 422);
    return value;
  },
  write: async (value: unknown) => writeOverlaySetting(store, {[key]: value} as Partial<OverlaySettings>),
});

/** Rows for agentos-settings.ts (like terminalSettingRows). */
export function overlaySettingRows(store: Store) {
  return [
    {
      key: 'computer.overlay.enabled',
      group: '컴퓨터 화면',
      description: '웹 공유 데스크톱의 컴퓨터·AgentOS 화면 위에 에이전트의 그림(동그라미·화살표·말풍선)과 클릭·입력 표시를 보여 줍니다(기본 켜짐). 정지 단추와 Esc 두 번은 이 설정과 상관없이 동작 중에 나타납니다.',
      values: 'true | false',
      who: 'manager' as const,
      read: async () => (await readOverlaySettings(store)).enabled,
      parse: (input: unknown) => {
        if (typeof input !== 'boolean') throw new AppError('invalid_input', 'true 또는 false여야 합니다.', 422);
        return input;
      },
      write: async (value: unknown) => writeOverlaySetting(store, {enabled: value === true}),
    },
    {
      key: 'computer.overlay.ttlSeconds',
      group: '컴퓨터 화면',
      description: '에이전트가 그린 표시가 저절로 사라지기까지의 초(기본 6; pin으로 그린 표시는 고정).',
      values: '1 ~ ' + OVERLAY_MAX_TTL_SEC,
      who: 'manager' as const,
      read: async () => (await readOverlaySettings(store)).ttlSeconds,
      parse: (input: unknown) => {
        const value = typeof input === 'string' && input.trim() ? Number(input) : input;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > OVERLAY_MAX_TTL_SEC) throw new AppError('invalid_input', '1 ~ ' + OVERLAY_MAX_TTL_SEC + ' 초여야 합니다.', 422);
        return value;
      },
      write: async (value: unknown) => writeOverlaySetting(store, {ttlSeconds: value as number}),
    },
    colorRow(store, 'color', '표시(동그라미·화살표·커서·말풍선 테두리) 색. auto는 콘솔 테마의 강조색을 따릅니다.'),
    colorRow(store, 'textBackground', '말풍선 글자 상자의 배경색. auto는 콘솔 테마의 표면색을 따릅니다.'),
  ];
}

export class ScreenOverlay {
  private readonly live = new Map<string, Extract<OverlayEvent, {kind: 'draw'}>>();
  private readonly human = new Map<string, number>();
  private readonly listeners = new Set<(signal: AgentSignal) => void>();
  private lastAct: Extract<OverlayEvent, {kind: 'act'}> | null = null;

  constructor(
    private readonly bus: OverlayBus,
    private readonly store: Pick<Store, 'get'>,
    private readonly now: () => number = Date.now,
  ) {
    bus.addSyncSource(() => this.replay().map(event => ['overlay', event]));
  }

  settings(): Promise<OverlaySettings> {
    return readOverlaySettings(this.store);
  }

  /** Still-visible drawings (and the latest action mark) for a connection that joins late. */
  replay(): OverlayEvent[] {
    const now = this.now();
    for (const [id, event] of this.live) if (event.expiresAt !== null && event.expiresAt <= now) this.live.delete(id);
    const events: OverlayEvent[] = [...this.live.values()];
    if (this.lastAct && now - this.lastAct.at < ACT_FADE_MS) events.push(this.lastAct);
    return events;
  }

  /** The agent's drawing tool: validates, applies the owner's settings and publishes. */
  async draw(rawInput: unknown, run?: OverlayRunRef): Promise<{drawn: number; cleared: boolean; disabled: boolean}> {
    const input = OverlayDrawInput.parse(rawInput);
    const settings = await this.settings();
    if (!settings.enabled) return {drawn: 0, cleared: false, disabled: true};
    const where = {target: input.target, ...(input.computerId ? {computerId: input.computerId} : {})};
    let cleared = false;
    if (input.clear) {
      this.clearLive(input.target, input.computerId);
      this.bus.emit('overlay', {kind: 'clear', id: randomUUID(), ...where, ...(run ? {run} : {}), at: this.now()} satisfies OverlayEvent);
      cleared = true;
    }
    if (!input.shapes.length) return {drawn: 0, cleared, disabled: false};
    const at = this.now();
    const event: Extract<OverlayEvent, {kind: 'draw'}> = {
      kind: 'draw',
      id: randomUUID(),
      ...where,
      space: {width: input.width!, height: input.height!},
      ...(run ? {run} : {}),
      shapes: input.shapes,
      at,
      expiresAt: input.pin ? null : at + (input.ttlSec ?? settings.ttlSeconds) * 1000,
      style: {color: settings.color, textBackground: settings.textBackground},
    };
    this.live.set(event.id, event);
    while (this.live.size > MAX_LIVE) this.live.delete(this.live.keys().next().value!);
    this.bus.emit('overlay', event);
    return {drawn: input.shapes.length, cleared, disabled: false};
  }

  /** Automatic mark for an action the agent just performed (cursor, click ripple). Never throws into the action. */
  async act(event: {target: OverlayTarget; computerId?: string; space?: {width: number; height: number}; run?: OverlayRunRef; action: Extract<OverlayEvent, {kind: 'act'}>['action']; x?: number; y?: number; x2?: number; y2?: number}): Promise<void> {
    try {
      const settings = await this.settings();
      if (!settings.enabled) return;
      const mark: Extract<OverlayEvent, {kind: 'act'}> = {kind: 'act', id: randomUUID(), ...event, at: this.now(), style: {color: settings.color, textBackground: settings.textBackground}};
      this.lastAct = mark;
      this.bus.emit('overlay', mark);
    } catch {
      /* presentation only */
    }
  }

  /** A person used a viewer: tell every screen and in-process listeners (the action layer) that the agent should pause. */
  humanInput(rawInput: unknown): AgentSignal {
    const input = HumanInputPost.parse(rawInput);
    const at = this.now();
    this.human.set(this.key(input.target, input.computerId), at);
    const signal: AgentSignal = {signal: 'pause', reason: 'human-input', target: input.target, ...(input.computerId ? {computerId: input.computerId} : {}), at, pauseMs: OVERLAY_HUMAN_PAUSE_MS};
    this.bus.emit('agent-signal', signal);
    for (const listener of [...this.listeners]) {
      try {
        listener(signal);
      } catch {
        /* a consumer's failure never blocks the signal */
      }
    }
    return signal;
  }
  humanInputAt(target: OverlayTarget, computerId?: string): number | null {
    return this.human.get(this.key(target, computerId)) ?? null;
  }
  /** True while the pause window of the latest human input is open. */
  humanPaused(target: OverlayTarget, computerId?: string): boolean {
    const at = this.humanInputAt(target, computerId);
    return at !== null && this.now() - at < OVERLAY_HUMAN_PAUSE_MS;
  }
  onHumanInput(listener: (signal: AgentSignal) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Marks after every successful action of a guest computer (VZ and Linux services share `input`). */
  observeComputerInput<S extends {input: (id: string, body: any, access: any, signal?: AbortSignal) => Promise<unknown>}>(service: S): S {
    const original = service.input.bind(service);
    service.input = async (id, body, access, signal) => {
      const result = await original(id, body, access, signal);
      if (access?.kind === 'agent') {
        const binding = typeof access.approvalBinding === 'string' ? /^pi:([^:]+):/.exec(access.approvalBinding) : null;
        const input = body?.input;
        const kind = input?.kind;
        const run: OverlayRunRef | undefined = binding ? {kind: 'run', id: binding[1]!} : undefined;
        const base = {target: 'computer' as const, computerId: id, ...(run ? {run} : {})};
        if (kind === 'click') void this.act({...base, action: input.clicks === 2 ? 'double-click' : input.button === 'right' ? 'right-click' : 'click', x: input.x, y: input.y});
        else if (kind === 'move') void this.act({...base, action: 'move', x: input.x, y: input.y});
        else if (kind === 'drag') void this.act({...base, action: 'drag', x: input.start?.x, y: input.start?.y, x2: input.x, y2: input.y});
        else if (kind === 'scroll' || kind === 'type' || kind === 'key') void this.act({...base, action: kind});
      }
      return result;
    };
    return service;
  }

  /** Marks after every successful AgentOS-screen action (shell-screen.ts `computer` / `externalComputer`). */
  observeScreen<F extends (...args: any[]) => Promise<any>>(run: NoInfer<(...args: Parameters<F>) => OverlayRunRef | undefined>, call: F): F {
    return (async (...args: Parameters<F>) => {
      const result = await call(...args);
      const action = (args as unknown[]).find(value => value && typeof value === 'object' && 'action' in (value as object)) as Record<string, any> | undefined;
      const receiptAction = result?.receipt?.action ?? action?.action;
      const size = result?.frame ? {width: result.frame.width, height: result.frame.height} : undefined;
      if (receiptAction && receiptAction !== 'screenshot') {
        const click = receiptAction === 'click' ? (action?.clicks === 2 ? 'double-click' : action?.button === 'right' ? 'right-click' : 'click') : receiptAction;
        void this.act({
          target: 'screen',
          ...(size ? {space: size} : {}),
          ...(run(...args) ? {run: run(...args)!} : {}),
          action: click,
          ...(typeof action?.x === 'number' && typeof action?.y === 'number' ? {x: action.x, y: action.y} : {}),
          ...(action?.start && typeof action.start.x === 'number' ? {x: action.start.x, y: action.start.y, x2: action.x, y2: action.y} : {}),
        });
      }
      return result;
    }) as F;
  }

  private key(target: OverlayTarget, computerId?: string): string {
    return target + ':' + (computerId ?? '');
  }
  private clearLive(target: OverlayTarget, computerId?: string): void {
    for (const [id, event] of this.live) if (event.target === target && (!computerId || event.computerId === computerId)) this.live.delete(id);
  }
}

const shapeSchema = {
  type: 'object',
  properties: {
    type: {type: 'string', enum: ['point', 'circle', 'rect', 'arrow', 'text']},
    x: {type: 'number'},
    y: {type: 'number'},
    r: {type: 'number', description: 'circle radius px (default 28)'},
    w: {type: 'number'},
    h: {type: 'number'},
    x2: {type: 'number', description: 'arrow tip'},
    y2: {type: 'number'},
    text: {type: 'string', description: 'text bubble (type text)'},
    label: {type: 'string'},
  },
  required: ['type', 'x', 'y'],
  additionalProperties: false,
};

/** The optional `screen_overlay` tool (loaded with enable_tools). */
export function screenOverlayTools(overlay: ScreenOverlay, run: NativeRunContext): AgentTool[] {
  return [
    {
      name: 'screen_overlay',
      label: 'screen_overlay',
      executionMode: 'sequential',
      replay: 'never',
      description:
        'Draw on the screen the owner watches in the web console (AgentOS screen or a guest computer): point, circle, rect, arrow, text bubble; or clear. ' +
        'x/y are pixels of the screenshot you looked at; give its width and height. Fades after a few seconds unless pin:true. Use it to show where to click or to answer on screen.',
      parameters: Type.Unsafe<Record<string, unknown>>({
        type: 'object',
        properties: {
          target: {type: 'string', enum: ['screen', 'computer']},
          computerId: {type: 'string', description: 'guest computer id when target=computer'},
          width: {type: 'number', description: 'screenshot width'},
          height: {type: 'number', description: 'screenshot height'},
          shapes: {type: 'array', items: shapeSchema, maxItems: OVERLAY_MAX_SHAPES},
          pin: {type: 'boolean'},
          ttlSec: {type: 'number'},
          clear: {type: 'boolean', description: 'erase earlier drawings first'},
        },
        additionalProperties: false,
      }),
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        try {
          const result = await overlay.draw(args, {kind: 'native', id: run.runId});
          const text = result.disabled ? '표시층이 꺼져 있어(computer.overlay.enabled) 그리지 않았습니다.' : (result.cleared ? '지웠습니다. ' : '') + (result.drawn ? result.drawn + '개 표시를 그렸습니다.' : '');
          return {content: [{type: 'text' as const, text: text || '완료'}], details: result};
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {content: [{type: 'text' as const, text: message}], details: {failed: true}, isError: true};
        }
      },
    },
  ];
}

/** Wires the tool into every run (like installAgentTerminals). */
export function installScreenOverlay(agent: {runTools: (run: NativeRunContext) => AgentTool[]}, overlay: ScreenOverlay): void {
  const tools = agent.runTools;
  agent.runTools = run => [...tools(run), ...screenOverlayTools(overlay, run)];
}
