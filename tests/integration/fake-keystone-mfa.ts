import {randomBytes,randomUUID} from 'node:crypto';
import {sendJson,startFake} from './fake-cloud-common.ts';

/**
 * Fake Keystone with MFA rules ([[password,totp]]): password alone gets 401 + Openstack-Auth-Receipt, a code works once, application credentials
 * are restricted (their tokens cannot manage credentials), and deleting one ends its tokens. Nova answers an empty list.
 */
export interface FakeCredential {id:string;name:string;secret:string;expires_at:string;unrestricted:boolean;project_id:string}
export async function startFakeKeystone(user:{name:string;domain:string;domainId:string;password:string;project:string;projectDomain:string;projectDomainId:string}){
 const userId=randomUUID().replaceAll('-',''),projectId=randomUUID().replaceAll('-',''),credentials=new Map<string,FakeCredential>(),codes=new Set<string>(),tokens=new Map<string,string|null>(),bodies:any[]=[],calls:string[]=[];
 const knobs={rules:[['password','totp']] as string[][],/** 403 of the policy or the per-user limit. */refuse:'',/** The credential is made but the answer is broken. */breakAnswer:false,/** Fields that replace those of the answer. */answer:{} as Record<string,unknown>,refuseDelete:false,refuseApp:false};
 let base='';
 const unauthorized=(response:Parameters<typeof sendJson>[0],message='The request you have made requires a valid login.')=>sendJson(response,401,{error:{code:401,title:'Unauthorized',message}});
 const server=await startFake((request,body,response)=>{
  const url=new URL(request.url!,'http://fake'),path=url.pathname,method=request.method!;
  if(path==='/v3/auth/tokens'&&method==='POST'){
   const value=JSON.parse(body);bodies.push(value);
   const identity=value.auth.identity,scope=value.auth.scope?.project,methods:string[]=identity.methods;let app:FakeCredential|undefined;
   if(methods.includes('application_credential')){
    app=credentials.get(identity.application_credential.id);
    if(knobs.refuseApp||!app||app.secret!==identity.application_credential.secret||Date.parse(app.expires_at+'Z')<=Date.now())return unauthorized(response);
   }else{
    const domain=(item:{id?:string;name?:string}|undefined,id:string,name:string)=>item?.id?item.id===id:item?.name===name;
    const me=(item:any)=>item.id?item.id===userId:item.name===user.name&&domain(item.domain,user.domainId,user.domain);
    if(!me(identity.password.user)||identity.password.user.password!==user.password)return unauthorized(response);
    if(methods.includes('totp')&&!(me(identity.totp.user)&&codes.delete(identity.totp.user.passcode)))return unauthorized(response,'Invalid code '+identity.totp.user.passcode+' for '+identity.password.user.password);
    if(knobs.rules.length&&!knobs.rules.some(rule=>rule.every(item=>methods.includes(item))))return sendJson(response,401,{receipt:{methods,user:{id:userId,name:user.name},expires_at:new Date(Date.now()+300_000).toISOString()},required_auth_methods:knobs.rules},{'openstack-auth-receipt':'receipt-'+randomUUID()});
    if(!(scope?.id?scope.id===projectId:scope?.name===user.project&&domain(scope.domain,user.projectDomainId,user.projectDomain)))return unauthorized(response);
   }
   const token='gAAAA'+randomBytes(16).toString('hex');tokens.set(token,app?.id??null);
   return sendJson(response,201,{token:{methods,user:{id:userId,name:user.name,domain:{id:user.domainId,name:user.domain}},project:{id:projectId,name:user.project},expires_at:new Date(Date.now()+3600_000).toISOString(),catalog:[{type:'compute',endpoints:[{interface:'public',region:'RegionOne',region_id:'RegionOne',url:base+'/compute/v2.1'}]}]}},{'x-subject-token':token});
  }
  const token=String(request.headers['x-auth-token']??'');if(!tokens.has(token))return unauthorized(response);
  calls.push(method+' '+path.replace(userId,'USER'));
  if(path.startsWith('/compute/'))return sendJson(response,200,path.endsWith('/flavors/detail')?{flavors:[]}:{servers:[]});
  const root='/v3/users/'+userId+'/application_credentials';
  if(path.startsWith(root)){
   const id=path.slice(root.length+1),hidden=({secret:_secret,...item}:FakeCredential)=>item;
   if(method==='GET'){const name=url.searchParams.get('name');return sendJson(response,200,{application_credentials:[...credentials.values()].filter(item=>!name||item.name===name).map(hidden)});}
   if(tokens.get(token))return sendJson(response,403,{error:{code:403,message:'restricted application credential'}});
   if(method==='POST'){
    if(knobs.refuse)return sendJson(response,403,{error:{code:403,title:'Forbidden',message:knobs.refuse}});
    const asked=JSON.parse(body).application_credential;
    // Keystone answers UTC without a zone.
    const made:FakeCredential={id:randomUUID().replaceAll('-',''),name:asked.name,secret:randomBytes(32).toString('base64url'),expires_at:new Date(asked.expires_at).toISOString().replace('Z',''),unrestricted:asked.unrestricted===true,project_id:projectId};
    credentials.set(made.id,made);
    if(knobs.breakAnswer){response.writeHead(201);response.end('<html>proxy</html>');return;}
    return sendJson(response,201,{application_credential:{...made,...knobs.answer}});
   }
   if(method==='DELETE'){
    if(knobs.refuseDelete)return sendJson(response,403,{error:{code:403,message:'policy'}});
    if(!credentials.delete(id))return sendJson(response,404,{error:{code:404,message:'not found'}});
    for(const [key,owner] of tokens)if(owner===id)tokens.delete(key);
    response.writeHead(204);response.end();return;
   }
  }
  return sendJson(response,404,{error:{code:404,message:'unknown path'}});
 });
 base=server.url;
 return {...server,authUrl:base+'/v3',userId,projectId,credentials,bodies,calls,knobs,
  /** The code the owner's authenticator app shows now. */
  code(){const value=String(100000+Math.floor(Math.random()*900000));codes.add(value);return value;}};
}
