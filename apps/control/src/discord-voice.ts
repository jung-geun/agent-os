import type {NativeVoice} from './native-voice.ts';

/** The Discord side of voice (native-voice.ts): the `/voice` command and the upload of a spoken answer. */

/** The conversation key voice is switched on and off by: one Discord channel (or DM) is one conversation. */
export const discordVoiceKey=(channelId:string)=>'discord:'+channelId;

/** `/voice on|off|status` (also typed): the new state and what it answers with. Null when the text is not that command. */
export async function voiceCommand(voice:NativeVoice,channelId:string,text:string):Promise<string|null>{
 const match=/^\/voice(?:\s+(on|off|status|켜기|끄기|상태))?\s*$/i.exec(text.trim());
 if(!match)return null;
 const arg=(match[1]??'status').toLowerCase();
 const key=discordVoiceKey(channelId);
 if(arg==='on'||arg==='켜기'){
  await voice.setEnabled(key,true);
  const backend=await voice.ttsBackend();
  return backend?'🔊 이 대화의 답변을 음성으로도 올립니다 ('+(backend==='openai'?'OpenAI TTS':'macOS 음성')+'). 끄려면 `/voice off`.':'🔊 음성 답변을 켰지만 지금은 음성을 만들 수 없습니다. 웹 설정에서 음성 답변(voice.tts)을 openai 또는 macos로 정하고, OpenAI API 키 연결이나 macOS say가 있는지 확인하세요.';
 }
 if(arg==='off'||arg==='끄기'){await voice.setEnabled(key,false);return '🔇 이 대화의 음성 답변을 껐습니다.';}
 return (await voice.enabled(key)?'🔊 이 대화는 음성 답변이 켜져 있습니다.':'🔇 이 대화는 음성 답변이 꺼져 있습니다.')+' `/voice on` · `/voice off`';
}

/** Uploads an audio file as a message attachment (a regular file, not Discord's voice message format). Throws on failure. */
export async function uploadVoice(input:{apiBase:string;token:string;fetch:typeof fetch;channelId:string;replyTo?:string|undefined;file:{data:Buffer;mimeType:string;name:string};signal:AbortSignal}):Promise<void>{
 const form=new FormData();
 const extension=/\.([a-z0-9]+)$/i.exec(input.file.name)?.[1]??'m4a';
 form.set('payload_json',JSON.stringify({content:'-# 🔊 음성 답변',allowed_mentions:{parse:[]},...input.replyTo?{message_reference:{message_id:input.replyTo,fail_if_not_exists:false}}:{},attachments:[{id:0,filename:'answer.'+extension}]}));
 form.set('files[0]',new Blob([input.file.data as BlobPart],{type:input.file.mimeType}),'answer.'+extension);
 const response=await input.fetch(input.apiBase.replace(/\/+$/,'')+'/channels/'+input.channelId+'/messages',{method:'POST',headers:{Authorization:'Bot '+input.token},body:form,redirect:'error',signal:AbortSignal.any([input.signal,AbortSignal.timeout(60_000)])});
 await response.body?.cancel();
 if(!response.ok)throw new Error('HTTP '+response.status);
}
