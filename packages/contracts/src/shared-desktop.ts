import {z} from 'zod';
import {AppError} from './errors.ts';

/**
 * AgentOS single shared display contract (Figma style).
 *
 * One installation-wide server document is the authority for the desktop
 * every authenticated browser renders. Geometry is expressed in real CSS
 * pixels of the workspace (the page area between the top bar and the Dock)
 * inside one large shared extent; every client renders at scale 1 and only
 * projects (clamps) rectangles into its own measured workspace while
 * rendering, never republishing that projection. Operations are absolute
 * presentation edits that the server applies transactionally; the same pure
 * reducer lets clients rebase pending local operations on the latest server
 * document.
 */

/** Stored legacy reference of the retired fixed canvas; kept as the document's `canvas` literal and default placement frame. */
export const SHARED_DESKTOP_CANVAS = {width: 1600, height: 900} as const;
/** Largest workspace coordinate a window rectangle or peer cursor may use (CSS pixels). */
export const SHARED_DESKTOP_MAX_EXTENT = 16384;
export const SHARED_DESKTOP_VERSION = 1 as const;
export const SHARED_DESKTOP_MAX_WINDOWS = 14;
export const SHARED_DESKTOP_MAX_PINS = 12;
export const SHARED_DESKTOP_MAX_PATH = 8192;
export const SHARED_DESKTOP_MAX_SCROLL = 10_000_000;
/** Legacy localStorage layout accepted by the one-time seed operation. */
export const SHARED_DESKTOP_MAX_SNAPSHOT = 64 * 1024;
/** Operation request body limit (seed snapshot plus a full batch). */
export const SHARED_DESKTOP_MAX_BODY = 96 * 1024;
export const SHARED_DESKTOP_MAX_PRESENCE_BODY = 1024;
export const SHARED_DESKTOP_MAX_OPS = 32;
/** A peer cursor without an update for this long is hidden. */
export const SHARED_DESKTOP_PRESENCE_TTL_MS = 15_000;
/** Clients send at most ten cursor updates per second. */
export const SHARED_DESKTOP_PRESENCE_INTERVAL_MS = 100;
export const SHARED_DESKTOP_MIN_WINDOW = {width: 340, height: 260} as const;
const CANVAS_INSET = 8;
const LEGACY_MAX_COORDINATE = 32768;

export const SharedDesktopTheme = z.enum(['harbor', 'slate', 'mist']);
export type SharedDesktopTheme = z.infer<typeof SharedDesktopTheme>;

/** Exactly the web desktop application catalog (apps/web/src/web-desktop-apps.ts). */
export const SharedDesktopApp = z.enum([
  'agents',
  'library',
  'agent-vault',
  'control-panel',
  'tasks',
  'resource-monitor',
  'docker',
  'macos-vm',
  'external-agents',
  'agent-screen',
  'task-console',
  'task-pipeline',
  'dev-pipeline',
  'model-connections',
  'meet',
  'usage-stats',
  'activity',
  'automations',
  'tools-skills',
  'projects',
  'file-explorer',
  'disk-explorer',
  'studio',
]);
export type SharedDesktopApp = z.infer<typeof SharedDesktopApp>;

/** Launcher apps that can be pinned to the Dock (task details are opened from links only). */
export const SHARED_DESKTOP_PINNABLE_APPS: readonly SharedDesktopApp[] = SharedDesktopApp.options.filter((app) => app !== 'tasks');
const pinnable = new Set<SharedDesktopApp>(SHARED_DESKTOP_PINNABLE_APPS);

/**
 * Apps whose backing APIs are owner-only for agent principals. Agent screen
 * principals see them as placeholders and cannot change them.
 */
export const SHARED_DESKTOP_OWNER_ONLY_APPS: readonly SharedDesktopApp[] = ['external-agents', 'agent-screen', 'task-console', 'task-pipeline', 'dev-pipeline', 'model-connections', 'meet', 'docker', 'macos-vm', 'activity', 'usage-stats', 'automations', 'tools-skills', 'projects', 'file-explorer', 'disk-explorer', 'studio'];
const ownerOnly = new Set<SharedDesktopApp>(SHARED_DESKTOP_OWNER_ONLY_APPS);

/** Default dock pins (visible launcher apps only); reused by the web client and the seed converter. */
export const SHARED_DESKTOP_DEFAULT_PINS: readonly SharedDesktopApp[] = ['task-console', 'control-panel'];

