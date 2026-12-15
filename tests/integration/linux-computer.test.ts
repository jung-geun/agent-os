import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import type * as ChildProcess from 'node:child_process';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Sql} from '@agent-os/db';

const mocks = vi.hoisted(() => ({exec: vi.fn()}));
vi.mock('node:child_process',async original => ({...await original<typeof ChildProcess>(),execFile: Object.assign(vi.fn(),{[Symbol.for('nodejs.util.promisify.custom')]: mocks.exec})}));
import {LinuxComputerService} from '../../apps/control/src/linux-computer-service.ts';
import {createComputerService,assertComputerBackendUnoccupied,computerBackendNotice} from '../../apps/control/src/computer-service.ts';
import {VzSandboxService} from '../../apps/control/src/vz-sandbox-service.ts';

const instanceId = 'a2e9e93e-cb88-4ccd-9239-1967d0d81a4c';
const imageId = 'sha256:' + 'a'.repeat(64),containerId = 'b'.repeat(64);
const linuxImage = '09c45a89-992b-4a18-b495-5d176a9a6c43';
const spec = {id: instanceId,name: 'Controlled Linux fixture'};
let service: LinuxComputerService,root: string,record: Record<string,unknown> | undefined;
let imageArchitecture: string,labels: Record<string,string>,volume: string,network: string,foreignLabels: boolean;
let assignmentPermissions: string[];
let nativeRunning:boolean;

beforeEach(async () => {
  vi.resetAllMocks();record = undefined;labels = {};volume = '';network = '';foreignLabels = false;imageArchitecture = 'arm64';
  assignmentPermissions = [];
  nativeRunning = false;
  root = await realpath(await mkdtemp(join(tmpdir(),'aos-linux-computer-test-')));
  const query = Object.assign(async (parts: TemplateStringsArray,...values: unknown[]) => {
    const text = parts.join('?');
    if (text.startsWith('INSERT INTO linux_computer_assignments')) {assignmentPermissions = z.array(z.string()).parse(values[3]);return [];}
    if (text.startsWith('SELECT id FROM linux_computer_assignments')) return typeof values[3] === 'string' && assignmentPermissions.includes(values[3]) ? [{id: values[0]}] : [];
    if (text.startsWith('INSERT INTO linux_computers')) {record = {id: values[0],spec: values[1],volume_name: values[2],image_id: values[3],container_id: null,state: 'error',runtime_started_at: null,error: 'controlled pending fixture',control_mode: 'agent',control_epoch: 0};return [];}
    if (text.startsWith('UPDATE linux_computers SET container_id=')) {if (record) Object.assign(record,{container_id: values[0],state: 'stopped',error: null});return [];}
    if (text.startsWith('SELECT * FROM linux_computers WHERE id=')) return record ? [record] : [];
    if (text.startsWith('SELECT id FROM linux_computers WHERE id=')) return record ? [{id: instanceId}] : [];
    if (text.startsWith('SELECT * FROM linux_computers') || text.startsWith('SELECT id FROM linux_computers')) return [];
    if (text.startsWith('DELETE FROM linux_computers')) {record = undefined;return [];}
    return [];
  },{json: (value: unknown) => value});
  // Controlled tagged-SQL seam, not a database or native runtime proof.
  const sql = query as unknown as Sql;
  mocks.exec.mockImplementation(async (_program: string,args: string[]) => {
    const command = args[0];
    if (command === 'info') return {stdout: JSON.stringify({ID: 'controlled-engine',OSType: 'linux',Architecture: 'aarch64',NCPU: 4,MemTotal: 16 * 1024 ** 3})};
    if (command === 'image') return {stdout: JSON.stringify([{Id: imageId,Os: 'linux',Architecture: imageArchitecture,Created: '2026-11-06T00:00:00Z',Config: {Labels: {'ai.agent-os.image-role': 'linux-computer'}}}])};
    if (command === 'volume' && args[1] === 'create') {volume = args.at(-1)!;labels = Object.fromEntries(args.flatMap((value,index) => value === '--label' ? [args[index + 1]!.split('=')] : []));return {stdout: volume};}
    if (command === 'volume' && args[1] === 'inspect') return {stdout: JSON.stringify([{Name: volume,Driver: 'local',Options: null,Labels: labels}])};
    if (command === 'network' && args[1] === 'create') {network = args.at(-1)!;return {stdout: 'c'.repeat(64)};}
    if (command === 'network' && args[1] === 'inspect') return {stdout: JSON.stringify([{Id: 'c'.repeat(64),Name: network,Driver: 'bridge',Scope: 'local',Labels: labels,Options: {'com.docker.network.bridge.enable_icc': 'false'},Containers: {}}])};
    if (command === 'create') return {stdout: containerId + '\n'};
    if (command === 'container' && args[1] === 'inspect') return {stdout: JSON.stringify([{Id: containerId,Config: {Image: imageId,Labels: foreignLabels ? {} : labels},State: {Running: nativeRunning,Pid: nativeRunning ? 1234 : 0,StartedAt: nativeRunning ? '2026-11-06T00:00:00Z' : '0001-01-01T00:00:00Z'},Mounts: [{Type: 'volume',Name: volume,Destination: '/home/agent'}],HostConfig: {Privileged: false,PidMode: '',IpcMode: 'private',NetworkMode: network,Memory: 2 * 1024 ** 3,NanoCpus: 2e9,Devices: [],DeviceRequests: null,Binds: null,VolumesFrom: null,PortBindings: {},CapAdd: null,CapDrop: ['CAP_NET_RAW'],SecurityOpt: ['seccomp=controlled-policy']},NetworkSettings: {Networks: {[network]: {NetworkID: '',IPAddress: ''}}}}])};
    if (command === 'rm' || ['volume','network'].includes(command!) && args[1] === 'rm') return {stdout: ''};
    throw new Error('Unexpected controlled Docker command: ' + args.join(' '));
  });
  service = new LinuxComputerService(root,sql);
  await service.initialize();
});
afterEach(async () => {await service.close();await rm(root,{recursive: true,force: true});});

