import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {LocalOpusEncoder,noEncoderMessage,oggOpus} from './discord-voice-opus.ts';
import {pcmFromWav,resamplePcm16,wavFromPcm16} from './native-voice-live.ts';
import type {VoiceFrame} from './voice-transport.ts';

/*
 * Audio of voice calls between what transports carry (Opus packets, PCM) and what the engines take (a file for speech recognition,
 * 24 kHz mono PCM for a realtime model). No npm codec: ffmpeg through pipes (nothing touches the disk), else macOS `afconvert`, which
 * only works on files — they live in a private temporary folder for the length of one conversion.
 */

export interface VoiceCallCodec {
 /** Opus packets as 16-bit mono PCM. */
 decode(packets:readonly Buffer[],sampleRate:number,signal?:AbortSignal):Promise<Buffer>;
 /** PCM that is still being made as 20 ms Opus packets (48 kHz stereo). */
 encode(chunks:AsyncIterable<Buffer>,sampleRate:number,signal:AbortSignal):AsyncIterable<Buffer>;
}

/** The audio packets of an Ogg stream that arrives in pieces (the headers OpusHead and OpusTags are left out). */
export class OggPacketReader {
 private rest:Buffer=Buffer.alloc(0);private partial:Buffer[]=[];
 push(data:Buffer):Buffer[]{
  this.rest=this.rest.byteLength?Buffer.concat([this.rest,data]):data;
  const packets:Buffer[]=[];
  for(;;){
   if(this.rest.byteLength<27)break;
   if(this.rest.toString('latin1',0,4)!=='OggS')throw new Error('Ogg 스트림이 아닙니다');
   const count=this.rest[26]!;
   if(this.rest.byteLength<27+count)break;
   const lacing=this.rest.subarray(27,27+count),size=lacing.reduce((sum,value)=>sum+value,0);
   if(this.rest.byteLength<27+count+size)break;
   let at=27+count;
   for(const length of lacing){
    this.partial.push(this.rest.subarray(at,at+length));at+=length;
    if(length<255){
     const packet=Buffer.concat(this.partial);this.partial=[];
     const mark=packet.toString('latin1',0,8);
     if(packet.byteLength&&mark!=='OpusHead'&&mark!=='OpusTags')packets.push(packet);
    }
   }
   this.rest=this.rest.subarray(at);
  }
  return packets;
 }
}

const quiet=['-hide_banner','-loglevel','error'];

export class LocalVoiceCodec implements VoiceCallCodec {
 constructor(readonly tools:Pick<LocalOpusEncoder,'tool'>=new LocalOpusEncoder(),private readonly path=[process.env.PATH??'','/opt/homebrew/bin','/usr/local/bin','/usr/bin'].filter(Boolean).join(delimiter)){}
 private get env(){return {PATH:this.path,HOME:homedir(),LANG:'en_US.UTF-8'};}

 async decode(packets:readonly Buffer[],sampleRate:number,signal?:AbortSignal):Promise<Buffer>{
  const tool=await this.tools.tool();if(!tool)throw new Error(noEncoderMessage);
  const ogg=oggOpus(packets);
  if(tool.kind==='ffmpeg')return new Promise((resolve,reject)=>{
   const child=execFile(tool.file,[...quiet,'-f','ogg','-i','pipe:0','-f','s16le','-ar',String(sampleRate),'-ac','1','pipe:1'],{env:this.env,encoding:'buffer',timeout:30_000,maxBuffer:32*1024*1024,...signal?{signal}:{}},(error,stdout)=>error?reject(error):resolve(stdout));
   child.stdin?.on('error',()=>undefined);child.stdin?.end(ogg);
  });
  return this.convert(tool.file,'in.ogg',ogg,'out.wav',['-f','WAVE','-d','LEI16@'+sampleRate,'-c','1'],signal).then(wav=>pcmFromWav(wav).pcm);
 }