/** Default route per app, mirrored from the web desktop registry. Task details have no launcher default. */
export const DEFAULT_SHARED_PATHS: Readonly<Record<SharedDesktopApp, string>> = {
  agents: '/agents',
  'external-agents': '/external-agents',
  'agent-screen': '/agent-screen',
  'task-console': '/task-console',
  'task-pipeline': '/tasks',
  'dev-pipeline': '/dev-pipeline',
  'model-connections': '/model-connections',
  meet: '/meet',
  'control-panel': '/agent-settings',
  library: '/library',
  'macos-vm': '/macos-vm',
  'agent-vault': '/vault',
  tasks: '/tasks',
  'resource-monitor': '/system/metrics',
  docker: '/docker',
  'usage-stats': '/stats',
  activity: '/activity',
  automations: '/automations',
  'tools-skills': '/tools',
  projects: '/projects',
  'file-explorer': '/files',
  'disk-explorer': '/disk',
  studio: '/studio',
};

const controlPanelPaths = new Set([
  '/settings',
  '/appearance',
  '/agent-settings',
  '/agent-settings/openclaw',
  '/agent-settings/model-connections',
  '/agent-settings/providers',
  '/agent-settings/subscriptions',
  '/agent-settings/channels',
  '/agent-settings/agent',
  '/agent-settings/model-tiers',
  '/agent-settings/model-arena',
  '/agent-settings/cloud-resources',
  '/agent-settings/cli-accounts',
  '/agent-settings/housekeeping',
  '/agent-settings/execution',
  '/agent-settings/environment',
  '/agent-settings/vault',
  '/agent-settings/mcp',
  '/agent-settings/mcp-servers',
  '/agent-settings/plugins',
  '/agent-settings/update',
  '/agent-settings/upgrades',
  '/agent-settings/messengers',
  '/agent-settings/account',
  '/agent-settings/host-tools',
  '/agent-settings/remote-access',
  '/agent-settings/web-search',
  '/agent-settings/metrics',
  '/agent-settings/api-tokens',
  '/agent-settings/mcp-agent',
  '/agent-settings/webhooks',
  '/agent-settings/feeds',
  '/agent-settings/remote-vm',
  '/agent-settings/dev-hosts',
  '/agent-settings/git-sources',
  '/agent-settings/login-security',
  '/agent-settings/members',
  '/agent-settings/cluster',

  '/agent-settings/security-check',
  '/agent-settings/agentos-settings',
  '/agent-settings/tool-permissions',
  '/agent-settings/auto-mode',
  '/agent-settings/hooks',
  '/agent-settings/subagents',
  '/agent-settings/source-dev',
]);

function routeSharedApp(pathname: string): SharedDesktopApp | null {
  if (pathname === '/workspace' || pathname === '/openclaw' || pathname === '/external-agents') return 'external-agents';
  if (pathname === '/macos-vm') return 'macos-vm';
  if (pathname === '/agent-screen') return 'agent-screen';
  if (pathname === '/tasks') return 'task-pipeline';
  if (pathname === '/dev-pipeline') return 'dev-pipeline';
  if (pathname === '/task-console') return 'task-console';
  if (pathname === '/meet') return 'meet';
  if (pathname === '/model-connections') return 'model-connections';
  if (pathname === '/agents' || /^\/agents\/[a-z0-9_-]{1,128}$/i.test(pathname)) return 'agents';
  if (/^\/tasks\/[a-z0-9_-]{1,128}$/i.test(pathname)) return 'tasks';
  if (controlPanelPaths.has(pathname)) return 'control-panel';
  if (pathname === '/system/metrics') return 'resource-monitor';
  if (pathname === '/docker') return 'docker';
  if (pathname === '/stats') return 'usage-stats';
  if (pathname === '/activity') return 'activity';
  if (pathname === '/projects') return 'projects';
  if (pathname === '/automations') return 'automations';
  if (pathname === '/tools') return 'tools-skills';
  if (pathname === '/files') return 'file-explorer';
  if (pathname === '/disk') return 'disk-explorer';
  // The artifact library and one artifact's viewer (docs/artifacts.md).
  if (pathname === '/studio' || /^\/studio\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(pathname)) return 'studio';
  if (pathname === '/library') return 'library';
  // Agent Vault merged the retired 지식 (/knowledge) and 메모리 (/memory) windows; their routes open the matching vault tab.
  if (pathname === '/vault' || pathname === '/knowledge' || pathname === '/memory') return 'agent-vault';
  return null;
}

