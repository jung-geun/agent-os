import type {ChildLookup,ChildObservation,CloudResponse,DiscoveredChild} from './remote-vm-common.ts';

/** Only metadata GETs on fixed Google APIs. In particular, never read bucket objects, DB contents or service-account keys. */
export const googleServices=new Set(['bucket','database','cluster','project','domain','user']);
type Read=(url:string)=>Promise<CloudResponse>;
async function get(read:Read,url:string){
 const response=await read(url),body=JSON.parse(response.text) as Record<string,unknown>;
 if(response.status===404){const e=body.error as {code?:number;status?:string;errors?:{reason?:string}[]}|undefined;
  if(e?.code===404&&(e.status==='NOT_FOUND'||e.errors?.some(v=>v.reason==='notFound'||v.reason==='instanceDoesNotExist')))return null;
 }
 return response.status>=200&&response.status<300?body:undefined;
}
export async function inspectGoogle(q:ChildLookup,project:string,zone:string,read:Read):Promise<ChildObservation>{
 const id=q.providerId;if(!id)return undefined;
 const prefix=encodeURIComponent(project),projectUrl=`https://cloudresourcemanager.googleapis.com/v1/projects/${prefix}?fields=projectId,projectNumber`;
 const segment=/^[a-z][a-z0-9-]{0,62}$/;let url:string,name=id;
 switch(q.kind){
 case 'project':if(id!==project)return undefined;url=projectUrl;break;
 case 'database':if(!segment.test(id))return undefined;url=`https://sqladmin.googleapis.com/sql/v1beta4/projects/${prefix}/instances/${id}?fields=name,project,state,settings/activationPolicy`;break;
 case 'domain':if(!segment.test(id))return undefined;url=`https://dns.googleapis.com/dns/v1/projects/${prefix}/managedZones/${id}?fields=name`;break;
 case 'cluster':{const parts=id.split(':');name=parts.at(-1)!;const location=parts.length===1?zone:parts[0];if(parts.length>2||!segment.test(name)||(location!==zone&&location!==zone.slice(0,-2)))return undefined;
  url=`https://container.googleapis.com/v1/projects/${prefix}/locations/${location}/clusters/${name}?fields=name,location,status`;break;}
 case 'user':if(!/^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(id))return undefined;url=`https://iam.googleapis.com/v1/projects/${prefix}/serviceAccounts/${encodeURIComponent(id)}?fields=email,projectId`;break;
 case 'bucket':{if(!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(id))return undefined;
  // Global bucket names can move to another project; never bind based on name alone.
  const p=await get(read,projectUrl);if(!p||p.projectId!==project||typeof p.projectNumber!=='string')return undefined;
  const b=await get(read,`https://storage.googleapis.com/storage/v1/b/${id}?fields=name,projectNumber`);
  return b&&b.name===id&&b.projectNumber===p.projectNumber?{id}:b===null?null:undefined;}
 default:return undefined;
 }
 const r=await get(read,url);if(!r)return r;
 if(q.kind==='project')return r.projectId===id?{id}:undefined;
 if(q.kind==='user')return r.email===id&&r.projectId===project?{id}:undefined;
 if(r.name!==name||q.kind==='database'&&r.project!==project)return undefined;
 return {id,...q.kind==='database'&&(r.settings as {activationPolicy?:string}|undefined)?.activationPolicy==='NEVER'?{stopped:true}:{}};
}

/** One project-scoped Cloud Asset Search page. Results are positive discovery evidence, never proof of absence. */
export async function searchGoogle(project:string,zone:string,cursor:string|undefined,read:Read){
 const types={'storage.googleapis.com/Bucket':'bucket','sqladmin.googleapis.com/Instance':'database','container.googleapis.com/Cluster':'cluster','dns.googleapis.com/ManagedZone':'domain','cloudresourcemanager.googleapis.com/Project':'project'} as const;
 const query=new URLSearchParams({query:'labels.creator:agentos-tarsus',pageSize:'100',readMask:'name,assetType,labels,location'});
 for(const t of Object.keys(types))query.append('assetTypes',t);if(cursor)query.set('pageToken',cursor);
 const r=await read(`https://cloudasset.googleapis.com/v1/projects/${encodeURIComponent(project)}:searchAllResources?${query}`);
 const items:DiscoveredChild[]=[];if(r.status!==200)return {items,next:undefined};
 const data=JSON.parse(r.text) as {nextPageToken?:string;results?:{name:string;assetType:keyof typeof types;location?:string;labels?:Record<string,string>}[]};
 for(const asset of data.results??[]){const labels=asset.labels,kind=types[asset.assetType];if(!kind||labels?.creator!=='agentos-tarsus'||!labels.ledger)continue;
  const name=asset.name?.split('/').at(-1);if(!name||name.length>222)continue;
  if(kind==='cluster'&&asset.location!==zone&&asset.location!==zone.slice(0,-2))continue;
  const id=kind==='cluster'?asset.location+':'+name:kind==='project'?project:name;
  items.push({kind,id,name:kind==='project'?project:name,ledger:labels.ledger,test:labels.environment==='test'});
 }return {items,next:data.nextPageToken};
}
