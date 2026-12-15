import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';

const exec = promisify(execFile);
const Image = z.object({ Id: z.string().regex(/^sha256:[a-f0-9]{64}$/), RepoDigests: z.array(z.string()).nullable().optional(), Architecture: z.string(), Os: z.string(), Config: z.object({ User: z.string().optional() }) });
async function inspect(image: string) {
 const { stdout } = await exec('docker', ['image', 'inspect', image], { maxBuffer: 1024 * 1024 });
 const [metadata] = z.array(Image).min(1).parse(JSON.parse(stdout) as unknown);
 if (!metadata || metadata.Architecture !== 'arm64' || metadata.Os !== 'linux') throw new Error(image + ': expected linux/arm64 image');
 return { ...metadata, immutableRef: metadata.RepoDigests?.[0] ?? metadata.Id };
}
async function run(image: string, entrypoint: string, args: string[], mem0 = false) {
 const { stdout, stderr } = await exec('docker', ['run', '--rm', '--platform', 'linux/arm64', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m', ...(mem0?['--user','10001:10001','--tmpfs','/app/history:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size=16m']:[]), '--entrypoint', entrypoint, image, ...args], { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
 return { stdout: stdout.trim(), stderr: stderr.trim() };
}
const agent = await inspect('agent-os-agent:0.1.0');
if (agent.Config.User !== '1000:1000') throw new Error('Agent image must run as non-root UID/GID1000');
const agentProof = await run(agent.immutableRef, '/bin/bash', ['-euc', `
test "$(uname -m)" = aarch64
test "$(id -u)" = 1000
test "$(node -p 'process.versions.node')" = 24.22.1
node --version
python3 --version
git --version
bash --version
curl --version
tmux -V
claude --version
codex --version
node --input-type=module -e 'import {spawnSync} from "node:child_process";const result=spawnSync("/usr/local/libexec/agent-os/native-auth-exec",["/usr/bin/true"],{stdio:"inherit"});if(result.status!==0)process.exit(1);console.log("Native parent-bound launcher executed")'
cd /opt/agent-os
# This intentionally exercises package loading boundaries inside Linux, never host modules.
node --input-type=module -e 'await import("@earendil-works/pi-agent-core"); await import("@earendil-works/pi-ai"); await import("@anthropic-ai/claude-agent-sdk"); await import("@openai/codex-sdk"); console.log("All three official harness SDKs loaded on",process.platform,process.arch)'
printf 'native binaries: '; readlink -f /usr/local/bin/node /usr/local/bin/claude /usr/local/bin/codex
uname -m
`]);
const mem0 = await inspect('agent-os-mem0:0.1.0');
const mem0Proof = await run(mem0.immutableRef, '/bin/sh', ['-euc', `test "$(uname -m)" = aarch64; test "$(id -u)" = 10001; python --version; python -c 'import mem0; import fastapi; import psycopg; print("Pinned Mem0 source package loaded")'; cat /opt/agent-os/source-wheel/SHA256SUMS; uname -m`], true);
console.log(JSON.stringify({ agent: { immutableRef: agent.immutableRef, id: agent.Id, repoDigests: agent.RepoDigests ?? [], architecture: agent.Architecture, user: agent.Config.User, proof: agentProof }, mem0: { immutableRef: mem0.immutableRef, id: mem0.Id, repoDigests: mem0.RepoDigests ?? [], architecture: mem0.Architecture, proof: mem0Proof } }, null, 2));
