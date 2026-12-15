import {Readable} from 'node:stream';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {DockerPrunePreview,dockerPruneConfirmation,type DockerPruneCandidate} from '@agent-os/contracts/docker-host';
import type {DockerEngine,DockerRequester,DockerResponse} from '../../apps/control/src/docker-engine.ts';
import {DockerProxyService} from '../../apps/control/src/docker-proxy.ts';
import {DockerHostService} from '../../apps/control/src/docker-host.ts';
import {DockerEndpointRegistry} from '../../apps/control/src/docker-endpoints.ts';

type Value=Record<string,any>;
const hex=(character:string)=>character.repeat(64),image=(character:string)=>'sha256:'+hex(character);
const ids={blogWeb:hex('a'),oldJob:hex('b'),blogWorker:hex('c'),agentPg:hex('d'),redis:hex('e')};
const nets={bridge:hex('0'),jobs:hex('1'),unused:hex('2'),agent:hex('3'),redis:hex('4')};
const imgs={old:image('1'),dangling:image('2'),agent:image('3'),rollback:image('4'),postgres:image('5'),redis:image('6'),pg:image('7'),blog:image('8'),blogWeb:image('9'),tenant:image('a'),ledger:image('b'),gui:image('c')};
const anonymous=hex('f'),danglingAnonymous=hex('7'),hexNamed=hex('6'),created=1762128000,guiDigest='agent-os-desktop-gui@sha256:'+hex('e'),tenantTag='aos-0123456789abcdef0123-redis:7';
// Recorded runtime identities plus a proxy-ledger tenant image ID, as recordedProtectedImages() supplies them.
const protectedImages=async()=>['agent-os-agent:0.1.0',guiDigest,imgs.ledger];
function response(value:unknown,statusCode=200):DockerResponse{return {statusCode,headers:{},body:Readable.from([Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value))])};}

