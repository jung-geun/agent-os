import {createPublicKey,randomBytes,verify,type KeyObject} from 'node:crypto';
import {GCP_SCOPE,GCP_TOKEN_URL} from '../../apps/control/src/remote-vm-gcp.ts';
import {sendJson,startFake,type FakeServer} from './fake-cloud-common.ts';

/**
 * Fake Google OAuth token endpoint + Compute Engine v1. The token endpoint verifies the RS256 JWT assertion against the service
 * account's public key and checks iss/aud/scope/exp like Google; compute calls need that bearer token. Operations finish at once.
 */
export interface FakeGcpInstance {description?:string|undefined;accessName?:string;name:string;zone:string;status:string;machineType:string;natIP:string|null;networkIP:string;licenses:string[];labels:Record<string,string>;tags:string[];metadata:{fingerprint:string;items:{key:string;value:string}[]};console:string}
export interface FakeGcp extends FakeServer {
 tokenUrl:string;computeUrl:string;
 instances:Map<string,FakeGcpInstance>;firewalls:Map<string,{sourceRanges:string[];allowed:unknown;targetTags:string[]}>;
 assertions:{iss:string;aud:string;scope:string}[];calls:string[];
}
export async function startFakeGcp(options:{project:string;clientEmail:string;publicKey:KeyObject|string}):Promise<FakeGcp>{
 const instances=new Map<string,FakeGcpInstance>(),firewalls:FakeGcp['firewalls']=new Map(),assertions:FakeGcp['assertions']=[],calls:string[]=[],tokens=new Set<string>();
 const key=typeof options.publicKey==='string'?createPublicKey(options.publicKey):options.publicKey;
 instances.set('asia-northeast3-b/old-db',{name:'old-db',zone:'asia-northeast3-b',status:'TERMINATED',machineType:'e2-medium',natIP:null,networkIP:'10.178.0.5',licenses:['https://www.googleapis.com/compute/v1/projects/debian-cloud/global/licenses/debian-12-bookworm'],labels:{},tags:[],metadata:{fingerprint:'fp0',items:[]},console:''});
 const op=(zone?:string)=>({kind:'compute#operation',name:'operation-'+randomBytes(6).toString('hex'),status:'DONE',...zone?{zone:'https://www.googleapis.com/compute/v1/projects/'+options.project+'/zones/'+zone}:{}});
 const view=(item:FakeGcpInstance)=>({kind:'compute#instance',name:item.name,zone:'https://www.googleapis.com/compute/v1/projects/'+options.project+'/zones/'+item.zone,status:item.status,machineType:'https://www.googleapis.com/compute/v1/projects/'+options.project+'/zones/'+item.zone+'/machineTypes/'+item.machineType,
  networkInterfaces:[{name:'nic0',networkIP:item.networkIP,accessConfigs:item.natIP?[{type:'ONE_TO_ONE_NAT',name:item.accessName??'External NAT',natIP:item.natIP}]:[]}],disks:[{boot:true,licenses:item.licenses}],labels:item.labels,tags:{items:item.tags},metadata:{kind:'compute#metadata',...item.metadata},creationTimestamp:'2026-12-01T00:00:00.000-08:00'});
 const server=await startFake((request,body,response)=>{
  const url=new URL(request.url!,'http://fake'),path=url.pathname;
  if(path==='/token'){
   const form=new URLSearchParams(body);
   if(form.get('grant_type')!=='urn:ietf:params:oauth:grant-type:jwt-bearer')return sendJson(response,400,{error:'unsupported_grant_type'});
   const [header,claims,signature]=(form.get('assertion')??'').split('.');
   if(!header||!claims||!signature||!verify('RSA-SHA256',Buffer.from(header+'.'+claims),key,Buffer.from(signature,'base64url')))return sendJson(response,400,{error:'invalid_grant',error_description:'Invalid JWT Signature.'});
   const parsed=JSON.parse(Buffer.from(claims,'base64url').toString()) as {iss:string;aud:string;scope:string;iat:number;exp:number};
   assertions.push({iss:parsed.iss,aud:parsed.aud,scope:parsed.scope});
   if(JSON.parse(Buffer.from(header,'base64url').toString()).alg!=='RS256'||parsed.iss!==options.clientEmail||parsed.aud!==GCP_TOKEN_URL||parsed.scope!==GCP_SCOPE||parsed.exp-parsed.iat>3600)return sendJson(response,400,{error:'invalid_grant',error_description:'Invalid JWT claims.'});
   const token='ya29.'+randomBytes(16).toString('hex');tokens.add(token);
   return sendJson(response,200,{access_token:token,expires_in:3599,token_type:'Bearer'});
  }
  if(!path.startsWith('/compute/v1/'))return sendJson(response,404,{error:{code:404,message:'not found'}});
  const bearer=String(request.headers.authorization??'').replace(/^Bearer /,'');
  if(!tokens.has(bearer))return sendJson(response,401,{error:{code:401,message:'Request had invalid authentication credentials.',errors:[{reason:'authError'}]}});
  calls.push(request.method+' '+path+url.search);
  const rest=path.slice('/compute/v1/'.length).split('/');
  if(rest[0]==='projects'&&rest[1]&&rest[1]!==options.project&&rest[2]==='global'&&rest[3]==='images'&&rest[4]==='family'){
   const family=rest[5]!;if(family==='ubuntu-2204-lts'&&rest[1]==='ubuntu-os-cloud'||family.startsWith('ubuntu-2404')||family==='debian-12')return sendJson(response,200,{name:family.replace(/-amd64|-arm64/,'')+'-v20261201'+(family.endsWith('arm64')?'-arm64':''),description:'Canonical, '+family});
   return sendJson(response,404,{error:{code:404,message:'family not found',errors:[{reason:'notFound'}]}});
  }
  if(rest[1]!==options.project)return sendJson(response,403,{error:{code:403,message:'project',errors:[{reason:'forbidden'}]}});
  const tail=rest.slice(2);
  if(tail[0]==='aggregated'&&tail[1]==='instances'){
   const items:Record<string,{instances?:unknown[]}>={};for(const item of instances.values())(items['zones/'+item.zone]??={instances:[]}).instances!.push(view(item));
   items['zones/us-central1-a']={warning:{code:'NO_RESULTS_ON_PAGE'}} as never;
   return sendJson(response,200,{kind:'compute#instanceAggregatedList',items});
  }
  if(tail[0]==='global'&&tail[1]==='networks')return sendJson(response,200,{items:[{name:'default'},{name:'lab-net'}]});
  if(tail[0]==='global'&&tail[1]==='firewalls'){
   if(request.method==='POST'){const value=JSON.parse(body) as {name:string;sourceRanges:string[];allowed:unknown;targetTags:string[]};firewalls.set(value.name,{sourceRanges:value.sourceRanges,allowed:value.allowed,targetTags:value.targetTags});return sendJson(response,200,op());}
   if(request.method==='DELETE'){firewalls.delete(tail[2]!);return sendJson(response,200,op());}
   if(request.method==='GET'&&tail[2]){const item=firewalls.get(tail[2]);if(!item)return sendJson(response,404,{error:{code:404,message:'firewall not found',errors:[{reason:'notFound'}]}});return sendJson(response,200,{name:tail[2],...item});}
   if(request.method==='PATCH'&&tail[2]){const item=firewalls.get(tail[2]);if(!item)return sendJson(response,404,{error:{code:404,message:'firewall not found',errors:[{reason:'notFound'}]}});Object.assign(item,JSON.parse(body) as object);return sendJson(response,200,op());}
  }
  if(tail[0]==='global'&&tail[1]==='operations')return sendJson(response,200,{name:tail[2],status:'DONE'});
  if(tail[0]==='zones'&&tail[2]==='operations')return sendJson(response,200,{name:tail[3],status:'DONE'});
  if(tail[0]==='zones'&&tail[2]==='instances'){
   const zone=tail[1]!,name=tail[3],action=tail[4];
   if(!name&&request.method==='GET')return sendJson(response,200,{items:[...instances.values()].filter(item=>item.zone===zone).map(view)});
   if(!name&&request.method==='POST'){
    const value=JSON.parse(body) as {networkInterfaces:{accessConfigs:{name:string}[]}[];name:string;description?:string;machineType:string;labels:Record<string,string>;tags:{items:string[]};metadata:{items:{key:string;value:string}[]};disks:{initializeParams:{sourceImage:string;diskSizeGb:string}}[]};
    if(instances.has(zone+'/'+value.name))return sendJson(response,409,{error:{code:409,message:"The resource 'projects/x/zones/"+zone+"/instances/"+value.name+"' already exists",errors:[{reason:'alreadyExists'}]}});
    const n=instances.size+30;
    instances.set(zone+'/'+value.name,{name:value.name,description:value.description,accessName:value.networkInterfaces[0]!.accessConfigs[0]!.name,zone,status:'PROVISIONING',machineType:value.machineType.split('/').pop()!,natIP:'34.64.0.'+n,networkIP:'10.178.0.'+n,licenses:['https://www.googleapis.com/compute/v1/projects/ubuntu-os-cloud/global/licenses/ubuntu-2404-lts'],labels:value.labels,tags:value.tags.items,metadata:{fingerprint:'fp1',items:value.metadata.items},console:''});
    return sendJson(response,200,op(zone));
   }
   const item=instances.get(zone+'/'+name);
   if(!item)return sendJson(response,404,{error:{code:404,message:"The resource 'projects/"+options.project+"/zones/"+zone+"/instances/"+name+"' was not found",errors:[{reason:'notFound'}]}});
   if(!action&&request.method==='GET')return sendJson(response,200,view(item));
   if(!action&&request.method==='DELETE'){instances.delete(zone+'/'+name);return sendJson(response,200,op(zone));}
   if(action==='addAccessConfig'&&request.method==='POST'){if(item.natIP)return sendJson(response,400,{error:{code:400,message:'Instance already has an external IP',errors:[{reason:'badRequest'}]}});item.accessName=JSON.parse(body).name;item.natIP='34.64.1.'+(instances.size+60);return sendJson(response,200,op(zone));}
   if(action==='deleteAccessConfig'&&request.method==='POST'){if(!item.natIP||url.searchParams.get('accessConfig')!==(item.accessName??'External NAT')||url.searchParams.get('networkInterface')!=='nic0')return sendJson(response,400,{error:{code:400,message:'No such access config',errors:[{reason:'badRequest'}]}});item.natIP=null;return sendJson(response,200,op(zone));}
   if(action==='start'||action==='reset'){item.status='RUNNING';return sendJson(response,200,op(zone));}
   if(action==='stop'){item.status='TERMINATED';return sendJson(response,200,op(zone));}
   if(action==='serialPort')return sendJson(response,200,{kind:'compute#serialPortOutput',contents:item.console,start:'0',next:String(item.console.length)});
   if(action==='setMetadata'){const value=JSON.parse(body) as {fingerprint:string;items:{key:string;value:string}[]};if(value.fingerprint!==item.metadata.fingerprint)return sendJson(response,412,{error:{code:412,message:'fingerprint',errors:[{reason:'conditionNotMet'}]}});item.metadata={fingerprint:'fp-'+randomBytes(3).toString('hex'),items:value.items};return sendJson(response,200,op(zone));}
  }
  return sendJson(response,404,{error:{code:404,message:'unknown '+path,errors:[{reason:'notFound'}]}});
 });
 return {...server,tokenUrl:server.url+'/token',computeUrl:server.url+'/compute/v1',instances,firewalls,assertions,calls};
}
