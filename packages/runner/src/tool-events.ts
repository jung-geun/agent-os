import {createHash} from 'node:crypto';
// Desktop screenshots are capped at 8 MiB base64, plus the authenticated reply envelope.
export const desktopToolReplyMaxBytes=9*1024*1024;
/** Images remain in private model/tool state, never in the streamed event outbox. */
export function redactToolImages(value:unknown):unknown{
 if(Array.isArray(value))return value.map(redactToolImages);
 if(value&&typeof value==='object'){
  const object=value as Record<string,unknown>,source=object.source&&typeof object.source==='object'?object.source as Record<string,unknown>:undefined;
  const data=object.type==='image'?(typeof object.data==='string'?object.data:typeof source?.data==='string'?source.data:undefined):undefined;
  if(data!==undefined)return {type:'image',mimeType:object.mimeType??source?.media_type??null,sha256:createHash('sha256').update(Buffer.from(data,'base64')).digest('hex')};
  return Object.fromEntries(Object.entries(object).map(([key,item])=>[key,redactToolImages(item)]));
 }
 if(typeof value==='string'&&(value.startsWith('{')||value.startsWith('['))){try{return JSON.stringify(redactToolImages(JSON.parse(value)));}catch{}}
 return value;
}
