import {generateKeyPairSync} from 'node:crypto';
import {expect,test} from 'vitest';
import {AwsDriver} from '../../apps/control/src/remote-vm-aws.ts';
import {GcpDriver} from '../../apps/control/src/remote-vm-gcp.ts';
import type {ChildLookup} from '../../apps/control/src/remote-vm-common.ts';
const query=(kind:string,providerId:string|null):ChildLookup=>({kind,providerId,name:'tarsus-display',parentProviderId:null,ledgerId:'00000000-0000-4000-8000-000000000001'});
test.each([
 ['snapshot','DescribeSnapshots','snapshotSet','snapshotId'],['image','DescribeImages','imagesSet','imageId'],['network','DescribeVpcs','vpcSet','vpcId'],['subnet','DescribeSubnets','subnetSet','subnetId'],['router','DescribeRouteTables','routeTableSet','routeTableId'],
])('AWS scoped %s lookup, rejects a different returned ID',async(kind,action,set,field)=>{
 let id='tarsus-id';const d=new AwsDriver({region:'us-east-1',accessKeyId:'tarsus-test',secretAccessKey:crypto.randomUUID()},{fetch:async(_url,init)=>{const params=new URLSearchParams(String(init?.body));expect(params.get('Action')).toBe(action);expect([...params.values()]).toContain('tarsus-id');return new Response(`<${action}Response><${set}><item><${field}>${id}</${field}></item></${set}></${action}Response>`);}});
 const q=query(kind,id);expect(await d.inspectChild(q)).toEqual({id});id='other';expect(await d.inspectChild(q)).toBeUndefined();
});
const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}).toString();
test.each([
 ['snapshot','global/snapshots'],['image','global/images'],['network','global/networks'],['router','regions/us-west1/routers'],['subnet','regions/us-west1/subnetworks'],['load_balancer','regions/us-west1/forwardingRules'],['floating_ip','regions/us-west1/addresses'],
])('GCP scoped %s lookup uses bound ID, not display name',async(kind,path)=>{
 const d=new GcpDriver({zone:'us-west1-a',project:'tarsus-project',key:{type:'service_account',client_email:'tarsus-test@example.invalid',private_key:key}},{fetch:async(raw,init)=>{const url=new URL(String(raw));if(url.hostname==='oauth2.googleapis.com')return Response.json({access_token:crypto.randomUUID()});expect(init?.method).toBe('GET');expect(url.pathname).toBe(`/compute/v1/projects/tarsus-project/${path}/tarsus-id`);return Response.json({name:'tarsus-id'});}});
 expect(await d.inspectChild(query(kind,'tarsus-id'))).toMatchObject({id:'tarsus-id'});
});

import {OpenStackDriver} from '../../apps/control/src/remote-vm-openstack.ts';
const assetId='00000000-0000-4000-8000-000000000002';
test.each([
 ['bucket','object-store','/v1/AUTH_tarsus/',''],['database','database','/v1.0/tarsus/instances/','instance'],['cluster','container-infra','/v1/clusters/',''],['image','image','/v2/images/',''],['snapshot','volumev3','/v3/tarsus/snapshots/','snapshot'],['network','network','/v2.0/networks/','network'],['subnet','network','/v2.0/subnets/','subnet'],['router','network','/v2.0/routers/','router'],['load_balancer','load-balancer','/v2/lbaas/loadbalancers/','loadbalancer'],['user','identity','/v3/users/','user'],['domain','identity','/v3/domains/','domain'],['project','identity','/v3/projects/','project'],
])('OpenStack %s read checks the exact scoped path and distinguishes forbidden from absence',async(kind,service,path,entity)=>{
 let status=200;const driver=new OpenStackDriver({authUrl:'https://keystone.invalid',method:'password',username:'tarsus-user',password:crypto.randomUUID(),projectId:'tarsus'},{fetch:async(raw,init)=>{
  const u=new URL(String(raw));if(u.pathname==='/v3/auth/tokens')return Response.json({token:{catalog:[{type:service,endpoints:[{interface:'public',url:'https://catalog.invalid'+({database:'/v1.0/tarsus',volumev3:'/v3/tarsus','object-store':'/v1/AUTH_tarsus'}[service]??'')}]}]}},{headers:{'x-subject-token':crypto.randomUUID()}});
  expect(u.pathname).toBe(path+assetId);expect(init?.method).toBe(kind==='bucket'?'HEAD':'GET');expect(u.hostname).toBe(service==='identity'?'keystone.invalid':'catalog.invalid');
  if(kind==='bucket')return new Response(null,{status,headers:{'x-container-object-count':'0','x-trans-id':'tarsus-request'}});
  const item=kind==='cluster'?{uuid:assetId}:{id:assetId};return Response.json(status===200?(entity?{[entity]:item}:item):{error:{code:status,message:'tarsus-test'}},{status});
 }});const q=query(kind,assetId);expect(await driver.inspectChild(q)).toMatchObject({id:assetId});status=403;expect(await driver.inspectChild(q).catch(()=>undefined)).toBeUndefined();status=404;expect(await driver.inspectChild(q)).toBeNull();
});

