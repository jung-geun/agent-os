import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {PrivateStore} from './config.ts';
import {requestHeaders} from './settings.ts';

const registryFile='cli-accounts.json';
const maxAccounts=100;
const id=z.string().max(48).regex(/^[a-z0-9][a-z0-9-]*$/);
const common={id,label:z.string().trim().min(1).max(80).refine(value=>!/[\p{C}\p{Zl}\p{Zp}]/u.test(value))};
const account=z.discriminatedUnion('cli',[
 z.strictObject({...common,cli:z.literal('claude-code')}),
 z.strictObject({...common,cli:z.literal('codex'),storage:z.literal('file')}),
]);
const snapshot=z.strictObject({version:z.literal(1),accounts:z.array(account).max(maxAccounts)})
 .refine(({accounts})=>new Set(accounts.map(item=>item.id)).size===accounts.length);
type Account=z.infer<typeof account>;

// Only descriptions of accounts. Codex storage is an owner declaration, not a probe or an auth status.
// The registry never resolves profile directories or invokes either CLI.
export class CliAccountRegistry {
 #tail:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Pick<PrivateStore,'get'|'setAtomic'>){}
 async list():Promise<Account[]>{
  try{
   const raw=await this.store.get(registryFile);
   return typeof raw==='undefined'?[]:snapshot.parse(JSON.parse(raw)).accounts;
  }catch{throw new AppError('cli_account_registry_unavailable','CLI account registry could not be read',500);}
 }
 #mutate(update:(accounts:Account[])=>Account[]){
  const pending=this.#tail.then(async()=>{
   const accounts=update(await this.list());
   await this.store.setAtomic(registryFile,JSON.stringify({version:1,accounts}));
   return accounts;
  });
  this.#tail=pending.catch(()=>undefined);
  return pending;
 }
 add(input:unknown){
  const result=account.safeParse(input);
  if(!result.success)throw new AppError('invalid_input','Invalid or unsupported CLI account metadata',422);
  const entry=result.data;
  return this.#mutate(accounts=>{
   if(accounts.some(item=>item.id===entry.id))throw new AppError('conflict','CLI account ID already exists',409);
   if(accounts.length>=maxAccounts)throw new AppError('conflict','CLI account registry is full',409);
   return [...accounts,entry];
  });
 }
 remove(input:unknown){
  const result=id.safeParse(input);
  if(!result.success)throw new AppError('invalid_input','Invalid CLI account ID',422);
  return this.#mutate(accounts=>{
   if(!accounts.some(item=>item.id===result.data))throw new AppError('not_found','CLI account not found',404);
   return accounts.filter(item=>item.id!==result.data);
  });
 }
}

type OwnerAuth={ownerPrincipal(headers:Headers):Promise<Principal>;requireOwnerMutation(headers:Headers):Promise<Principal>};
export function registerCliAccountRoutes(app:FastifyInstance,{registry,auth}:{registry:CliAccountRegistry;auth:OwnerAuth}){
 const owner=async(request:FastifyRequest,reply:FastifyReply,mutation=false)=>{
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('forbidden','Owner access required',403);
  const headers=requestHeaders(request);
  const principal=await(mutation?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','Owner access required',403);
 };
 app.get('/api/cli-accounts',async(request,reply)=>{await owner(request,reply);return {accounts:await registry.list()};});
 app.post('/api/cli-accounts',{bodyLimit:1024},async(request,reply)=>{
  await owner(request,reply,true);
  const accounts=await registry.add(request.body);
  return reply.code(201).send({accounts});
 });
 app.delete('/api/cli-accounts/:id',async(request,reply)=>{
  await owner(request,reply,true);
  return {accounts:await registry.remove((request.params as {id:string}).id)};
 });
}
