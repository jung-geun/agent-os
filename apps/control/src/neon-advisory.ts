import {z} from 'zod';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import {neonModelId} from '@agent-os/contracts/antigravity-gemini';
import {HostAssistant} from '../../../packages/runner/src/harness/pi-model-stream.ts';
import type {NativeAgentOptions} from './native-agent.ts';
import {LlmRedaction,redactedStream} from './llm-redaction.ts';
import {safety} from './safety-runtime.ts';

const Input=z.object({connectionId:z.uuid(),optIn:z.literal(true),brief:z.string().trim().min(1).max(4000)}).strict();
const systemPrompt='Draft a concise advisory plan from the supplied brief: assumptions, steps, and checks. Do not take action, use tools, or claim approval. A human will review the draft.';

/** A single request, no tools, fallback, session state or execution handoff. */
export function createNeonAdvisory({models,store}:Pick<NativeAgentOptions,'models'>&{store:Pick<NativeAgentOptions['store'],'get'|'set'>}){
 let active=false;
 return async(input:unknown,authority:{signal:AbortSignal;assertCurrent:()=>Promise<void>})=>{
  const parsed=Input.safeParse(input);
  if(!parsed.success)throw new AppError('invalid_input','Provide an existing connectionId, optIn: true and a brief of 1–4000 characters.',422);
  if(!models.streamNeonAdvisory)throw new AppError('model_unavailable','Gemini Neon advisory is unavailable.',422);
  if(active)throw new AppError('conflict','A Gemini Neon advisory request is already running.',409);
  active=true;
  const signal=AbortSignal.any([authority.signal,AbortSignal.timeout(30_000)]);
  const assertCurrent=async()=>{signal.throwIfAborted();await authority.assertCurrent();signal.throwIfAborted();};
  const {connectionId,brief}=parsed.data;
  const body:ModelStreamRequest={context:{systemPrompt,messages:[{role:'user',content:brief,timestamp:Date.now()}],tools:[]},options:{maxTokens:1024}};
  try{
   const redactor=await new LlmRedaction(store,()=>safety.knownSecrets()).forScope(null);
   await assertCurrent();
   for await(const event of redactedStream(redactor,body,masked=>models.streamNeonAdvisory!(connectionId,masked,{signal,assertCurrent}))){
    if(event.type==='error')break;
    if(event.type!=='done')continue;
    await assertCurrent();
    const reply=HostAssistant.safeParse(event.message);
    if(!reply.success||reply.data.stopReason!=='stop'||reply.data.content.some(block=>block.type!=='text'))break;
    const advice=reply.data.content.map(block=>block.type==='text'?block.text:'').join('').trim().slice(0,4000);
    if(advice)return {model:neonModelId,advice,untrusted:true as const};
    break;
   }
   signal.throwIfAborted();
   throw new AppError('operation_uncertain','Gemini Neon did not return a usable advisory draft; it was not retried.',503);
  }catch(error){
   if(signal.aborted)throw new AppError('operation_uncertain','Gemini Neon advisory was cancelled or timed out; it was not retried.',503);
   if(error instanceof AppError)throw error;
   throw new AppError('operation_uncertain','Gemini Neon advisory failed; it was not retried.',503);
  }finally{active=false;}
 };
}
