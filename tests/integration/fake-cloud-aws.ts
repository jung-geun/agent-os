import {randomBytes} from 'node:crypto';
import {signV4} from '../../apps/control/src/remote-vm-aws.ts';
import {startFake,type FakeServer} from './fake-cloud-common.ts';

/**
 * Fake EC2 Query API. Every request's SigV4 Authorization is recomputed from what actually arrived on the wire (method, host,
 * content-type, x-amz-date, optional x-amz-security-token, body) with the account's secret, so a wrong key or a header the client
 * signed differently from what it sent is rejected exactly like EC2 (AuthFailure / SignatureDoesNotMatch).
 */
export interface FakeAwsInstance {id:string;name:string;state:string;type:string;image:string;publicIp:string|null;privateIp:string;keyName:string;groups:string[];tags:Record<string,string>;console:string}
export interface FakeAws extends FakeServer {
 instances:Map<string,FakeAwsInstance>;groups:Map<string,{name:string;rules:{cidr:string;from:string;to:string}[]}>;keyPairs:Map<string,string>;
 calls:{action:string;params:Record<string,string>;securityToken:string|null}[];
 /** Elastic IPs of the account (allocated; associated to an instance or idle). */
 eips:Map<string,{allocationId:string;publicIp:string;associationId:string|null;instanceId:string|null}>;
 consoleFor:(id:string,text:string)=>void;
}
const xml=(action:string,inner:string)=>'<?xml version="1.0" encoding="UTF-8"?>\n<'+action+'Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>'+randomBytes(8).toString('hex')+'</requestId>'+inner+'</'+action+'Response>';
const esc=(value:string)=>value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const error=(code:string,message:string)=>'<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>'+code+'</Code><Message>'+esc(message)+'</Message></Error></Errors><RequestID>x</RequestID></Response>';
function instanceXml(item:FakeAwsInstance){
 const codes:Record<string,number>={pending:0,running:16,'shutting-down':32,terminated:48,stopping:64,stopped:80};
 return '<item><instanceId>'+item.id+'</instanceId><imageId>'+item.image+'</imageId><instanceState><code>'+codes[item.state]+'</code><name>'+item.state+'</name></instanceState><privateIpAddress>'+item.privateIp+'</privateIpAddress>'
  +(item.publicIp?'<ipAddress>'+item.publicIp+'</ipAddress>':'')+'<instanceType>'+item.type+'</instanceType><launchTime>2026-12-12T00:00:00.000Z</launchTime><placement><availabilityZone>ap-northeast-2a</availabilityZone></placement><keyName>'+item.keyName+'</keyName>'
  +'<tagSet>'+Object.entries(item.tags).map(([key,value])=>'<item><key>'+esc(key)+'</key><value>'+esc(value)+'</value></item>').join('')+'</tagSet></item>';
}

