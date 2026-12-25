import {discoveryDates} from './remote-vm-common.ts';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import type {RemoteVmImageChoice,RemoteVmNetworkChoice,RemoteVmSizeChoice,RemoteVmState} from '@agent-os/contracts/remote-vm';
import {cloudBytes,checkedBaseUrl,cleanCloudText,cloudRequest,findXml,tagValue,ipOrNull,parseXml,sshCidrsOf,xmlItems,xmlText,type CloudCreateSpec,type CloudCreated,type CloudDriver,type CloudFloatingAttached,type CloudFloatingDetached,type CloudRemoveReport,type CloudVm,type Fetcher,type XmlNode} from './remote-vm-common.ts';

/*
 * AWS EC2 through the Query API, signed with Signature Version 4 (node:crypto only, no SDK).
 * Sources:
 *   SigV4 signing:          https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
 *   SigV4 test vectors:     https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4 (get-vanilla, post-x-www-form-urlencoded)
 *   EC2 Query requests:     https://docs.aws.amazon.com/AWSEC2/latest/APIReference/Query-Requests.html (Version=2016-11-15)
 *   DescribeInstances:      https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeInstances.html
 *   RunInstances:           https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RunInstances.html
 *   Start/Stop/Reboot/TerminateInstances: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_StartInstances.html (and siblings)
 *   DescribeImages:         https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeImages.html
 *   ImportKeyPair:          https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ImportKeyPair.html
 *   CreateSecurityGroup / AuthorizeSecurityGroupIngress / DeleteSecurityGroup: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateSecurityGroup.html
 *   GetConsoleOutput:       https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_GetConsoleOutput.html (output is base64)
 *   Error responses:        https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html
 *   Canonical's Ubuntu AMIs (owner 099720109477): https://documentation.ubuntu.com/aws/aws-how-to/instances/find-ubuntu-images/
 */

export const EC2_API_VERSION='2016-11-15';
export const CANONICAL_OWNER='099720109477';
const sha256=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const hmac=(key:string|Buffer,data:string)=>createHmac('sha256',key).update(data,'utf8').digest();
/** RFC 3986 encoding as SigV4 requires: everything except A-Z a-z 0-9 - . _ ~ is %XX (uppercase). */
export function awsUriEncode(value:string,encodeSlash=true):string{
 return Array.from(Buffer.from(value,'utf8')).map(byte=>{const char=String.fromCharCode(byte);return /[A-Za-z0-9\-._~]/.test(char)||char==='/'&&!encodeSlash?char:'%'+byte.toString(16).toUpperCase().padStart(2,'0');}).join('');
}
export const amzDate=(date:Date)=>date.toISOString().replace(/[:-]|\.\d{3}/g,'');
export function signingKey(secretAccessKey:string,dateStamp:string,region:string,service:string):Buffer{
 return hmac(hmac(hmac(hmac('AWS4'+secretAccessKey,dateStamp),region),service),'aws4_request');
}
export interface SigV4Input {method:string;url:URL;/** Every header to sign (must include host and x-amz-date). */headers:Record<string,string>;body:string;region:string;service:string;accessKeyId:string;secretAccessKey:string}
/** Signs one request. Returns the canonical request, the string to sign and the Authorization header value. */
export function signV4(input:SigV4Input){
 const headers=Object.entries(input.headers).map(([name,value])=>[name.toLowerCase(),value.trim().replace(/\s+/g,' ')] as const).sort(([a],[b])=>a<b?-1:a>b?1:0);
 const date=headers.find(([name])=>name==='x-amz-date')?.[1];if(!date||!/^\d{8}T\d{6}Z$/.test(date))throw new Error('x-amz-date header is required');
 const query=[...input.url.searchParams].map(([name,value])=>[awsUriEncode(name),awsUriEncode(value)] as const).sort(([a,x],[b,y])=>a<b?-1:a>b?1:x<y?-1:x>y?1:0).map(([name,value])=>name+'='+value).join('&');
 const path=input.url.pathname?input.url.pathname.split('/').map(part=>awsUriEncode(decodeURIComponent(part))).join('/'):'/';
 const signedHeaders=headers.map(([name])=>name).join(';');
 const canonicalRequest=[input.method.toUpperCase(),path||'/',query,headers.map(([name,value])=>name+':'+value+'\n').join(''),signedHeaders,sha256(input.body)].join('\n');
 const scope=date.slice(0,8)+'/'+input.region+'/'+input.service+'/aws4_request';
 const stringToSign=['AWS4-HMAC-SHA256',date,scope,sha256(canonicalRequest)].join('\n');
 const signature=createHmac('sha256',signingKey(input.secretAccessKey,date.slice(0,8),input.region,input.service)).update(stringToSign,'utf8').digest('hex');
 return {canonicalRequest,stringToSign,signature,authorization:'AWS4-HMAC-SHA256 Credential='+input.accessKeyId+'/'+scope+', SignedHeaders='+signedHeaders+', Signature='+signature};
}

