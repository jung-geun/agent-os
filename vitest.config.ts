import {defineConfig} from 'vitest/config';

export default defineConfig({test:{
 // Release copies and retained QA artifacts are evidence, not a second test suite.
 include:['tests/**/*.test.ts','packages/**/*.test.ts'],
 // Pins host tool identity to a fixture executable so Control tests do not need the built Rust bridge.
 setupFiles:['tests/setup-bridge-binary.ts'],
 // Each integration fixture owns a fresh temporary SQLite file, but suite files have not been shown to be
 // independent of other shared host state (ports, processes, timing-sensitive lock tests) when run concurrently.
 fileParallelism:false,
}});