/** Stateful synthetic engine: deletes really remove objects, so verification reads observe actual absence. */
function engineFixture(){
 const containers=new Map<string,Value>(),images=new Map<string,Value>(),networks=new Map<string,Value>(),volumes=new Map<string,Value>();
 const container=(id:string,name:string,options:{state?:string;image:string;labels?:Record<string,string>;mounts?:string[];networks?:[string,string][]})=>containers.set(id,{Id:id,Name:'/'+name,Created:'2026-11-01T00:00:00Z',Image:options.image,Config:{Image:name+':latest',Labels:options.labels??{}},State:{Status:options.state??'exited',Running:options.state==='running',StartedAt:'2026-11-02T00:00:00Z'},HostConfig:{},Mounts:(options.mounts??[]).map(volume=>({Type:'volume',Name:volume,Source:'/var/lib/docker/volumes/'+volume,Destination:'/data',RW:true})),NetworkSettings:{Networks:Object.fromEntries((options.networks??[]).map(([network,id])=>[network,{NetworkID:id}]))}});
 container(ids.blogWeb,'blog-web',{state:'running',image:imgs.blogWeb,labels:{'com.docker.compose.project':'blog'}});
 container(ids.oldJob,'old-job',{image:imgs.old,mounts:[anonymous],networks:[['jobs-net',nets.jobs]]});
 container(ids.blogWorker,'blog-worker',{image:imgs.blog,labels:{'com.docker.compose.project':'blog'}});
 container(ids.agentPg,'agent-os-postgres-1',{image:imgs.pg,labels:{'com.docker.compose.project':'agent-os'},mounts:['agent-os_postgres']});
 container(ids.redis,'redis-cache',{state:'running',image:imgs.redis,mounts:['redis-data'],networks:[['redis-net',nets.redis]]});
 for(const [id,tags] of [[imgs.old,['old/job:1']],[imgs.dangling,[]],[imgs.agent,['agent-os-agent:0.1.0']],[imgs.rollback,['agent-os-agent:rollback-20261101']],[imgs.postgres,['postgres:16']],[imgs.redis,['redis:7']],[imgs.pg,['pgvector/pgvector:pg16']],[imgs.blog,['blog/worker:2']],[imgs.blogWeb,['blog/web:2']],[imgs.tenant,[tenantTag]],[imgs.ledger,['cache/thing:1']],[imgs.gui,['agent-os-desktop-gui:latest']]] as [string,string[]][])images.set(id,{Id:id,RepoTags:tags,RepoDigests:id===imgs.gui?[guiDigest]:[],Created:created,Size:10*1024**2,ParentId:'',Labels:{}});
 for(const [id,name,labels] of [[nets.bridge,'bridge',{}],[nets.jobs,'jobs-net',{}],[nets.unused,'unused-net',{}],[nets.agent,'agent-os_default',{'com.docker.compose.project':'agent-os'}],[nets.redis,'redis-net',{}]] as [string,string,Record<string,string>][])networks.set(id,{Id:id,Name:name,Driver:'bridge',Scope:'local',Created:'2026-10-01T00:00:00Z',Labels:labels,Containers:{}});
 // Docker marks volumes it created anonymously with `com.docker.volume.anonymous`; a 64-hex name alone proves nothing.
 for(const [name,labels] of [[anonymous,{'com.docker.volume.anonymous':''}],[danglingAnonymous,{'com.docker.volume.anonymous':''}],[hexNamed,{}],['unused-named',{}],['agent-os_postgres',{}],['redis-data',{}],['qdrant-storage',{}]] as [string,Record<string,string>][])volumes.set(name,{Name:name,Driver:'local',Scope:'local',CreatedAt:'2026-10-01T00:00:00Z',Labels:labels});
 // A stopped agent's work volume (holds MEMORY.md): unmounted, labelled only with agent-os.* / openshell.ai/* keys.
 volumes.set('agent-work-1',{Name:'agent-work-1',Driver:'local',Scope:'local',CreatedAt:'2026-10-01T00:00:00Z',Labels:{'openshell.ai/sandbox-attachable':'true','agent-os.agent-id':'6c1b8e1e-6f55-4d6f-9f43-1c7f3e1f2a10','agent-os.kind':'work'}});
 const buildCache:Value[]=[{ID:'cachefree01',InUse:false,Shared:false,CreatedAt:'2026-10-05T00:00:00Z',Size:5000,Type:'regular',Description:'mount / from exec'},{ID:'cacheused01',InUse:true,CreatedAt:'2026-10-05T00:00:00Z',Size:7000,Type:'regular'}];
 const overrides=new Map<string,()=>Promise<DockerResponse>>();
 const listed=(value:Value)=>({Id:value.Id,Names:[value.Name],ImageID:value.Image,State:value.State.Status,Labels:value.Config.Labels,Mounts:value.Mounts.map((mount:Value)=>({Type:mount.Type,Name:mount.Name})),NetworkSettings:value.NetworkSettings});
 const imageByRef=(ref:string)=>images.get(ref)??[...images.values()].find(value=>value.RepoTags.includes(ref));
 const imageInspect=(value:Value)=>({Id:value.Id,RepoTags:value.RepoTags,RepoDigests:value.RepoDigests,Created:new Date(value.Created*1000).toISOString(),Config:{Labels:value.Labels}});
 const request=vi.fn(async(method:string,path:string,_body?:unknown,_headers?:unknown,_signal?:AbortSignal):Promise<DockerResponse>=>{
  const custom=overrides.get(method+' '+path);if(custom)return custom();
  const [route='',query='']=path.split('?');let match:RegExpExecArray|null;
  if(method==='GET'){
   if(route==='/version')return response({Version:'29.9.2',ApiVersion:'1.52',Os:'linux',Arch:'arm64'});
   if(route==='/info')return response({NCPU:4,MemTotal:8*1024**3});
   if(route==='/containers/json')return response([...containers.values()].map(listed));
   if((match=/^\/containers\/([a-f0-9]{64})\/json$/.exec(route))){const value=containers.get(match[1]!);return value?response(value):response({message:'No such container'},404);}
   if(route==='/images/json')return response([...images.values()]);
   if((match=/^\/images\/(.+)\/json$/.exec(route))){const value=imageByRef(match[1]!);return value?response(imageInspect(value)):response({message:'No such image'},404);}
   if(route==='/networks')return response([...networks.values()]);
   if((match=/^\/networks\/(.+)$/.exec(route))){const value=networks.get(match[1]!);return value?response(value):response({message:'No such network'},404);}
   if(route==='/volumes')return response({Volumes:[...volumes.values()],Warnings:[]});
   if((match=/^\/volumes\/(.+)$/.exec(route))){const value=volumes.get(match[1]!);return value?response(value):response({message:'No such volume'},404);}
   if(route==='/system/df')return response({Containers:[...containers.values()].map(value=>({Id:value.Id,SizeRw:1024})),Images:[...images.values()].map(value=>({Id:value.Id,Size:value.Size,SharedSize:2*1024**2})),Volumes:[...volumes.values()].map(value=>({Name:value.Name,UsageData:{Size:4096}})),BuildCache:buildCache});
  }
  if(method==='DELETE'){
   if((match=/^\/containers\/([a-f0-9]{64})$/.exec(route)))return containers.delete(match[1]!)?response(Buffer.alloc(0),204):response({message:'No such container'},404);
   if((match=/^\/networks\/(.+)$/.exec(route)))return networks.delete(match[1]!)?response(Buffer.alloc(0),204):response({message:'No such network'},404);
   if((match=/^\/volumes\/(.+)$/.exec(route)))return volumes.delete(match[1]!)?response(Buffer.alloc(0),204):response({message:'No such volume'},404);
   if((match=/^\/images\/(.+)$/.exec(route))){
    const ref=match[1]!,value=imageByRef(ref);if(!value)return response({message:'No such image'},404);
    if(ref.startsWith('sha256:')){if(value.RepoTags.length>1)return response({message:'referenced in multiple repositories'},409);images.delete(ref);return response([{Deleted:ref}]);}
    value.RepoTags=value.RepoTags.filter((tag:string)=>tag!==ref);if(!value.RepoTags.length)images.delete(value.Id);return response([{Untagged:ref}]);
   }
  }
  if(method==='POST'&&route==='/build/prune'){
   const wanted:string[]=JSON.parse(new URLSearchParams(query).get('filters')!).id,removed=buildCache.filter(entry=>wanted.includes(entry.ID)&&!entry.InUse);
   for(const entry of removed)buildCache.splice(buildCache.indexOf(entry),1);
   return response({CachesDeleted:removed.map(entry=>entry.ID),SpaceReclaimed:removed.reduce((sum,entry)=>sum+entry.Size,0)});
  }
  return response({message:'fixture missing '+method+' '+path},404);
 });
 const engine:DockerEngine={request,upgrade:async()=>{throw Error('No upgrades in host API');},disk:vi.fn(async()=>({freeBytes:64*1024**3,vmBytes:64*1024**3,hostBytes:128*1024**3}))};
 return {containers,images,networks,volumes,buildCache,overrides,request,engine};
}
function fixture(){
 const engine=engineFixture(),audit=vi.fn(async(_type:string,_payload:Record<string,unknown>)=>{});
 const proxy=new DockerProxyService({db:{} as never,engine:engine.engine,diskTtlMs:0});
 return {...engine,audit,proxy,host:new DockerHostService(proxy,{audit,protectedImages})};
}
const effects=(c:{request:{mock:{calls:readonly (readonly unknown[])[]}}})=>c.request.mock.calls.filter(([method])=>method!=='GET').map(([method,path])=>method+' '+path);
const full={scope:'system',includeVolumes:true,allImages:true,includeBuildCache:true};
const pick=(preview:DockerPrunePreview,filter:(candidate:DockerPruneCandidate)=>boolean)=>preview.candidates.filter(filter).map(({kind,id,identity})=>({kind,id,identity}));
const defaults=(preview:DockerPrunePreview)=>pick(preview,candidate=>candidate.defaultSelected);
const applyBody=(preview:DockerPrunePreview,items:{kind:string;id:string;identity:string}[])=>({digest:preview.digest,endpointId:'local',items,confirmation:dockerPruneConfirmation('local',items.length,items.filter(item=>item.kind==='volume').length)});