export interface AwsCredentials {region:string;accessKeyId:string;secretAccessKey:string;sessionToken?:string}
export interface AwsDriverOptions {fetch?:Fetcher;/** Base URL override (tests); default https://ec2.<region>.amazonaws.com/ */endpoint?:string;allowInsecureLoopback?:boolean;now?:()=>Date;pollMs?:number}

const stateMap:Record<string,RemoteVmState>={pending:'pending',running:'running','shutting-down':'stopping',stopping:'stopping',stopped:'stopped',terminated:'terminated'};
/** Common instance types (static: pricing and availability vary by region; the owner may type any other type). */
const AWS_SIZES:RemoteVmSizeChoice[]=[
 {id:'t3.micro',description:'2 vCPU · 1 GiB (버스트)',vcpus:2,memoryMiB:1024},{id:'t3.small',description:'2 vCPU · 2 GiB (버스트)',vcpus:2,memoryMiB:2048},
 {id:'t3.medium',description:'2 vCPU · 4 GiB (버스트)',vcpus:2,memoryMiB:4096},{id:'t3.large',description:'2 vCPU · 8 GiB (버스트)',vcpus:2,memoryMiB:8192},
 {id:'m7i.large',description:'2 vCPU · 8 GiB (범용)',vcpus:2,memoryMiB:8192},{id:'m7i.xlarge',description:'4 vCPU · 16 GiB (범용)',vcpus:4,memoryMiB:16384},
 {id:'c7i.xlarge',description:'4 vCPU · 8 GiB (컴퓨팅)',vcpus:4,memoryMiB:8192},{id:'t4g.small',description:'2 vCPU · 2 GiB (Arm, arm64 이미지 필요)',vcpus:2,memoryMiB:2048},
];
const UBUNTU_FAMILIES=[
 {pattern:'ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*',label:'Ubuntu 24.04 LTS (amd64)'},
 {pattern:'ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*',label:'Ubuntu 24.04 LTS (arm64)'},
 {pattern:'ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*',label:'Ubuntu 22.04 LTS (amd64)'},
];

/** Primary identifiers as published by the CloudFormation resource types. The ledger never chooses an action or endpoint. */
const cloudControlTypes={bucket:'AWS::S3::Bucket',database:'AWS::RDS::DBInstance',cluster:'AWS::EKS::Cluster',load_balancer:'AWS::ElasticLoadBalancingV2::LoadBalancer',user:'AWS::IAM::User',domain:'AWS::Route53::HostedZone',project:'AWS::CodeBuild::Project'} as const;
const taggedServices=[['s3','', 'bucket'],['rds','db:','database'],['eks','cluster/','cluster'],['elasticloadbalancing','loadbalancer/','load_balancer'],['codebuild','project/','project'],['iam','user/','user'],['route53','hostedzone/','domain']] as const;
const childApis:Record<string,[string,string,string,string]>={
 snapshot:['DescribeSnapshots','SnapshotId','snapshotSet','snapshotId'],image:['DescribeImages','ImageId','imagesSet','imageId'],network:['DescribeVpcs','VpcId','vpcSet','vpcId'],subnet:['DescribeSubnets','SubnetId','subnetSet','subnetId'],router:['DescribeRouteTables','RouteTableId','routeTableSet','routeTableId'],
 other:['DescribeSecurityGroupRules','SecurityGroupRuleId','securityGroupRuleSet','securityGroupRuleId'],volume:['DescribeVolumes','VolumeId','volumeSet','volumeId'],port:['DescribeNetworkInterfaces','NetworkInterfaceId','networkInterfaceSet','networkInterfaceId'],floating_ip:['DescribeAddresses','AllocationId','addressesSet','allocationId'],security_group:['DescribeSecurityGroups','GroupId','securityGroupInfo','groupId'],key_pair:['DescribeKeyPairs','KeyPairId','keySet','keyPairId']};
