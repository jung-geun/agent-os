import {request} from 'node:http';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ToolIdSchema,ResourceInput} from './registry.ts';
export const Invocation=z.object({operation_id:z.uuid(),run_id:z.uuid(),lease_epoch:z.number().int().nonnegative(),tool_id:ToolIdSchema,input:z.record(z.string(),z.unknown()),input_hash:z.string().regex(/^[a-f0-9]{64}$/),grant_revision:z.number().int().positive()}).strict();
export type Invocation=z.infer<typeof Invocation>;
export const Authorization=z.object({operation_id:z.uuid(),input_hash:z.string(),grant_revision:z.number().int().positive(),implementationHash:z.string().regex(/^[a-f0-9]{64}$/),resource:ResourceInput,origins:z.array(z.string()),timeoutMs:z.number().int().positive(),maxOutputBytes:z.number().int().positive()}).strict();
export type Authorization=z.infer<typeof Authorization>;
export const BridgeRecordSchema=z.object({invocation:Invocation,identity:z.string().regex(/^[a-f0-9]{64}$/),state:z.enum(['pending','running','cancelling','succeeded','failed','cancelled','interrupted','uncertain']),processGroupId:z.number().int().positive().optional(),startedAt:z.iso.datetime().optional(),completedAt:z.iso.datetime().optional(),result:z.unknown().optional(),error:z.object({code:z.string(),message:z.string()}).strict().optional(),uncertainEffects:z.boolean(),quiescent:z.boolean()}).strict();
export type BridgeRecord=z.infer<typeof BridgeRecordSchema>;
export class BridgeClient{
 constructor(readonly socketPath:string,private credential:string){}
 async rpc<T>(method:string,input:unknown):Promise<T>{const {promise,resolve,reject}=Promise.withResolvers<T>();const req=request({socketPath:this.socketPath,path:'/'+method,method:'POST',headers:{authorization:'Bearer '+this.credential,'content-type':'application/json'}},res=>{let size=0;const chunks:Buffer[]=[];res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>3*1024*1024){req.destroy(new Error('Bridge response too large'));return;}chunks.push(chunk);});res.on('end',()=>{try{const data=JSON.parse(Buffer.concat(chunks).toString());if(res.statusCode!==200)reject(new AppError(data.error?.code??'runtime_unavailable',data.error?.message??'Host bridge request failed',res.statusCode??503));else resolve(data as T);}catch(error){reject(error);}});});req.on('error',reject);req.setTimeout(15000,()=>req.destroy(new Error('Host bridge RPC timed out; operation may still exist')));req.end(JSON.stringify(input));return promise;}
}
