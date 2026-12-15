import { constants } from 'node:fs';
import { mkdir, open, realpath, lstat, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { AppError, uuid, type RunInput, type RunContext } from '@agent-os/contracts';
import { sha256 } from '@agent-os/contracts/security';
import {HostAssistant} from './pi-model-stream.ts';

const text=z.object({type:z.literal('text'),text:z.string()}).passthrough();
const image=z.object({type:z.literal('image'),data:z.string(),mimeType:z.string()}).passthrough();
const toolCall=z.object({type:z.literal('toolCall'),id:z.string(),name:z.string(),arguments:z.record(z.string(),z.unknown())}).passthrough();
const timestamp=z.number().finite();
const tokenCount=z.number().finite().nonnegative();
const usage=z.object({input:tokenCount,output:tokenCount,cacheRead:tokenCount,cacheWrite:tokenCount,totalTokens:tokenCount,cost:z.object({input:tokenCount,output:tokenCount,cacheRead:tokenCount,cacheWrite:tokenCount,total:tokenCount})}).passthrough();
const message=z.discriminatedUnion('role',[
 z.object({role:z.literal('system'),content:z.union([z.string(),z.array(text)]),timestamp}).passthrough(),
 z.object({role:z.literal('user'),content:z.union([z.string(),z.array(z.union([text,image]))]),timestamp}).passthrough(),
 z.object({role:z.literal('assistant'),content:z.array(z.union([text,toolCall])),api:z.string(),provider:z.string(),model:z.string(),usage,stopReason:z.enum(['pending','stop','length','toolUse','error','aborted','deferred']),timestamp}).passthrough(),
 z.object({role:z.literal('toolResult'),content:z.array(z.union([text,image])),toolCallId:z.string(),toolName:z.string(),isError:z.boolean(),timestamp}).passthrough()
]);
const storedSession = z.object({version:z.literal(1),sessionId:uuid,profileVersion:z.number().int().positive(),provider:z.string(),model:z.string(),messages:z.array(message)}).strict();
const continuationRequired=z.object({requiresProviderReasoning:z.literal(true)}).passthrough();
const checkpoint = z.object({sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();

/** Provider-native signatures are retained, but hidden thought text and raw provider errors are not. */
export function durableMessages(messages:AgentMessage[],connectionAuth:boolean){
 return messages.map(item=>{
  if(item.role!=='assistant')return item;
  const parsed=HostAssistant.safeParse(item),native=parsed.success?parsed.data:undefined;
  let providerReplay=native?.providerReplay;
  const matchingCheckpoint=providerReplay!==undefined&&providerReplay.provider===item.provider&&providerReplay.api===item.api&&providerReplay.model===item.model&&!!providerReplay.baseUrlHash&&!!providerReplay.data;
  const coveredPrefix=matchingCheckpoint&&providerReplay?.type==='openai-responses-retained-compaction'&&providerReplay.compactedWindow?.state==='ready'?item.content.length:matchingCheckpoint&&providerReplay&&['anthropic-compaction','openai-responses-compaction'].includes(providerReplay.type)?providerReplay.replayIndex??0:0;
  const requiresProviderReasoning=connectionAuth&&item.content.some((block,index)=>block.type==='thinking'&&!!block.thinkingSignature&&index>=coveredPrefix);
  if(providerReplay?.replayIndex!==undefined){
   if(providerReplay.replayIndex>item.content.length)throw new AppError('operation_uncertain','Provider replay boundary exceeds its assistant content',503);
   providerReplay={...providerReplay,replayIndex:item.content.slice(0,providerReplay.replayIndex).filter(block=>block.type!=='thinking').length};
  }
  return {role:item.role,api:item.api,provider:item.provider,model:item.model,responseModel:item.responseModel,responseId:item.responseId,providerReplay,turnId:native?.turnId,endTurn:item.endTurn,usage:item.usage,stopReason:item.stopReason,timestamp:item.timestamp,requiresProviderReasoning:requiresProviderReasoning?true:undefined,content:item.content.filter(block=>block.type!=='thinking')};
 });
}

export class PiSession {
 private constructor(readonly path:string,private readonly input:RunInput,private readonly context:RunContext,readonly messages:AgentMessage[]){}
 static async load(input:RunInput,context:RunContext):Promise<PiSession>{
  uuid.parse(input.sessionId);
  if(input.nativeSessionId!==undefined&&input.nativeSessionId!==input.sessionId)throw new AppError('resume_state_missing','Pi native session identity does not match this session',409);
  const root=resolve(context.stateDir);
  await mkdir(root,{recursive:true,mode:0o700});
  for(const directory of [root,join(root,'pi'),join(root,'pi','sessions')]){
   await mkdir(directory,{recursive:true,mode:0o700});
   const info=await lstat(directory);
   if(!info.isDirectory()||info.isSymbolicLink()||await realpath(directory)!==directory)throw new AppError('resume_state_missing','Pi state directory is not a trusted regular directory',409);
  }
  const path=join(root,'pi','sessions',input.sessionId+'.json');
  let bytes:Buffer|undefined;
  try{
   const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
   try{const info=await file.stat();if(!info.isFile()||info.nlink!==1)throw new AppError('resume_state_missing','Pi state is not a private regular file',409);bytes=await file.readFile();}finally{await file.close();}
  }catch(error){if((error as NodeJS.ErrnoException).code==='ELOOP')throw new AppError('resume_state_missing','Pi native state may not be a symlink',409);if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(!bytes){
   if(input.nativeSessionId!==undefined||input.checkpoint!==undefined)throw new AppError('resume_state_missing','Pi native session state is missing; a replacement conversation was not created',409);
   return new PiSession(path,input,context,[]);
  }
  if(input.nativeSessionId===undefined)throw new AppError('resume_state_missing','Existing Pi state requires its explicit native session identity',409);
  if(input.checkpoint===undefined)throw new AppError('resume_state_missing','Pi resume requires the last durable raw-byte checkpoint',409);
  const nativeCheckpoint=checkpoint.safeParse(input.checkpoint);
  if(!nativeCheckpoint.success||nativeCheckpoint.data.sha256!==sha256(bytes))throw new AppError('resume_state_missing','Pi native state raw-byte checkpoint does not match',409);
  let parsed:z.infer<typeof storedSession>;
  try{parsed=storedSession.parse(JSON.parse(bytes.toString('utf8')));}catch{throw new AppError('resume_state_missing','Pi native transcript is invalid',409);}
  if(parsed.sessionId!==input.sessionId||parsed.profileVersion!==input.profileVersion||parsed.provider!==context.profile.provider||parsed.model!==context.profile.model)throw new AppError('resume_state_missing','Pi state belongs to a different session profile',409);
  if(context.profile.authMode==='connection'&&parsed.messages.some(item=>item.role==='assistant'&&continuationRequired.safeParse(item).success))throw new AppError('resume_state_missing','This provider requires signed reasoning that is intentionally not stored; start a new session or select a provider with opaque continuation support',409);
  return new PiSession(path,input,context,parsed.messages as AgentMessage[]);
 }
 async save(messages:AgentMessage[]):Promise<{nativeSessionId:string;nativeStatePath:string;checkpoint:{sha256:string}}>{
  const confirmed=durableMessages(messages,this.context.profile.authMode==='connection');
  const bytes=Buffer.from(JSON.stringify({version:1,sessionId:this.input.sessionId,profileVersion:this.input.profileVersion,provider:this.context.profile.provider,model:this.context.profile.model,messages:confirmed}));
  const temporary=this.path+'.'+randomUUID()+'.tmp';
  try{
   const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}
   await rename(temporary,this.path);
   const directory=await open(resolve(this.path,'..'),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
   try{await directory.sync();}finally{await directory.close();}
  }finally{await unlink(temporary).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}
  return {nativeSessionId:this.input.sessionId,nativeStatePath:this.path,checkpoint:{sha256:sha256(bytes)}};
 }
}