function resourceTags(resource:string,ticket:import('./cloud-resources.ts').ResourceTicket|undefined,index=1){
 const out:Record<string,string>={};if(!ticket)return out;
 const prefix='TagSpecification.'+index;out[prefix+'.ResourceType']=resource;
 Object.entries({Name:ticket.name,description:ticket.description,...ticket.tags}).forEach(([k,v],i)=>{out[prefix+'.Tag.'+(i+1)+'.Key']=k;out[prefix+'.Tag.'+(i+1)+'.Value']=cloudBytes(tagValue(v,255),255);});return out;
}
export class AwsDriver implements CloudDriver{
 private readonly pages=new Map<string,string>();
 readonly defaultDiskGb=20;
 private readonly base:URL;
 constructor(private readonly credentials:AwsCredentials,private readonly options:AwsDriverOptions={}){
  this.base=checkedBaseUrl(options.endpoint??'https://ec2.'+credentials.region+'.amazonaws.com/',options.allowInsecureLoopback===true,'EC2 API');
 }
 containsSecret(text:string){return this.secrets.some(s=>s.length>=4&&text.includes(s));}
 private get secrets(){return [this.credentials.accessKeyId,this.credentials.secretAccessKey,this.credentials.sessionToken??''];}
 /** One signed EC2 Query API call (POST form body). Errors carry AWS's code and a cleaned message, never a credential. */
 async call(action:string,params:Record<string,string>={}):Promise<XmlNode>{
  const sts=action==='GetCallerIdentity',service=sts?'sts':'ec2',base=sts&&!this.options.endpoint?new URL('https://sts.'+this.credentials.region+'.amazonaws.com/'):this.base;
  const body=new URLSearchParams({Action:action,Version:sts?'2011-06-15':EC2_API_VERSION,...params}).toString().replace(/\+/g,'%20');
  const headers:Record<string,string>={'content-type':'application/x-www-form-urlencoded; charset=utf-8',host:base.host,'x-amz-date':amzDate(this.options.now?.()??new Date())};
  if(this.credentials.sessionToken)headers['x-amz-security-token']=this.credentials.sessionToken;
  const signed=signV4({method:'POST',url:base,headers,body,region:this.credentials.region,service,accessKeyId:this.credentials.accessKeyId,secretAccessKey:this.credentials.secretAccessKey});
  const {host:_host,...sent}=headers;
  const response=await cloudRequest(base.toString(),{method:'POST',headers:{...sent,authorization:signed.authorization},body},{fetch:this.options.fetch});
  const xml=parseXml(response.text);
  if(response.status>=400){
   const error=findXml(xml,'Error'),code=xmlText(error,'Code')||'HTTP'+response.status,message=cleanCloudText(xmlText(error,'Message'),this.secrets);
   const auth=/AuthFailure|SignatureDoesNotMatch|InvalidClientTokenId|UnrecognizedClientException|ExpiredToken|RequestExpired/.test(code);
   throw new AppError(auth?'remote_vm_auth_failed':'remote_vm_cloud_error','AWS '+code+(message?': '+message:''),auth?401:response.status===404?404:502,false,{cloudCode:code});
  }
  return xml;
 }
 private instance(item:XmlNode):CloudVm{
  const tags:Record<string,string>={};for(const tag of xmlItems(item,'tagSet'))tags[xmlText(tag,'key')]=xmlText(tag,'value');
  const raw=xmlText(item,'instanceState','name');
  return {id:xmlText(item,'instanceId'),name:tags.Name??xmlText(item,'instanceId'),state:stateMap[raw]??'unknown',rawState:raw,publicIp:ipOrNull(xmlText(item,'ipAddress')),privateIp:ipOrNull(xmlText(item,'privateIpAddress')),
   size:xmlText(item,'instanceType'),location:xmlText(item,'placement','availabilityZone')||this.credentials.region,image:xmlText(item,'imageId'),launchedAt:xmlText(item,'launchTime')||null,tags};
 }
 private instances(xml:XmlNode){return xmlItems(xml,'DescribeInstancesResponse','reservationSet').flatMap(reservation=>xmlItems(reservation,'instancesSet')).map(item=>this.instance(item));}
 async resourceScope(){
  const xml=await this.call('GetCallerIdentity'),r=findXml(xml,'GetCallerIdentityResult'),providerAccount=xmlText(r,'Account'),user=xmlText(r,'Arn');
  if(!/^\d{12}$/.test(providerAccount)||!user.startsWith('arn:'))throw new AppError('remote_vm_bad_response','AWS 계정 신원을 확인하지 못했습니다',502);
  return {source:this.base.origin,providerAccount,user,region:this.credentials.region};
 }
 async test(){const xml=await this.call('DescribeInstances',{MaxResults:'5'});return 'EC2 '+this.credentials.region+' 인증 확인 (인스턴스 '+this.instances(xml).length+'개 이상 조회)';}
 async list(){return (await this.inventory()).vms;}
 async inventory(advance=false){
  const cursor=advance?this.pages.get('instances')??'':'';if(advance)this.pages.delete('instances');
  const out:CloudVm[]=[];let token=cursor;
  for(let page=0;page<(advance?1:10);page++){
   const xml=await this.call('DescribeInstances',{MaxResults:'100',...token?{NextToken:token}:{}});
   if(!findXml(xml,'DescribeInstancesResponse')||!findXml(xml,'reservationSet'))throw new AppError('remote_vm_bad_response','AWS 인스턴스 목록 형식이 아닙니다',502);
   out.push(...this.instances(xml));token=xmlText(xml,'DescribeInstancesResponse','nextToken');if(!token)break;
  }
  if(advance&&token)this.pages.set('instances',token);return {vms:out,complete:!cursor&&!token};
 }
 async plannedInstance(_name:string,ledger:string){
  const xml=await this.call('DescribeInstances',{'Filter.1.Name':'tag:ledger','Filter.1.Value.1':ledger,MaxResults:'5'});
  if(!findXml(xml,'DescribeInstancesResponse')||!findXml(xml,'reservationSet')||xmlText(xml,'DescribeInstancesResponse','nextToken'))return undefined;
  const rows=this.instances(xml);return rows.length===0?null:rows.length===1&&rows[0]?.tags.ledger===ledger?rows[0]:undefined;
 }
 async get(id:string){
  const xml=await this.call('DescribeInstances',{'InstanceId.1':ec2Id(id)});if(!findXml(xml,'DescribeInstancesResponse')||!findXml(xml,'reservationSet'))throw new AppError('remote_vm_bad_response','인스턴스 조회 응답을 확인할 수 없습니다',502);
  const [vm]=this.instances(xml);
  if(vm&&vm.id!==id)throw new AppError('remote_vm_bad_response','조회한 인스턴스 ID가 다릅니다',502);
  if(!vm)throw new AppError('not_found','EC2 인스턴스를 찾지 못했습니다: '+id,404);
  return vm;
 }
 async power(id:string,action:'start'|'stop'|'reboot'){await this.call(action==='start'?'StartInstances':action==='stop'?'StopInstances':'RebootInstances',{'InstanceId.1':ec2Id(id)});}
 async remove(id:string,extras:Record<string,string>):Promise<CloudRemoveReport>{
  const report:CloudRemoveReport={released:[],warnings:[]};
  // The Elastic IP AgentOS allocated goes back (disassociate, release); an address the owner attached is freed by the termination and stays.
  if(extras.allocationId){
   try{const address=await this.releaseElastic(extras.allocationId);if(address)report.released.push(address);}
   catch(error){report.warnings.push('Elastic IP '+extras.allocationId+'를 반납하지 못했습니다(콘솔에서 확인 필요): '+(error instanceof AppError?error.message:'알 수 없는 오류'));}
  }
  await this.call('TerminateInstances',{'InstanceId.1':ec2Id(id)});
  // The security group AgentOS made can only go once the instance is gone; best effort, it is listed in the result otherwise.
  if(extras.securityGroupId)await this.cleanupGroup(extras.securityGroupId).catch(()=>undefined);
  return report;
 }
 private addressItems(xml:XmlNode){return xmlItems(xml,'DescribeAddressesResponse','addressesSet').map(item=>({allocationId:xmlText(item,'allocationId'),associationId:xmlText(item,'associationId'),publicIp:xmlText(item,'publicIp'),instanceId:xmlText(item,'instanceId')}));}
 /** Disassociates (when still associated) and releases an allocation; returns its address, or null when it was already gone. */
 private async releaseElastic(allocationId:string){
  let found:{allocationId:string;associationId:string;publicIp:string}|undefined;
  try{found=this.addressItems(await this.call('DescribeAddresses',{'AllocationId.1':allocationId}))[0];}
  catch(error){if(error instanceof AppError&&(error.details as {cloudCode?:string}|undefined)?.cloudCode==='InvalidAllocationID.NotFound')return null;throw error;}
  if(!found)return null;
  if(found.associationId)await this.call('DisassociateAddress',{AssociationId:found.associationId});
  await this.call('ReleaseAddress',{AllocationId:allocationId});
  return found.publicIp||allocationId;
 }
 async attachFloatingIp(id:string,options:{planAddress?:()=>Promise<import('./cloud-resources.ts').ResourceTicket>;extras?:Record<string,string>|undefined}={}):Promise<CloudFloatingAttached>{
  // An Elastic IP AgentOS allocated for this VM and only detached (not released) is used again instead of allocating (and leaking) another.
  const kept=options.extras?.allocationId;
  if(kept){
   const found=await this.call('DescribeAddresses',{'AllocationId.1':kept}).then(xml=>this.addressItems(xml)[0]).catch(()=>undefined);
   if(found&&!found.associationId&&ipOrNull(found.publicIp)){await this.call('AssociateAddress',{InstanceId:ec2Id(id),AllocationId:kept,AllowReassociation:'false'});return {providerId:kept,address:found.publicIp,allocated:false,extras:{}};}
  }
  const ticket=await options.planAddress?.();
  const allocated=await this.call('AllocateAddress',{Domain:'vpc',...resourceTags('elastic-ip',ticket)}),allocationId=xmlText(allocated,'AllocateAddressResponse','allocationId'),address=ipOrNull(xmlText(allocated,'AllocateAddressResponse','publicIp'));
  if(!/^eipalloc-[0-9a-f]{8,17}$/.test(allocationId)||!address)throw new AppError('remote_vm_bad_response','Elastic IP 할당 응답을 확인하지 못했습니다',502);
  await ticket?.created(allocationId);
  try{await this.call('AssociateAddress',{InstanceId:ec2Id(id),AllocationId:allocationId,AllowReassociation:'false'});}
  catch(error){await this.call('ReleaseAddress',{AllocationId:allocationId}).catch(()=>undefined);throw error;}
  return {providerId:allocationId,address,allocated:true,extras:{allocationId}};
 }
 async detachFloatingIp(id:string,extras:Record<string,string>,options:{release:boolean;any:boolean}):Promise<CloudFloatingDetached>{
  const xml=await this.call('DescribeAddresses',{'Filter.1.Name':'instance-id','Filter.1.Value.1':ec2Id(id)}),items=this.addressItems(xml).filter(item=>item.associationId);
  if(!items.length)throw new AppError('invalid_input','이 인스턴스에는 Elastic IP가 연결되어 있지 않습니다(인스턴스를 만들 때 자동으로 받은 공인 IP는 뗄 수 없습니다)',422);
  let address:string|null=null,released=false;const clear:string[]=[],releasedIds:string[]=[];
  for(const item of items){
   address=item.publicIp;await this.call('DisassociateAddress',{AssociationId:item.associationId});
   const mine=!!extras.allocationId&&item.allocationId===extras.allocationId;
   if(options.release&&(mine||options.any)){await this.call('ReleaseAddress',{AllocationId:item.allocationId});released=true;releasedIds.push(item.allocationId);if(mine)clear.push('allocationId');}
  }
  return {address,released,clearExtras:clear,releasedIds};
 }
 /* ---------- SSH sources (security group) ---------- */
 private async groupCidrs(groupId:string){
  const xml=await this.call('DescribeSecurityGroups',{'GroupId.1':groupId}),out:string[]=[];
  for(const group of xmlItems(xml,'DescribeSecurityGroupsResponse','securityGroupInfo'))for(const permission of xmlItems(group,'ipPermissions')){
   if(xmlText(permission,'ipProtocol')==='tcp'&&xmlText(permission,'fromPort')==='22'&&xmlText(permission,'toPort')==='22')for(const range of xmlItems(permission,'ipRanges'))out.push(xmlText(range,'cidrIp'));
  }
  return out.filter(Boolean);
 }
 private groupId(extras:Record<string,string>){const group=extras.securityGroupId;if(!group||!/^sg-[0-9a-f]{8,17}$/.test(group))throw new AppError('invalid_input','이 VM에는 AgentOS가 만든 보안 그룹이 없습니다',422);return group;}
 async sshCidrs(extras:Record<string,string>){return this.groupCidrs(this.groupId(extras));}
 private async addRule(group:string,cidr:string,ticket?:import('./cloud-resources.ts').ResourceTicket){
  const xml=await this.call('AuthorizeSecurityGroupIngress',{GroupId:group,'IpPermissions.1.IpProtocol':'tcp','IpPermissions.1.FromPort':'22','IpPermissions.1.ToPort':'22','IpPermissions.1.IpRanges.1.CidrIp':cidr,'IpPermissions.1.IpRanges.1.Description':(ticket?.description??'AgentOS SSH').replace(/[^A-Za-z0-9 .:_/()=;-]/g,'-'),...resourceTags('security-group-rule',ticket)});
  const id=xmlText(xmlItems(xml,'AuthorizeSecurityGroupIngressResponse','securityGroupRuleSet')[0],'securityGroupRuleId');if(id)await ticket?.created(id);
 }
 async updateSshAccess(extras:Record<string,string>,cidrs:string[],mode:'add'|'replace',plan?:(cidr:string)=>Promise<import('./cloud-resources.ts').ResourceTicket>){
  const group=this.groupId(extras),before=await this.groupCidrs(group);
  const permission=(cidr:string)=>({GroupId:group,'IpPermissions.1.IpProtocol':'tcp','IpPermissions.1.FromPort':'22','IpPermissions.1.ToPort':'22','IpPermissions.1.IpRanges.1.CidrIp':cidr});
  for(const cidr of cidrs)if(!before.includes(cidr))await this.addRule(group,cidr,await plan?.(cidr));
  if(mode==='replace')for(const old of before)if(!cidrs.includes(old))await this.call('RevokeSecurityGroupIngress',permission(old));
  return {before,after:mode==='replace'?[...cidrs]:[...new Set([...before,...cidrs])]};
 }
 private async cleanupGroup(groupId:string){
  for(let attempt=0;attempt<10;attempt++){
   try{await this.call('DeleteSecurityGroup',{GroupId:groupId});return;}
   catch(error){if(!(error instanceof AppError&&(error.details as {cloudCode?:string}|undefined)?.cloudCode==='DependencyViolation'))throw error;await new Promise(resolve=>setTimeout(resolve,this.options.pollMs??6000));}
  }
 }
 async images():Promise<RemoteVmImageChoice[]>{
  const out:RemoteVmImageChoice[]=[];
  for(const family of UBUNTU_FAMILIES){
   const xml=await this.call('DescribeImages',{'Owner.1':CANONICAL_OWNER,'Filter.1.Name':'name','Filter.1.Value.1':family.pattern,'Filter.2.Name':'state','Filter.2.Value.1':'available'});
   const newest=xmlItems(xml,'DescribeImagesResponse','imagesSet').map(item=>({id:xmlText(item,'imageId'),name:xmlText(item,'name'),created:xmlText(item,'creationDate')})).filter(item=>/^ami-[0-9a-f]{8,17}$/.test(item.id)).sort((a,b)=>b.created.localeCompare(a.created))[0];
   if(newest)out.push({id:newest.id,name:family.label,description:newest.name+' · Canonical 공식 · '+newest.created.slice(0,10),defaultUser:'ubuntu'});
  }
  return out;
 }
 async sizes(){return AWS_SIZES;}
 async networks():Promise<RemoteVmNetworkChoice[]>{return [];}
 async create(spec:CloudCreateSpec):Promise<CloudCreated>{
  const image=xmlItems(await this.call('DescribeImages',{'ImageId.1':ec2Image(spec.image)}),'DescribeImagesResponse','imagesSet')[0];
  if(!image)throw new AppError('not_found','AMI를 찾지 못했습니다: '+spec.image,404);
  const rootDevice=xmlText(image,'rootDeviceName')||'/dev/sda1';
  // EC2 RunInstances accepts only one tag specification for all image volumes. Do not create extras with the wrong ledger identity.
  if(xmlItems(image,'blockDeviceMapping').some(mapping=>xmlText(mapping,'deviceName')!==rootDevice&&findXml(mapping,'ebs')))throw new AppError('invalid_input','추가 EBS 볼륨이 있는 AMI입니다. 각 볼륨을 개별 추적하도록 단일 루트 디스크 이미지를 선택하세요.',422);
  const key=await spec.planChild?.('key_pair',spec.keyName);
  const imported=await this.call('ImportKeyPair',{KeyName:spec.keyName,PublicKeyMaterial:Buffer.from(spec.publicKey).toString('base64'),...resourceTags('key-pair',key)});
  await key?.created(xmlText(imported,'ImportKeyPairResponse','keyPairId')||spec.keyName);
  const groupName=spec.name+'-ssh-'+randomUUID().slice(0,8),sg=await spec.planChild?.('security_group',groupName);
  const group=xmlText(await this.call('CreateSecurityGroup',{GroupName:groupName,GroupDescription:(sg?.description??'AgentOS SSH').replace(/[^A-Za-z0-9 .:_/()=;-]/g,'-'),...resourceTags('security-group',sg)}),'CreateSecurityGroupResponse','groupId');
  if(!/^sg-[0-9a-f]{8,17}$/.test(group))throw new AppError('remote_vm_bad_response','보안 그룹 ID를 확인하지 못했습니다',502);
  await sg?.created(group);
  try{
   for(const cidr of sshCidrsOf(spec))await this.addRule(group,cidr,await spec.planChild?.('other',spec.name+'-ssh-'+cidr.replace(/[^a-z0-9]/g,'-'),{parent:sg?.id,subkind:'security_group_rule'}));
   const params:Record<string,string>={ImageId:ec2Image(spec.image),InstanceType:spec.size,MinCount:'1',MaxCount:'1',KeyName:spec.keyName,ClientToken:randomUUID(),
    'NetworkInterface.1.DeviceIndex':'0','NetworkInterface.1.AssociatePublicIpAddress':'true','NetworkInterface.1.SecurityGroupId.1':group,
    'BlockDeviceMapping.1.DeviceName':rootDevice,'BlockDeviceMapping.1.Ebs.VolumeSize':String(spec.diskGb??this.defaultDiskGb),'BlockDeviceMapping.1.Ebs.VolumeType':'gp3','BlockDeviceMapping.1.Ebs.DeleteOnTermination':'true',
    'TagSpecification.1.ResourceType':'instance','TagSpecification.1.Tag.1.Key':'Name','TagSpecification.1.Tag.1.Value':spec.name,'TagSpecification.1.Tag.2.Key':'agentos','TagSpecification.1.Tag.2.Value':'managed',
    'MetadataOptions.HttpTokens':'required'};
   Object.entries(spec.tags??{}).slice(0,10).forEach(([key,value],index)=>{params['TagSpecification.1.Tag.'+(index+3)+'.Key']=key.slice(0,128);params['TagSpecification.1.Tag.'+(index+3)+'.Value']=cloudBytes(tagValue(value,256),256);});
   if(spec.network)params['NetworkInterface.1.SubnetId']=spec.network;
   if(spec.userData)params.UserData=Buffer.from(spec.userData,'utf8').toString('base64');
   const address=await spec.planChild?.('floating_ip',spec.name+'-public'),disk=await spec.planChild?.('volume',spec.name+'-root'),port=await spec.planChild?.('port',spec.name+'-nic');
   if(address){const prefix='TagSpecification.1.Tag.'+(3+Math.min(10,Object.keys(spec.tags??{}).length));params[prefix+'.Key']='public-ip';params[prefix+'.Value']=address.description;}
   Object.assign(params,resourceTags('volume',disk,2),resourceTags('network-interface',port,3));
   const item=xmlItems(await this.call('RunInstances',params),'RunInstancesResponse','instancesSet')[0];
   if(!item)throw new AppError('remote_vm_bad_response','RunInstances 응답에 인스턴스가 없습니다',502);
   const volumeId=xmlText(xmlItems(item,'blockDeviceMapping')[0],'ebs','volumeId'),interfaceId=xmlText(xmlItems(item,'networkInterfaceSet')[0],'networkInterfaceId');
   if(volumeId)await disk?.created(volumeId);if(interfaceId)await port?.created(interfaceId);
   const vm=this.instance(item);if(vm.publicIp)await address?.created(vm.id+'/'+vm.publicIp);
   return {vm,network:xmlText(item,'subnetId')||spec.network,extras:{securityGroupId:group,keyName:spec.keyName}};
  }catch(error){await this.call('DeleteSecurityGroup',{GroupId:group}).catch(()=>undefined);throw error;}
 }
 async discoverChildren(){
  const found:import('./remote-vm-common.ts').DiscoveredChild[]=[];
  for(const [kind,[action,,set,id]] of Object.entries(childApis)){
   const cursor=this.pages.get(kind);this.pages.delete(kind);
   try{const xml=await this.call(action,{'Filter.1.Name':'tag:creator','Filter.1.Value.1':'AgentOS (Tarsus)',...cursor?{NextToken:cursor}:{},...['image','snapshot'].includes(kind)?{'Owner.1':'self'}:{},...!['floating_ip','key_pair'].includes(kind)?{MaxResults:'100'}:{}});
    const next=xmlText(xml,action+'Response','nextToken');if(next)this.pages.set(kind,next);
    for(const item of xmlItems(xml,action+'Response',set)){
     const tags=Object.fromEntries(xmlItems(item,'tagSet').map(t=>[xmlText(t,'key'),xmlText(t,'value')]));
     const providerId=xmlText(item,id);if(!providerId||tags.creator!=='AgentOS (Tarsus)'||!tags.ledger)continue;
     found.push({...discoveryDates(tags),...kind==='other'?{subkind:'security_group_rule'}:{},kind:kind as import('./cloud-resources.ts').Kind,id:providerId,name:tags.Name||providerId,ledger:tags.ledger,test:tags.environment==='test'});
    }
   }catch{/* A missing permission for one service does not hide the others. */}
  }
  const cursor=this.pages.get('tagging');this.pages.delete('tagging');
  try{const r=await this.readService('tagging','ResourceGroupsTaggingAPI_20170126.GetResources',{
   TagFilters:[{Key:'creator',Values:['AgentOS (Tarsus)']}],ResourcesPerPage:100,...cursor?{PaginationToken:cursor}:{},
  });if(r.status===200){const data=JSON.parse(r.text) as {PaginationToken?:string;ResourceTagMappingList?:{ResourceARN:string;Tags?:{Key:string;Value:string}[]}[]};
   if(data.PaginationToken)this.pages.set('tagging',data.PaginationToken);
   for(const item of data.ResourceTagMappingList??[]){const m=/^arn:[^:]+:([^:]+):([^:]*):[^:]*:(.+)$/.exec(item.ResourceARN);if(!m||m[2]&&m[2]!==this.credentials.region)continue;
    const spec=taggedServices.find(([service,prefix])=>service===m[1]&&m[3]!.startsWith(prefix));if(!spec)continue;
    const tags=Object.fromEntries((item.Tags??[]).map(t=>[t.Key,t.Value]));if(tags.creator!=='AgentOS (Tarsus)'||!tags.ledger)continue;
    const kind=spec[2],part=m[3]!.slice(spec[1].length),id=kind==='load_balancer'?item.ResourceARN:kind==='user'?part.split('/').at(-1):part;
    if(id)found.push({...discoveryDates(tags),kind,id,name:tags.Name||id,ledger:tags.ledger,test:tags.environment==='test'});
   }
  }}catch{/* Permission for tag indexing is independent of exact reads. */}
  return found;
 }
 private async readService(service:'cloudcontrolapi'|'tagging',target:'CloudApiService.GetResource'|'ResourceGroupsTaggingAPI_20170126.GetResources',params:Record<string,unknown>){
  const region=this.credentials.region,base=this.options.endpoint?this.base:new URL(`https://${service}.${region}.amazonaws.com/`),body=JSON.stringify(params);
  const headers:Record<string,string>={'content-type':service==='tagging'?'application/x-amz-json-1.1':'application/x-amz-json-1.0','x-amz-target':target,host:base.host,'x-amz-date':amzDate(this.options.now?.()??new Date())};
  if(this.credentials.sessionToken)headers['x-amz-security-token']=this.credentials.sessionToken;
  const {authorization}=signV4({...this.credentials,method:'POST',url:base,headers,body,service});const {host:_host,...sent}=headers;
  return cloudRequest(base.toString(),{method:'POST',headers:{...sent,authorization},body},{fetch:this.options.fetch});
 }
 private async inspectManaged(kind:keyof typeof cloudControlTypes,id:string){
  const type=cloudControlTypes[kind],r=await this.readService('cloudcontrolapi','CloudApiService.GetResource',{TypeName:type,Identifier:id});
  // Properties can contain sensitive configuration. Only the primary identifier is observed or stored.
  const data=JSON.parse(r.text) as {__type?:string;TypeName?:string;ResourceDescription?:{Identifier?:string}};
  if(r.status>=400){const error=r.headers.get('x-amzn-errortype')??data.__type??'';return [400,404].includes(r.status)&&error.split('#').pop()?.split(':')[0]==='ResourceNotFoundException'?null:undefined;}
  return data.TypeName===type&&data.ResourceDescription?.Identifier===id?{id}:undefined;
 }
 async inspectChild(q:import('./remote-vm-common.ts').ChildLookup){
  if(Object.hasOwn(cloudControlTypes,q.kind))return q.providerId?this.inspectManaged(q.kind as keyof typeof cloudControlTypes,q.providerId):undefined;

  if(q.kind==='floating_ip'&&(q.providerId?.includes('/')||!q.providerId&&q.name.endsWith('-public'))){
   const [parent,ip]=q.providerId?.split('/')??[],id=parent??q.parentProviderId;if(!id)return undefined;
   try{const vm=await this.get(id);return vm.publicIp&&(!ip||vm.publicIp===ip)?{id:id+'/'+vm.publicIp}:q.providerId?null:undefined;}
   catch(e){if(q.providerId&&e instanceof AppError&&(e.code==='not_found'||(e.details as {cloudCode?:string}|undefined)?.cloudCode==='InvalidInstanceID.NotFound'))return null;throw e;}
  }
  if(q.kind==='other'&&q.subkind!=='security_group_rule')return undefined;
  const spec=childApis[q.kind];if(!spec)return undefined;const [action,param,set,id]=spec;
  const byName=q.kind==='key_pair'&&q.providerId===q.name;
  const params:Record<string,string>=q.providerId?{[(byName?'KeyName':param)+'.1']:q.providerId}:{'Filter.1.Name':'tag:ledger','Filter.1.Value.1':q.ledgerId};
  try{
   const xml=await this.call(action,params),root=findXml(xml,action+'Response');if(!root||!findXml(root,set))return undefined;
   const items=xmlItems(root,set);if(items.length!==1)return !items.length&&!xmlText(root,'nextToken')?null:undefined;
   const item=items[0],found=xmlText(item,id)||(byName?xmlText(item,'keyName'):'');if(!found)return undefined;
   if(q.providerId&&(byName?xmlText(item,'keyName'):found)!==q.providerId)return undefined;
   if(!q.providerId&&!xmlItems(item,'tagSet').some(t=>xmlText(t,'key')==='ledger'&&xmlText(t,'value')===q.ledgerId))return undefined;
   return {id:q.providerId??found,...q.kind==='volume'?{unattached:xmlText(item,'status')==='available'}:q.kind==='floating_ip'?{unattached:!xmlText(item,'associationId')}: {}};
  }catch(e){const code=e instanceof AppError?(e.details as {cloudCode?:string}|undefined)?.cloudCode:'';if(q.providerId&&/^Invalid(?:Volume|NetworkInterfaceID|AllocationID|Group|KeyPair|VpcID|SubnetID|RouteTableID|Snapshot|AMIID|SecurityGroupRuleId)(?:ID)?\.NotFound$/.test(code??''))return null;throw e;}
 }
 async consoleOutput(id:string){
  const xml=await this.call('GetConsoleOutput',{InstanceId:ec2Id(id),Latest:'true'}),encoded=xmlText(xml,'GetConsoleOutputResponse','output');
  return encoded?Buffer.from(encoded.replace(/\s+/g,''),'base64').toString('utf8'):'';
 }
}
const ec2Id=(id:string)=>{if(!/^i-[0-9a-f]{8,17}$/.test(id))throw new AppError('invalid_input','EC2 인스턴스 ID 형식이 아닙니다',422);return id;};
const ec2Image=(id:string)=>{if(!/^ami-[0-9a-f]{8,17}$/.test(id))throw new AppError('invalid_input','AMI ID(ami-…) 형식이 아닙니다',422);return id;};