 async *encode(chunks:AsyncIterable<Buffer>,sampleRate:number,signal:AbortSignal):AsyncGenerator<Buffer>{
  const tool=await this.tools.tool();if(!tool)throw new Error(noEncoderMessage);
  if(tool.kind!=='ffmpeg'){
   // afconvert has no streaming: the whole answer is converted once it is complete, so it starts later than with ffmpeg.
   const all:Buffer[]=[];
   for await(const chunk of chunks){if(signal.aborted)return;all.push(chunk);}
   if(!all.length||signal.aborted)return;
   yield* await (this.tools as LocalOpusEncoder).encode({data:wavFromPcm16(Buffer.concat(all),sampleRate),name:'answer.wav'},signal);
   return;
  }
  const child=spawn(tool.file,[...quiet,'-fflags','nobuffer','-probesize','32','-analyzeduration','0','-f','s16le','-ar',String(sampleRate),'-ac','1','-i','pipe:0',
   '-c:a','libopus','-ar','48000','-ac','2','-b:a','64k','-frame_duration','20','-application','voip','-page_duration','20000','-flush_packets','1','-f','ogg','pipe:1'],{env:this.env,stdio:['pipe','pipe','ignore']});
  const failed=new Promise<never>((_,reject)=>{child.once('error',reject);});failed.catch(()=>undefined);
  const exited=new Promise<number|null>(resolve=>{child.once('close',resolve);child.once('error',()=>resolve(-1));});
  const stop=()=>{child.kill('SIGKILL');};
  signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();
  child.stdin.on('error',()=>undefined);
  void (async()=>{
   try{for await(const chunk of chunks){if(child.exitCode!==null||signal.aborted)break;if(!child.stdin.write(chunk))await Promise.race([new Promise<void>(resolve=>child.stdin.once('drain',resolve)),exited]);}}
   catch{/* the source failed: what it made is still played */}
   child.stdin.end();
  })();
  const reader=new OggPacketReader();
  try{
   for await(const data of child.stdout){if(signal.aborted)return;yield* reader.push(data as Buffer);}
   const code=await Promise.race([exited,failed]);
   if(code!==0&&!signal.aborted)throw new Error('Opus 인코딩에 실패했습니다(ffmpeg '+code+')');
  }finally{signal.removeEventListener('abort',stop);stop();}
 }

 private async convert(tool:string,from:string,data:Uint8Array,to:string,args:string[],signal?:AbortSignal):Promise<Buffer>{
  const directory=join(tmpdir(),'agentos-voice-'+randomUUID());
  await mkdir(directory,{recursive:true,mode:0o700});
  try{
   await writeFile(join(directory,from),data,{mode:0o600});
   await new Promise<void>((resolve,reject)=>{execFile(tool,[...args,join(directory,from),join(directory,to)],{env:this.env,cwd:directory,timeout:30_000,...signal?{signal}:{}},error=>error?reject(error):resolve());});
   return await readFile(join(directory,to));
  }finally{await rm(directory,{recursive:true,force:true});}
 }
}

const opusPackets=(frames:readonly VoiceFrame[])=>frames.flatMap(frame=>frame.audio.codec==='opus'?[frame.audio.data]:[]);
function pcmOf(frames:readonly VoiceFrame[],sampleRate:number):Buffer{
 return Buffer.concat(frames.flatMap(frame=>frame.audio.codec==='pcm16'?[resamplePcm16(frame.audio.data,frame.audio.sampleRate,sampleRate)]:[]));
}
/** One utterance as a file a speech recogniser reads. */
export function utteranceFile(frames:readonly VoiceFrame[]):{data:Buffer;name:string;mimeType:string;seconds:number}{
 const seconds=Math.max(1,Math.round(frames.reduce((sum,frame)=>sum+frame.durationMs,0)/1000));
 if(frames[0]?.audio.codec==='pcm16')return {data:wavFromPcm16(pcmOf(frames,16_000),16_000),name:'voice.wav',mimeType:'audio/wav',seconds};
 return {data:oggOpus(opusPackets(frames)),name:'voice.ogg',mimeType:'audio/ogg',seconds};
}
/** One utterance as 16-bit mono PCM. */
export async function utterancePcm(frames:readonly VoiceFrame[],sampleRate:number,codec:VoiceCallCodec,signal?:AbortSignal):Promise<Buffer>{
 return frames[0]?.audio.codec==='pcm16'?pcmOf(frames,sampleRate):codec.decode(opusPackets(frames),sampleRate,signal);
}
