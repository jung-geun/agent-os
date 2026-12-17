import {mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {configureBridgeBinary} from '../apps/host-bridge/src/registry.ts';
import {requireSupportedNodeRuntime} from '@agent-os/contracts/node-runtime';

requireSupportedNodeRuntime();

// Tool identity is the hash of the shipped bridge executable. Control-side tests only need a stable one, so they never
// depend on a developer having built the real binary.
const directory=join(tmpdir(),'agentos-test-bridge');mkdirSync(directory,{recursive:true,mode:0o700});
export const fixtureBridgeBinary=join(directory,'host-bridge-fixture');writeFileSync(fixtureBridgeBinary,'agent-os fixture bridge executable v1',{mode:0o700});
configureBridgeBinary(fixtureBridgeBinary);

// The background metrics collector is on by default (prometheus-runtime.ts collectorDefaultEnabled): a Control started by a test must
// never download Prometheus from GitHub or start resident processes. Tests that cover the default pass their own environment.
process.env.AGENTOS_METRICS_COLLECTOR??='off';