test.each([['bucket','S3::Bucket'],['database','RDS::DBInstance'],['cluster','EKS::Cluster'],['user','IAM::User'],['domain','Route53::HostedZone'],['project','CodeBuild::Project'],['load_balancer','ElasticLoadBalancingV2::LoadBalancer']])('AWS managed %s verifies primary ID; never exposes resource properties or trusts generic 404',async(kind,type)=>{
 let state='ok';const d=new AwsDriver({region:'us-east-1',accessKeyId:'tarsus-test',secretAccessKey:crypto.randomUUID()},{fetch:async(raw,init)=>{expect(new URL(String(raw)).hostname).toBe('cloudcontrolapi.us-east-1.amazonaws.com');const headers=new Headers(init?.headers);expect(headers.get('x-amz-target')).toBe('CloudApiService.GetResource');expect(headers.get('authorization')).toContain('/cloudcontrolapi/aws4_request');expect(JSON.parse(String(init?.body))).toEqual({TypeName:'AWS::'+type,Identifier:'tarsus-id'});
 return state==='ok'?Response.json({TypeName:'AWS::'+type,ResourceDescription:{Identifier:'tarsus-id',Properties:'not for logging'}}):Response.json({__type:state},{status:404});}});const q=query(kind,'tarsus-id');expect(await d.inspectChild(q)).toEqual({id:'tarsus-id'});state='AccessDeniedException';expect(await d.inspectChild(q)).toBeUndefined();state='ResourceNotFoundException';expect(await d.inspectChild(q)).toBeNull();
});

import {inspectGoogle} from '../../apps/control/src/cloud-resource-google.ts';
test.each([
 ['database','tarsus-sql','sqladmin.googleapis.com',{name:'tarsus-sql',project:'tarsus-project'}],['cluster','us-west1:tarsus-gke','container.googleapis.com',{name:'tarsus-gke',location:'us-west1'}],['domain','tarsus-zone','dns.googleapis.com',{name:'tarsus-zone'}],['project','tarsus-project','cloudresourcemanager.googleapis.com',{projectId:'tarsus-project',projectNumber:'123'}],['user','tarsus-user@tarsus-project.iam.gserviceaccount.com','iam.googleapis.com',{email:'tarsus-user@tarsus-project.iam.gserviceaccount.com',projectId:'tarsus-project'}],
] as const)('Google %s metadata reader: exact identity and service-confirmed 404 only',async(kind,id,host,ok)=>{
 let status=200,body:unknown=ok;const run=()=>inspectGoogle(query(kind,id),'tarsus-project','us-west1-a',async url=>{expect(new URL(url).hostname).toBe(host);return {headers:new Headers(),status,text:JSON.stringify(body)};});expect(await run()).toEqual({id});status=403;expect(await run()).toBeUndefined();status=404;expect(await run()).toBeUndefined();body={error:{code:404,status:'NOT_FOUND'}};expect(await run()).toBeNull();
});
test('bucket identity requires the configured GCP project number',async()=>{
 let number='other';const run=()=>inspectGoogle(query('bucket','tarsus-bucket'),'tarsus-project','us-west1-a',async url=>({status:200,headers:new Headers(),text:JSON.stringify(url.includes('cloudresourcemanager.')?{projectId:'tarsus-project',projectNumber:'123'}:{name:'tarsus-bucket',projectNumber:number})}));expect(await run()).toBeUndefined();number='123';expect(await run()).toEqual({id:'tarsus-bucket'});
});

