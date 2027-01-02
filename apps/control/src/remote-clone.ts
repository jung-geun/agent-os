import {createHash} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {remoteLimits,remoteProtocol,RemoteBundle,RemoteCloneRequest,RemoteImport,RemoteKnownRequest,schemaProblem,type RemoteImportResult,type RemoteInventory,type RemoteSchema} from '@agent-os/contracts/remote-clone';
import type {Database} from '@agent-os/db';
import type {NativeSessionClones} from './native-session-clone.ts';
import {CloneCredentials,type CloneCredentialDeps} from './remote-clone-credentials.ts';
import {seal} from './remote-clone-seal.ts';

/*
 * Control's side of `agentos remote` (docs/remote.md). On the sending computer `agentos remote-serve` passes the request on and Control
 * answers with a stream it sealed itself, so the plain text never leaves this process there. On the receiving computer the CLI opens the
 * stream and hands the bundle over on the loopback; everything is checked here again before the first write.
 * The routes are the owner CLI's (loopback and owner token, cli-routes.ts) and `deny` for agents.
 */
export interface RemoteCloneDeps extends CloneCredentialDeps {
 db:Database;sessions:NativeSessionClones;home:string;hostId:()=>Promise<string>;
 audit:(type:string,payload:Record<string,unknown>)=>Promise<void>;
}
export async function installedSchema(db:Pick<Database,'sql'>):Promise<RemoteSchema>{
 const names=(await db.sql`SELECT name FROM aos_migrations ORDER BY name`).map(row=>String(row.name));
 return {latest:names.at(-1)??'',count:names.length,digest:createHash('sha256').update(names.join('\n')).digest('hex')};
}
export class RemoteCloneService{
 readonly credentials:CloneCredentials;
 private writing:Promise<unknown>=Promise.resolve();
 constructor(private readonly deps:RemoteCloneDeps){this.credentials=new CloneCredentials(deps);}
 /** Names this installation (computer and home) without telling either. */
 async install():Promise<string>{return 'i-'+createHash('sha256').update('agentos-remote\n'+await this.deps.hostId()+'\n'+await realpath(this.deps.home)).digest('hex').slice(0,32);}

 async inventory():Promise<RemoteInventory>{
  const {items,more}=await this.deps.sessions.list();
  return {protocol:remoteProtocol,install:await this.install(),schema:await installedSchema(this.deps.db),credentials:await this.credentials.list(),sessions:items,moreSessions:more};
 }
 async known(input:unknown){
  const {install,sessions}=RemoteKnownRequest.parse(input);
  return {install:await this.install(),schema:await installedSchema(this.deps.db),sessions:Object.fromEntries(await this.deps.sessions.known(install,sessions))};
 }
 async export(input:unknown):Promise<Buffer>{
  const parsed=RemoteCloneRequest.safeParse(input);
  if(!parsed.success)throw new AppError('invalid_input','복제 요청의 형식이 맞지 않습니다.',422);
  const request=parsed.data;
  if(request.protocol!==remoteProtocol)throw new AppError('remote_protocol','두 컴퓨터의 복제 방식이 다릅니다. 두 쪽을 같은 버전으로 업데이트하세요.',409);
  const listed=request.credentials.length?new Map((await this.credentials.list()).map(item=>[item.id,item])):new Map();
  for(const id of request.credentials){
   const item=listed.get(id);
   if(!item||item.refused)throw new AppError('invalid_input','복제할 수 없는 인증 정보입니다: '+id+(item?' ('+item.refused+')':''),422);
  }
  const bundle:RemoteBundle={protocol:remoteProtocol,install:await this.install(),schema:await installedSchema(this.deps.db),credentials:[],sessions:[]},budget={bytes:remoteLimits.bytes};
  for(const id of request.credentials)bundle.credentials.push(await this.credentials.read(id));
  for(const id of request.sessions)bundle.sessions.push(await this.deps.sessions.read(id,budget));
  const plain=Buffer.from(JSON.stringify(bundle));
  try{
   const stream=seal(request,plain);
   await this.deps.audit('remote.clone_sent',{credentials:request.credentials,sessions:request.sessions});
   return stream;
  }finally{plain.fill(0);}
 }
 /** One import at a time, so two clones cannot both find the same item missing. */
 import(input:unknown):Promise<RemoteImportResult>{
  const next=this.writing.then(()=>this.importNow(input));
  this.writing=next.catch(()=>undefined);
  return next;
 }
 private async importNow(input:unknown):Promise<RemoteImportResult>{
  const parsed=RemoteImport.safeParse(input);
  // No parse details: they could quote what was received.
  if(!parsed.success)throw new AppError('invalid_input','복제한 데이터의 형식이 맞지 않아 아무것도 저장하지 않았습니다.',422);
  const {bundle,remote,again}=parsed.data;
  if(bundle.install===await this.install())throw new AppError('invalid_input','같은 설치에서 자기 자신으로는 복제하지 않습니다.',409);
  if(bundle.sessions.length){
   const problem=schemaProblem(await installedSchema(this.deps.db),bundle.schema);
   if(problem)throw new AppError('remote_schema',problem,409);
   for(const session of bundle.sessions)this.deps.sessions.check(session);
  }
  const items:RemoteImportResult['items']=[];
  for(const credential of bundle.credentials)items.push(await this.credentials.write(credential));
  for(const session of bundle.sessions){
   try{items.push(await this.deps.sessions.write(session,{install:bundle.install,remote,again}));}
   catch(error){items.push({id:session.id,label:session.sessions[0]!.title.slice(0,300),outcome:'failed',localId:null,notes:[error instanceof AppError?error.message.slice(0,400):'대화를 저장하지 못했습니다. 이 대화는 남지 않았습니다.']});}
  }
  await this.deps.audit('remote.clone_received',{remote,install:bundle.install,items:items.map(({id,outcome,localId})=>({id,outcome,localId}))});
  return {items};
 }
}

export function registerRemoteCloneRoutes(app:FastifyInstance,local:(request:FastifyRequest)=>void,service:()=>RemoteCloneService|undefined){
 const of=(request:FastifyRequest)=>{local(request);const found=service();if(!found)throw new AppError('service_unavailable','이 Control에는 원격 복제 기능이 없습니다.',503);return found;};
 const quiet={logLevel:'silent' as const};
 app.get('/api/cli/remote/inventory',quiet,async request=>of(request).inventory());
 app.post('/api/cli/remote/known',quiet,async request=>of(request).known(request.body));
 app.post('/api/cli/remote/export',{...quiet,bodyLimit:remoteLimits.request},async(request,reply)=>{const stream=await of(request).export(request.body);return reply.type('application/octet-stream').send(stream);});
 // A body over Control's ordinary limit is read for the owner CLI only; the agent gate and the handler look at every request after that.
 const large=(request:FastifyRequest)=>!(Number(request.headers['content-length'])<=1024*1024);
 app.post('/api/cli/remote/import',{...quiet,bodyLimit:remoteLimits.bytes+1024*1024,onRequest:async request=>{if(large(request))local(request);}},async request=>of(request).import(request.body));
}
