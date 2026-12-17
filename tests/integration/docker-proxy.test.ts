import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {AppError} from '@agent-os/contracts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {registerDockerRoutes} from '../../apps/control/src/docker-routes.ts';
import {execFile} from 'node:child_process';
import {connect} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer,type Server} from 'node:http';
import {Readable} from 'node:stream';
import {promisify} from 'node:util';
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {DockerProxyService,GENERATION_LABEL,TENANT_LABEL,type DockerTenant} from '../../apps/control/src/docker-proxy.ts';
import {HostDockerEngine} from '../../apps/control/src/docker-engine.ts';
import {integrationFixture,seedComputeCapacity,type IntegrationFixture} from './fixtures.ts';

const exec=promisify(execFile),context=process.env.AGENT_OS_TEST_DOCKER_CONTEXT??'desktop-linux',image='redis:7-alpine',qualification='ai.agent-os.docker.qualification';
const docker=async(...args:string[])=>(await exec('docker',['--context',context,...args],{timeout:120_000,maxBuffer:8*1024*1024})).stdout.trim();
let ready=false,pulledHere=false,skipReason='';
let f:IntegrationFixture,proxy:DockerProxyService,server:Server,port:number,imageId:string,freeBytes=64*1024**3;
const run=randomUUID().slice(0,8),a:DockerTenant={kind:'agent',id:'qual-a-'+run,generation:1},b:DockerTenant={kind:'main',id:'qual-b-'+run,generation:3};
const foreign={volume:'aos-qual-foreign-'+run,network:'aos-qual-foreign-'+run,container:'aos-qual-foreign-'+run};
async function call(tenant:DockerTenant,method:string,url:string,body?:unknown){
 const raw=body===undefined?Buffer.alloc(0):Buffer.from(JSON.stringify(body));
 const response=await proxy.handle(tenant,Object.assign(Readable.from(raw.length?[raw]:[]),{method,url,headers:raw.length?{'content-type':'application/json','content-length':String(raw.length)}:{}}));
 const chunks:Buffer[]=[];for await(const chunk of response.body)chunks.push(Buffer.from(chunk));const text=Buffer.concat(chunks).toString();
 let json:any;try{json=text?JSON.parse(text):undefined;}catch{json=undefined;}
 return {status:response.statusCode,text,json};
}
const cli=(...args:string[])=>exec('docker',['-H','tcp://127.0.0.1:'+port,...args],{timeout:120_000,maxBuffer:8*1024*1024,env:{...process.env,DOCKER_CONTEXT:'',DOCKER_HOST:'',DOCKER_BUILDKIT:'0'}});