test('AWS tagged-service discovery rotates one bounded page, never scanning objects',async()=>{
 const params:Record<string,unknown>[]=[];const d=new AwsDriver({region:'us-east-1',accessKeyId:'tarsus-test',secretAccessKey:crypto.randomUUID()},{fetch:async(raw,init)=>{if(!new Headers(init?.headers).has('x-amz-target'))return new Response('<Response/>');expect(new URL(String(raw)).hostname).toBe('tagging.us-east-1.amazonaws.com');params.push(JSON.parse(String(init?.body)));return Response.json({PaginationToken:'page-two',ResourceTagMappingList:[{ResourceARN:'arn:aws:s3:::tarsus-bucket',Tags:[{Key:'creator',Value:'AgentOS (Tarsus)'},{Key:'ledger',Value:query('bucket',null).ledgerId},{Key:'environment',Value:'test'}]},{ResourceARN:'arn:aws:s3:::not-ours',Tags:[]}]});}});
 expect(await d.discoverChildren()).toEqual([{kind:'bucket',id:'tarsus-bucket',name:'tarsus-bucket',ledger:query('bucket',null).ledgerId,test:true}]);await d.discoverChildren();expect(params).toHaveLength(2);expect(params[0]?.PaginationToken).toBeUndefined();expect(params[1]?.PaginationToken).toBe('page-two');
});

import {searchGoogle} from '../../apps/control/src/cloud-resource-google.ts';
test('GCP project discovery: only marked in-scope assets, one bounded page',async()=>{
 const id=query('cluster',null).ledgerId,cluster={assetType:'container.googleapis.com/Cluster',name:'//container.googleapis.com/projects/tarsus-project/locations/us-west1/clusters/tarsus-ci',location:'us-west1',labels:{creator:'agentos-tarsus',environment:'test',ledger:id}};
 const page=await searchGoogle('tarsus-project','us-west1-a','tarsus-page',async raw=>{const u=new URL(raw);expect(u.pathname).toBe('/v1/projects/tarsus-project:searchAllResources');expect(u.searchParams.get('pageToken')).toBe('tarsus-page');expect(u.searchParams.get('pageSize')).toBe('100');return {headers:new Headers(),status:200,text:JSON.stringify({nextPageToken:'tarsus-next',results:[cluster,{...cluster,location:'different'},{...cluster,labels:{}}]})};});expect(page).toEqual({next:'tarsus-next',items:[{kind:'cluster',id:'us-west1:tarsus-ci',name:'tarsus-ci',test:true,ledger:id}]});
});

test('OpenStack discovery ignores foreign project markers and only reads container headers',async()=>{
 const marker=query('bucket',null).ledgerId,meta={creator:'AgentOS (Tarsus)',ledger:marker,environment:'test'},calls:string[]=[];
 const d=new OpenStackDriver({authUrl:'https://keystone.invalid',method:'password',username:'tarsus-user',password:crypto.randomUUID(),projectId:'tarsus-project'},{fetch:async(raw,init)=>{const u=new URL(String(raw));calls.push(init?.method+' '+u.pathname);
  if(u.pathname==='/v3/auth/tokens')return Response.json({token:{project:{id:'tarsus-project'},catalog:[{type:'object-store',endpoints:[{interface:'public',url:'https://swift.invalid/v1/AUTH_tarsus'}]},{type:'network',endpoints:[{interface:'public',url:'https://neutron.invalid'}]}]}},{headers:{'x-subject-token':crypto.randomUUID()}});
  if(u.hostname==='swift.invalid'){if(u.pathname.endsWith('AUTH_tarsus')){expect(u.searchParams.get('limit')).toBe('8');return Response.json([{name:'tarsus-bucket'}]);}expect(init?.method).toBe('HEAD');return new Response(null,{status:204,headers:{'x-container-meta-ledger':marker,'x-container-meta-creator':meta.creator,'x-container-meta-environment':'test'}});}
  return Response.json(u.pathname.endsWith('/networks')?{networks:[{id:assetId,name:'tarsus-foreign',project_id:'elsewhere',metadata:meta},{id:assetId,name:'tarsus-local',project_id:'tarsus-project',metadata:meta}]}:{});
 }});const items=await d.discoverChildren();expect(items.map(i=>i.name).sort()).toEqual(['tarsus-bucket','tarsus-local']);expect(calls).toContain('HEAD /v1/AUTH_tarsus/tarsus-bucket');
});
