import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statfs } from 'node:fs/promises';
import { defaultHome } from './config.ts';
import { dirname, join, resolve } from 'node:path';
import { AppError } from '@agent-os/contracts';

const execute = promisify(execFile);
const maximum = BigInt(Number.MAX_SAFE_INTEGER);
export const VZ_MIN_MEMORY_BYTES = 4 * 1024 ** 3;
export const VZ_HOST_RESERVE_MEMORY_BYTES = 1024 ** 3;
export const VZ_MIN_FREE_DISK_BYTES = 30 * 1024 ** 3;
export const VZ_MAX_CONCURRENT_SLOTS = 2;
export interface ExactHostMemory { level: 1 | 2 | 4; totalBytes: number; availableBytes: number }

/** Count only reclaimable non-overlapping pages; pressure never substitutes for a measurement. */
export function parseDarwinHostMemory(sysctl: string, statistics: string): ExactHostMemory {
  const values = sysctl.trim().split(/\s+/);
  if (values.length !== 2 || !/^[124]$/.test(values[0]!) || !/^\d+$/.test(values[1]!)) throw new Error('Invalid sysctl memory sample');
  const level = Number(values[0]) as 1 | 2 | 4, total = BigInt(values[1]!);
  const page = /page size of (\d+) bytes/.exec(statistics);
  if (!page || total <= 0n || total > maximum) throw new Error('Invalid host memory size');
  const size = BigInt(page[1]!);
  if (size < 4096n || size > 65536n || (size & (size - 1n)) !== 0n) throw new Error('Invalid vm_stat page size');
  const count = (label: string) => {
    const matches = [...statistics.matchAll(new RegExp('^' + label + ':\\s+(\\d+)\\.\\s*$', 'gm'))];
    if (matches.length !== 1) throw new Error(`Missing or duplicate vm_stat ${label}`);
    return BigInt(matches[0]![1]!);
  };
  const free = count('Pages free'), speculative = count('Pages speculative'), files = count('File-backed pages'), purgeable = count('Pages purgeable');
  // Speculative pages are included in free. Purgeable anonymous pages are not file-backed.
  if (speculative > free) throw new Error('Inconsistent vm_stat speculative pages');
  const available = (free - speculative + files + purgeable) * size;
  if (available > total) throw new Error('Inconsistent vm_stat available memory');
  return { level, totalBytes: Number(total), availableBytes: Number(available) };
}
export async function readExactDarwinHostMemory(): Promise<ExactHostMemory> {
  const options = {timeout: 3000, maxBuffer: 16384, encoding: 'utf8' as const, env: {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', LC_ALL: 'C'}};
  const [sysctl, vmstat] = await Promise.all([
    execute('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'hw.memsize'], options),
    execute('/usr/bin/vm_stat', [], options),
  ]);
  return parseDarwinHostMemory(sysctl.stdout, vmstat.stdout);
}
/** Walk only actual ancestors of the destination; never substitute the home filesystem. */
export async function readVzFreeDisk(target: string): Promise<number> {
  let path = resolve(target);
  for (;;) {
    try {
      const stats = await statfs(path, {bigint: true});
      const bytes = stats.bavail * stats.bsize;
      if (bytes < 0n || bytes > maximum) throw new Error('Invalid filesystem capacity');
      return Number(bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(path);
      if (parent === path) throw error;
      path = parent;
    }
  }
}
export interface VzAdmissionCheck {
  hostSupported: boolean; pressureLevel: 1 | 2 | 4 | null;
  freeMemoryBytes: number; freeDiskBytes: number; requestedMemoryBytes: number; requiredMemoryBytes: number;
  activeSlots: number; maxSlots: number; admitted: boolean; reason?: string;
}
export function evaluateVzAdmission(input: {hostSupported: boolean; memory: ExactHostMemory | null; freeDiskBytes: number; activeSlots: number; requestedMemoryBytes: number}): VzAdmissionCheck {
  const {hostSupported, memory, freeDiskBytes, activeSlots, requestedMemoryBytes} = input;
  const requiredMemoryBytes = requestedMemoryBytes + VZ_HOST_RESERVE_MEMORY_BYTES;
  const check: VzAdmissionCheck = {hostSupported, pressureLevel: memory?.level ?? null, freeMemoryBytes: memory?.availableBytes ?? 0, freeDiskBytes, requestedMemoryBytes, requiredMemoryBytes, activeSlots, maxSlots: VZ_MAX_CONCURRENT_SLOTS, admitted: false};
  if (!hostSupported) check.reason = 'Apple Virtualization requires Apple Silicon macOS. 이 기기에서는 macOS VM을 사용할 수 없습니다.';
  else if (!Number.isSafeInteger(activeSlots) || activeSlots < 0 || !Number.isSafeInteger(requestedMemoryBytes) || requestedMemoryBytes < VZ_MIN_MEMORY_BYTES || !Number.isSafeInteger(requiredMemoryBytes)) check.reason = 'Invalid VZ admission request.';
  else if (activeSlots >= VZ_MAX_CONCURRENT_SLOTS) check.reason = 'Maximum concurrent macOS VM slots (2) reached.';
  else if (!memory) check.reason = 'Fresh host memory measurement is unavailable.';
  else if (memory.level === 4) check.reason = 'Host memory pressure is critical (level 4).';
  else if (!Number.isSafeInteger(freeDiskBytes) || freeDiskBytes < VZ_MIN_FREE_DISK_BYTES) check.reason = 'Insufficient disk space on the VM destination filesystem.';
  else if (memory.availableBytes < requiredMemoryBytes) check.reason = 'Insufficient host memory for requested guest memory plus 1 GiB host reserve.';
  else check.admitted = true;
  return check;
}
export async function checkVzAdmission(activeSlots = 0, requestedMemoryBytes = VZ_MIN_MEMORY_BYTES, targetDir?: string): Promise<VzAdmissionCheck> {
  const hostSupported = process.platform === 'darwin' && process.arch === 'arm64';
  // Off Apple Silicon macOS nothing is measured (Linux has no sysctl memorystatus or vm_stat): the check only carries the reason.
  if (!hostSupported) return evaluateVzAdmission({hostSupported, memory: null, freeDiskBytes: 0, activeSlots, requestedMemoryBytes});
  const dir = targetDir ?? join(defaultHome(), 'vz');
  const [memory, freeDiskBytes] = await Promise.all([readExactDarwinHostMemory().catch(() => null), readVzFreeDisk(dir).catch(() => 0)]);
  return evaluateVzAdmission({hostSupported, memory, freeDiskBytes, activeSlots, requestedMemoryBytes});
}
export function assertVzAdmission(check: VzAdmissionCheck): void {
  if (!check.admitted) throw new AppError('capacity_exceeded', check.reason ?? 'VZ admission rejected', 503);
}
