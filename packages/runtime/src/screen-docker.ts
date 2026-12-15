import {spawn} from 'node:child_process';
import {AppError} from '@agent-os/contracts';
class DockerFailure extends Error { constructor(readonly stderr: string, readonly exitCode: number | null) { super('Desktop Docker operation failed'); } }
export async function desktopDockerCommand(args: string[], input?: Uint8Array | string | readonly Uint8Array[], options: { context?: string; env?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; acceptedExitCodes?: number[] } = {}): Promise<Buffer> {
 options.signal?.throwIfAborted();
 const { promise, resolve: resolveResult, reject } = Promise.withResolvers<Buffer>();
  const child = spawn('docker', [...(options.context ? ['--context', options.context] : []), ...args], { shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: options.context ? undefined : process.env.DOCKER_HOST, DOCKER_CONTEXT: options.context ? undefined : process.env.DOCKER_CONTEXT, ...options.env } });
  const chunks: Buffer[] = []; let size = 0; let stderr = ''; let failure: Error | undefined;
  const abort = () => { failure = options.signal?.reason instanceof Error ? options.signal.reason : new Error('Desktop operation aborted'); child.kill('SIGKILL'); };
  const timer = setTimeout(() => { failure = new AppError('runtime_unavailable', 'Desktop Docker operation timed out; outcome is unconfirmed', 503); child.kill('SIGKILL'); }, options.timeoutMs ?? 120_000);
  options.signal?.addEventListener('abort', abort, { once: true });
  child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > (options.maxBytes ?? 4 * 1024 * 1024)) { failure = new AppError('runtime_unavailable', 'Desktop Docker response exceeded its bound', 503); child.kill('SIGKILL'); } else chunks.push(chunk); });
  child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 16384) stderr += chunk.toString(); });
  child.on('error', error => { failure = error; });
  child.on('close', code => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); if (failure) reject(failure); else if (code !== 0 && !options.acceptedExitCodes?.includes(code ?? -1)) reject(new DockerFailure(stderr, code)); else resolveResult(Buffer.concat(chunks)); });
  child.stdin.on('error', () => {});
  if (Array.isArray(input)) { for (const chunk of input) child.stdin.write(chunk); child.stdin.end(); } else child.stdin.end(input as Uint8Array | string | undefined);
 return promise;
}