describe('identity-bound host Docker prune',()=>{
 it('previews from one sample, excludes protected and in-use objects and never preselects foreign workloads',async()=>{
  const c=fixture(),preview=DockerPrunePreview.parse(await c.host.prunePreview(full)),byId=new Map(preview.candidates.map(candidate=>[candidate.id,candidate]));
  expect([...byId.keys()].sort()).toEqual([ids.oldJob,ids.blogWorker,nets.jobs,nets.unused,anonymous,danglingAnonymous,hexNamed,'unused-named','qdrant-storage',imgs.old,imgs.dangling,imgs.rollback,imgs.postgres,imgs.blog,'cachefree01'].sort());
  // Protected: AgentOS project/label/name, recorded runtime/tenant images and agent volumes; in use: anything a remaining container references.
  for(const id of [ids.agentPg,nets.agent,'agent-os_postgres','agent-work-1',imgs.agent,imgs.gui,imgs.tenant,imgs.ledger,imgs.pg,nets.redis,'redis-data',imgs.redis,imgs.blogWeb,nets.bridge,'cacheused01'])expect(preview.excluded.some(item=>item.id===id),id).toBe(true);
  for(const id of [ids.blogWeb,ids.redis])expect(byId.has(id)).toBe(false);
  expect(defaults(preview).map(item=>item.id).sort()).toEqual([ids.oldJob,nets.jobs,nets.unused,danglingAnonymous,imgs.old,imgs.dangling,'cachefree01'].sort());
  // Volumes hold data: only a Docker-marked anonymous volume referenced by no container at all starts ticked. A volume of a
  // stopped candidate, a named volume and an unlabelled 64-hex name (anonymity unproven) stay unticked.
  expect(preview.candidates.filter(candidate=>candidate.kind==='volume'&&candidate.defaultSelected).map(candidate=>candidate.id)).toEqual([danglingAnonymous]);
  for(const id of [anonymous,hexNamed,'unused-named','qdrant-storage'])expect(byId.get(id),id).toMatchObject({defaultSelected:false,warning:expect.any(String)});
  for(const id of [ids.blogWorker,'qdrant-storage',imgs.postgres,imgs.blog])expect(byId.get(id)).toMatchObject({foreign:true,defaultSelected:false});
  expect(byId.get(imgs.rollback)).toMatchObject({defaultSelected:false,warning:expect.stringContaining('롤백')});
  expect(byId.get('unused-named')).toMatchObject({defaultSelected:false,warning:expect.any(String)});
  expect(byId.get(anonymous)!.dependsOn).toEqual([ids.oldJob]);expect(byId.get(imgs.blog)!.dependsOn).toEqual([ids.blogWorker]);
  expect(byId.get(imgs.old)!.sizeBytes).toBe(8*1024**2);expect(byId.get(ids.oldJob)!.sizeBytes).toBe(1024);expect(preview.sizeReport).toBe('complete');
  expect(effects(c)).toEqual([]);expect(c.request.mock.calls.some(([,path])=>String(path).includes('/prune'))).toBe(false);
 });
 it('offers volumes only with explicit inclusion and dangling images unless all unused images are requested',async()=>{
  const c=fixture(),plain=await c.host.prunePreview({scope:'system'});
  expect(plain.candidates.some(candidate=>candidate.kind==='volume'||candidate.kind==='build-cache')).toBe(false);
  expect(plain.candidates.filter(candidate=>candidate.kind==='image').map(candidate=>candidate.id)).toEqual([imgs.dangling]);
  await expect(c.host.prunePreview({scope:'volumes'})).rejects.toMatchObject({code:'invalid_input',status:422});
  const volumes=await c.host.prunePreview({scope:'volumes',includeVolumes:true});expect(volumes.candidates.every(candidate=>candidate.kind==='volume')).toBe(true);
  // Volume-only scope never removes containers, so a stopped container's volume stays in use.
  expect(volumes.candidates.map(candidate=>candidate.id).sort()).toEqual([danglingAnonymous,hexNamed,'qdrant-storage','unused-named'].sort());
  expect(volumes.candidates.filter(candidate=>candidate.defaultSelected).map(candidate=>candidate.id)).toEqual([danglingAnonymous]);
  expect(effects(c)).toEqual([]);
 });
 it('reports unknown sizes instead of zero when the engine cannot report disk usage',async()=>{
  const c=fixture();c.overrides.set('GET /system/df',async()=>response({message:'unsupported'},500));
  const preview=await c.host.prunePreview({scope:'system'});expect(preview.sizeReport).toBe('unavailable');expect(preview.candidates.find(candidate=>candidate.kind==='container')!.sizeBytes).toBeNull();expect(preview.warnings.length).toBeGreaterThan(0);
  await expect(c.host.prunePreview({scope:'build-cache'})).rejects.toMatchObject({code:'docker_prune_inventory_unavailable'});
 });
 it('refuses unknown digests, foreign selections, changed identities, other engines and wrong typed confirmation before any effect',async()=>{
  const c=fixture(),preview=await c.host.prunePreview(full),items=defaults(preview);
  await expect(c.host.pruneApply({...applyBody(preview,items),digest:'0'.repeat(64)})).rejects.toMatchObject({code:'docker_prune_preview_expired',status:409});
  await expect(c.host.pruneApply({...applyBody(preview,items),confirmation:'prune local '+(items.length-1)})).rejects.toMatchObject({code:'docker_prune_confirmation',status:422});
  // A selection containing volumes needs the volume count named separately in the typed phrase.
  await expect(c.host.pruneApply({...applyBody(preview,items),confirmation:'prune local '+items.length})).rejects.toMatchObject({code:'docker_prune_confirmation'});
  await expect(c.host.pruneApply({...applyBody(preview,items),confirmation:''})).rejects.toMatchObject({code:'docker_prune_confirmation'});
  // A protected or in-use object is never a candidate, so even an exact client-supplied identity is refused.
  for(const injected of [{kind:'container',id:ids.agentPg,identity:'2026-11-01T00:00:00Z|2026-11-02T00:00:00Z'},{kind:'image',id:imgs.agent,identity:String(created)},{kind:'volume',id:'redis-data',identity:'2026-10-01T00:00:00Z'}])
   await expect(c.host.pruneApply(applyBody(preview,[...items,injected]))).rejects.toMatchObject({code:'docker_prune_selection',status:422});
  await expect(c.host.pruneApply(applyBody(preview,[{...items[0]!,identity:'forged'}]))).rejects.toMatchObject({code:'docker_prune_selection'});
  await expect(c.host.pruneApply(applyBody(preview,[items[0]!,items[0]!]))).rejects.toMatchObject({code:'docker_prune_selection'});
  await expect(c.host.pruneApply({...applyBody(preview,items),endpointId:'6c1b8e1e-6f55-4d6f-9f43-1c7f3e1f2a10'})).rejects.toMatchObject({code:'docker_endpoint_changed',status:409});
  expect(effects(c)).toEqual([]);expect(c.audit).not.toHaveBeenCalled();
 });
 it('deletes selected items one by one by full ID in prune order, verifies absence, audits and consumes the preview',async()=>{
  const c=fixture(),preview=await c.host.prunePreview(full),items=defaults(preview),result=await c.host.pruneApply(applyBody(preview,items));
  expect(result.results.map(item=>[item.id,item.outcome])).toEqual([[ids.oldJob,'applied'],[nets.jobs,'applied'],[nets.unused,'applied'],[danglingAnonymous,'applied'],[imgs.old,'applied'],[imgs.dangling,'applied'],['cachefree01','applied']]);
  expect(effects(c)).toEqual([`DELETE /containers/${ids.oldJob}?force=0&v=0`,`DELETE /networks/${nets.jobs}`,`DELETE /networks/${nets.unused}`,`DELETE /volumes/${danglingAnonymous}`,`DELETE /images/${imgs.old}?noprune=1`,`DELETE /images/${imgs.dangling}?noprune=1`,'POST /build/prune?all=1&filters='+encodeURIComponent(JSON.stringify({id:['cachefree01']}))]);
  expect(result.results.find(item=>item.id==='cachefree01')!.estimatedBytes).toBe(5000);expect(result.auditRecorded).toBe(true);
  expect(c.audit.mock.calls.map(([type])=>type)).toEqual(['docker.host.prune_requested','docker.host.prune_result']);expect(c.audit.mock.calls[0]![1]).toMatchObject({endpointId:'local',digest:preview.digest});
  // Foreign, protected and unselected objects survive.
  for(const id of [ids.blogWorker,ids.agentPg,ids.blogWeb,ids.redis])expect(c.containers.has(id)).toBe(true);
  for(const id of [imgs.agent,imgs.rollback,imgs.postgres,imgs.blog,imgs.pg])expect(c.images.has(id)).toBe(true);
  for(const name of [anonymous,hexNamed,'unused-named','qdrant-storage','agent-os_postgres','redis-data'])expect(c.volumes.has(name)).toBe(true);
  await expect(c.host.pruneApply(applyBody(preview,items))).rejects.toMatchObject({code:'docker_prune_preview_expired'});
 });
 it('re-samples every item: changed identity, new references and external removal are skipped together with dependents',async()=>{
  const c=fixture(),preview=await c.host.prunePreview(full),items=[...defaults(preview),...pick(preview,candidate=>candidate.id==='unused-named'||candidate.id===anonymous)];
  c.containers.get(ids.oldJob)!.State.StartedAt='2026-11-06T00:00:00Z';
  c.containers.set(hex('9'),{...structuredClone(c.containers.get(ids.blogWorker)!),Id:hex('9'),Name:'/late-user',Mounts:[{Type:'volume',Name:'unused-named'}]});
  c.images.delete(imgs.dangling);
  const outcome=new Map((await c.host.pruneApply(applyBody(preview,items))).results.map(item=>[item.id,item]));
  expect(outcome.get(ids.oldJob)).toMatchObject({outcome:'skipped',reason:expect.stringContaining('식별')});
  for(const id of [nets.jobs,anonymous,imgs.old])expect(outcome.get(id)!.outcome,id).toBe('skipped');
  expect(outcome.get('unused-named')).toMatchObject({outcome:'skipped',reason:expect.stringContaining('마운트')});
  expect(outcome.get(imgs.dangling)!.outcome).toBe('skipped');
  expect(outcome.get(nets.unused)!.outcome).toBe('applied');expect(outcome.get('cachefree01')!.outcome).toBe('applied');
  expect(effects(c)).toEqual([`DELETE /networks/${nets.unused}`,`DELETE /volumes/${danglingAnonymous}`,'POST /build/prune?all=1&filters='+encodeURIComponent(JSON.stringify({id:['cachefree01']}))]);
  expect(c.containers.has(ids.oldJob)).toBe(true);expect(c.volumes.has('unused-named')).toBe(true);
 });
 it('stops after an uncertain deletion and never retries it',async()=>{
  const c=fixture(),preview=await c.host.prunePreview(full);c.overrides.set(`DELETE /networks/${nets.jobs}`,async()=>{throw Error('connection reset after possible effect');});
  const result=await c.host.pruneApply(applyBody(preview,defaults(preview)));
  expect(result.results.map(item=>item.outcome)).toEqual(['applied','uncertain','skipped','skipped','skipped','skipped','skipped']);
  expect(effects(c)).toEqual([`DELETE /containers/${ids.oldJob}?force=0&v=0`,`DELETE /networks/${nets.jobs}`]);
 });
 it('untags extra tags of a multi-tag image instead of forcing deletion',async()=>{
  const c=fixture();c.images.get(imgs.postgres)!.RepoTags=['postgres:16','postgres:latest'];
  const preview=await c.host.prunePreview({scope:'images',allImages:true}),items=pick(preview,candidate=>candidate.id===imgs.postgres);
  expect((await c.host.pruneApply(applyBody(preview,items))).results[0]!.outcome).toBe('applied');
  expect(effects(c)).toEqual(['DELETE /images/postgres:16?noprune=1',`DELETE /images/${imgs.postgres}?noprune=1`]);expect(effects(c).some(effect=>effect.includes('force=1'))).toBe(false);
 });
 it('shares the lifecycle busy lock: no prune during an action and no action during a prune',async()=>{
  const c=fixture(),gate=Promise.withResolvers<DockerResponse>(),entered=Promise.withResolvers<void>();
  c.overrides.set(`POST /containers/${ids.blogWeb}/stop?t=10`,()=>{entered.resolve();return gate.promise;});
  const preview=await c.host.prunePreview(full),action=c.host.action(ids.blogWeb,{endpointId:'local',action:'stop',confirmName:'blog-web',expectedStartedAt:'2026-11-02T00:00:00Z'});await entered.promise;
  await expect(c.host.pruneApply(applyBody(preview,defaults(preview)))).rejects.toMatchObject({code:'docker_action_busy',status:409});
  c.containers.get(ids.blogWeb)!.State={Status:'exited',Running:false,StartedAt:'2026-11-02T00:00:00Z'};gate.resolve(response(Buffer.alloc(0),204));await action;
  const deleting=Promise.withResolvers<DockerResponse>(),started=Promise.withResolvers<void>(),next=await c.host.prunePreview({scope:'networks'});
  c.overrides.set(`DELETE /networks/${nets.unused}`,()=>{started.resolve();return deleting.promise;});
  const prune=c.host.pruneApply(applyBody(next,pick(next,candidate=>candidate.id===nets.unused)));await started.promise;
  await expect(c.host.action(ids.redis,{endpointId:'local',action:'stop',confirmName:'redis-cache',expectedStartedAt:'2026-11-02T00:00:00Z'})).rejects.toMatchObject({code:'docker_action_busy'});
  c.networks.delete(nets.unused);deleting.resolve(response(Buffer.alloc(0),204));expect((await prune).results[0]!.outcome).toBe('applied');
 });
 it('refuses to delete anything when the request audit cannot be recorded',async()=>{
  const c=fixture(),preview=await c.host.prunePreview(full);c.audit.mockRejectedValueOnce(Error('database unavailable'));
  await expect(c.host.pruneApply(applyBody(preview,defaults(preview)))).rejects.toMatchObject({code:'docker_prune_audit_failed'});expect(effects(c)).toEqual([]);
 });
 it('never offers or deletes unlabelled tenant images, ledger images or runtime images matched by repo digest',async()=>{
  const c=fixture(),preview=await c.host.prunePreview({scope:'images',allImages:true});
  for(const id of [imgs.tenant,imgs.ledger,imgs.gui,imgs.agent])expect(preview.candidates.some(candidate=>candidate.id===id),id).toBe(false);
  // A forged apply naming a protected image is refused before any effect.
  await expect(c.host.pruneApply(applyBody(preview,[{kind:'image',id:imgs.tenant,identity:String(created)}]))).rejects.toMatchObject({code:'docker_prune_selection'});
  // An image that becomes a tenant image after the preview is skipped by the per-item recheck.
  const items=pick(preview,candidate=>candidate.id===imgs.postgres);c.images.get(imgs.postgres)!.RepoTags.push('aos-0123456789abcdef0123-postgres:16');
  expect((await c.host.pruneApply(applyBody(preview,items))).results[0]).toMatchObject({outcome:'skipped'});
  expect(effects(c)).toEqual([]);expect(c.images.has(imgs.tenant)).toBe(true);
 });
 it('fails closed when the recorded runtime and tenant image set is unavailable',async()=>{
  const engine=engineFixture(),proxy=new DockerProxyService({db:{} as never,engine:engine.engine,diskTtlMs:0});
  await expect(new DockerHostService(proxy,{audit:async()=>{}}).prunePreview({scope:'images',allImages:true})).rejects.toMatchObject({code:'docker_prune_unavailable',status:503});
  await expect(new DockerHostService(proxy,{audit:async()=>{},protectedImages:async()=>{throw Error('database unavailable');}}).prunePreview({scope:'system'})).rejects.toMatchObject({code:'docker_prune_inventory_unavailable',status:503});
  expect(engine.request.mock.calls.some(([method])=>method!=='GET')).toBe(false);
 });
});