const PATH_ORIGIN = 'https://desktop.invalid';
/**
 * Agent Vault tabs addressable by route: the vault browser (notes, journal, search, links, status) and the old stores under
 * 이전 저장소 (`legacy`). `memory` and `knowledge` are the routes of the retired 메모리/지식 windows: they open 이전 저장소 with
 * the old shared memory or the ontology knowledge section expanded.
 */
export const AGENT_VAULT_TABS = ['notes', 'journal', 'search', 'links', 'graph', 'import', 'status', 'legacy', 'memory', 'knowledge'] as const;
export type AgentVaultTab = (typeof AGENT_VAULT_TABS)[number];
const KNOWLEDGE_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|weak:[0-9a-f]{64})$/i;

/**
 * Canonical presentation route for an app window, or null when the value
 * must be rejected. Only known app routes survive; authentication/consent
 * flows, credentials, fragments and arbitrary query payloads never do.
 * The web desktop persistence rule delegates here.
 */
export function safeSharedPath(value: unknown, app: SharedDesktopApp): string | null {
  if (typeof value !== 'string' || value.length > SHARED_DESKTOP_MAX_PATH || !value.startsWith('/') || value.startsWith('//')) return null;
  if (/[\\\u0000-\u0020\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, PATH_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PATH_ORIGIN || url.username || url.password) return null;
  if (/(?:^|\/)(?:auth|oauth|oauth2|sign-in|signin|login|callback|consent)(?:\/|$)/i.test(url.pathname)) return null;
  if (routeSharedApp(url.pathname) !== app) return null;
  const legacyVault = url.pathname === '/knowledge' ? 'knowledge' : url.pathname === '/memory' ? 'memory' : null;
  const pathname = url.pathname === '/workspace' || url.pathname === '/openclaw' ? '/external-agents' : legacyVault ? '/vault' : url.pathname;
  const query = new URLSearchParams();
  if (app === 'external-agents' && url.searchParams.getAll('tab').length === 1 && url.searchParams.get('tab') === 'remote') {
    query.set('tab', 'remote');
  } else if (app === 'agent-vault') {
    const tabs = url.searchParams.getAll('tab');
    const tab = legacyVault ?? (tabs.length === 1 && (AGENT_VAULT_TABS as readonly string[]).includes(tabs[0]!) ? tabs[0]! : null);
    if (tab) query.set('tab', tab);
    // A knowledge record citation (?id=) is only meaningful on the knowledge tab.
    if ((tab === 'knowledge' || tab === null) && url.searchParams.getAll('id').length === 1) {
      const id = url.searchParams.get('id');
      if (id && KNOWLEDGE_ID.test(id)) {
        query.set('tab', 'knowledge');
        query.set('id', id);
      }
    }
  }
  const search = query.toString();
  const path = pathname + (search ? '?' + search : '');
  return path.length <= SHARED_DESKTOP_MAX_PATH ? path : null;
}

export const SharedDesktopRectangle = z
  .object({
    x: z.number().finite().min(0).max(SHARED_DESKTOP_MAX_EXTENT),
    y: z.number().finite().min(0).max(SHARED_DESKTOP_MAX_EXTENT),
    width: z.number().finite().min(1).max(SHARED_DESKTOP_MAX_EXTENT),
    height: z.number().finite().min(1).max(SHARED_DESKTOP_MAX_EXTENT),
  })
  .strict();
export type SharedDesktopRectangle = z.infer<typeof SharedDesktopRectangle>;

/** Keep a rectangle at least the minimum size and fully inside the shared extent inset; clients clamp further to their own workspace. */
export function fitSharedRectangle(rectangle: {x: number; y: number; width: number; height: number}): SharedDesktopRectangle {
  const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
  const max = SHARED_DESKTOP_MAX_EXTENT - 2 * CANVAS_INSET;
  const width = Math.round(Math.min(max, Math.max(SHARED_DESKTOP_MIN_WINDOW.width, finite(rectangle.width, SHARED_DESKTOP_MIN_WINDOW.width))));
  const height = Math.round(Math.min(max, Math.max(SHARED_DESKTOP_MIN_WINDOW.height, finite(rectangle.height, SHARED_DESKTOP_MIN_WINDOW.height))));
  const x = Math.round(Math.min(SHARED_DESKTOP_MAX_EXTENT - width - CANVAS_INSET, Math.max(CANVAS_INSET, finite(rectangle.x, CANVAS_INSET))));
  const y = Math.round(Math.min(SHARED_DESKTOP_MAX_EXTENT - height - CANVAS_INSET, Math.max(CANVAS_INSET, finite(rectangle.y, CANVAS_INSET))));
  return {x, y, width, height};
}

export const SharedDesktopScroll = z
  .object({
    path: z.string().max(SHARED_DESKTOP_MAX_PATH),
    left: z.number().finite().min(0).max(SHARED_DESKTOP_MAX_SCROLL),
    top: z.number().finite().min(0).max(SHARED_DESKTOP_MAX_SCROLL),
  })
  .strict();
export type SharedDesktopScroll = z.infer<typeof SharedDesktopScroll>;

export const SharedDesktopWindow = z
  .object({
    app: SharedDesktopApp,
    path: z.string().max(SHARED_DESKTOP_MAX_PATH),
    rectangle: SharedDesktopRectangle,
    maximized: z.boolean(),
    minimized: z.boolean(),
    scroll: SharedDesktopScroll.optional(),
  })
  .strict()
  .superRefine((window, ctx) => {
    if (safeSharedPath(window.path, window.app) !== window.path) {
      ctx.addIssue({code: 'custom', message: 'path is not a canonical route of the app'});
    }
    if (window.scroll !== undefined && window.scroll.path !== window.path) {
      ctx.addIssue({code: 'custom', message: 'scroll path must match window path'});
    }
  });
export type SharedDesktopWindow = z.infer<typeof SharedDesktopWindow>;

export const SharedDesktopDocument = z
  .object({
    version: z.literal(SHARED_DESKTOP_VERSION),
    canvas: z
      .object({
        width: z.literal(SHARED_DESKTOP_CANVAS.width),
        height: z.literal(SHARED_DESKTOP_CANVAS.height),
      })
      .strict(),
    windows: z.array(SharedDesktopWindow).max(SHARED_DESKTOP_MAX_WINDOWS),
    order: z.array(SharedDesktopApp).max(SHARED_DESKTOP_MAX_WINDOWS),
    activeApp: SharedDesktopApp.nullable(),
    showingDesktop: z.boolean(),
    pins: z.array(SharedDesktopApp).max(SHARED_DESKTOP_MAX_PINS),
    theme: SharedDesktopTheme,
  })
  .strict()
  .superRefine((document, ctx) => {
    const apps = document.windows.map((window) => window.app);
    if (new Set(apps).size !== apps.length) ctx.addIssue({code: 'custom', message: 'duplicate window app'});
    if (new Set(document.pins).size !== document.pins.length) ctx.addIssue({code: 'custom', message: 'duplicate pin'});
    if (document.pins.some((app) => !pinnable.has(app))) ctx.addIssue({code: 'custom', message: 'app cannot be pinned'});
    const ordered = new Set(document.order);
    const orderOk =
      ordered.size === document.order.length && apps.every((app) => ordered.has(app)) && document.order.every((app) => apps.includes(app));
    if (!orderOk) ctx.addIssue({code: 'custom', message: 'order must be a permutation of window apps'});
    if (document.showingDesktop) {
      if (document.activeApp != null) ctx.addIssue({code: 'custom', message: 'activeApp must be null while showing desktop'});
    } else if (document.activeApp == null || !apps.includes(document.activeApp)) {
      ctx.addIssue({code: 'custom', message: 'activeApp must reference an open window'});
    }
  });
export type SharedDesktopDocument = z.infer<typeof SharedDesktopDocument>;

export function defaultSharedDesktopDocument(): SharedDesktopDocument {
  return {
    version: SHARED_DESKTOP_VERSION,
    canvas: {width: SHARED_DESKTOP_CANVAS.width, height: SHARED_DESKTOP_CANVAS.height},
    windows: [],
    order: [],
    activeApp: null,
    showingDesktop: true,
    pins: [...SHARED_DESKTOP_DEFAULT_PINS],
    theme: 'harbor',
  };
}

/** One-way conversion of persisted presentation only; never grants runtime authority. */
export function normalizeSharedPresentation(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const document = value as Record<string, unknown>;
  if (!Array.isArray(document.windows) || !Array.isArray(document.order)) return value;
  const canonicalApp = (app: unknown): unknown => app === 'workspace' ? 'external-agents' : app === 'linux-computer' ? 'macos-vm' : app === 'knowledge' || app === 'memory' ? 'agent-vault' : app;
  const retired: Record<string, true> = {files: true, voice: true, 'voice-call': true, 'voice-settings': true, approvals: true};
  const entries = document.windows as unknown[];
  const canonical = new Set(entries.flatMap(entry => entry && typeof entry === 'object' && !Array.isArray(entry) ? [(entry as Record<string, unknown>).app] : []));
  const migratingApps = [...canonical].some(app => typeof app === 'string' && (Object.hasOwn(retired, app) || canonicalApp(app) !== app));
  const seen = new Set<unknown>();
  const windows = entries.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [entry];
    const window = entry as Record<string, unknown>, app = canonicalApp(window.app);
    if (typeof app === 'string' && Object.hasOwn(retired, app) || window.app !== app && canonical.has(app) || migratingApps && seen.has(app)) return [];
    seen.add(app);
    if (!SharedDesktopApp.safeParse(app).success) return [entry];
    const id = app as SharedDesktopApp;
    const route = (path: unknown) => {
      if (id === 'macos-vm' && typeof path === 'string' && path.split(/[?#]/)[0] === '/linux-computer') return '/macos-vm';
      if (id === 'control-panel' && typeof path === 'string' && ['/agent-settings/desktop', '/agent-settings/voice'].includes(path.split(/[?#]/)[0]!)) return '/agent-settings';
      return safeSharedPath(path, id);
    };
    const path = route(window.path);
    if (path === null) return [{...window, app}];
    const result: Record<string, unknown> = {...window, app, path};
    if (path !== window.path && window.scroll && typeof window.scroll === 'object' && !Array.isArray(window.scroll)) {
      const scroll = window.scroll as Record<string, unknown>;
      if (scroll.path === window.path && route(scroll.path) === path) result.scroll = {...scroll, path};
      else delete result.scroll;
    }
    return [result];
  });
  const order = migratingApps ? document.order.map(canonicalApp).filter((app, index, all) => seen.has(app) && all.indexOf(app) === index) : document.order;
  if (migratingApps) for (const window of windows) if (window && typeof window === 'object' && 'app' in window && !order.includes(window.app)) order.push(window.app);
  let activeApp = canonicalApp(document.activeApp);
  let showingDesktop = document.showingDesktop;
  if (migratingApps && showingDesktop) activeApp = null;
  else if (migratingApps && !windows.some(window => window && typeof window === 'object' && 'app' in window && window.app === activeApp && !('minimized' in window && window.minimized))) {
    activeApp = [...order].reverse().find(app => windows.some(window => window && typeof window === 'object' && 'app' in window && window.app === app && !('minimized' in window && window.minimized))) ?? null;
    showingDesktop = activeApp === null;
  }
  const migratingPins = Array.isArray(document.pins) && document.pins.some(app => typeof app === 'string' && (Object.hasOwn(retired, app) || canonicalApp(app) !== app));
  const pins = Array.isArray(document.pins) ? migratingPins ? document.pins.map(canonicalApp).filter((app, index, all) => typeof app === 'string' && !Object.hasOwn(retired, app) && all.indexOf(app) === index) : document.pins : undefined;
  return {...document, windows, order, activeApp, showingDesktop, ...(pins ? {pins} : {})};
}

const LegacyRectangle = z
  .object({
    x: z.number().finite().min(0).max(LEGACY_MAX_COORDINATE),
    y: z.number().finite().min(0).max(LEGACY_MAX_COORDINATE),
    width: z.number().finite().min(1).max(LEGACY_MAX_COORDINATE),
    height: z.number().finite().min(1).max(LEGACY_MAX_COORDINATE),
  })
  .strict();
const LegacyWindow = z
  .object({
    app: SharedDesktopApp,
    path: z.string().max(SHARED_DESKTOP_MAX_PATH),
    rectangle: LegacyRectangle,
    maximized: z.boolean(),
    minimized: z.boolean(),
    scroll: SharedDesktopScroll.optional(),
  })
  .strict();
const LegacySnapshot = z
  .object({
    version: z.literal(1),
    windows: z.array(LegacyWindow).max(SHARED_DESKTOP_MAX_WINDOWS),
    order: z.array(SharedDesktopApp).max(SHARED_DESKTOP_MAX_WINDOWS),
    activeApp: SharedDesktopApp.nullable(),
    showingDesktop: z.boolean(),
  })
  .strict();

export interface SharedDesktopSeed {
  snapshot?: string;
  pins?: readonly string[];
  theme?: SharedDesktopTheme;
}

/**
 * Convert the legacy per-browser layout (serialized windows, Dock pins and
 * theme) into a shared document, or null when nothing valid remains. Unknown
 * routes fall back to the app default; legacy viewport rectangles were
 * already CSS pixels and are only fitted to the shared extent; duplicated
 * apps are dropped.
 */
export function sharedDocumentFromSeed(seed: SharedDesktopSeed): SharedDesktopDocument | null {
  const document = defaultSharedDesktopDocument();
  let useful = false;
  if (seed.snapshot !== undefined) {
    if (seed.snapshot.length === 0 || seed.snapshot.length > SHARED_DESKTOP_MAX_SNAPSHOT) return null;
    let value: unknown;
    try {
      value = JSON.parse(seed.snapshot);
    } catch {
      return null;
    }
    const parsed = LegacySnapshot.safeParse(normalizeSharedPresentation(value));
    if (!parsed.success) return null;
    const seen = new Set<SharedDesktopApp>();
    for (const entry of parsed.data.windows) {
      if (seen.has(entry.app)) continue;
      seen.add(entry.app);
      const path = safeSharedPath(entry.path, entry.app) ?? safeSharedPath(DEFAULT_SHARED_PATHS[entry.app], entry.app);
      if (path === null) continue;
      const scroll = entry.scroll !== undefined && safeSharedPath(entry.scroll.path, entry.app) === path ? {...entry.scroll, path} : undefined;
      document.windows.push({
        app: entry.app,
        path,
        rectangle: fitSharedRectangle(entry.rectangle),
        maximized: entry.maximized,
        minimized: entry.minimized,
        ...(scroll === undefined ? {} : {scroll}),
      });
    }
    document.order = parsed.data.order.filter((app) => seen.has(app));
    document.activeApp = parsed.data.activeApp;
    document.showingDesktop = parsed.data.showingDesktop;
    useful = true;
  }
  if (seed.pins !== undefined) {
    const pins: SharedDesktopApp[] = [];
    for (const app of seed.pins.slice(0, 100)) {
      const parsed = SharedDesktopApp.safeParse(app === 'workspace' ? 'external-agents' : app === 'linux-computer' ? 'macos-vm' : app === 'knowledge' || app === 'memory' ? 'agent-vault' : app);
      if (!parsed.success || !pinnable.has(parsed.data) || pins.includes(parsed.data)) continue;
      pins.push(parsed.data);
      if (pins.length === SHARED_DESKTOP_MAX_PINS) break;
    }
    document.pins = pins;
    useful = true;
  }
  if (seed.theme !== undefined) {
    document.theme = seed.theme;
    useful = true;
  }
  if (!useful) return null;
  normalizeSharedDocument(document);
  return SharedDesktopDocument.parse(document);
}

const PathString = z.string().max(SHARED_DESKTOP_MAX_PATH);
const SharedDesktopSeedOp = z
  .object({
    op: z.literal('seed-once-if-absent'),
    snapshot: z.string().max(SHARED_DESKTOP_MAX_SNAPSHOT).optional(),
    pins: z.array(z.string().max(64)).max(100).optional(),
    theme: SharedDesktopTheme.optional(),
  })
  .strict();
const SharedDesktopOpenOp = z
  .object({op: z.literal('open'), app: SharedDesktopApp, path: PathString.optional(), rectangle: SharedDesktopRectangle.optional()})
  .strict();
const SharedDesktopPatchOp = z
  .object({
    op: z.literal('patch'),
    app: SharedDesktopApp,
    path: PathString.optional(),
    rectangle: SharedDesktopRectangle.optional(),
    maximized: z.boolean().optional(),
    minimized: z.boolean().optional(),
    scroll: SharedDesktopScroll.optional(),
  })
  .strict();
const SharedDesktopCloseOp = z.object({op: z.literal('close'), app: SharedDesktopApp}).strict();
const SharedDesktopFocusOp = z.object({op: z.literal('focus'), app: SharedDesktopApp}).strict();
const SharedDesktopShowDesktopOp = z.object({op: z.literal('show-desktop')}).strict();
const SharedDesktopPinOp = z.object({op: z.literal('pin'), app: SharedDesktopApp}).strict();
const SharedDesktopUnpinOp = z.object({op: z.literal('unpin'), app: SharedDesktopApp}).strict();
const SharedDesktopThemeOp = z.object({op: z.literal('theme'), theme: SharedDesktopTheme}).strict();

export const SharedDesktopOperation = z.discriminatedUnion('op', [
  SharedDesktopSeedOp,
  SharedDesktopOpenOp,
  SharedDesktopPatchOp,
  SharedDesktopCloseOp,
  SharedDesktopFocusOp,
  SharedDesktopShowDesktopOp,
  SharedDesktopPinOp,
  SharedDesktopUnpinOp,
  SharedDesktopThemeOp,
]);
export type SharedDesktopOperation = z.infer<typeof SharedDesktopOperation>;

export const SharedDesktopOperationRequest = z
  .object({
    clientId: z.uuid(),
    operationId: z.uuid(),
    operations: z.array(SharedDesktopOperation).min(1).max(SHARED_DESKTOP_MAX_OPS),
  })
  .strict();
export type SharedDesktopOperationRequest = z.infer<typeof SharedDesktopOperationRequest>;

export const SharedDesktopSnapshot = z
  .object({
    revision: z.number().int().nonnegative(),
    document: SharedDesktopDocument,
  })
  .strict();
export type SharedDesktopSnapshot = z.infer<typeof SharedDesktopSnapshot>;

export const SharedDesktopCursor = z
  .object({
    x: z.number().finite().min(0).max(SHARED_DESKTOP_MAX_EXTENT),
    y: z.number().finite().min(0).max(SHARED_DESKTOP_MAX_EXTENT),
  })
  .strict();
export type SharedDesktopCursor = z.infer<typeof SharedDesktopCursor>;

export const SharedDesktopPresencePost = z.object({clientId: z.uuid(), cursor: SharedDesktopCursor.nullable()}).strict();
export type SharedDesktopPresencePost = z.infer<typeof SharedDesktopPresencePost>;

/** Server-authoritative peer: identity kind only, never names, emails or HTML. */
export const SharedDesktopPresence = z
  .object({clientId: z.uuid(), kind: z.enum(['owner', 'screen']), cursor: SharedDesktopCursor.nullable(), updatedAt: z.iso.datetime()})
  .strict();
export type SharedDesktopPresence = z.infer<typeof SharedDesktopPresence>;
export const SharedDesktopPresenceEvent = z.object({peers: z.array(SharedDesktopPresence).max(256)}).strict();
export type SharedDesktopPresenceEvent = z.infer<typeof SharedDesktopPresenceEvent>;

/** Task-detail windows are identified only by a task route, so screens never see them. */
const screenHidden = new Set<SharedDesktopApp>(['tasks']);

/**
 * Screen principals see every window as its app's default placeholder route
 * (no owner route, query or scroll) and no task-detail windows, whose only
 * route identifies a task. Geometry, stacking, pins and theme stay shared.
 * The result still validates as a document.
 */
export function redactSharedDesktopForScreen(document: SharedDesktopDocument): SharedDesktopDocument {
  const redacted: SharedDesktopDocument = {
    ...document,
    canvas: {...document.canvas},
    windows: document.windows
      .filter((window) => !screenHidden.has(window.app))
      .map((window) => ({
        app: window.app,
        path: DEFAULT_SHARED_PATHS[window.app],
        rectangle: {...window.rectangle},
        maximized: window.maximized,
        minimized: window.minimized,
      })),
    order: document.order.filter((app) => !screenHidden.has(app)),
    pins: [...document.pins],
  };
  normalizeSharedDocument(redacted);
  return redacted;
}

/** Screen principals may arrange agent-accessible apps only; owner-only apps, seeding and theme are owner edits. */
export function assertScreenSharedOperations(operations: readonly SharedDesktopOperation[]): void {
  for (const operation of operations) {
    if (operation.op === 'seed-once-if-absent' || operation.op === 'theme') {
      throw new AppError('forbidden', 'Only the owner can change this shared display setting', 403);
    }
    if ('app' in operation && (ownerOnly.has(operation.app) || screenHidden.has(operation.app))) {
      throw new AppError('forbidden', 'Agent screens cannot change owner-only shared windows', 403);
    }
  }
}

/**
 * Apply absolute operations to a copy of the document. `absent` is true only
 * when the server has never stored a document (enables the one-time seed).
 * Closed windows are never recreated by patch/focus; open is the only way
 * to create a window.
 */
export function applySharedOperations(
  document: SharedDesktopDocument,
  operations: readonly SharedDesktopOperation[],
  absent: boolean,
): SharedDesktopDocument {
  let working = structuredClone(document);
  for (const operation of operations) working = applySharedOperation(working, operation, absent);
  normalizeSharedDocument(working);
  return SharedDesktopDocument.parse(working);
}

function invalidPath(): never {
  throw new AppError('invalid_input', 'Shared window path is invalid', 422);
}

function applySharedOperation(document: SharedDesktopDocument, operation: SharedDesktopOperation, absent: boolean): SharedDesktopDocument {
  switch (operation.op) {
    case 'seed-once-if-absent': {
      if (!absent) return document;
      const seeded = sharedDocumentFromSeed(operation);
      return seeded ?? document;
    }
    case 'open': {
      const path = operation.path === undefined ? undefined : safeSharedPath(operation.path, operation.app);
      if (path === null) invalidPath();
      const existing = document.windows.find((window) => window.app === operation.app);
      if (existing) {
        if (path !== undefined && path !== existing.path) {
          existing.path = path;
          delete existing.scroll;
        }
        existing.minimized = false;
        focusApp(document, operation.app);
        return document;
      }
      // Peers can reach a cap concurrently: a capacity conflict is a no-op, never a rejected batch.
      if (document.windows.length >= SHARED_DESKTOP_MAX_WINDOWS) return document;
      document.windows.push({
        app: operation.app,
        path: path ?? safeSharedPath(DEFAULT_SHARED_PATHS[operation.app], operation.app) ?? invalidPath(),
        rectangle: fitSharedRectangle(operation.rectangle ?? cascadeRectangle(document.windows.length)),
        maximized: false,
        minimized: false,
      });
      focusApp(document, operation.app);
      return document;
    }
    case 'patch': {
      const window = document.windows.find((entry) => entry.app === operation.app);
      if (!window) return document;
      if (operation.path !== undefined) {
        const path = safeSharedPath(operation.path, operation.app);
        if (path === null) invalidPath();
        if (path !== window.path) {
          window.path = path;
          delete window.scroll;
        }
      }
      if (operation.rectangle !== undefined) window.rectangle = fitSharedRectangle(operation.rectangle);
      if (operation.maximized !== undefined) window.maximized = operation.maximized;
      if (operation.minimized !== undefined) window.minimized = operation.minimized;
      if (operation.scroll !== undefined && safeSharedPath(operation.scroll.path, operation.app) === window.path) window.scroll = {...operation.scroll, path: window.path};
      return document;
    }
    case 'close': {
      const before = document.windows.length;
      document.windows = document.windows.filter((window) => window.app !== operation.app);
      if (document.windows.length === before) return document;
      document.order = document.order.filter((app) => app !== operation.app);
      if (document.activeApp === operation.app) document.activeApp = null;
      if (!document.showingDesktop) selectTop(document);
      return document;
    }
    case 'focus': {
      const window = document.windows.find((entry) => entry.app === operation.app);
      if (!window) return document;
      window.minimized = false;
      focusApp(document, operation.app);
      return document;
    }
    case 'show-desktop': {
      document.activeApp = null;
      document.showingDesktop = true;
      return document;
    }
    case 'pin': {
      if (!pinnable.has(operation.app)) throw new AppError('invalid_input', 'This app cannot be pinned to the Dock', 422);
      if (document.pins.includes(operation.app)) return document;
      if (document.pins.length >= SHARED_DESKTOP_MAX_PINS) return document;
      document.pins.push(operation.app);
      return document;
    }
    case 'unpin': {
      document.pins = document.pins.filter((app) => app !== operation.app);
      return document;
    }
    case 'theme': {
      document.theme = operation.theme;
      return document;
    }
  }
}

function focusApp(document: SharedDesktopDocument, app: SharedDesktopApp): void {
  document.order = [...document.order.filter((entry) => entry !== app), app];
  document.activeApp = app;
  document.showingDesktop = false;
}

function selectTop(document: SharedDesktopDocument): void {
  const top = [...document.order].reverse().find((app) => document.windows.some((window) => window.app === app && !window.minimized));
  if (top === undefined) {
    document.activeApp = null;
    document.showingDesktop = true;
  } else {
    document.activeApp = top;
    document.showingDesktop = false;
  }
}

function cascadeRectangle(index: number): SharedDesktopRectangle {
  const step = index % 4;
  return {x: 140 + step * 28, y: 30 + step * 24, width: 1024, height: 680};
}

/** Restore every document invariant after a batch: order permutation, active window, fitted geometry, valid pins. */
function normalizeSharedDocument(document: SharedDesktopDocument): void {
  for (const window of document.windows) window.rectangle = fitSharedRectangle(window.rectangle);
  const open = new Set(document.windows.map((window) => window.app));
  document.order = document.order.filter((app, index, all) => open.has(app) && all.indexOf(app) === index);
  for (const window of document.windows) if (!document.order.includes(window.app)) document.order.push(window.app);
  document.pins = document.pins.filter((app, index, all) => pinnable.has(app) && all.indexOf(app) === index).slice(0, SHARED_DESKTOP_MAX_PINS);
  if (document.showingDesktop) {
    document.activeApp = null;
    return;
  }
  const active = document.windows.find((window) => window.app === document.activeApp);
  if (active && !active.minimized) return;
  selectTop(document);
}
