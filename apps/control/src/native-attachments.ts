import {randomUUID} from 'node:crypto';
import {mkdir,open,readFile,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {isNativeImage,NativeAttachment,nativeAttachmentLimits} from '@agent-os/contracts/native-agent';
import {sniffAudio} from './native-voice.ts';

/** A picture or file as a channel received it, before it is stored. `mimeType` is only a hint: the bytes decide. */
export interface IncomingAttachment {name:string;mimeType:string;data:Uint8Array}

const extensions:Record<string,string>={'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp'};
const RunList=z.array(NativeAttachment).max(nativeAttachmentLimits.perMessage);

/** The picture type from the first bytes, so a mislabelled upload is neither shown nor sent as something it is not. */
export function sniffImage(data:Uint8Array):'image/png'|'image/jpeg'|'image/gif'|'image/webp'|null {
 const starts=(...bytes:number[])=>bytes.every((byte,index)=>data[index]===byte);
 if(starts(0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a))return 'image/png';
 if(starts(0xff,0xd8,0xff))return 'image/jpeg';
 if(starts(0x47,0x49,0x46,0x38))return 'image/gif';
 if(starts(0x52,0x49,0x46,0x46)&&data[8]===0x57&&data[9]===0x45&&data[10]===0x42&&data[11]===0x50)return 'image/webp';
 return null;
}

const imageExtension=/\.(png|jpe?g|gif|webp)$/i;
/** Program files are not taken: Windows PE, Linux ELF and macOS Mach-O (also universal binaries and Java classes). */
function isExecutable(data:Uint8Array){
 const head=Array.from(data.subarray(0,4)).map(byte=>byte.toString(16).padStart(2,'0')).join('');
 return head.startsWith('4d5a')||['7f454c46','feedface','feedfacf','cefaedfe','cffaedfe','cafebabe'].includes(head);
}
function isText(data:Uint8Array){
 const head=data.subarray(0,65536);
 if(head.includes(0))return false;
 try{new TextDecoder('utf-8',{fatal:true}).decode(head,{stream:true});return true;}catch{return false;}
}
const textTypes:Record<string,string>={json:'application/json',csv:'text/csv',tsv:'text/tab-separated-values',md:'text/markdown',markdown:'text/markdown'};
/**
 * What a non-picture file is, from its bytes (the name and the sender's claim never decide): PDF, zip and gzip by signature, readable
 * text as text (HTML and the like only ever as plain text), anything else as opaque binary. Never executed, never served inline.
 */
export function sniffFile(data:Uint8Array,name:string):string {
 const starts=(...bytes:number[])=>bytes.every((byte,index)=>data[index]===byte);
 if(starts(0x25,0x50,0x44,0x46))return 'application/pdf';
 if(starts(0x50,0x4b,0x03,0x04)||starts(0x50,0x4b,0x05,0x06))return 'application/zip';
 if(starts(0x1f,0x8b))return 'application/gzip';
 if(isText(data))return textTypes[extensionOf(name,'')]??'text/plain';
 return 'application/octet-stream';
}

/** The extension kept on disk: a short plain one from the name, so the agent's tools recognise the file; never a path part. */
function extensionOf(name:string,fallback:string){return /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase()??fallback;}

/** A name safe to show and to put in a path's last part: no folders, no control characters, bounded. */
function cleanName(name:string,mimeType:string){
 const base=Array.from(name.replace(/[\u0000-\u001f\u007f/\\]/g,'_').trim()).slice(0,120).join('');
 return base||(isNativeImage(mimeType)?'image.'+extensions[mimeType]:'file');
}

async function writeAtomic(path:string,data:Uint8Array|string){
 const temporary=path+'.'+randomUUID()+'.tmp';
 const file=await open(temporary,'wx',0o600);
 try{await file.writeFile(data);await file.sync();}finally{await file.close();}
 try{await rename(temporary,path);}catch(error){await unlink(temporary).catch(()=>undefined);throw error;}
}

/**
 * Pictures sent to the agent, kept on disk next to its transcripts: `<id>.<ext>` holds the bytes and `<id>.json` what they are,
 * and `runs/<runId>.json` lists the pictures a run was started with. Nothing here is ever served without the owner check of the route.
 */
export class NativeAttachmentStore {
 constructor(readonly root:string){}

 /** The file the agent can work on with its tools. */
 path(item:NativeAttachment){return join(this.root,item.id+'.'+(extensions[item.mimeType]??extensionOf(item.name,'bin')));}

 /** Stores pictures and files and returns what was kept. Anything that is not a supported picture or file within the limits is refused with the reason. */
 async save(files:readonly IncomingAttachment[]):Promise<NativeAttachment[]>{
  if(files.length>nativeAttachmentLimits.perMessage)throw new AppError('invalid_input','첨부는 한 메시지에 '+nativeAttachmentLimits.perMessage+'개까지 보낼 수 있습니다.',422);
  await mkdir(join(this.root,'runs'),{recursive:true,mode:0o700});
  const kept:NativeAttachment[]=[];
  try{
   for(const file of files){
    const picture=sniffImage(file.data);
    // A name that says picture over bytes that are not one is a broken or fake picture, not a text file.
    if(!picture&&imageExtension.test(file.name))throw new AppError('invalid_input',file.name+': PNG, JPEG, GIF, WEBP 사진만 받을 수 있습니다.',422);
    if(!file.data.byteLength)throw new AppError('invalid_input',file.name+': 비어 있는 파일입니다.',422);
    if(!picture&&isExecutable(file.data))throw new AppError('invalid_input',file.name+': 실행 파일은 받지 않습니다.',422);
    if(picture&&file.data.byteLength>nativeAttachmentLimits.bytes)throw new AppError('invalid_input',file.name+': 사진 한 장은 5MB까지 받을 수 있습니다.',422);
    if(file.data.byteLength>nativeAttachmentLimits.fileBytes)throw new AppError('invalid_input',file.name+': 파일 하나는 20MB까지 받을 수 있습니다.',422);
    // Voice messages and audio files are kept as what their bytes say they are (native-voice.ts), so the chat can play them.
    const audio=picture?null:sniffAudio(file.data,file.name);
    const mimeType=picture??audio?.mimeType??sniffFile(file.data,file.name);
    const named=cleanName(file.name,mimeType);
    const item=NativeAttachment.parse({id:randomUUID(),name:audio&&!/\.[a-z0-9]{1,5}$/i.test(named)?named+'.'+audio.extension:named,mimeType,bytes:file.data.byteLength});
    await writeAtomic(this.path(item),file.data);
    kept.push(item);
    await writeAtomic(join(this.root,item.id+'.json'),JSON.stringify(item));
   }
  }catch(error){await this.remove(kept);throw error;}
  return kept;
 }

 async remove(items:readonly NativeAttachment[]){
  await Promise.all(items.flatMap(item=>[unlink(this.path(item)),unlink(join(this.root,item.id+'.json'))]).map(job=>job.catch(()=>undefined)));
 }

 /** One stored picture with its bytes; 404 when it does not exist. */
 async read(id:string):Promise<{item:NativeAttachment;data:Buffer}>{
  const key=z.uuid().parse(id);
  try{
   const item=NativeAttachment.parse(JSON.parse(await readFile(join(this.root,key+'.json'),'utf8')));
   if(item.id!==key)throw new Error('mismatch');
   return {item,data:await readFile(this.path(item))};
  }catch{throw new AppError('not_found','사진을 찾을 수 없습니다.',404);}
 }

 async bindRun(runId:string,items:readonly NativeAttachment[]){
  if(!items.length)return;
  await mkdir(join(this.root,'runs'),{recursive:true,mode:0o700});
  await writeAtomic(join(this.root,'runs',z.uuid().parse(runId)+'.json'),JSON.stringify(items));
 }

 /** The pictures a run was started with; none for a run without them or a record that cannot be read. */
 async forRun(runId:string):Promise<NativeAttachment[]>{
  try{return RunList.parse(JSON.parse(await readFile(join(this.root,'runs',z.uuid().parse(runId)+'.json'),'utf8')));}
  catch{return [];}
 }
}

/**
 * The text the agent reads with the attachments: what they are and where they are, so it can also work on them with its tools.
 * Pictures reach the model as images when it can see them; every other file is only referenced by its path.
 */
export function attachmentNote(store:NativeAttachmentStore,items:readonly NativeAttachment[],seen:boolean){
 if(!items.length)return '';
 const pictures=items.filter(item=>isNativeImage(item.mimeType)).length,files=items.length-pictures;
 const lines=items.map((item,index)=>'- '+(index+1)+'. '+item.name+' ('+item.mimeType+', '+Math.ceil(item.bytes/1024)+' KB): '+store.path(item));
 const what=files?'첨부 '+items.length+'개'+(pictures?' (사진 '+pictures+'장, 파일 '+files+'개)':' (파일)'):'첨부 사진 '+pictures+'장';
 const how=(pictures?seen?'사진은 이 메시지에 이미지로 함께 들어 있습니다':'지금 모델은 이미지를 볼 수 없어 사진도 파일로만 전달됩니다':'')+(files?(pictures?'; ':'')+'파일은 아래 경로의 내용을 도구로 읽어 확인하세요(실행하지 마세요)':'');
 // A PDF is binary to read_file; read_pdf gives its text page by page.
 const pdf=items.some(item=>item.mimeType==='application/pdf')?'\n(PDF는 read_pdf 도구에 위 경로를 주어 읽으세요. 쪽 범위는 from/to로 지정합니다.)':'';
 return '\n\n['+what+' — '+how+']\n'+lines.join('\n')+pdf;
}