describe('external engines stay inside the owner host console',()=>{
 let directory:string|undefined;
 afterEach(async()=>{if(directory)await rm(directory,{recursive:true,force:true});directory=undefined;});
 it('drives host overview and prune through the selected external engine while the tenant proxy keeps the local engine',async()=>{
  directory=await mkdtemp(join(tmpdir(),'agent-os-docker-endpoints-'));
  const local=engineFixture(),remote=engineFixture(),connect=vi.fn(():DockerRequester=>({request:remote.request}));
  const db={sql:async()=>[{deleted_at:null}]};
  const proxy=new DockerProxyService({db:db as never,engine:local.engine,context:'desktop-linux',diskTtlMs:0}),registry=new DockerEndpointRegistry(join(directory,'private'),{connect});
  const host=new DockerHostService(proxy,{endpoints:registry,audit:async()=>{},protectedImages:async()=>[]});
  const added=await host.addEndpoint({kind:'ssh',name:'build-server',user:'deploy',host:'build.example.internal'});
  expect(added).toMatchObject({kind:'ssh',isDefault:false,target:'ssh://deploy@build.example.internal',selected:false});
  await host.selectEndpoint(added.id);
  const overview=await host.overview();
  expect(overview).toMatchObject({endpoint:{id:added.id,name:'build-server',kind:'ssh',isDefault:false},context:null,disk:{availability:'not-local',freeBytes:null,vmBytes:null,hostBytes:null,ready:false}});
  expect(local.request).not.toHaveBeenCalled();expect(local.engine.disk).not.toHaveBeenCalled();expect(remote.request).toHaveBeenCalled();
  const preview=await host.prunePreview({scope:'networks'});expect(preview.endpoint.id).toBe(added.id);
  await expect(host.pruneApply({digest:preview.digest,endpointId:added.id,items:pick(preview,candidate=>candidate.id===nets.unused),confirmation:dockerPruneConfirmation('local',1)})).rejects.toMatchObject({code:'docker_prune_confirmation'});
  expect((await host.pruneApply({digest:preview.digest,endpointId:added.id,items:pick(preview,candidate=>candidate.id===nets.unused),confirmation:dockerPruneConfirmation('build-server',1)})).results[0]!.outcome).toBe('applied');
  expect(remote.networks.has(nets.unused)).toBe(false);expect(local.networks.has(nets.unused)).toBe(true);
  // The tenant proxy never consults the registry: its engine and every tenant request stay local.
  expect(proxy.engine).toBe(local.engine);remote.request.mockClear();
  const tenant=await proxy.handle({kind:'agent',id:'tenant-a',generation:1},Object.assign(Readable.from([]),{method:'GET',url:'/version',headers:{}}));
  expect(tenant.statusCode).toBe(200);expect(local.request.mock.calls.map(([,path])=>path)).toEqual(['/version']);expect(remote.request).not.toHaveBeenCalled();
  for(const path of ['/containers/prune','/images/prune','/volumes/prune','/networks/prune','/build/prune','/v1.47/system/prune'])expect((await proxy.handle({kind:'agent',id:'tenant-a',generation:1},Object.assign(Readable.from([]),{method:'POST',url:path,headers:{}}))).statusCode,path).toBe(403);
  expect(local.request.mock.calls).toHaveLength(1);
  // Removing the selected endpoint returns the console to the AgentOS local engine.
  expect((await host.removeEndpoint(added.id)).selectedId).toBe('local');expect((await host.overview()).endpoint.id).toBe('local');
  await expect(host.removeEndpoint('local')).rejects.toMatchObject({code:'invalid_input'});
 });
});