describe('Linux container computer boundaries (controlled metadata; no native screenshot proof)',() => {
  it('selects by actual server platform and preserves the macOS VZ root',() => {
    // Constructor only: no engine or daemon operations occur in this assertion.
    const facade = createComputerService(root,{} as Sql);
    if (process.platform === 'darwin') {expect(facade).toBeInstanceOf(VzSandboxService);expect(facade.rootDir).toBe(join(root,'vz'));}
    else if (process.platform === 'linux') expect(facade).toBeInstanceOf(LinuxComputerService);
  });
  it('creates a retained isolated container and a durable named home volume without host shares',async () => {
    const status = await service.create(spec);
    expect(status).toMatchObject({id: instanceId,baseImage: linuxImage,platform: 'linux',runtimeKind: 'container',state: 'stopped',memoryBytes: 2 * 1024 ** 3,cpuCount: 2,ipAddress: null,sshPort: null});
    const create = mocks.exec.mock.calls.map(call => call[1] as string[]).find(args => args[0] === 'create')!;
    expect(create).toContain(`--network=${network}`);expect(create).toContain('--ipc=private');expect(create).toContain('--cap-drop=NET_RAW');expect(create).toContain('--restart=no');expect(create).toContain('--memory-swap');
    expect(create[create.indexOf('--memory') + 1]).toBe(String(2 * 1024 ** 3));expect(create[create.indexOf('--memory-swap') + 1]).toBe(String(2 * 1024 ** 3));
    const networkCreate = mocks.exec.mock.calls.map(call => call[1] as string[]).find(args => args[0] === 'network' && args[1] === 'create')!;
    expect(networkCreate).toContain('com.docker.network.bridge.enable_icc=false');expect(create).not.toContain('--network=bridge');
    expect(create.filter(value => value.startsWith('type='))).toEqual([`type=volume,source=${volume},target=/home/agent`]);
    expect(create).not.toContain('--privileged');expect(create).not.toContain('--device');expect(create).not.toContain('--volume');expect(create).not.toContain('--publish');
    expect(create.at(-1)).toBe(imageId);
  });
  it('rejects a wrong-architecture image before creating any volume or container',async () => {
    imageArchitecture = 'amd64';
    await expect(service.create(spec)).rejects.toMatchObject({code: 'runtime_unavailable'});
    expect(mocks.exec.mock.calls.some(call => ['create','volume'].includes(call[1][0]))).toBe(false);
  });
  it('refuses to stop or remove a container after its ownership labels change',async () => {
    await service.create(spec);foreignLabels = true;
    await expect(service.delete(instanceId)).rejects.toMatchObject({code: 'runtime_unavailable'});
    expect(mocks.exec.mock.calls.some(call => ['stop','rm'].includes(call[1][0]))).toBe(false);
    foreignLabels = false;
  });
  it('rejects a running container without its actual dedicated network identity',async () => {
    await service.create(spec);
    nativeRunning = true;
    await expect(service.get(instanceId)).rejects.toMatchObject({code:'runtime_unavailable'});
  });
  it('requires explicit registered-main validation rather than accepting arbitrary assignment actor strings',async () => {
    await service.create(spec);
    await expect(service.approveLease(instanceId,{actor: {kind: 'main',id: 'arbitrary'},permissions: ['exec'],ttlSeconds: null})).rejects.toMatchObject({code: 'forbidden'});
  });
  it.each([['screenshot'],['input'],['screenshot','input']])('refuses lifecycle for a read/input-only assignment %j',async (...permissions: string[]) => {
    await service.create(spec);
    const actor = {kind: 'main' as const,id: 'external:a2e9e93e-cb88-4ccd-9239-1967d0d81a4c'};
    service.validateActor = async source => {expect(source).toEqual(actor);};
    const allowed = z.array(z.enum(['exec','screenshot','input'])).parse(permissions);
    const lease = await service.approveLease(instanceId,{actor,permissions: allowed,ttlSeconds: null});
    await expect(service.agentAction({action: 'start',id: instanceId,leaseId: lease.id},{kind: 'agent',actor,assertCurrent: async () => {}})).rejects.toMatchObject({code: 'forbidden'});
    expect(mocks.exec.mock.calls.some(call => call[1][0] === 'start')).toBe(false);
  });
  it('requires owner controller authority for lifecycle mutation',async () => {
    await service.create(spec);
    await expect(service.action(instanceId,'start')).rejects.toMatchObject({code: 'forbidden'});
    await expect(service.action(instanceId,'start',{kind: 'owner',assertCurrent: async () => {}},0)).rejects.toMatchObject({code: 'revision_conflict'});
    expect(mocks.exec.mock.calls.some(call => call[1][0] === 'start')).toBe(false);
  });
});

