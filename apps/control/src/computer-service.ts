import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import type {Sql} from '@agent-os/db';
import {VzSandboxService} from './vz-sandbox-service.ts';
import {LinuxComputerService, type LinuxComputerOptions} from './linux-computer-service.ts';

/** Public structural contract shared by VZ and isolated Linux container computers. */
export type ComputerService = Pick<VzSandboxService,keyof VzSandboxService>;

/** `backend` is an explicit owner-host setting. Unset keeps the actual-platform default:
 * macOS VZ on darwin, Linux containers on linux. `container` also works on macOS (Docker
 * Desktop); the server still exposes exactly one computer platform, so VZ guests and Linux
 * containers are never mixed. `vz` requires an Apple Silicon macOS host: on a Linux host an
 * explicit `vz` (for example a configuration carried over from a Mac) is not usable on this
 * device, so Control starts with the Linux container backend instead of failing
 * (computerBackendNotice says why).
 */
export function selectedComputerBackend(backend?: 'vz'|'container'): 'vz'|'container' {
  if (process.platform === 'darwin') return backend === 'container' ? 'container' : 'vz';
  if (process.platform === 'linux') return 'container';
  throw new AppError('runtime_unavailable','컴퓨터 런타임은 macOS 또는 Linux 호스트가 필요합니다.',503);
}

/** Why the configured backend is not the one in use on this device (null when it is). */
export function computerBackendNotice(backend?: 'vz'|'container'): string | null {
  return backend === 'vz' && process.platform !== 'darwin' ? 'macOS VM(VZ) 컴퓨터는 이 기기에서 사용할 수 없습니다(Apple Silicon macOS 필요). 이 기기에서는 Docker 기반 Linux 컴퓨터를 사용합니다.' : null;
}

/** A backend switch must never orphan guests: the other backend's registered computers keep their own state, so refuse to start until the owner deletes them. */
export async function assertComputerBackendUnoccupied(sql: Sql, backend?: 'vz'|'container'): Promise<void> {
  const selected = selectedComputerBackend(backend);
  const other = selected === 'container' ? await sql`SELECT id FROM vz_sandboxes LIMIT 1` : await sql`SELECT id FROM linux_computers LIMIT 1`;
  if (other.length) throw new AppError('conflict',selected === 'container' ? '등록된 macOS VZ 컴퓨터가 있어 Linux 컨테이너 백엔드로 전환할 수 없습니다. 소유자가 먼저 삭제해야 합니다.' : '등록된 Linux 컨테이너 컴퓨터가 있어 macOS VZ 백엔드로 전환할 수 없습니다. 소유자가 먼저 삭제해야 합니다.',409);
}

export function createComputerService(home: string, sql: Sql, options: LinuxComputerOptions & {runnerPath?: string; backend?: 'vz'|'container'} = {}): ComputerService {
  if (selectedComputerBackend(options.backend) === 'vz') return new VzSandboxService(join(home,'vz'),options.runnerPath,sql);
  return new LinuxComputerService(join(home,'linux-computers'),sql,options);
}
