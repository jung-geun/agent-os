import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/** Claude Code version the pinned transport (@openclaw/ai) sends for a Claude subscription token when it knows no newer one. */
export const CLAUDE_CODE_VERSION_FLOOR = '2.1.280';
/** Documented minimum Claude Code versions per Claude model (id prefix → version); models not listed have no known minimum. */
export const CLAUDE_CODE_MINIMUMS: Readonly<Record<string, string>> = {
  'claude-opus-5-5': '2.1.280', 'claude-sonnet-5-5': '2.1.284', 'claude-haiku-5-5': '2.1.293', 'claude-fable-5-2': '2.1.321',
};

export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; }
  return 0;
}
/** The version the transport actually sends: the installed one when it is newer than the floor, else the floor. */
export function effectiveClaudeCodeVersion(installed: string | undefined): string {
  return installed && compareVersions(installed, CLAUDE_CODE_VERSION_FLOOR) > 0 ? installed : CLAUDE_CODE_VERSION_FLOOR;
}
/** Minimum Claude Code version documented for a model id, if any. */
export function claudeCodeMinimum(modelId: string): string | undefined {
  const id = modelId.toLowerCase();
  return Object.entries(CLAUDE_CODE_MINIMUMS).find(([prefix]) => id === prefix || id.startsWith(`${prefix}-`) || id.startsWith(`${prefix}[`))?.[1];
}
/** Models whose documented minimum is newer than the version that would be sent. Listed regardless; this only reports. */
export function claudeModelsAboveRuntime(modelIds: readonly string[], installed: string | undefined): { id: string; minimum: string; effective: string }[] {
  const effective = effectiveClaudeCodeVersion(installed);
  return modelIds.flatMap(id => { const minimum = claudeCodeMinimum(id); return minimum && compareVersions(minimum, effective) > 0 ? [{ id, minimum, effective }] : []; });
}

export function parseClaudeCodeVersion(output: string): string | undefined { return /^\s*(\d+\.\d+\.\d+)(?:\s|$)/.exec(output)?.[1]; }

async function executable(path: string): Promise<boolean> { try { await access(path, constants.X_OK); return true; } catch { return false; } }
/** `claude --version` of the owner's installed Claude Code (PATH, then ~/.local/bin), read with a short timeout. */
export async function probeClaudeCodeVersion(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const directories = [...(env.PATH ?? '').split(delimiter).filter(Boolean), join(homedir(), '.local', 'bin')];
  for (const directory of directories) {
    const candidate = join(directory, 'claude');
    if (!await executable(candidate)) continue;
    const output = await new Promise<string | undefined>(resolve => {
      execFile(candidate, ['--version'], { timeout: 1500, maxBuffer: 4096, env: { PATH: '/usr/bin:/bin', HOME: homedir() } }, (error, stdout) => resolve(error ? undefined : String(stdout)));
    });
    const version = output ? parseClaudeCodeVersion(output) : undefined;
    if (version) return version;
  }
  return undefined;
}

let cached: { expires: number; value: Promise<string | undefined> } | undefined;
/** Cached probe: 10 minutes after a reading, 1 minute after finding nothing, so an upgrade is noticed without a restart. */
export function installedClaudeCodeVersion(): Promise<string | undefined> {
  if (cached && Date.now() < cached.expires) return cached.value;
  const entry = { expires: Date.now() + 600_000, value: probeClaudeCodeVersion().catch(() => undefined) };
  void entry.value.then(value => { if (!value) entry.expires = Date.now() + 60_000; });
  cached = entry;
  return entry.value;
}