export async function startFakeAws(credentials:{accessKeyId:string;secretAccessKey:string;region:string;sessionToken?:string}):Promise<FakeAws>{
 const instances=new Map<string,FakeAwsInstance>(),groups=new Map<string,{name:string;rules:{cidr:string;from:string;to:string}[]}>(),keyPairs=new Map<string,string>(),calls:FakeAws['calls']=[],eips:FakeAws['eips']=new Map();
 instances.set('i-0123456789abcdef0',{id:'i-0123456789abcdef0',name:'legacy-web',state:'running',type:'t3.small',image:'ami-0aaaaaaaaaaaaaaa1',publicIp:'198.51.100.20',privateIp:'172.31.0.20',keyName:'owner-key',groups:[],tags:{Name:'legacy-web'},console:''});
 const server=await startFake((request,body,response)=>{
  const send=(status:number,text:string)=>{response.writeHead(status,{'content-type':'text/xml;charset=UTF-8'});response.end(text);};
  const authorization=String(request.headers.authorization??''),match=/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(authorization);
  if(!match||match[1]!==credentials.accessKeyId)return send(401,error('AuthFailure','AWS was not able to validate the provided access credentials'));
  const service=new URLSearchParams(body).get('Action')==='GetCallerIdentity'?'sts':'ec2';
  if(match[3]!==credentials.region||match[4]!==service)return send(401,error('SignatureDoesNotMatch','Credential should be scoped to a valid region'));
  const headers:Record<string,string>={};for(const name of match[5]!.split(';'))headers[name]=String(request.headers[name]??'');
  if(!headers.host||!headers['x-amz-date']||!headers['content-type'])return send(400,error('MissingParameter','host, content-type and x-amz-date must be signed'));
  if(credentials.sessionToken&&request.headers['x-amz-security-token']!==credentials.sessionToken)return send(401,error('AuthFailure','security token'));
  const expected=signV4({method:request.method!,url:new URL('http://'+headers.host+request.url),headers,body,region:credentials.region,service,accessKeyId:credentials.accessKeyId,secretAccessKey:credentials.secretAccessKey}).signature;
  if(expected!==match[6])return send(403,error('SignatureDoesNotMatch','The request signature we calculated does not match the signature you provided.'));
  const params=Object.fromEntries(new URLSearchParams(body)),action=params.Action!;
  if(service==='sts'&&params.Version==='2011-06-15')return send(200,xml(action,'<GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:user/tarsus-test</Arn></GetCallerIdentityResult>'));
  if(params.Version!=='2016-11-15')return send(400,error('InvalidParameterValue','Version'));
  const {Action:_a,Version:_v,...rest}=params;calls.push({action,params:rest,securityToken:(request.headers['x-amz-security-token'] as string|undefined)??null});
  const instance=(id:string|undefined)=>{const item=id?instances.get(id):undefined;return item;};
  switch(action){
   case 'DescribeInstances':{
    const id=params['InstanceId.1'];if(id&&!instance(id))return send(400,error('InvalidInstanceID.NotFound',"The instance ID '"+id+"' does not exist"));
    const items=[...instances.values()].filter(item=>!id||item.id===id);
    return send(200,xml(action,'<reservationSet>'+items.map(item=>'<item><reservationId>r-'+item.id.slice(2)+'</reservationId><instancesSet>'+instanceXml(item)+'</instancesSet></item>').join('')+'</reservationSet>'));
   }
   case 'DescribeImages':{
    if(params['ImageId.1'])return send(200,xml(action,'<imagesSet><item><imageId>'+params['ImageId.1']+'</imageId><name>ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-20261201</name><rootDeviceName>/dev/sda1</rootDeviceName><creationDate>2026-12-01T00:00:00.000Z</creationDate></item></imagesSet>'));
    if(params['Owner.1']!=='099720109477')return send(400,error('InvalidParameterValue','owner'));
    const pattern=params['Filter.1.Value.1']!,base=pattern.replace('-*','');
    return send(200,xml(action,'<imagesSet>'+['20261101','20261201'].map((date,index)=>'<item><imageId>ami-0'+(pattern.includes('arm64')?'b':pattern.includes('jammy')?'c':'d')+index.toString().repeat(15)+'</imageId><name>'+base+'-'+date+'</name><creationDate>'+date.slice(0,4)+'-'+date.slice(4,6)+'-'+date.slice(6)+'T00:00:00.000Z</creationDate><rootDeviceName>/dev/sda1</rootDeviceName></item>').join('')+'</imagesSet>'));
   }
   case 'ImportKeyPair':{
    if(keyPairs.has(params.KeyName!))return send(400,error('InvalidKeyPair.Duplicate',"The keypair '"+params.KeyName+"' already exists."));
    keyPairs.set(params.KeyName!,Buffer.from(params.PublicKeyMaterial!,'base64').toString('utf8'));
    return send(200,xml(action,'<keyName>'+params.KeyName+'</keyName><keyFingerprint>x</keyFingerprint>'));
   }
   case 'CreateSecurityGroup':{const id='sg-'+randomBytes(8).toString('hex');groups.set(id,{name:params.GroupName!,rules:[]});return send(200,xml(action,'<return>true</return><groupId>'+id+'</groupId>'));}
   case 'AuthorizeSecurityGroupIngress':{
    const group=groups.get(params.GroupId!);if(!group)return send(400,error('InvalidGroup.NotFound','group'));
    for(const key of Object.keys(params).filter(name=>/^IpPermissions\.1\.IpRanges\.\d+\.CidrIp$/.test(name)))group.rules.push({cidr:params[key]!,from:params['IpPermissions.1.FromPort']!,to:params['IpPermissions.1.ToPort']!});
    return send(200,xml(action,'<return>true</return>'));
   }
   case 'RevokeSecurityGroupIngress':{
    const group=groups.get(params.GroupId!);if(!group)return send(400,error('InvalidGroup.NotFound','group'));
    const cidr=params['IpPermissions.1.IpRanges.1.CidrIp'],before=group.rules.length;group.rules=group.rules.filter(rule=>rule.cidr!==cidr);
    if(group.rules.length===before)return send(400,error('InvalidPermission.NotFound','The specified rule does not exist in this security group.'));
    return send(200,xml(action,'<return>true</return>'));
   }
   case 'DescribeSecurityGroups':{
    const group=groups.get(params['GroupId.1']!);if(!group)return send(400,error('InvalidGroup.NotFound','group'));
    return send(200,xml(action,'<securityGroupInfo><item><groupId>'+params['GroupId.1']+'</groupId><groupName>'+esc(group.name)+'</groupName><ipPermissions>'+group.rules.map(rule=>'<item><ipProtocol>tcp</ipProtocol><fromPort>'+rule.from+'</fromPort><toPort>'+rule.to+'</toPort><ipRanges><item><cidrIp>'+rule.cidr+'</cidrIp></item></ipRanges></item>').join('')+'</ipPermissions></item></securityGroupInfo>'));
   }
   case 'AllocateAddress':{
    if(params.Domain!=='vpc')return send(400,error('InvalidParameterValue','Domain'));
    const allocationId='eipalloc-'+randomBytes(8).toString('hex'),item={allocationId,publicIp:'198.51.100.'+(200+eips.size),associationId:null,instanceId:null};eips.set(allocationId,item);
    return send(200,xml(action,'<publicIp>'+item.publicIp+'</publicIp><domain>vpc</domain><allocationId>'+allocationId+'</allocationId>'));
   }
   case 'AssociateAddress':{
    const item=eips.get(params.AllocationId!),target=instance(params.InstanceId);if(!item)return send(400,error('InvalidAllocationID.NotFound','allocation'));if(!target)return send(400,error('InvalidInstanceID.NotFound','missing'));
    if(item.associationId)return send(400,error('Resource.AlreadyAssociated','already associated'));
    item.associationId='eipassoc-'+randomBytes(8).toString('hex');item.instanceId=target.id;target.publicIp=item.publicIp;
    return send(200,xml(action,'<return>true</return><associationId>'+item.associationId+'</associationId>'));
   }
   case 'DescribeAddresses':{
    const allocation=params['AllocationId.1'],byInstance=params['Filter.1.Name']==='instance-id'?params['Filter.1.Value.1']:undefined;
    if(allocation&&!eips.has(allocation))return send(400,error('InvalidAllocationID.NotFound','allocation'));
    const items=[...eips.values()].filter(item=>(!allocation||item.allocationId===allocation)&&(!byInstance||item.instanceId===byInstance));
    return send(200,xml(action,'<addressesSet>'+items.map(item=>'<item><publicIp>'+item.publicIp+'</publicIp><allocationId>'+item.allocationId+'</allocationId>'+(item.associationId?'<associationId>'+item.associationId+'</associationId><instanceId>'+item.instanceId+'</instanceId>':'')+'<domain>vpc</domain></item>').join('')+'</addressesSet>'));
   }
   case 'DisassociateAddress':{
    const item=[...eips.values()].find(entry=>entry.associationId===params.AssociationId);if(!item)return send(400,error('InvalidAssociationID.NotFound','association'));
    const target=instance(item.instanceId??undefined);if(target&&target.publicIp===item.publicIp)target.publicIp=null;item.associationId=null;item.instanceId=null;
    return send(200,xml(action,'<return>true</return>'));
   }
   case 'ReleaseAddress':{
    const item=eips.get(params.AllocationId!);if(!item)return send(400,error('InvalidAllocationID.NotFound','allocation'));
    if(item.associationId)return send(400,error('InvalidIPAddress.InUse','The address is still associated'));
    eips.delete(item.allocationId);return send(200,xml(action,'<return>true</return>'));
   }
   case 'DeleteSecurityGroup':{
    const inUse=[...instances.values()].some(item=>item.state!=='terminated'&&item.groups.includes(params.GroupId!));
    if(inUse)return send(400,error('DependencyViolation','resource has a dependent object'));
    groups.delete(params.GroupId!);return send(200,xml(action,'<return>true</return>'));
   }
   case 'RunInstances':{
    if(!keyPairs.has(params.KeyName!))return send(400,error('InvalidKeyPair.NotFound','key'));
    const id='i-'+randomBytes(8).toString('hex').slice(0,17),n=instances.size+10;
    const item:FakeAwsInstance={id,name:params['TagSpecification.1.Tag.1.Value']!,state:'pending',type:params.InstanceType!,image:params.ImageId!,publicIp:'203.0.113.'+n,privateIp:'172.31.1.'+n,keyName:params.KeyName!,groups:[params['NetworkInterface.1.SecurityGroupId.1']!],
     tags:Object.fromEntries(Object.keys(params).filter(key=>/^TagSpecification\.1\.Tag\.\d+\.Key$/.test(key)).map(key=>[params[key]!,params[key.replace(/Key$/,'Value')]??''])),console:''};
    instances.set(id,item);
    return send(200,xml(action,'<reservationId>r-1</reservationId><instancesSet>'+instanceXml(item)+'</instancesSet>'));
   }
   case 'StartInstances':case 'StopInstances':case 'RebootInstances':case 'TerminateInstances':{
    const item=instance(params['InstanceId.1']);if(!item)return send(400,error('InvalidInstanceID.NotFound','missing'));
    if(action==='TerminateInstances')for(const eip of eips.values())if(eip.instanceId===item.id){eip.associationId=null;eip.instanceId=null;}
    item.state=action==='StartInstances'||action==='RebootInstances'?'running':action==='StopInstances'?'stopped':'terminated';
    return send(200,xml(action,'<instancesSet><item><instanceId>'+item.id+'</instanceId></item></instancesSet>'));
   }
   case 'GetConsoleOutput':{
    const item=instance(params.InstanceId);if(!item)return send(400,error('InvalidInstanceID.NotFound','missing'));
    const encoded=Buffer.from(item.console).toString('base64').replace(/(.{76})/g,'$1\n');
    return send(200,xml(action,'<instanceId>'+item.id+'</instanceId><timestamp>2026-12-12T00:00:00.000Z</timestamp>'+(item.console?'<output>'+encoded+'</output>':'')));
   }
   default:return send(400,error('InvalidAction','The action '+action+' is not valid for this web service.'));
  }
 });
 return {...server,instances,groups,keyPairs,calls,eips,consoleFor:(id,text)=>{const item=instances.get(id);if(item)item.console=text;}};
}
