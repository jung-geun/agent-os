import { execFile } from 'node:child_process';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('VZ requires Apple Silicon macOS and the macOS SDK');
const execute = promisify(execFile);
const directory = new URL('../.build/vz/', import.meta.url);
const env = {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: homedir(), TMPDIR: tmpdir(), LANG: 'C', LC_ALL: 'C'};
// Both runners carry the same single entitlement (com.apple.security.virtualization); the plist is shared, never duplicated.
const entitlements = fileURLToPath(new URL('../infra/vz/vz-entitlements.plist', import.meta.url));
await mkdir(directory, {recursive: true, mode: 0o700});

async function build(name: string, frameworks: readonly string[]) {
  const binary = new URL(name, directory);
  const temporary = new URL(`${name}.${randomUUID()}`, directory);
  try {
    await execute('/usr/bin/xcrun', ['swiftc', '-O', '-target', 'arm64-apple-macos15.0', ...frameworks.flatMap(framework => ['-framework', framework]), fileURLToPath(new URL(`../infra/vz/${name}.swift`, import.meta.url)), '-o', fileURLToPath(temporary)], {timeout: 180000, maxBuffer: 4 * 1024 * 1024, env});
    await chmod(temporary, 0o700);
    await execute('/usr/bin/codesign', ['--force', '--sign', '-', '--entitlements', entitlements, fileURLToPath(temporary)], {timeout: 30000, maxBuffer: 1024 * 1024, env});
    await execute('/usr/bin/codesign', ['--verify', '--strict', fileURLToPath(temporary)], {timeout: 30000, maxBuffer: 1024 * 1024, env});
    await rename(temporary, binary);
    console.log(`Built signed ${fileURLToPath(binary)}; no VM or service started. Distribute this binary with its signature intact.`);
  } finally {
    await rm(temporary, {force: true});
  }
}

const only = process.argv.slice(2);
const wanted = (name: string) => only.length === 0 || only.includes(name);
// macOS guest runner (VZMacOSBootLoader) used by the agent's isolated macOS computer.
if (wanted('vz-sandbox-runner')) await build('vz-sandbox-runner', ['Virtualization', 'AppKit']);
// Linux guest runner (VZEFIBootLoader) used by scripts/linux-vm.ts.
if (wanted('vz-linux-runner')) await build('vz-linux-runner', ['Virtualization', 'AppKit']);
