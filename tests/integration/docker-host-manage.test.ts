import {createHash} from 'node:crypto';
import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {DockerHostOverview,DockerJob,type DockerJob as Job} from '@agent-os/contracts/docker-host';
import {TcpDockerEngine} from '../../apps/control/src/docker-engine.ts';
import {DockerHostService} from '../../apps/control/src/docker-host.ts';
import {dockerImageReference,recreatePlan} from '../../apps/control/src/docker-host-manage.ts';
import {registerDockerHostRoutes} from '../../apps/control/src/docker-host-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';

/*
 * Docker console object management against a stateful FAKE Docker Engine served over real loopback HTTP (TcpDockerEngine):
 * nothing here talks to the Mac's Docker. Every create/remove/update flow, the recreate rollback, protection, default networks,
 * input validation and owner-only access are exercised end to end through the engine API the real console uses.
 */
type O=Record<string,any>;
let seq=0;
const hex=(seed:string)=>createHash('sha256').update(seed+':'+(seq++)).digest('hex');
const iso=()=>new Date(Date.UTC(2026,11,1,0,0,seq++)).toISOString();

function fakeEngine(){
 const containers=new Map<string,O>(),images=new Map<string,O>(),volumes=new Map<string,O>(),networks=new Map<string,O>();
 const log:{method:string;path:string;body:any}[]=[],fail=new Map<string,{status:number;message:string;times?:number}>(),pullErrors=new Map<string,string>();
 let pullVersion=0;const refuseStartExcept:{id:string|null}={id:null};
 const network=(name:string,driver:string,labels:O={})=>{const id=hex('net'+name);networks.set(id,{Id:id,Name:name,Driver:driver,Scope:'local',Internal:false,EnableIPv6:false,Attachable:false,Labels:labels,IPAM:{Config:name==='bridge'?[{Subnet:'172.17.0.0/16',Gateway:'172.17.0.1'}]:[]},Containers:{},Created:iso()});return id;};
 for(const [name,driver]of [['bridge','bridge'],['host','host'],['none','null']])network(name,driver);
 const image=(tags:string[],config:O={})=>{const id='sha256:'+hex('img'+tags.join());images.set(id,{Id:id,RepoTags:tags,RepoDigests:[],Created:iso(),Size:1000,Os:'linux',Architecture:'arm64',Config:{Env:['PATH=/usr/bin'],Labels:{},Cmd:['serve'],...config}});return id;};
 const normal=(ref:string)=>{const last=ref.split('/').pop()!;return ref.includes('@')||last.includes(':')?ref:ref+':latest';};
 const findImage=(ref:string)=>ref.startsWith('sha256:')?images.get(ref):[...images.values()].find(entry=>entry.RepoTags.includes(normal(ref))||entry.RepoDigests.includes(ref));
 const findContainer=(ref:string)=>containers.get(ref)??[...containers.values()].find(entry=>entry.Name==='/'+ref);
 const findNetwork=(ref:string)=>networks.get(ref)??[...networks.values()].find(entry=>entry.Name===ref);
 const attach=(container:O,net:O,config:O={})=>{container.NetworkSettings.Networks[net.Name]={...config,NetworkID:net.Id,Aliases:[...(config.Aliases??[]),container.Id.slice(0,12)]};net.Containers[container.Id]={Name:container.Name.slice(1),IPv4Address:'172.17.0.9/16',IPv6Address:''};};
 const detach=(container:O)=>{for(const net of networks.values())delete net.Containers[container.Id];};
 function createContainer(name:string|null,body:O):O{
  const img=findImage(body.Image);if(!img)throw [404,'No such image: '+body.Image];
  if(name&&findContainer(name))throw [409,`Conflict. The container name "/${name}" is already in use`];
  const id=hex('ctr'+name),host=body.HostConfig??{},mounts:O[]=[];
  for(const mount of host.Mounts??[]){if(mount.Type==='volume'){const volume=mount.Source??hex('anon');if(!volumes.has(volume))volumes.set(volume,{Name:volume,Driver:'local',Labels:mount.Source?{}:{'com.docker.volume.anonymous':''},Mountpoint:'/var/lib/docker/volumes/'+volume,CreatedAt:iso(),Scope:'local',Options:null});mounts.push({Type:'volume',Name:volume,Source:'/var/lib/docker/volumes/'+volume+'/_data',Destination:mount.Target,RW:!mount.ReadOnly});}else mounts.push({Type:mount.Type,Source:mount.Source??'',Destination:mount.Target,RW:!mount.ReadOnly});}
  for(const path of Object.keys(img.Config.Volumes??{}))if(!mounts.some(mount=>mount.Destination===path)){const volume=hex('anon');volumes.set(volume,{Name:volume,Driver:'local',Labels:{'com.docker.volume.anonymous':''},Mountpoint:'',CreatedAt:iso(),Scope:'local',Options:null});mounts.push({Type:'volume',Name:volume,Source:'',Destination:path,RW:true});}
  const {HostConfig:_h,NetworkingConfig,...config}=body;
  const container:O={Id:id,Name:'/'+(name??'auto_'+id.slice(0,6)),Created:iso(),Image:img.Id,Config:{...config,Hostname:id.slice(0,12),Env:[...img.Config.Env.filter((entry:string)=>!(config.Env??[]).some((own:string)=>own.split('=')[0]===entry.split('=')[0])),...(config.Env??[])],Labels:{...img.Config.Labels,...(config.Labels??{})},Cmd:config.Cmd??img.Config.Cmd,Volumes:config.Volumes??img.Config.Volumes},
   HostConfig:{NetworkMode:'bridge',...host},State:{Status:'created',Running:false,StartedAt:'0001-01-01T00:00:00Z'},Mounts:mounts,NetworkSettings:{Networks:{},Ports:{}}};
  containers.set(id,container);
  const mode=container.HostConfig.NetworkMode==='default'?'bridge':container.HostConfig.NetworkMode;
  if(!['host','none'].includes(mode)&&!mode.startsWith('container:')){const net=findNetwork(mode);if(!net){containers.delete(id);throw [404,'network '+mode+' not found'];}attach(container,net,NetworkingConfig?.EndpointsConfig?.[mode]??{});}
  return container;
 }
 function listed(container:O){return {Id:container.Id,Names:[container.Name],Image:container.Config.Image,ImageID:container.Image,State:container.State.Status,Labels:container.Config.Labels,Mounts:container.Mounts.map((mount:O)=>({Type:mount.Type,Name:mount.Name,Destination:mount.Destination})),NetworkSettings:{Networks:container.NetworkSettings.Networks}};}
 function handle(method:string,url:URL,body:any,response:ServerResponse){
  const path=url.pathname,send=(status:number,value?:unknown)=>{response.writeHead(status,{'content-type':'application/json'});response.end(value===undefined?'':JSON.stringify(value));};
  const key=method+' '+path,injected=fail.get(key);
  if(injected){if(injected.times!==undefined&&--injected.times<=0)fail.delete(key);return send(injected.status,{message:injected.message});}
  const parts=path.split('/').filter(Boolean).map(decodeURIComponent);
  if(path==='/version')return send(200,{Version:'28.0.0-fake',ApiVersion:'1.48',Os:'linux',Arch:'arm64'});
  if(path==='/info')return send(200,{NCPU:4,MemTotal:8*1024**3});
  if(path==='/containers/json')return send(200,[...containers.values()].map(listed));
  if(path==='/images/json')return send(200,[...images.values()].map(entry=>({Id:entry.Id,RepoTags:entry.RepoTags,RepoDigests:entry.RepoDigests,Created:1764547200,Size:entry.Size,Labels:entry.Config.Labels})));
  if(path==='/networks'&&method==='GET')return send(200,[...networks.values()]);
  if(path==='/volumes'&&method==='GET')return send(200,{Volumes:[...volumes.values()],Warnings:[]});
  if(path==='/system/df')return send(200,{Volumes:[...volumes.values()].map(entry=>({Name:entry.Name,UsageData:{Size:4096}}))});
  if(parts[0]==='containers'){
   if(parts[1]==='create'&&method==='POST'){try{const created=createContainer(url.searchParams.get('name'),body);return send(201,{Id:created.Id,Warnings:[]});}catch(error){const [status,message]=error as [number,string];return send(status,{message});}}
   const container=findContainer(parts[1]!);if(!container)return send(404,{message:'No such container: '+parts[1]});
   const action=parts[2];
   if(method==='GET'&&action==='json')return send(200,container);
   if(method==='GET'&&action==='stats')return send(404,{message:'no stats'});
   if(method==='DELETE'){if(container.State.Running&&url.searchParams.get('force')!=='1')return send(409,{message:'You cannot remove a running container'});detach(container);containers.delete(container.Id);if(url.searchParams.get('v')==='1')for(const mount of container.Mounts)if(mount.Type==='volume'&&'com.docker.volume.anonymous' in (volumes.get(mount.Name)?.Labels??{}))volumes.delete(mount.Name);return send(204);}
   if(action==='start'){if(refuseStartExcept.id&&container.Id!==refuseStartExcept.id)return send(500,{message:'port is already allocated'});if(container.State.Running)return send(304);Object.assign(container.State,{Status:'running',Running:true,StartedAt:iso()});return send(204);}
   if(action==='stop'||action==='kill'){Object.assign(container.State,{Status:'exited',Running:false});return send(204);}
   if(action==='pause'){container.State.Status='paused';return send(204);}
   if(action==='unpause'){container.State.Status='running';return send(204);}
   if(action==='rename'){const name=url.searchParams.get('name')!;if(findContainer(name))return send(409,{message:'name in use'});container.Name='/'+name;for(const net of networks.values())if(net.Containers[container.Id])net.Containers[container.Id].Name=name;return send(204);}
  }
  if(parts[0]==='images'){
   if(parts[1]==='create'&&method==='POST'){
    const repo=url.searchParams.get('fromImage')!,tag=url.searchParams.get('tag')!,ref=tag.startsWith('sha256:')?repo+'@'+tag:repo+':'+tag;
    response.writeHead(200,{'content-type':'application/json'});
    response.write(JSON.stringify({status:'Pulling from '+repo,id:tag})+'\n');
    if(pullErrors.has(ref)){response.end(JSON.stringify({errorDetail:{message:pullErrors.get(ref)},error:pullErrors.get(ref)})+'\n');return;}
    response.write(JSON.stringify({status:'Downloading',id:'abcdef123456',progressDetail:{current:50,total:100}})+'\n');
    response.write(JSON.stringify({status:'Pull complete',id:'abcdef123456'})+'\n');
    const previous=findImage(ref);if(previous)previous.RepoTags=previous.RepoTags.filter((entry:string)=>entry!==normal(ref));
    image([normal(ref)],{Env:['PATH=/usr/bin','IMAGE_VERSION='+(++pullVersion)],Labels:{'org.example.version':String(pullVersion)},Volumes:previous?.Config.Volumes});
    response.end(JSON.stringify({status:'Status: Downloaded newer image for '+ref})+'\n');return;
   }
   const ref=parts.slice(1,parts.length-(['json','history','tag'].includes(parts.at(-1)!)&&method!=='DELETE'?1:0)).join('/'),found=findImage(ref);
   if(!found)return send(404,{message:'No such image: '+ref});
   if(method==='GET'&&parts.at(-1)==='json')return send(200,found);
   if(method==='GET'&&parts.at(-1)==='history')return send(200,[{Id:found.Id,Created:1764547200,CreatedBy:'/bin/sh -c #(nop) CMD ["serve"]',Size:0,Comment:''}]);
   if(method==='POST'&&parts.at(-1)==='tag'){const target=url.searchParams.get('repo')+':'+url.searchParams.get('tag');for(const entry of images.values())entry.RepoTags=entry.RepoTags.filter((item:string)=>item!==target);found.RepoTags.push(target);return send(201);}
   if(method==='DELETE'){
    if(!ref.startsWith('sha256:')&&found.RepoTags.length>1){found.RepoTags=found.RepoTags.filter((item:string)=>item!==normal(ref));return send(200,[{Untagged:ref}]);}
    const users=[...containers.values()].filter(entry=>entry.Image===found.Id);
    if(users.some(entry=>entry.State.Running)||users.length&&url.searchParams.get('force')!=='1')return send(409,{message:'image is being used by container'});
    images.delete(found.Id);return send(200,[{Deleted:found.Id}]);
   }
  }
  if(parts[0]==='volumes'){
   if(parts[1]==='create'){const name=body.Name??hex('vol');volumes.set(name,{Name:name,Driver:body.Driver,Labels:body.Labels??{},Mountpoint:'/var/lib/docker/volumes/'+name+'/_data',CreatedAt:iso(),Scope:'local',Options:null});return send(201,volumes.get(name));}
   const volume=volumes.get(parts[1]!);if(!volume)return send(404,{message:'no such volume'});
   if(method==='GET')return send(200,volume);
   if(method==='DELETE'){if([...containers.values()].some(entry=>entry.Mounts.some((mount:O)=>mount.Name===volume.Name)))return send(409,{message:'volume is in use'});volumes.delete(volume.Name);return send(204);}
  }
  if(parts[0]==='networks'){
   if(parts[1]==='create'){if(findNetwork(body.Name))return send(409,{message:'network with name '+body.Name+' already exists'});const id=network(body.Name,body.Driver,body.Labels);Object.assign(networks.get(id)!,{Internal:body.Internal,Attachable:body.Attachable,IPAM:body.IPAM??{Config:[]}});return send(201,{Id:id,Warning:''});}
   const net=findNetwork(parts[1]!);if(!net)return send(404,{message:'network not found'});
   if(method==='GET')return send(200,net);
   if(method==='DELETE'){if(Object.keys(net.Containers).length)return send(403,{message:'error while removing network: network has active endpoints'});networks.delete(net.Id);return send(204);}
   const container=findContainer(body?.Container??'');if(!container)return send(404,{message:'No such container'});
   if(parts[2]==='connect'){attach(container,net,body.EndpointConfig??{});return send(200);}
   if(parts[2]==='disconnect'){delete net.Containers[container.Id];delete container.NetworkSettings.Networks[net.Name];return send(200);}
  }
  return send(404,{message:'fake engine: unsupported '+method+' '+path});
 }
 const server:Server=createServer((request:IncomingMessage,response)=>{
  const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk));
  request.on('end',()=>{const raw=Buffer.concat(chunks).toString(),body=raw?JSON.parse(raw):undefined,url=new URL(request.url!,'http://engine');log.push({method:request.method!,path:request.url!,body});handle(request.method!,url,body,response);});
 });
 return {server,containers,images,volumes,networks,log,fail,pullErrors,refuseStartExcept,image,network,createContainer,findContainer,findImage,findNetwork,
  mutations:()=>log.filter(entry=>entry.method!=='GET')};
}

let cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const step of cleanup.reverse())await step();cleanup=[];});
async function setup({audit=true,recorded=['agent-os-agent:0.1.0','registry.example/recorded:1']}:{audit?:boolean;recorded?:string[]}={}){
 const fake=fakeEngine();await new Promise<void>(resolve=>fake.server.listen(0,'127.0.0.1',resolve));
 const port=(fake.server.address() as AddressInfo).port,engine=new TcpDockerEngine({host:'127.0.0.1',port},null);
 cleanup.push(async()=>{engine.close();fake.server.closeAllConnections();await new Promise(resolve=>fake.server.close(resolve));});
 const events:{type:string;payload:Record<string,unknown>}[]=[];
 const host=new DockerHostService({engine,options:{context:null},diskStatus:async()=>{throw Error('no disk');},reserveBytes:0} as never,{protectedImages:async()=>recorded,cacheMs:0,...(audit?{audit:async(type:string,payload:Record<string,unknown>)=>{events.push({type,payload});}}:{})});
 const base=fake.image(['example/web:1.0'],{Volumes:{'/data':{}}});
 const web=fake.createContainer('web',{Image:'example/web:1.0',Env:['MODE=prod'],Labels:{'com.example.team':'blue'},HostConfig:{RestartPolicy:{Name:'unless-stopped'},PortBindings:{'80/tcp':[{HostIp:'',HostPort:'8080'}]}}});
 Object.assign(web.State,{Status:'running',Running:true,StartedAt:iso()});
 const control=fake.createContainer('agent-os-control',{Image:'example/web:1.0',Labels:{'com.docker.compose.project':'agent-os'}});
 return {fake,host,events,base,web,control,manage:host.manage};
}
async function settle(host:DockerHostService,job:Job):Promise<Job>{
 for(let attempt=0;attempt<400;attempt++){const current=host.manage.job(job.id);if(current.state!=='running')return current;await new Promise(resolve=>setTimeout(resolve,5));}
 throw new Error('job did not finish');
}
const local={endpointId:'local'};