describe('computer backend selection',() => {
  const platform = Object.getOwnPropertyDescriptor(process,'platform')!;
  const as = (value: string) => Object.defineProperty(process,'platform',{...platform,value});
  afterEach(() => {Object.defineProperty(process,'platform',platform);});
  const rows = (found: {vz?: boolean;linux?: boolean}) => Object.assign(async (parts: TemplateStringsArray) => {
    const text = parts.join('?');
    return text.includes('FROM vz_sandboxes') && found.vz || text.includes('FROM linux_computers') && found.linux ? [{id: instanceId}] : [];
  },{json: (value: unknown) => value}) as unknown as Sql;
  it('keeps VZ as the macOS default and lets the owner explicitly select Linux containers',() => {
    as('darwin');
    expect(createComputerService(root,{} as Sql)).toBeInstanceOf(VzSandboxService);
    expect(createComputerService(root,{} as Sql,{backend: 'vz'})).toBeInstanceOf(VzSandboxService);
    const container = createComputerService(root,{} as Sql,{backend: 'container'});
    expect(container).toBeInstanceOf(LinuxComputerService);expect(container.rootDir).toBe(join(root,'linux-computers'));
  });
  it('never selects macOS VZ on a Linux host',() => {
    as('linux');
    expect(createComputerService(root,{} as Sql)).toBeInstanceOf(LinuxComputerService);
    expect(createComputerService(root,{} as Sql,{backend: 'container'})).toBeInstanceOf(LinuxComputerService);
    // An explicit vz (e.g. a configuration carried over from a Mac) no longer stops Control: VZ is unavailable on this device and the
    // Linux container backend serves the computer app; the notice says why.
    expect(createComputerService(root,{} as Sql,{backend: 'vz'})).toBeInstanceOf(LinuxComputerService);
    expect(computerBackendNotice('vz')).toContain('이 기기에서 사용할 수 없습니다');
    expect(computerBackendNotice('container')).toBeNull();
    as('darwin');
    expect(computerBackendNotice('vz')).toBeNull();
  });
  it('refuses a backend switch while the other backend still has registered computers',async () => {
    as('darwin');
    await expect(assertComputerBackendUnoccupied(rows({vz: true}),'container')).rejects.toMatchObject({code: 'conflict'});
    await expect(assertComputerBackendUnoccupied(rows({linux: true}),'vz')).rejects.toMatchObject({code: 'conflict'});
    await expect(assertComputerBackendUnoccupied(rows({linux: true}))).rejects.toMatchObject({code: 'conflict'});
    await expect(assertComputerBackendUnoccupied(rows({linux: true}),'container')).resolves.toBeUndefined();
    await expect(assertComputerBackendUnoccupied(rows({vz: true}))).resolves.toBeUndefined();
  });
});
