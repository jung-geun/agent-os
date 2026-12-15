import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type * as ChildProcess from 'node:child_process';
import type * as FileSystem from 'node:fs/promises';

const mocks=vi.hoisted(()=>({exec:vi.fn(),realpath:vi.fn(),stat:vi.fn(),statfs:vi.fn()}));
vi.mock('node:child_process',async original=>{
 const actual=await original<typeof ChildProcess>();
 return {...actual,execFile:Object.assign(vi.fn(),{[Symbol.for('nodejs.util.promisify.custom')]:mocks.exec})};
});
vi.mock('node:fs/promises',async original=>({...await original<typeof FileSystem>(),realpath:mocks.realpath,stat:mocks.stat,statfs:mocks.statfs}));
import {resolveLocalDockerEndpoint} from '../../packages/runtime/src/docker-context.ts';
import {HostDockerEngine} from '../../apps/control/src/docker-engine.ts';

const socket='/synthetic/docker.sock',endpoint='unix://'+socket,image='sha256:'+'a'.repeat(64),id='b'.repeat(64);
beforeEach(()=>{
 vi.resetAllMocks();vi.stubEnv('DOCKER_CONTEXT','');vi.stubEnv('DOCKER_HOST','');
 mocks.exec.mockImplementation(async(program:string,args:string[])=>{
  expect(program).toBe('docker');
  const command=args.includes('context')?'context':args[2];
  if(command==='context')return {stdout:JSON.stringify({name:'desktop-linux',host:endpoint})};
  if(command==='info')return {stdout:JSON.stringify({OperatingSystem:'Docker Desktop'})};
  if(command==='image')return {stdout:image};
  if(command==='create')return {stdout:id};
  if(command==='start')return {stdout:'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 999999 100 8192 1% /\n'};
  if(command==='rm')return {stdout:id};
  throw new Error('Unexpected synthetic Docker command');
 });
 mocks.realpath.mockResolvedValue('/Volumes/External/Docker.raw');mocks.stat.mockResolvedValue({isFile:()=>true});mocks.statfs.mockResolvedValue({bavail:4096n,bsize:1024n});
});
afterEach(()=>vi.unstubAllEnvs());

describe('local Docker context selection (controlled commands, no host mutation)',()=>{
 it('uses explicit context ahead of inherited context and host without switching the current context',async()=>{
  vi.stubEnv('DOCKER_CONTEXT','foreign');vi.stubEnv('DOCKER_HOST','tcp://remote:2375');
  expect(await resolveLocalDockerEndpoint('desktop-linux')).toEqual({context:'desktop-linux',endpoint,socketPath:socket});
  expect(mocks.exec.mock.calls[0]![1]).toEqual(['--context','desktop-linux','context','inspect','desktop-linux','--format','{"name":{{json .Name}},"host":{{json .Endpoints.docker.Host}}}']);
 });
 it('uses inherited context only without a host override and resolves current context without either',async()=>{
  vi.stubEnv('DOCKER_CONTEXT','desktop-linux');
  expect((await resolveLocalDockerEndpoint()).context).toBe('desktop-linux');
  vi.stubEnv('DOCKER_CONTEXT','');
  expect((await resolveLocalDockerEndpoint()).context).toBe('desktop-linux');
  expect(mocks.exec.mock.calls[1]![1]).toEqual(['context','inspect','--format','{"name":{{json .Name}},"host":{{json .Endpoints.docker.Host}}}']);
 });
 it('matches Docker CLI host-override precedence over inherited context',async()=>{
  vi.stubEnv('DOCKER_CONTEXT','desktop-linux');vi.stubEnv('DOCKER_HOST',endpoint);
  expect(await resolveLocalDockerEndpoint()).toEqual({context:undefined,endpoint,socketPath:socket});expect(mocks.exec).not.toHaveBeenCalled();
 });
 it('honors a local DOCKER_HOST without resolving an unrelated context',async()=>{
  vi.stubEnv('DOCKER_HOST',endpoint);
  expect(await resolveLocalDockerEndpoint()).toEqual({context:undefined,endpoint,socketPath:socket});expect(mocks.exec).not.toHaveBeenCalled();
 });
 it.each(['tcp://remote:2375','ssh://owner@remote','unix://remote/run/docker.sock','unix:///tmp/docker.sock?unsafe=1','unix:///tmp/docker.sock#fragment','unix:///tmp/%00.sock'])('rejects nonlocal or malformed endpoints: %s',async host=>{
  vi.stubEnv('DOCKER_HOST',host);await expect(resolveLocalDockerEndpoint()).rejects.toMatchObject({code:'docker_unavailable'});
 });
 it('does not fall back after selected context inspection fails',async()=>{
  mocks.exec.mockRejectedValue(new Error('Desktop is not installed'));
  await expect(resolveLocalDockerEndpoint('desktop-linux')).rejects.toMatchObject({code:'docker_unavailable'});expect(mocks.exec).toHaveBeenCalledTimes(1);
 });
});

describe('Docker Desktop binding disk reserve (controlled metadata and commands)',()=>{
 it('measures the actual disk file host volume and binds to the smaller free capacity',async()=>{
  const engine=new HostDockerEngine('desktop-linux');
  expect(await engine.disk()).toEqual({freeBytes:4*1024**2,vmBytes:8*1024**2,hostBytes:4*1024**2});
  expect(mocks.statfs).toHaveBeenCalledWith('/Volumes/External/Docker.raw',{bigint:true});
 });
 it('never treats an absent relocated disk or its default directory as authoritative host free space',async()=>{
  mocks.realpath.mockRejectedValue(new Error('Missing Docker.raw'));
  await expect(new HostDockerEngine('desktop-linux').disk()).rejects.toMatchObject({code:'docker_disk_unknown'});
  expect(mocks.statfs).not.toHaveBeenCalled();expect(mocks.exec.mock.calls.some(([,args])=>args.includes('create'))).toBe(false);
 });
 it('accepts Docker Desktop selected through the default context',async()=>{
  const execute=mocks.exec.getMockImplementation()!;
  mocks.exec.mockImplementation(async(...args)=>((args[1] as string[]).includes('context')?{stdout:JSON.stringify({name:'default',host:endpoint})}:execute(...args)));
  expect(await new HostDockerEngine('default').disk()).toEqual({freeBytes:4*1024**2,vmBytes:8*1024**2,hostBytes:4*1024**2});
 });
 it('requires a Desktop daemon, not merely a matching context name',async()=>{
  mocks.exec.mockImplementation(async(_program:string,args:string[])=>({stdout:JSON.stringify(args.includes('context')?{name:'desktop-linux',host:endpoint}:{OperatingSystem:'Other Linux'})}));
  await expect(new HostDockerEngine('desktop-linux').disk()).rejects.toMatchObject({code:'docker_disk_unknown'});expect(mocks.realpath).not.toHaveBeenCalled();
 });
 it('removes only its exact helper container even when the capacity sample fails',async()=>{
  const execute=mocks.exec.getMockImplementation()!;
  mocks.exec.mockImplementation(async(...args)=>{if((args[1] as string[]).includes('start'))throw new Error('Synthetic sample failed');return execute(...args);});
  await expect(new HostDockerEngine('desktop-linux').disk()).rejects.toThrow('Synthetic sample failed');
  expect(mocks.exec.mock.calls.at(-1)![1]).toEqual(['--host',endpoint,'rm','--force','--volumes',id]);
 });
});
