import {defineConfig,mergeConfig} from 'vitest/config';
import base from './vitest.config';

/**
 * The suite for GitHub-hosted Linux runners: everything except the files that need this Mac's host
 * (Docker engine with prepared images, macOS binaries, Apple VZ, sshd/lsof at macOS paths, built native helpers).
 * The full suite, including these files, runs on the self-hosted Mac mini job; both must pass before a merge.
 * Measured 2026-12-08: in node:24.22.1-bookworm these are exactly the files that fail for missing host facilities.
 */
export const macOnlyTests=[
 'tests/integration/docker-proxy.test.ts', // host Docker engine + pulled redis:7-alpine
 'tests/integration/host-control-startup.test.ts', // docker CLI and engine
 'tests/integration/native-archive-reader.test.ts', // native OpenClaw packages require Apple Silicon macOS
 'tests/integration/native-auth-process.test.ts', // built native-auth-exec helper
 'tests/integration/password-recovery-console.test.ts', // /usr/sbin/lsof and macOS process ownership
 'tests/integration/vz-base-setup.test.ts', // /usr/sbin/sshd and the VZ bootstrap path
];

// Hosted runners are several times slower than the Mac mini; three tests that finish in well under a second there
// hit the 5 s default under x86-64 emulation. A larger budget changes no assertion.
export default mergeConfig(base,defineConfig({test:{exclude:[...macOnlyTests,'**/node_modules/**'],testTimeout:30_000,hookTimeout:60_000}}));
