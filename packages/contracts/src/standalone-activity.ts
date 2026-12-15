import {z} from 'zod';

/**
 * Every tool, action and phase a standalone control connection can record as an activity. Control stores and
 * publishes activities with these enums and the owner UI parses them with the same ones, so a tool that Control
 * can record can never make the owner's status snapshot unreadable.
 */
export const StandaloneActivityTool = z.enum([
  'agent_os_shell',
  'agent_os_resources',
  'agent_os_screen',
  'agent_os_macos_vm',
  'agent_os_browser',
  'agent_os_subagents',
  'agent_os_remote',
  'agent_os_memory',
  'agent_os_source',
]);
export type StandaloneActivityTool = z.infer<typeof StandaloneActivityTool>;

export const StandaloneActivityAction = z.enum([
  'state', 'command', 'summary', 'screenshot', 'move', 'click', 'double-click', 'type', 'key', 'scroll', 'drag', 'list',
  'provision', 'status', 'exec', 'input', 'start', 'stop', 'restart', 'spawn', 'relaunch', 'wait', 'cancel', 'close', 'bundle',
  'ssh_hosts', 'ssh_exec', 'agent_candidates', 'propose_connection',
  'index', 'log', 'lint', 'search', 'read', 'links', 'link', 'unlink', 'proposals', 'promote', 'reject',
  'develop', 'propose_patch', 'patches',
  'open', 'goto', 'back', 'forward', 'reload', 'snapshot', 'tabs', 'activate',
  'batch',
]);
export type StandaloneActivityAction = z.infer<typeof StandaloneActivityAction>;

export const StandaloneActivityPhase = z.enum([
  'started', 'progress', 'completed', 'dispatched', 'applied', 'rejected', 'expired', 'uncertain', 'failed', 'cancelled',
]);
export type StandaloneActivityPhase = z.infer<typeof StandaloneActivityPhase>;
