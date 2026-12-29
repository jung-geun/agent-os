import {AppError} from '@agent-os/contracts';
import {z} from 'zod';
import type {SharedMessage} from './native-share.ts';

export const memberCopyKeyFile='member-copy-anthropic-key';
export const memberCopyModel='claude-haiku-4-5-20251001';
const inputLimit=200_000; // Documented context window of this exact snapshot, without betas.
const outputLimit=1024;
export const memberCopyReservation=inputLimit+outputLimit;
export const memberCopyDailyMax=10_000_000;
export const memberCopyTextMax=4000;
export const memberCopyTimeout=30_000;
export const memberCopyOffline=()=>new AppError("member_copy_offline","복사본 전용 모델을 사용할 수 없습니다.",503);

const invalidReply=()=>new AppError('member_copy_provider_error','텍스트 응답과 사용량을 확인할 수 없습니다.',502);
const responseSchema=z.object({
 model:z.literal(memberCopyModel),role:z.literal('assistant'),
 stop_reason:z.enum(['end_turn','max_tokens']),
 content:z.array(z.object({type:z.literal('text'),text:z.string()})).min(1),
 usage:z.object({input_tokens:z.number().int().min(0).max(inputLimit),output_tokens:z.number().int().min(1).max(outputLimit),
  cache_creation_input_tokens:z.number().int().min(0).max(inputLimit).nullish(),cache_read_input_tokens:z.number().int().min(0).max(inputLimit).nullish()}),
});

/** No owner model runner, SDK retry/fallback, tools, cache, attachment, or provider state. The key is only an HTTPS header. */
export async function runMemberCopyModel(key:string,messages:SharedMessage[],send:typeof fetch=fetch){
 try{
  const response=await send('https://api.anthropic.com/v1/messages',{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(memberCopyTimeout),
   headers:{'content-type':'application/json','anthropic-version':'2023-06-01','x-api-key':key},
   body:JSON.stringify({model:memberCopyModel,max_tokens:outputLimit,messages}),
  });
  if(!response.ok){await response.body?.cancel();throw invalidReply();}
  const result=responseSchema.parse(await response.json());
  const usage=result.usage,input=usage.input_tokens+(usage.cache_creation_input_tokens??0)+(usage.cache_read_input_tokens??0);
  const text=result.content.map(item=>item.text).join('\n');
  if(!input||input>inputLimit||!text.trim())throw invalidReply();
  return {text,tokens:input+usage.output_tokens};
 }catch{throw invalidReply();} // Provider bodies/errors can contain sensitive request data; never return or log them.
}
