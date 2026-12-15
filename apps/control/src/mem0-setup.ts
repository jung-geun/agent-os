import { randomBytes } from 'node:crypto';
import { mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError } from '@agent-os/contracts';
import { sha256 } from '@agent-os/contracts/security';
import type { AppConfig, PrivateStore } from './config.ts';

const Token=z.object({access_token:z.string().min(1)});
const Key=z.object({id:z.string(),key:z.string().min(16)});
const Keys=z.array(z.object({id:z.string(),label:z.string()}));
const OpenAPI=z.object({openapi:z.string(),paths:z.record(z.string(),z.record(z.string(),z.unknown())),components:z.object({schemas:z.record(z.string(),z.unknown())})});
export const Mem0Configuration=z.object({vector_store:z.object({provider:z.literal('pgvector'),config:z.object({dbname:z.literal('mem0'),user:z.literal('mem0')}).passthrough()}).passthrough(),llm:z.object({provider:z.literal('openai'),config:z.object({model:z.literal('gpt-5-mini')}).passthrough()}).passthrough(),embedder:z.object({provider:z.literal('openai'),config:z.object({model:z.literal('text-embedding-3-small')}).passthrough()}).passthrough(),history_db_path:z.literal('/app/history/history.db')}).passthrough();
export const mem0ProviderSecret='openai-api-key';
export async function prepareMem0Secrets(store:PrivateStore):Promise<{configured:boolean}>{
 await store.create('mem0-jwt-secret',randomBytes(48).toString('base64url'));
 await store.create('mem0-bootstrap-secret',randomBytes(32).toString('base64url'));
 return {configured:Boolean((await store.get(mem0ProviderSecret))?.trim())};
}
function endpoint(config:AppConfig,path:string):string {
 const base=new URL(config.mem0Url);
 if(base.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(base.hostname)||base.username||base.password||base.pathname!=='/')throw new AppError('invalid_input','Mem0 endpoint must be a private loopback HTTP origin');
 return new URL(path,base).href;
}
async function upstream(config:AppConfig,path:string,method='GET',body?:unknown,bearer?:string,key?:string):Promise<unknown>{
 let response:Response;
 try{response=await fetch(endpoint(config,path),{method,redirect:'error',signal:AbortSignal.timeout(30000),headers:{...(body===undefined?{}:{'content-type':'application/json'}),...(bearer?{authorization:'Bearer '+bearer}:{}),...(key?{'x-api-key':key}:{})},body:body===undefined?undefined:JSON.stringify(body)});}catch{throw new AppError('memory_unavailable','Mem0 bootstrap request did not complete; inspect upstream state before retrying',503,false);}
 if(!response.ok)throw new AppError('memory_unavailable','Mem0 bootstrap rejected the request',503,false,{upstream_status:response.status,path});
 return response.json();
}
export async function recordMem0Contract(config:AppConfig):Promise<{path:string;sha256:string}>{
 const raw=await upstream(config,'/openapi.json');const contract=OpenAPI.parse(raw);
 for(const [path,method] of [['/auth/setup-status','get'],['/auth/register','post'],['/auth/login','post'],['/api-keys','post'],['/memories','get'],['/memories','post'],['/search','post'],['/memories/{memory_id}','get'],['/memories/{memory_id}','put'],['/memories/{memory_id}','delete']])if(!contract.paths[path!]?.[method!])throw new AppError('memory_unavailable','Pinned upstream OpenAPI route missing',503,false,{path,method});
 for(const name of ['MemoryCreate','MemoryUpdate','SearchRequest','CreateKeyRequest'])if(!contract.components.schemas[name])throw new AppError('memory_unavailable','Pinned upstream OpenAPI schema missing: '+name,503);
 const schema=z.object({properties:z.record(z.string(),z.unknown()),required:z.array(z.string()).optional()});
 for(const [name,properties] of Object.entries({MemoryCreate:['messages','user_id','metadata','infer'],MemoryUpdate:['text','metadata'],SearchRequest:['query','filters','top_k'],CreateKeyRequest:['label']})){
  const shape=schema.parse(contract.components.schemas[name]);for(const property of properties)if(!(property in shape.properties))throw new AppError('memory_unavailable','Pinned upstream OpenAPI property missing',503,false,{schema:name,property});
 }
 const dir=join(config.home,'runtime','mem0');await mkdir(dir,{recursive:true,mode:0o700});const path=join(dir,'openapi.json'),content=JSON.stringify(raw,null,2)+'\n';await writeFile(path,content,{mode:0o600});return {path,sha256:sha256(content)};
}
export async function setupMem0(config:AppConfig,store:PrivateStore):Promise<{configured:true;contract:{path:string;sha256:string}}>{
 if(!(await prepareMem0Secrets(store)).configured)throw new AppError('provider_not_configured','Shared memory requires an owner-configured OpenAI key',503);
 const lockPath=join(config.privateDir,'mem0-setup.lock');let lock;
 try{lock=await open(lockPath,'wx',0o600);}catch{throw new AppError('memory_unavailable','Another Mem0 bootstrap may be active; inspect the private bootstrap lock',409);}
 try{
  const contract=await recordMem0Contract(config);
  const existing=await store.get('mem0-api-key');
  if(existing){Mem0Configuration.parse(await upstream(config,'/configure','GET',undefined,undefined,existing));return {configured:true,contract};}
  const password=await store.get('mem0-bootstrap-secret');if(!password)throw new AppError('setup_required','Mem0 bootstrap credential is absent',503);
  const status=z.object({needsSetup:z.boolean()}).parse(await upstream(config,'/auth/setup-status'));
  const credentials={email:'agent-os@example.com',password};
  const token=Token.parse(await upstream(config,status.needsSetup?'/auth/register':'/auth/login','POST',status.needsSetup?{...credentials,name:'AgentOS control'}:credentials));
  // A previous setup may have lost the one-time key response. Revoke only this dedicated account's control keys before minting a replacement.
  const keys=Keys.parse(await upstream(config,'/api-keys','GET',undefined,token.access_token));
  for(const orphan of keys.filter(item=>item.label==='AgentOS control'))await upstream(config,'/api-keys/'+encodeURIComponent(orphan.id),'DELETE',undefined,token.access_token);
  const created=Key.parse(await upstream(config,'/api-keys','POST',{label:'AgentOS control'},token.access_token));
  await store.set('mem0-api-key',created.key);await store.set('mem0-api-key-id',created.id);
  Mem0Configuration.parse(await upstream(config,'/configure','GET',undefined,undefined,created.key));
  return {configured:true,contract};
 }finally{await lock.close();await unlink(lockPath);}
}