describe('image references',()=>{
 it('normalizes Docker references with an explicit tag and refuses malformed input',()=>{
  expect(dockerImageReference('nginx')).toMatchObject({repository:'nginx',tag:'latest',canonical:'nginx:latest'});
  expect(dockerImageReference('library/redis:7-alpine')).toMatchObject({repository:'library/redis',tag:'7-alpine'});
  expect(dockerImageReference('localhost:5000/team/app:v2')).toMatchObject({repository:'localhost:5000/team/app',tag:'v2'});
  expect(dockerImageReference('ghcr.io/o/app@sha256:'+'a'.repeat(64))).toMatchObject({tag:null,digest:'sha256:'+'a'.repeat(64)});
  for(const bad of ['Nginx','../etc','nginx:latest;rm -rf /','a b','nginx:','-x','ghcr.io//x','$(id)'])expect(()=>dockerImageReference(bad),bad).toThrow(AppError);
 });
});

describe('container management on a fake engine',()=>{
 it('creates a container: validates, pulls the missing image with progress, creates with argument objects and starts it',async()=>{
  const c=await setup();
  const job=await c.manage.createContainer({...local,image:'example/api:2.1',name:'api-test',command:['node','server.js','--port','3000'],env:['NODE_ENV=production','EMPTY='],ports:[{containerPort:3000,hostPort:13000,hostIp:'127.0.0.1'}],
   mounts:[{type:'volume',source:'api-data',target:'/srv/data'},{type:'tmpfs',target:'/tmp',sizeBytes:1048576},{type:'bind',source:'/Users/someone/projects/api',target:'/app',readOnly:true}],restart:'on-failure',maxRetries:3,cpus:1.5,memoryBytes:512*1024*1024,labels:{'com.example.team':'api'}});
  expect(DockerJob.parse(job)).toMatchObject({kind:'create',state:'running'});
  const done=await settle(c.host,job);
  expect(done).toMatchObject({state:'succeeded',steps:[{id:'pull',state:'done'},{id:'create',state:'done'},{id:'start',state:'done'}],progress:{percent:100}});
  const created=c.fake.findContainer('api-test')!;expect(done.resultId).toBe(created.Id);expect(created.State.Running).toBe(true);
  const body=c.fake.log.find(entry=>entry.path.startsWith('/containers/create'))!;
  expect(body.path).toBe('/containers/create?name=api-test');
  expect(body.body).toMatchObject({Image:'example/api:2.1',Cmd:['node','server.js','--port','3000'],Env:['NODE_ENV=production','EMPTY='],ExposedPorts:{'3000/tcp':{}},
   HostConfig:{PortBindings:{'3000/tcp':[{HostIp:'127.0.0.1',HostPort:'13000'}]},RestartPolicy:{Name:'on-failure',MaximumRetryCount:3},NanoCpus:1_500_000_000,Memory:512*1024*1024,
    Mounts:[{Type:'volume',Source:'api-data',Target:'/srv/data',ReadOnly:false},{Type:'tmpfs',Target:'/tmp',TmpfsOptions:{SizeBytes:1048576}},{Type:'bind',Source:'/Users/someone/projects/api',Target:'/app',ReadOnly:true}]}});
  expect(c.fake.log.find(entry=>entry.path.startsWith('/images/create'))!.path).toBe('/images/create?fromImage=example%2Fapi&tag=2.1');
  expect(c.events.map(event=>event.type)).toEqual(['docker.host.manage_requested','docker.host.manage_result']);expect(c.events[1]!.payload).toMatchObject({operation:'container.create',outcome:'succeeded'});
  // A second create with the same name is a conflict before anything changes.
  const before=c.fake.mutations().length;
  await expect(c.manage.createContainer({...local,image:'example/api:2.1',name:'api-test'})).rejects.toMatchObject({code:'docker_name_conflict',status:409});
  expect(c.fake.mutations()).toHaveLength(before);
 });
 it('validates every input field and refuses AgentOS look-alikes before any engine mutation',async()=>{
  const c=await setup(),bad:unknown[]=[
   {...local,image:'Example/API'},{...local,image:'x',env:['NOVALUE']},{...local,image:'x',env:['1BAD=x']},{...local,image:'x',name:'bad name'},{...local,image:'x',name:'-flag'},
   {...local,image:'x',mounts:[{type:'bind',source:'relative/path',target:'/app'}]},{...local,image:'x',mounts:[{type:'bind',source:'/srv/../etc',target:'/app'}]},
   {...local,image:'x',mounts:[{type:'volume',source:'../x',target:'/d'}]},{...local,image:'x',mounts:[{type:'volume',source:'v',target:'relative'}]},
   {...local,image:'x',ports:[{containerPort:70000}]},{...local,image:'x',ports:[{containerPort:80,hostIp:'not-an-ip'}]},{...local,image:'x',restart:'sometimes'},
   {...local,image:'x',privileged:true},{...local,image:'x',command:'rm -rf /'},{...local,image:'x',memoryBytes:1},{image:'x'},
  ];
  for(const body of bad)await expect(c.manage.createContainer(body),JSON.stringify(body)).rejects.toMatchObject({status:422});
  for(const body of [{...local,image:'x',name:'agent-os-shadow'},{...local,image:'x',labels:{'ai.agent-os.role':'control'}},{...local,image:'x',labels:{'com.docker.compose.project':'agent-os'}},{...local,image:'x',name:'openshell-gateway'}])
   await expect(c.manage.createContainer(body)).rejects.toMatchObject({code:'docker_protected',status:403});
  expect(c.fake.mutations()).toHaveLength(0);expect(c.events).toHaveLength(0);
 });
 it('requires acknowledging risky host bind mounts and host networking',async()=>{
  const c=await setup();
  for(const source of ['/','/var/run/docker.sock','/Users/someone','/etc','/Users/someone/.ssh','/Users/someone/Library/Application Support/AgentOS/private','/home/me/./','/Users/someone/.docker']){
   await expect(c.manage.createContainer({...local,image:'example/web:1.0',mounts:[{type:'bind',source,target:'/host'}]})).rejects.toMatchObject({code:'docker_create_risk',status:422});
  }
  await expect(c.manage.createContainer({...local,image:'example/web:1.0',network:'host'})).rejects.toMatchObject({code:'docker_create_risk'});
  expect(c.fake.mutations()).toHaveLength(0);
  const job=await settle(c.host,await c.manage.createContainer({...local,image:'example/web:1.0',name:'sock-ack',mounts:[{type:'bind',source:'/var/run/docker.sock',target:'/var/run/docker.sock',readOnly:true}],acknowledgeRisks:true,start:false}));
  expect(job).toMatchObject({state:'succeeded',steps:[{id:'pull',state:'skipped'},{id:'create',state:'done'},{id:'start',state:'skipped'}]});expect(job.warnings.join()).toContain('docker.sock');
  expect(c.fake.findContainer('sock-ack')!.State.Running).toBe(false);
 });
 it('removes, renames, pauses and kills only after fresh protection and name checks',async()=>{
  const c=await setup(),web=c.web.Id;
  await expect(c.manage.removeContainer(web,{...local,confirmName:'web'})).rejects.toMatchObject({code:'docker_state_conflict',status:409});
  await expect(c.manage.removeContainer(web,{...local,confirmName:'other',force:true})).rejects.toMatchObject({code:'docker_target_changed',status:409});
  await expect(c.manage.removeContainer(c.control.Id,{...local,confirmName:'agent-os-control',force:true})).rejects.toMatchObject({code:'docker_protected',status:403});
  await expect(c.manage.renameContainer(c.control.Id,{...local,confirmName:'agent-os-control',name:'free'})).rejects.toMatchObject({code:'docker_protected'});
  await expect(c.manage.renameContainer(web,{...local,confirmName:'web',name:'agent-os-web'})).rejects.toMatchObject({code:'docker_protected'});
  await expect(c.manage.renameContainer(web,{...local,confirmName:'web',name:'bad/name'})).rejects.toMatchObject({code:'invalid_input'});
  expect(c.fake.mutations()).toHaveLength(0);
  expect(await c.manage.renameContainer(web,{...local,confirmName:'web',name:'web-renamed'})).toMatchObject({outcome:'applied',name:'web-renamed',auditRecorded:true});
  const startedAt=c.fake.findContainer('web-renamed')!.State.StartedAt;
  expect(await c.host.action(web,{...local,action:'pause',confirmName:'web-renamed',expectedStartedAt:startedAt})).toMatchObject({outcome:'applied',state:'paused'});
  await expect(c.host.action(web,{...local,action:'kill',confirmName:'web-renamed',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'docker_state_conflict'});
  expect(await c.host.action(web,{...local,action:'unpause',confirmName:'web-renamed',expectedStartedAt:startedAt})).toMatchObject({outcome:'applied',state:'running'});
  expect(await c.host.action(web,{...local,action:'kill',confirmName:'web-renamed',expectedStartedAt:startedAt})).toMatchObject({outcome:'applied',state:'exited'});
  const anonymous=c.fake.findContainer('web-renamed')!.Mounts.find((mount:O)=>mount.Type==='volume').Name;
  expect(await c.manage.removeContainer(web,{...local,confirmName:'web-renamed',volumes:true})).toMatchObject({outcome:'applied'});
  expect(c.fake.containers.has(web)).toBe(false);expect(c.fake.volumes.has(anonymous)).toBe(false);
  expect(c.fake.log.find(entry=>entry.method==='DELETE')!.path).toBe(`/containers/${web}?force=0&v=1`);
  const inspect=await c.manage.containerRaw(c.control.Id);expect(inspect.kind).toBe('container');
 });
 it('masks secret-looking environment values in the inspector JSON',async()=>{
  const c=await setup();c.web.Config.Env.push('DB_PASSWORD=hunter2','API_TOKEN=abc','LOG_LEVEL=debug');
  const raw=JSON.stringify((await c.manage.containerRaw(c.web.Id)).raw);
  expect(raw).not.toContain('hunter2');expect(raw).not.toContain('abc"');expect(raw).toContain('LOG_LEVEL=debug');expect(raw).toContain('DB_PASSWORD=••••••');
 });
 it('updates (recreates) a container from a freshly pulled image with the same configuration and data',async()=>{
  const c=await setup(),old=c.web.Id,anonymous=c.web.Mounts.find((mount:O)=>mount.Destination==='/data').Name;
  const job=await settle(c.host,await c.manage.recreateContainer(old,{...local,confirmName:'web'}));
  expect(job).toMatchObject({state:'succeeded',kind:'recreate'});expect(job.steps.map(step=>step.state)).toEqual(['done','done','done','done','done']);
  const fresh=c.fake.findContainer('web')!;expect(fresh.Id).not.toBe(old);expect(c.fake.containers.has(old)).toBe(false);expect(fresh.State.Running).toBe(true);
  expect(fresh.Image).toBe(c.fake.findImage('example/web:1.0')!.Id);expect(fresh.Image).not.toBe(c.base);
  // The owner's settings survive; values that only repeated the old image's defaults now come from the new image.
  expect(fresh.Config.Env).toEqual(expect.arrayContaining(['MODE=prod','IMAGE_VERSION=1']));expect(fresh.Config.Labels).toMatchObject({'com.example.team':'blue','org.example.version':'1'});
  expect(fresh.HostConfig).toMatchObject({RestartPolicy:{Name:'unless-stopped'},PortBindings:{'80/tcp':[{HostIp:'',HostPort:'8080'}]}});
  expect(fresh.Mounts.find((mount:O)=>mount.Destination==='/data').Name).toBe(anonymous);expect(fresh.Config.Hostname).toBe(fresh.Id.slice(0,12));
  expect(c.events.filter(event=>event.type==='docker.host.manage_result').at(-1)!.payload).toMatchObject({operation:'container.recreate',outcome:'succeeded'});
  // Same image again: nothing is recreated unless asked.
  const again=await settle(c.host,await c.manage.recreateContainer(fresh.Id,{...local,confirmName:'web',pull:false}));
  expect(again).toMatchObject({state:'succeeded',resultId:fresh.Id});expect(again.message).toContain('이미 최신');expect(c.fake.findContainer('web')!.Id).toBe(fresh.Id);
 });
 it('keeps the original container (same ID, name, running) when the new one cannot be created or started',async()=>{
  for(const failing of ['create','start']){
   const c=await setup(),old=c.web.Id;
   if(failing==='create')c.fake.fail.set('POST /containers/create',{status:500,message:'OCI runtime create failed'});else c.fake.refuseStartExcept.id=old;
   const job=await settle(c.host,await c.manage.recreateContainer(old,{...local,confirmName:'web'}));
   expect(job.state,failing).toBe('failed');expect(job.message).toContain('원래 컨테이너를 그대로 되돌렸습니다');expect(job.message).toContain(failing==='create'?'OCI runtime create failed':'port is already allocated');
   const kept=c.fake.findContainer('web')!;expect(kept.Id).toBe(old);expect(kept.State.Running).toBe(true);
   expect([...c.fake.containers.values()].map(entry=>entry.Name).sort()).toEqual(['/agent-os-control','/web']);
   expect(c.events.at(-1)!.payload).toMatchObject({operation:'container.recreate',outcome:'failed'});
  }
 });
 it('refuses to update protected, auto-remove or renamed containers',async()=>{
  const c=await setup();
  await expect(c.manage.recreateContainer(c.control.Id,{...local,confirmName:'agent-os-control'})).rejects.toMatchObject({code:'docker_protected',status:403});
  await expect(c.manage.recreateContainer(c.web.Id,{...local,confirmName:'old-name'})).rejects.toMatchObject({code:'docker_target_changed'});
  c.web.HostConfig.AutoRemove=true;await expect(c.manage.recreateContainer(c.web.Id,{...local,confirmName:'web'})).rejects.toMatchObject({code:'docker_state_conflict'});
  const runsAgentImage=c.fake.createContainer('innocent',{Image:'example/web:1.0'});c.fake.image(['agent-os-agent:0.1.0']);runsAgentImage.Config.Image='agent-os-agent:0.1.0';
  await expect(c.manage.recreateContainer(runsAgentImage.Id,{...local,confirmName:'innocent'})).rejects.toMatchObject({code:'docker_protected'});
  expect(c.fake.mutations()).toHaveLength(0);
 });
});

describe('image, volume and network management on a fake engine',()=>{
 it('pulls with progress and refuses to overwrite AgentOS, tenant or recorded references',async()=>{
  const c=await setup();
  const job=await settle(c.host,await c.manage.pullImage({...local,reference:'redis'}));
  expect(job).toMatchObject({state:'succeeded',target:'redis:latest',progress:{percent:100}});expect(c.fake.findImage('redis:latest')!.Id).toBe(job.resultId);
  expect(c.fake.log.find(entry=>entry.path.startsWith('/images/create'))!.path).toBe('/images/create?fromImage=redis&tag=latest');
  for(const reference of ['agent-os-agent:0.1.0','ghcr.io/example/agent-os-control:2026.12.1','aos-0123456789abcdef0123-node:22','registry.example/recorded:1','ghcr.io/x/openshell-gateway:1'])
   await expect(c.manage.pullImage({...local,reference}),reference).rejects.toMatchObject({code:'docker_protected',status:403});
  c.fake.pullErrors.set('example/missing:9','manifest unknown');
  const failed=await settle(c.host,await c.manage.pullImage({...local,reference:'example/missing:9'}));expect(failed).toMatchObject({state:'failed'});expect(failed.message).toContain('manifest unknown');
 });
 it('fails closed when the protected image record is unavailable',async()=>{
  const c=await setup();(c.host.options as {protectedImages:()=>Promise<string[]>}).protectedImages=async()=>{throw Error('db down');};
  await expect(c.manage.pullImage({...local,reference:'redis'})).rejects.toMatchObject({status:503});
  expect((await c.host.overview()).resources.images!.every(image=>image.protectedReason)).toBe(true);
 });
 it('removes, untags and tags images with in-use and protection checks',async()=>{
  const c=await setup(),base=c.base;
  await expect(c.manage.removeImage(base,{...local,confirmName:base})).rejects.toMatchObject({code:'docker_protected',status:403});// used by agent-os-control
  const lone=c.fake.image(['example/tool:1']),usedBy=c.fake.createContainer('tool-user',{Image:'example/tool:1'});
  await expect(c.manage.removeImage(lone,{...local,confirmName:lone})).rejects.toMatchObject({code:'docker_in_use',status:409});
  expect(await c.manage.tagImage(lone,{...local,target:'example/tool:stable'})).toMatchObject({outcome:'applied'});expect(c.fake.images.get(lone)!.RepoTags).toEqual(['example/tool:1','example/tool:stable']);
  expect(await c.manage.removeImage(lone,{...local,reference:'example/tool:1',confirmName:'example/tool:1'})).toMatchObject({outcome:'applied'});expect(c.fake.images.get(lone)!.RepoTags).toEqual(['example/tool:stable']);
  await expect(c.manage.tagImage(lone,{...local,target:'agent-os-agent:0.1.0'})).rejects.toMatchObject({code:'docker_protected'});
  await expect(c.manage.tagImage(lone,{...local,target:'example/tool'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.manage.removeImage('sha256:short',{...local})).rejects.toMatchObject({code:'invalid_input'});
  const recorded=c.fake.image(['registry.example/recorded:1']);
  await expect(c.manage.removeImage(recorded,{...local,confirmName:recorded,force:true})).rejects.toMatchObject({code:'docker_protected'});
  c.fake.containers.delete(usedBy.Id);
  expect(await c.manage.removeImage(lone,{...local,confirmName:lone})).toMatchObject({outcome:'applied'});expect(c.fake.images.has(lone)).toBe(false);
  const detail=await c.manage.imageDetail(base);expect(detail).toMatchObject({containerNames:['agent-os-control','web'],protectedReason:'보호된 컨테이너가 사용하는 이미지',layers:[{createdBy:expect.stringContaining('CMD')}]});
 });
 it('creates and removes volumes, refusing in-use and AgentOS volumes',async()=>{
  const c=await setup();
  expect(await c.manage.createVolume({...local,name:'scratch',labels:{'com.example':'1'}})).toMatchObject({outcome:'applied',name:'scratch'});
  await expect(c.manage.createVolume({...local,name:'scratch'})).rejects.toMatchObject({code:'docker_name_conflict'});
  await expect(c.manage.createVolume({...local,name:'agent-os-data'})).rejects.toMatchObject({code:'docker_protected'});
  await expect(c.manage.createVolume({...local,name:'bad/name'})).rejects.toMatchObject({code:'invalid_input'});
  c.fake.volumes.set('agentos-owned',{Name:'agentos-owned',Driver:'local',Labels:{'ai.agent-os.tenant':'x'},Mountpoint:'',CreatedAt:'',Scope:'local'});
  await expect(c.manage.removeVolume('agentos-owned',{...local,confirmName:'agentos-owned'})).rejects.toMatchObject({code:'docker_protected',status:403});
  const used=c.web.Mounts.find((mount:O)=>mount.Type==='volume').Name;
  await expect(c.manage.removeVolume(used,{...local,confirmName:used})).rejects.toMatchObject({code:'docker_in_use',status:409});
  await expect(c.manage.removeVolume('scratch',{...local,confirmName:'scrach'})).rejects.toMatchObject({code:'docker_target_changed'});
  expect(await c.manage.volumeDetail('scratch',{size:'1'})).toMatchObject({name:'scratch',sizeBytes:4096,labels:{'com.example':'1'},containerNames:[]});
  expect(await c.manage.removeVolume('scratch',{...local,confirmName:'scratch'})).toMatchObject({outcome:'applied'});expect(c.fake.volumes.has('scratch')).toBe(false);
 });
 it('creates, connects, disconnects and removes networks; never removes Docker default networks',async()=>{
  const c=await setup();
  for(const name of ['bridge','host','none']){const id=c.fake.findNetwork(name)!.Id;await expect(c.manage.removeNetwork(id,{...local,confirmName:name})).rejects.toMatchObject({code:'docker_protected',status:403});}
  await expect(c.manage.createNetwork({...local,name:'bridge'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.manage.createNetwork({...local,name:'n1',subnet:'10.0.0.0/99'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.manage.createNetwork({...local,name:'n1',gateway:'10.0.0.1'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.manage.createNetwork({...local,name:'n1',driver:'host'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.manage.createNetwork({...local,name:'agent-os_default'})).rejects.toMatchObject({code:'docker_protected'});
  const created=await c.manage.createNetwork({...local,name:'backend',subnet:'10.77.0.0/24',gateway:'10.77.0.1',internal:true});expect(created).toMatchObject({outcome:'applied',name:'backend'});
  expect(c.fake.log.find(entry=>entry.path==='/networks/create')!.body).toMatchObject({Name:'backend',Driver:'bridge',Internal:true,IPAM:{Config:[{Subnet:'10.77.0.0/24',Gateway:'10.77.0.1'}]}});
  expect(await c.manage.connectNetwork(created.id,{...local,containerId:c.web.Id},true)).toMatchObject({outcome:'applied'});
  await expect(c.manage.connectNetwork(created.id,{...local,containerId:c.control.Id},true)).rejects.toMatchObject({code:'docker_protected'});
  await expect(c.manage.removeNetwork(created.id,{...local,confirmName:'backend'})).rejects.toMatchObject({code:'docker_in_use',status:409});
  expect((await c.manage.networkDetail(created.id)).containers.map(entry=>entry.name)).toEqual(['web']);
  expect(await c.manage.connectNetwork(created.id,{...local,containerId:c.web.Id},false)).toMatchObject({outcome:'applied'});
  expect(await c.manage.removeNetwork(created.id,{...local,confirmName:'backend'})).toMatchObject({outcome:'applied'});expect(c.fake.networks.has(created.id)).toBe(false);
  const protectedNet=c.fake.network('agent-os_default','bridge',{'com.docker.compose.project':'agent-os'});
  await expect(c.manage.removeNetwork(protectedNet,{...local,confirmName:'agent-os_default'})).rejects.toMatchObject({code:'docker_protected'});
  const overview=DockerHostOverview.parse(await c.host.overview());
  expect(overview.resources.networks!.find(entry=>entry.name==='bridge')!.protectedReason).toBe('Docker 기본 네트워크');
  expect(overview.resources.networks!.find(entry=>entry.name==='agent-os_default')!.protectedReason).toBeTruthy();
 });
 it('binds every change to the confirmed engine and refuses changes it cannot audit',async()=>{
  const c=await setup(),other='6c1b8e1e-6f55-4d6f-9f43-1c7f3e1f2a10';
  await expect(c.manage.createVolume({endpointId:other,name:'x'})).rejects.toMatchObject({code:'docker_endpoint_changed',status:409});
  await expect(c.manage.removeContainer(c.web.Id,{endpointId:other,confirmName:'web',force:true})).rejects.toMatchObject({code:'docker_endpoint_changed'});
  const silent=await setup({audit:false});
  await expect(silent.manage.createVolume({...local,name:'x'})).rejects.toMatchObject({code:'docker_manage_unavailable',status:503});
  await expect(silent.manage.pullImage({...local,reference:'redis'})).rejects.toMatchObject({status:503});
  expect(c.fake.mutations()).toHaveLength(0);expect(silent.fake.mutations()).toHaveLength(0);
 });
 it('reproduces a container configuration without runtime-only network fields',()=>{
  const id='f'.repeat(64),plan=recreatePlan({Id:id,Config:{Image:'x:1',Hostname:id.slice(0,12),Env:['A=1','PATH=/bin'],Cmd:['run'],Labels:{a:'1',img:'y'}},HostConfig:{NetworkMode:'front',Binds:['/srv:/srv']},Mounts:[{Type:'bind',Source:'/srv',Destination:'/srv'},{Type:'volume',Name:'anon',Destination:'/cache'}],
   NetworkSettings:{Networks:{front:{NetworkID:'n',EndpointID:'e',IPAddress:'1.2.3.4',Aliases:['svc',id.slice(0,12)]},back:{NetworkID:'m',Aliases:null}}}},{Config:{Env:['PATH=/bin'],Cmd:['run'],Labels:{img:'y'}}});
  expect(plan.body).toEqual({Image:'x:1',Env:['A=1'],Labels:{a:'1'},HostConfig:{NetworkMode:'front',Binds:['/srv:/srv'],Mounts:[{Type:'volume',Source:'anon',Target:'/cache',ReadOnly:false}]},NetworkingConfig:{EndpointsConfig:{front:{Aliases:['svc']}}}});
  expect(plan.networks).toEqual([{name:'back',config:{}}]);
 });
});

describe('owner-only HTTP surface',()=>{
 const who=(headers:Record<string,unknown>)=>{
  const kind=headers['x-who'];
  if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
  if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
  if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
  throw new AppError('unauthorized','login required',401);
 };
 async function server(){
  const c=await setup(),app:FastifyInstance=Fastify();
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:(error as {statusCode?:number}).statusCode??500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  const auth={ownerPrincipal:async(headers:Headers)=>who(Object.fromEntries(headers)),requireOwnerMutation:async(headers:Headers)=>who(Object.fromEntries(headers))};
  registerDockerHostRoutes(app,{docker:c.host,auth});await app.ready();cleanup.push(()=>app.close());return {...c,app};
 }
 const routes=(web:string,image:string,network:string):[string,string,unknown][]=>[
  ['POST','/api/docker/host/containers',{...local,image:'example/web:1.0',name:'http-made',start:false}],['GET',`/api/docker/host/containers/${web}/inspect`,undefined],
  ['POST',`/api/docker/host/containers/${web}/rename`,{...local,confirmName:'web',name:'web2'}],['POST','/api/docker/host/images/pull',{...local,reference:'redis:7'}],
  ['GET',`/api/docker/host/images/${image}`,undefined],['POST',`/api/docker/host/images/${image}/tag`,{...local,target:'example/web:copy'}],
  ['POST','/api/docker/host/volumes',{...local,name:'http-vol'}],['GET','/api/docker/host/volumes/http-vol',undefined],['POST','/api/docker/host/volumes/http-vol/remove',{...local,confirmName:'http-vol'}],
  ['POST','/api/docker/host/networks',{...local,name:'http-net'}],['GET',`/api/docker/host/networks/${network}`,undefined],['GET','/api/docker/host/jobs',undefined],
  ['POST',`/api/docker/host/containers/${web}/recreate`,{...local,confirmName:'web2',pull:false}],['POST',`/api/docker/host/containers/${web}/remove`,{...local,confirmName:'web2',force:true}],
 ];
 it('denies agent credentials and delegated owners before any engine call, and serves the owner',async()=>{
  const c=await server(),list=routes(c.web.Id,c.base,c.fake.findNetwork('bridge')!.Id),before=c.fake.log.length;
  for(const [method,url,payload] of list)for(const actor of ['agent','delegated',null]){
   const result=await c.app.inject({method:method as 'GET',url,headers:actor?{'x-who':actor}:{},...(payload?{payload:payload as object}:{})});
   expect(result.statusCode,`${actor} ${method} ${url}`).toBe(actor?403:401);
  }
  expect(c.fake.log.length).toBe(before);
  for(const [method,url,payload] of list){
   const result=await c.app.inject({method:method as 'GET',url,headers:{'x-who':'owner'},...(payload?{payload:payload as object}:{})});
   expect(result.statusCode,`${method} ${url} ${result.body}`).toBeLessThan(300);expect(result.headers['cache-control']).toBe('no-store');
   if(result.statusCode===202)await settle(c.host,result.json());
  }
  expect((await c.app.inject({method:'GET',url:'/api/docker/host/jobs/not-a-job',headers:{'x-who':'owner'}})).statusCode).toBe(404);
  expect((await c.app.inject({method:'GET',url:'/api/docker/host/volumes/x?size=2',headers:{'x-who':'owner'}})).statusCode).toBe(422);
  expect((await c.app.inject({method:'GET',url:'/api/docker/host/containers/short/inspect',headers:{'x-who':'owner'}})).statusCode).toBe(422);
  expect((await c.app.inject({method:'POST',url:'/api/docker/host/volumes',headers:{'x-who':'owner'},payload:{...local,name:'x'.repeat(10),labels:Object.fromEntries(Array.from({length:3000},(_,i)=>['k'+i,'v'.repeat(20)]))}})).statusCode).toBe(413);
 });
 it('every management route is an agent deny row',()=>{
  for(const [method,path] of [['POST','/api/docker/host/containers'],['GET','/api/docker/host/containers/:id/inspect'],['POST','/api/docker/host/containers/:id/remove'],['POST','/api/docker/host/containers/:id/rename'],['POST','/api/docker/host/containers/:id/recreate'],
   ['POST','/api/docker/host/images/pull'],['GET','/api/docker/host/images/:id'],['POST','/api/docker/host/images/:id/remove'],['POST','/api/docker/host/images/:id/tag'],['POST','/api/docker/host/volumes'],['GET','/api/docker/host/volumes/:name'],
   ['POST','/api/docker/host/volumes/:name/remove'],['POST','/api/docker/host/networks'],['GET','/api/docker/host/networks/:id'],['POST','/api/docker/host/networks/:id/remove'],['POST','/api/docker/host/networks/:id/connect'],
   ['POST','/api/docker/host/networks/:id/disconnect'],['GET','/api/docker/host/jobs'],['GET','/api/docker/host/jobs/:id']] as const)expect(agentRoutePolicy(method,path),method+' '+path).toBe('deny');
 });
});