describe('sandbox Docker proxy against the host engine',()=>{
 beforeEach(async ctx=>{
  if(!ready){console.warn('skipped: '+skipReason);ctx.skip();}
  await seedComputeCapacity(f.db);
 });
 beforeAll(async()=>{
  // The image must be on the host engine; pull it when missing (time-limited). Without a registry the file is skipped, not failed.
  try{await docker('image','inspect',image);}
  catch{
   try{await docker('pull',image);pulledHere=true;}
   catch(error){skipReason='image '+image+' is not on the host engine and could not be pulled: '+(error instanceof Error?error.message.split('\n')[0]:String(error));return;}
  }
  f=await integrationFixture();
  // Real engine for every Docker call; only the capacity sample is substituted so the reserve path is deterministic.
  const engine=new HostDockerEngine(context);engine.disk=async()=>({freeBytes,vmBytes:freeBytes,hostBytes:freeBytes});
  proxy=new DockerProxyService({db:f.db,engine,diskTtlMs:0});
  imageId=await docker('image','inspect',image,'--format','{{.Id}}');
  // Foreign objects: exact labelled qualification objects outside every AgentOS tenant.
  await docker('volume','create','--label',qualification+'=foreign',foreign.volume);
  await docker('network','create','--internal','--label',qualification+'=foreign',foreign.network);
  await docker('create','--name',foreign.container,'--label',qualification+'=foreign','--network','none','-v',foreign.volume+':/data','--entrypoint','/bin/sh',image,'-c','sleep 300');
  ready=true;
  server=createServer(proxy.requestHandler(()=>a));server.on('upgrade',proxy.upgradeHandler(()=>a));
  const listening=Promise.withResolvers<void>();server.listen(0,'127.0.0.1',listening.resolve);await listening.promise;port=(server.address() as {port:number}).port;
 },180_000);
 afterAll(async()=>{
  if(!ready){await f?.close();return;}
  server?.close();
  for(const tenant of [a,b])await proxy?.removeTenant(tenant).catch(()=>undefined);
  await docker('rm','--force','--volumes',foreign.container).catch(()=>undefined);
  await docker('network','rm',foreign.network).catch(()=>undefined);
  await docker('volume','rm',foreign.volume).catch(()=>undefined);
  if(pulledHere)await docker('image','rm',image).catch(()=>undefined);
  await f?.close();
 },180_000);

 it('labels owned objects, filters lists and hides foreign and cross-tenant objects as not found',async()=>{
  // A real pull needs registry access; this ledger row stands for an earlier successful tenant pull.
  await f.db.sql`INSERT INTO docker_tenants(tenant,generation,kind,tenant_id) VALUES(${'agent:'+a.id},'1','agent',${a.id})`;
  await f.db.sql`INSERT INTO docker_images(tenant,generation,image_id,image_references) VALUES(${'agent:'+a.id},'1',${imageId},${f.db.sql.json([image])})`;
  expect((await call(a,'POST','/v1.47/volumes/create',{Name:'data',Labels:{[TENANT_LABEL]:'agent:spoof'}})).status).toBe(201);
  expect((await call(a,'POST','/networks/create',{Name:'net',Driver:'bridge'})).status).toBe(201);
  const volume=await call(a,'GET','/volumes/data');expect(volume.json.Labels).toMatchObject({[TENANT_LABEL]:'agent:'+a.id,[GENERATION_LABEL]:'1'});
  expect((await call(b,'POST','/volumes/create',{Name:'data'})).status).toBe(201);
  const listed=await call(a,'GET','/volumes');expect(listed.json.Volumes.map((entry:any)=>entry.Labels[TENANT_LABEL])).toEqual(['agent:'+a.id]);
  for(const path of ['/containers/'+foreign.container+'/json','/volumes/'+foreign.volume,'/networks/'+foreign.network,'/containers/agent-os-postgres-1/json','/networks/bridge','/networks/host'])expect((await call(a,'GET',path)).status,path).toBe(404);
  const foreignId=await docker('inspect','--format','{{.Id}}',foreign.container);
  for(const id of [foreignId,foreignId.slice(0,12),foreignId.slice(0,4)])expect((await call(a,'GET','/containers/'+id+'/json')).status).toBe(404);
  // Mutating negatives target only the labelled qualification container, never live foreign workloads.
  expect((await call(a,'POST','/containers/'+foreign.container+'/start')).status).toBe(404);
  expect(await docker('inspect','--format','{{.State.Status}}',foreign.container)).toBe('created');
  expect((await call(a,'GET','/containers/json?all=1')).json).toEqual([]);
  expect((await call(b,'GET','/volumes/data')).json.Labels[TENANT_LABEL]).toBe('main:'+b.id);
  expect((await call(b,'GET','/images/'+image+'/json')).status).toBe(404);
  const info=(await call(a,'GET','/info')).json;expect(info).not.toHaveProperty('Swarm');expect(info).not.toHaveProperty('DockerRootDir');expect(info.Containers).toBe(0);
  for(const [method,path] of [['GET','/swarm'],['GET','/nodes'],['GET','/services'],['GET','/secrets'],['GET','/plugins'],['POST','/auth'],['GET','/events'],['GET','/system/df'],['POST','/commit'],['POST','/images/load'],['POST','/containers/prune'],['POST','/v1.47/containers/prune'],['POST','/images/prune'],['POST','/volumes/prune'],['POST','/networks/prune'],['POST','/build/prune'],['POST','/system/prune'],['GET','/distribution/redis/json']])expect((await call(a,method!,path!)).status,path).toBe(403);
  // Host-console prune never widens the tenant surface: foreign qualification objects survive every denied prune.
  expect(await docker('inspect','--format','{{.State.Status}}',foreign.container)).toBe('created');expect(await docker('volume','inspect','--format','{{.Name}}',foreign.volume)).toBe(foreign.volume);
 },120_000);

 it('rejects privileged, host and unowned container configurations',async()=>{
  const base={Image:image,Entrypoint:['/bin/sh'],Cmd:['-c','true'],HostConfig:{Binds:['data:/data']}};
  const cases:[string,unknown][]=[
   ['privileged',{...base,HostConfig:{...base.HostConfig,Privileged:true}}],
   ['host network',{...base,HostConfig:{...base.HostConfig,NetworkMode:'host'}}],
   ['default bridge',{...base,HostConfig:{...base.HostConfig,NetworkMode:'bridge'}}],
   ['foreign network',{...base,HostConfig:{...base.HostConfig,NetworkMode:foreign.network}}],
   ['host bind',{...base,HostConfig:{Binds:['/etc:/data']}}],
   ['foreign volume',{...base,HostConfig:{Binds:[foreign.volume+':/data']}}],
   ['device',{...base,HostConfig:{...base.HostConfig,Devices:[{PathOnHost:'/dev/kmsg',PathInContainer:'/dev/kmsg',CgroupPermissions:'r'}]}}],
   ['capability',{...base,HostConfig:{...base.HostConfig,CapAdd:['SYS_ADMIN']}}],
   ['published port',{...base,HostConfig:{...base.HostConfig,PortBindings:{'6379/tcp':[{HostPort:'16379'}]}}}],
   ['pid host',{...base,HostConfig:{...base.HostConfig,PidMode:'host'}}],
   ['seccomp disabled',{...base,HostConfig:{...base.HostConfig,SecurityOpt:['seccomp=unconfined']}}],
   ['bind mount',{...base,HostConfig:{Mounts:[{Type:'bind',Source:'/',Target:'/data'}]}}],
   ['volume driver options',{...base,HostConfig:{Mounts:[{Type:'volume',Source:'data',Target:'/data',VolumeOptions:{DriverConfig:{Name:'local',Options:{type:'none',o:'bind',device:'/'}}}}]}}],
   ['sysctl',{...base,HostConfig:{...base.HostConfig,Sysctls:{'net.ipv4.ip_forward':'1'}}}],
   ['anonymous image volume',{...base,HostConfig:{}}],
   ['oversized memory',{...base,HostConfig:{...base.HostConfig,Memory:8*1024**3}}],
   ['foreign volumes-from',{...base,HostConfig:{...base.HostConfig,VolumesFrom:[foreign.container]}}],
  ];
  for(const [name,body] of cases)expect((await call(a,'POST','/containers/create?name=bad',body)).status,name).not.toBeLessThan(400);
  expect((await call(a,'POST','/volumes/create',{Name:'hostbind',Driver:'local',DriverOpts:{type:'none',o:'bind',device:'/'}})).status).toBe(403);
  expect((await call(a,'POST','/networks/create',{Name:'macvlan',Driver:'macvlan'})).status).toBe(403);
  expect((await call(a,'GET','/containers/json?all=1')).json).toEqual([]);
 },120_000);

 it('runs owned containers with forced isolation, exec, logs and attach through the CLI',async()=>{
  const created=await call(a,'POST','/containers/create?name=worker',{Image:image,Entrypoint:['/bin/sh'],Cmd:['-c','echo ready; sleep 120'],HostConfig:{Binds:['data:/data'],NetworkMode:'net'}});
  expect(created.status).toBe(201);
  const inspected=JSON.parse(await docker('inspect',created.json.Id))[0];
  expect(inspected.Name).toMatch(/^\/aos-[a-f0-9]{20}-worker$/);
  expect(inspected.HostConfig).toMatchObject({Privileged:false,Memory:1024**3,NanoCpus:1e9,PidsLimit:512,PortBindings:{},SecurityOpt:['no-new-privileges:true']});
  expect(inspected.Mounts.map((mount:any)=>[mount.Type,mount.Name])).toEqual([['volume',expect.stringMatching(/-data$/)]]);
  expect(Object.keys(inspected.NetworkSettings.Networks)).toEqual([expect.stringMatching(/-net$/)]);
  expect((await call(a,'POST','/containers/worker/start')).status).toBe(204);
  const {stdout:execOut}=await cli('exec','worker','sh','-c','echo exec-ok > /data/proof && cat /data/proof');expect(execOut.trim()).toBe('exec-ok');
  const privileged=await call(a,'POST','/containers/worker/exec',{Cmd:['id'],Privileged:true});expect(privileged.status).toBe(403);
  const logs=await cli('logs','worker');expect(logs.stdout).toContain('ready');
  const {stdout:runOut}=await cli('run','--rm','-v','data:/data','--network','net','--entrypoint','cat',image,'/data/proof');expect(runOut.trim()).toBe('exec-ok');
  await expect(cli('run','--rm','--privileged','--entrypoint','true',image)).rejects.toThrow();
  await expect(cli('run','--rm','-v','/:/host','--entrypoint','true',image)).rejects.toThrow();
  const {stdout:ps}=await cli('ps','--format','{{.Names}}');expect(ps.trim().split('\n')).toEqual([expect.stringMatching(/-worker$/)]);
  // Split packet: the exec-start body arrives after the upgrade headers were parsed.
  const execId=(await call(a,'POST','/containers/worker/exec',{Cmd:['echo','split-ok'],AttachStdout:true,AttachStderr:true})).json.Id;
  const client=connect(port,'127.0.0.1'),chunks:Buffer[]=[],ended=Promise.withResolvers<void>(),body=JSON.stringify({Detach:false,Tty:false});
  client.on('data',chunk=>chunks.push(Buffer.from(chunk)));client.once('end',()=>ended.resolve());client.once('error',ended.reject);
  client.write(`POST /v1.47/exec/${execId}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${body.length}\r\n\r\n`);
  await delay(250);client.write(body);
  await Promise.race([ended.promise,delay(15_000).then(()=>{throw new Error('split-packet exec did not finish');})]);client.destroy();
  const raw=Buffer.concat(chunks).toString('latin1');expect(raw).toMatch(/^HTTP\/1\.1 101 /);expect(raw).toContain('split-ok');
  // Tenant networks are always internal: no route to host.docker.internal / the Mac's loopback services (this proxy port).
  expect(JSON.parse(await docker('network','inspect',inspected.HostConfig.NetworkMode))[0].Internal).toBe(true);
  const probe=await cli('run','--rm','-v','data:/data','--network','net','--entrypoint','/bin/sh',image,'-c',`wget -T 3 -q -O- http://host.docker.internal:${port}/_ping && echo HOST-REACHED || echo host-unreachable`);
  expect(probe.stdout).toContain('host-unreachable');expect(probe.stdout).not.toContain('HOST-REACHED');
  expect((await call(a,'POST','/containers/worker/stop?t=1')).status).toBe(204);
 },180_000);

 it('rejects unsafe legacy builds, never touches shared tags and refuses work below the disk reserve',async()=>{
  const entry=(name:string,content:string,type='0')=>{const data=Buffer.from(content),header=Buffer.alloc(512);header.write(name);header.write('0000644\0',100);header.write('0000000\0',108);header.write('0000000\0',116);header.write(data.length.toString(8).padStart(11,'0')+'\0',124);header.write('00000000000\0',136);header.write('        ',148);header.write(type,156);header.write('ustar\0',257);header.write('00',263);let sum=0;for(const byte of header)sum+=byte;header.write(sum.toString(8).padStart(6,'0')+'\0 ',148);return Buffer.concat([header,data,Buffer.alloc((512-data.length%512)%512)]);};
  const archive=(...entries:Buffer[])=>Buffer.concat([...entries,Buffer.alloc(1024)]);
  const build=async(query:string,body:Buffer|string)=>{const response=await proxy.handle(a,Object.assign(Readable.from([typeof body==='string'?archive(entry('Dockerfile',body)):body]),{method:'POST',url:'/build?'+query,headers:{'content-type':'application/x-tar'}}));for await(const _ of response.body);return response.statusCode;};
  const tags=async()=>docker('image','ls','-a','--no-trunc','--format','{{.Repository}}:{{.Tag}} {{.ID}}');
  const shared=await tags();
  expect(await build('t=hostnet&networkmode=host','FROM '+image+'\nRUN true')).toBe(403);
  expect(await build('t=foreignbase','FROM postgres:16\nRUN true')).toBe(404);
  expect(await build('t=localforeign','FROM agent-os-agent:0.1.0\nRUN true')).toBe(404);
  expect(await build('t=mount','FROM '+image+'\nRUN --mount=type=bind,target=/x true')).toBe(403);
  expect(await build('t=session&session=abc','FROM '+image)).toBe(403);
  // A PAX path override could rename an unvalidated entry to Dockerfile after the harmless one was checked.
  expect(await build('t=pax',archive(entry('Dockerfile','FROM '+image+'\n'),entry('PaxHeaders/evil','24 path=Dockerfile\n','x'),entry('evil','FROM postgres:16\nRUN --mount=type=bind,target=/x true\n')))).toBe(403);
  expect(await build('t=gnu',archive(entry('././@LongLink','Dockerfile\0','L'),entry('evil','FROM postgres:16\n')))).toBe(403);
  expect(await build('t=duplicate',archive(entry('Dockerfile','FROM '+image+'\n'),entry('./Dockerfile','FROM postgres:16\n')))).toBe(403);
  expect(await build('t=nested&dockerfile=link/Dockerfile',archive(entry('link','','2'),entry('link/Dockerfile','FROM '+image+'\n')))).toBe(403);
  expect(await build('t=owned','FROM '+image+'\nRUN echo built > /built')).toBe(200);
  const owned=await call(a,'GET','/images/owned/json');expect(owned.status).toBe(200);
  expect(owned.json.RepoTags).toEqual([expect.stringMatching(/^aos-[a-f0-9]{20}-owned:latest$/)]);
  // Registry pull: resolved to a digest, never pulled by tag, and exposed only through a tenant-private tag.
  const pulled=await call(a,'POST','/images/create?fromImage=redis&tag=7-alpine');expect(pulled.status).toBe(200);
  const pulledInspect=await call(a,'GET','/images/redis:7-alpine/json');expect(pulledInspect.status).toBe(200);
  expect(pulledInspect.json.RepoTags).toEqual(expect.arrayContaining([expect.stringMatching(/^aos-[a-f0-9]{20}-redis:7-alpine$/)]));
  expect((await call(a,'POST','/images/create?fromImage=agent-os-agent&tag=0.1.0')).status).toBe(404);
  expect((await call(a,'POST','/images/create?fromImage=postgres&tag=16&platform=linux/amd64')).status).toBe(403);
  const after=(await tags()).split('\n').filter(line=>!/^aos-[a-f0-9]{20}-/.test(line));
  expect(after.filter(line=>!line.startsWith('<none>')).sort()).toEqual(shared.split('\n').filter(line=>!line.startsWith('<none>')).sort());
  freeBytes=1024;
  expect((await call(a,'POST','/volumes/create',{Name:'blocked'})).status).toBe(507);
  expect((await call(a,'POST','/images/create?fromImage=alpine&tag=latest')).status).toBe(507);
  freeBytes=64*1024**3;
 },180_000);
 it('reserves max memory under shared admission and refuses stale, pressured or exhausted capacity',async()=>{
  await seedComputeCapacity(f.db,{sampledAt:Date.now()-16000});expect((await call(a,'POST','/containers/worker/start')).status).toBe(503);
  await seedComputeCapacity(f.db,{hostPressure:true});expect((await call(a,'POST','/containers/worker/start')).status).toBe(503);
  await seedComputeCapacity(f.db,{dockerMemTotal:1024*1024*1024});expect((await call(a,'POST','/containers/worker/start')).status).toBe(409);
  expect(await docker('inspect','--format','{{.State.Running}}',(await call(a,'GET','/containers/worker/json')).json.Id)).toBe('false');
  await seedComputeCapacity(f.db);expect((await call(a,'POST','/containers/worker/start')).status).toBe(204);
  const rows=await f.db.sql`SELECT c.memory_bytes FROM docker_compute d JOIN compute_reservations c ON c.resource_kind='docker' AND c.resource_id=d.resource_id AND c.state='held' WHERE d.tenant=${'agent:'+a.id}`;expect(rows.some(row=>Number(row.memory_bytes)===1024**3)).toBe(true);
  await call(a,'POST','/containers/worker/stop?t=1');
 },120_000);

 it('serves owner overview, bounded logs and actions only for AgentOS tenant objects',async()=>{
  const origin='http://127.0.0.1:1',check=async(headers:Headers)=>{if(headers.get('cookie')!=='owner=fixture')throw new AppError('unauthorized','Fixture owner required',401);return f.owner;};
  const auth={ownerPrincipal:check,requireOwnerMutation:async(headers:Headers)=>{await check(headers);if(headers.get('origin')!==origin||headers.get('x-agent-os-csrf')!=='fixture-csrf')throw new AppError('forbidden','Fixture owner CSRF required',403);return f.owner;}} as unknown as AuthService;
  const app=Fastify();app.setErrorHandler((error,_request,reply)=>{const status=error instanceof AppError?error.status:422;reply.code(status).send({error:{code:error instanceof AppError?error.code:'invalid_input'}});});registerDockerRoutes(app,{docker:proxy,auth});
  const headers={cookie:'owner=fixture',origin,'x-agent-os-csrf':'fixture-csrf'};
  // The production Postgres container exists only where AgentOS itself runs on Docker (not on a dev host): its state must simply not change.
  const postgresState=()=>docker('inspect','--format','{{.State.Running}}','agent-os-postgres-1').catch(()=>'absent');
  const postgresBefore=await postgresState();
  try{
   expect((await app.inject({method:'GET',url:'/api/docker'})).statusCode).toBe(401);
   const overview=(await app.inject({method:'GET',url:'/api/docker',headers})).json();
   expect(overview.tenants.map((entry:any)=>entry.tenant.id).sort()).toEqual([a.id,b.id].sort());
   const worker=overview.tenants.find((entry:any)=>entry.tenant.id===a.id).containers[0];expect(worker.Names[0]).toMatch(/-worker$/);
   expect(JSON.stringify(overview)).not.toContain(foreign.container);expect(JSON.stringify(overview)).not.toContain('agent-os-postgres-1');
   const logs=await app.inject({method:'POST',url:'/api/docker/action',headers,payload:{tenant:a,kind:'containers',id:worker.Id,action:'logs'}});expect(logs.statusCode).toBe(200);expect(logs.json().logs).toContain('ready');
   expect((await app.inject({method:'POST',url:'/api/docker/action',headers:{...headers,'x-agent-os-csrf':''},payload:{tenant:a,kind:'containers',id:worker.Id,action:'start'}})).statusCode).toBe(403);
   expect((await app.inject({method:'POST',url:'/api/docker/action',headers,payload:{tenant:a,kind:'containers',id:foreign.container,action:'start'}})).statusCode).toBe(404);
   expect((await app.inject({method:'POST',url:'/api/docker/action',headers,payload:{tenant:b,kind:'containers',id:worker.Id,action:'stop'}})).statusCode).toBe(404);
   expect((await app.inject({method:'POST',url:'/api/docker/action',headers,payload:{tenant:a,kind:'containers',id:worker.Id,action:'start'}})).statusCode).toBe(200);
   expect(await docker('inspect','--format','{{.State.Running}}',worker.Id)).toBe('true');
   expect((await app.inject({method:'POST',url:'/api/docker/action',headers,payload:{tenant:a,kind:'containers',id:worker.Id,action:'stop'}})).statusCode).toBe(200);
   expect(await postgresState()).toBe(postgresBefore);
  }finally{await app.close();}
 },120_000);

 it('tears down exactly the owned tenant objects and leaves shared and foreign objects intact',async()=>{
  const before=await docker('ps','-a','--format','{{.ID}}');
  await proxy.removeTenant(a);
  for(const kind of ['container','volume','network'] as const)expect(await docker(kind,'ls',...kind==='container'?['-a']:[],'-q','--filter','label='+TENANT_LABEL+'=agent:'+a.id)).toBe('');
  expect(await docker('image','ls','-q','--filter','label='+TENANT_LABEL+'=agent:'+a.id)).toBe('');
  expect((await docker('image','ls','-a','--format','{{.Repository}}')).split('\n').filter(repository=>/^aos-[a-f0-9]{20}-/.test(repository))).toEqual([]);
  expect(await docker('image','inspect',image,'--format','{{.Id}}')).toBe(imageId);
  expect(await docker('inspect','--format','{{.Name}}',foreign.container)).toBe('/'+foreign.container);
  expect(await docker('volume','inspect','--format','{{.Name}}',foreign.volume)).toBe(foreign.volume);
  expect((await call(b,'GET','/volumes/data')).status).toBe(200);
  expect((await call(a,'GET','/volumes')).status).toBe(403);
  const after=await docker('ps','-a','--format','{{.ID}}');expect(after.split('\n').filter(id=>!before.includes(id))).toEqual([]);
 },180_000);
});
