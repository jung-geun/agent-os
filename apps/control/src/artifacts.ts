import {constants} from 'node:fs';
import {mkdir,open,rename,unlink,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {FastifyInstance} from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import type {RunnerEventRecord} from '@agent-os/contracts/runtime';
import type {Database} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import type {RunnerClient} from './runner-client.ts';
const Snapshot=z.object({opaqueId:z.uuid(),runId:z.uuid(),sha256:z.string().regex(/^[a-f0-9]{64}$/),size:z.number().int().nonnegative().max(64*1024*1024),mediaType:z.string().regex(/^[\w.+-]+\/[\w.+-]+$/),name:z.string()});
export class ArtifactService{
 private inflight=new Map<string,Promise<string>>();
 constructor(readonly db:Database,readonly directory:string){}
 async ingest(client:RunnerClient,event:RunnerEventRecord,eventSeq?:string):Promise<string>{
  if(event.event.type!=='artifact'||event.sandboxId!==client.ref.id||event.generation!==client.ref.generation)throw new AppError('runtime_identity_mismatch','Artifact event connection identity mismatch',409);
  const metadata=Snapshot.parse(event.event.payload);if(metadata.runId!==event.runId)throw new AppError('runtime_identity_mismatch','Artifact run identity differs',409);
  const key=event.runId+':'+metadata.opaqueId,existing=this.inflight.get(key);if(existing)return existing;
  const operation=this.store(client,metadata,eventSeq);this.inflight.set(key,operation);try{return await operation;}finally{this.inflight.delete(key);}
 }
 private async store(client:RunnerClient,metadata:z.infer<typeof Snapshot>,eventSeq?:string):Promise<string>{
  const [run]=await this.db.sql`SELECT id,agent_id,session_id FROM runs WHERE id=${metadata.runId} AND agent_id=${client.identity.agentId}`;if(!run)throw new AppError('forbidden','Artifact run does not belong to the authenticated agent',403);
  let [row]=await this.db.sql`SELECT * FROM artifacts WHERE run_id=${run.id} AND opaque_runner_id=${metadata.opaqueId}`;
  if(!row){[row]=await this.db.sql`INSERT INTO artifacts(run_id,agent_id,session_id,event_seq,opaque_runner_id,sha256,media_type,size_bytes) VALUES(${run.id},${run.agent_id},${run.session_id},${eventSeq??null},${metadata.opaqueId},${metadata.sha256},${metadata.mediaType},${metadata.size}) ON CONFLICT(run_id,opaque_runner_id) DO UPDATE SET opaque_runner_id=EXCLUDED.opaque_runner_id RETURNING *`;}
  if(!row||row.sha256!==metadata.sha256||Number(row.size_bytes)!==metadata.size)throw new AppError('idempotency_conflict','Artifact metadata changed',409);
  if(row.state==='stored')return String(row.id);
  await mkdir(this.directory,{recursive:true,mode:0o700});if(await realpath(this.directory)!==this.directory)throw new AppError('forbidden','Artifact store cannot be a symlink',403);
  const destination=join(this.directory,String(row.id)),temporary=destination+'.'+randomUUID()+'.partial';const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{const response=await client.fetchArtifact(metadata.opaqueId);if(!response.body||response.headers.get('x-artifact-sha256')!==metadata.sha256)throw new AppError('revision_conflict','Runner artifact digest header differs',409);const hash=createHash('sha256');let size=0;for await(const value of response.body){const chunk=Buffer.from(value);size+=chunk.length;if(size>metadata.size)throw new AppError('capacity_exceeded','Runner artifact exceeds declared size',409);hash.update(chunk);await file.writeFile(chunk);}if(size!==metadata.size||hash.digest('hex')!==metadata.sha256)throw new AppError('revision_conflict','Downloaded artifact hash or size differs',409);await file.sync();await file.close();await rename(temporary,destination);const directory=await open(this.directory,constants.O_RDONLY|constants.O_DIRECTORY);try{await directory.sync();}finally{await directory.close();}await this.db.sql`UPDATE artifacts SET state='stored',storage_path=${destination},stored_at=now() WHERE id=${row.id}`;return String(row.id);}catch(error){await file.close().catch(()=>{});await unlink(temporary).catch(()=>{});await this.db.sql`UPDATE artifacts SET state='failed' WHERE id=${row.id} AND state<>'stored'`;throw error;}
 }
 async open(owner:Principal,id:string){if(owner.kind!=='owner')throw new AppError('forbidden','Artifact download requires owner authentication',403);z.uuid().parse(id);const [row]=await this.db.sql`SELECT * FROM artifacts WHERE id=${id} AND state='stored'`;if(!row)throw new AppError('not_found','Stored artifact not found',404);const expected=join(this.directory,id);if(row.storage_path!==expected||await realpath(expected)!==expected)throw new AppError('forbidden','Artifact storage identity mismatch',403);const file=await open(expected,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const stat=await file.stat();if(!stat.isFile()||stat.size!==Number(row.size_bytes)){await file.close();throw new AppError('revision_conflict','Stored artifact integrity failed',409);}return {file,sha256:String(row.sha256),size:Number(row.size_bytes),mediaType:String(row.media_type)};}
}
export function registerArtifactRoutes(app:FastifyInstance,auth:AuthService,artifacts:ArtifactService){app.get('/api/artifacts/:id',async(request,reply)=>{const headers=new Headers();for(const [name,value]of Object.entries(request.headers))if(typeof value==='string')headers.set(name,value);const owner=await auth.ownerPrincipal(headers),{id}=z.object({id:z.uuid()}).parse(request.params);const artifact=await artifacts.open(owner,id);reply.header('content-type',artifact.mediaType).header('content-length',artifact.size).header('content-disposition','attachment; filename="'+id+'"').header('etag','"'+artifact.sha256+'"').header('cache-control','private, no-store').header('x-content-type-options','nosniff');return reply.send(artifact.file.createReadStream({autoClose:true}));});}
