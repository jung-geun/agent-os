import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {access,constants,mkdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';

/*
 * Opus for Discord voice without an npm codec. Discord carries Opus packets (48 kHz, stereo) in RTP, so:
 *  - received speech is never decoded here: its packets are wrapped in an Ogg Opus file (RFC 7845) that the speech-to-text backends
 *    read as it is (OpenAI and Gemini take audio/ogg);
 *  - a spoken answer (an mp3 or m4a from native-voice.ts) is encoded by a local tool into a container whose packets are read back:
 *    ffmpeg (libopus, Ogg) when it is installed, else macOS `afconvert` (Core Audio's Opus encoder, CAF; tested: 20 ms packets,
 *    48 kHz stereo). Without either the voice channel can listen but not speak, and says so.
 */

// ---- Opus packets (RFC 6716 §3.1) ----

/** Samples per channel at 48 kHz in one Opus packet, from its TOC byte (and frame count byte for code 3); 0 when unreadable. */
export function opusPacketSamples(packet:Uint8Array):number{
 if(!packet.byteLength)return 0;
 const toc=packet[0]!,config=toc>>3;
 const frameUs=config<12?[10_000,20_000,40_000,60_000][config&3]!:config<16?[10_000,20_000][config&1]!:[2_500,5_000,10_000,20_000][config&3]!;
 const code=toc&3;
 const frames=code===0?1:code===3?(packet.byteLength<2?0:packet[1]!&0x3f):2;
 return frames*frameUs*48/1000;
}
/** Whether a packet carries no speech: Discord's 3-byte silence frame, or a DTX/empty packet of at most 3 bytes. */
export const isSilentOpus=(packet:Uint8Array)=>packet.byteLength<=3;

// ---- Ogg (RFC 3533) ----

const crcTable=(()=>{const table=new Uint32Array(256);for(let index=0;index<256;index++){let value=index<<24;for(let bit=0;bit<8;bit++)value=value&0x80000000?((value<<1)^0x04c11db7)>>>0:(value<<1)>>>0;table[index]=value>>>0;}return table;})();
function oggCrc(data:Uint8Array){let crc=0;for(const byte of data)crc=((crc<<8)^crcTable[((crc>>>24)^byte)&0xff]!)>>>0;return crc>>>0;}

function oggPage(serial:number,sequence:number,granule:bigint,flags:number,segments:number[],body:Buffer):Buffer{
 const header=Buffer.alloc(27+segments.length);
 header.write('OggS',0,'latin1');header[4]=0;header[5]=flags;
 header.writeBigInt64LE(granule,6);header.writeUInt32LE(serial>>>0,14);header.writeUInt32LE(sequence>>>0,18);header.writeUInt32LE(0,22);
 header[26]=segments.length;segments.forEach((size,index)=>{header[27+index]=size;});
 const page=Buffer.concat([header,body]);
 page.writeUInt32LE(oggCrc(page),22);
 return page;
}

/** An Ogg Opus file of Opus packets (48 kHz input rate), for speech-to-text. */
export function oggOpus(packets:readonly Uint8Array[],options:{channels?:1|2;serial?:number}={}):Buffer{
 const channels=options.channels??2,serial=options.serial??0x41474f53;
 const head=Buffer.alloc(19);
 head.write('OpusHead',0,'latin1');head[8]=1;head[9]=channels;head.writeUInt16LE(0,10);head.writeUInt32LE(48000,12);head.writeInt16LE(0,16);head[18]=0;
 const vendor=Buffer.from('AgentOS','utf8');
 const tags=Buffer.alloc(8+4+vendor.length+4);
 tags.write('OpusTags',0,'latin1');tags.writeUInt32LE(vendor.length,8);vendor.copy(tags,12);tags.writeUInt32LE(0,12+vendor.length);
 const pages=[oggPage(serial,0,0n,0x02,[head.length],head),oggPage(serial,1,0n,0,[tags.length],tags)];
 let sequence=2,granule=0n,segments:number[]=[],bodies:Buffer[]=[];
 const flush=(last:boolean)=>{
  if(!segments.length&&!last)return;
  pages.push(oggPage(serial,sequence++,granule,last?0x04:0,segments,Buffer.concat(bodies)));
  segments=[];bodies=[];
 };
 packets.forEach((packet,index)=>{
  const lacing:number[]=[];
  let left=packet.byteLength;
  while(left>=255){lacing.push(255);left-=255;}
  lacing.push(left);
  if(segments.length+lacing.length>255)flush(false);
  segments.push(...lacing);bodies.push(Buffer.from(packet));
  granule+=BigInt(opusPacketSamples(packet));
  if(index===packets.length-1)flush(true);
 });
 if(!packets.length)flush(true);
 return Buffer.concat(pages);
}

/** The packets of an Ogg file (first logical stream), without the OpusHead and OpusTags headers. */
export function oggPackets(data:Uint8Array):Buffer[]{
 const view=Buffer.from(data.buffer,data.byteOffset,data.byteLength),packets:Buffer[]=[];
 let at=0,partial:Buffer[]=[];
 while(at+27<=view.length&&view.toString('latin1',at,at+4)==='OggS'){
  const count=view[at+26]!,lacing=view.subarray(at+27,at+27+count);
  let body=at+27+count;
  for(const size of lacing){
   partial.push(view.subarray(body,body+size));body+=size;
   if(size<255){packets.push(Buffer.concat(partial));partial=[];}
  }
  at=body;
 }
 return packets.filter(packet=>!packet.subarray(0,8).equals(Buffer.from('OpusHead'))&&!packet.subarray(0,8).equals(Buffer.from('OpusTags')));
}

// ---- CAF (Core Audio Format, what afconvert writes) ----

/** The Opus packets of a CAF file (format 'opus'), read with its packet table. */
export function cafPackets(data:Uint8Array):Buffer[]{
 const view=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
 if(view.toString('latin1',0,4)!=='caff')throw new Error('CAF 파일이 아닙니다');
 let at=8,format='',bytesPerPacket=0,framesPerPacket=0,table:Buffer|undefined,audio:Buffer|undefined;
 while(at+12<=view.length){
  const type=view.toString('latin1',at,at+4),size=Number(view.readBigInt64BE(at+4)),body=at+12;
  const end=size<0?view.length:Math.min(view.length,body+size);
  if(type==='desc'){format=view.toString('latin1',body+8,body+12);bytesPerPacket=view.readUInt32BE(body+16);framesPerPacket=view.readUInt32BE(body+20);}
  else if(type==='pakt')table=view.subarray(body,end);
  else if(type==='data')audio=view.subarray(body+4,end);
  if(size<0)break;
  at=end;
 }
 if(format!=='opus')throw new Error('CAF에 Opus 음성이 없습니다('+(format||'?')+')');
 if(!audio)throw new Error('CAF에 data가 없습니다');
 if(bytesPerPacket){const packets:Buffer[]=[];for(let offset=0;offset+bytesPerPacket<=audio.length;offset+=bytesPerPacket)packets.push(audio.subarray(offset,offset+bytesPerPacket));return packets;}
 if(!table)throw new Error('CAF 패킷 표가 없습니다');
 const count=Number(table.readBigInt64BE(0));
 let cursor=24,offset=0;
 const varint=()=>{let value=0;for(let guard=0;guard<5&&cursor<table!.length;guard++){const byte=table![cursor++]!;value=value*128+(byte&0x7f);if(!(byte&0x80))return value;}throw new Error('CAF 패킷 표가 잘렸습니다');};
 const packets:Buffer[]=[];
 for(let index=0;index<count;index++){
  const size=varint();
  if(!framesPerPacket)varint();
  if(offset+size>audio.length)break;
  packets.push(audio.subarray(offset,offset+size));offset+=size;
 }
 return packets;
}

// ---- Encoders ----

export interface OpusEncoderTool {kind:'ffmpeg'|'afconvert';file:string}
/** Turns an audio file (mp3, m4a, wav …) into 48 kHz stereo Opus packets. */
export interface VoiceOpusEncoder {
 /** The tool that would be used, or null with none (the voice channel then only listens). */
 tool():Promise<OpusEncoderTool|null>;
 encode(audio:{data:Uint8Array;name:string},signal?:AbortSignal):Promise<Buffer[]>;
}
export const noEncoderMessage='Opus 인코더가 없습니다: ffmpeg를 설치하세요(brew install ffmpeg / sudo dnf install ffmpeg-free / sudo apt install ffmpeg). macOS에서는 기본 afconvert를 씁니다.';

const runTool=(file:string,args:string[],options:{path:string;cwd:string;signal?:AbortSignal|undefined})=>new Promise<void>((resolve,reject)=>{
 execFile(file,args,{env:{PATH:options.path,HOME:homedir(),LANG:'en_US.UTF-8'},cwd:options.cwd,timeout:120_000,maxBuffer:4*1024*1024,...options.signal?{signal:options.signal}:{}},error=>error?reject(error):resolve());
});

/** ffmpeg (PATH, /opt/homebrew/bin, /usr/local/bin) first, else afconvert on macOS. */
export class LocalOpusEncoder implements VoiceOpusEncoder {
 constructor(readonly options:{path?:string;platform?:NodeJS.Platform}={}){}
 private get path(){return this.options.path??[process.env.PATH??'','/opt/homebrew/bin','/usr/local/bin','/usr/bin'].filter(Boolean).join(delimiter);}
 private async which(name:string){
  for(const directory of this.path.split(delimiter).filter(Boolean)){
   const file=join(directory,name);
   try{await access(file,constants.X_OK);if((await stat(file)).isFile())return file;}catch{/* next */}
  }
  return null;
 }
 async tool():Promise<OpusEncoderTool|null>{
  const ffmpeg=await this.which('ffmpeg');if(ffmpeg)return {kind:'ffmpeg',file:ffmpeg};
  if((this.options.platform??process.platform)==='darwin'){const afconvert=await this.which('afconvert');if(afconvert)return {kind:'afconvert',file:afconvert};}
  return null;
 }
 async encode(audio:{data:Uint8Array;name:string},signal?:AbortSignal):Promise<Buffer[]>{
  const tool=await this.tool();
  if(!tool)throw new Error(noEncoderMessage);
  const directory=join(tmpdir(),'agentos-opus-'+randomUUID());
  await mkdir(directory,{recursive:true,mode:0o700});
  try{
   const extension=/\.([a-z0-9]{1,5})$/i.exec(audio.name)?.[1]?.toLowerCase()??'bin';
   const input=join(directory,'in.'+extension);
   await writeFile(input,audio.data,{mode:0o600});
   if(tool.kind==='ffmpeg'){
    const output=join(directory,'out.ogg');
    await runTool(tool.file,['-hide_banner','-loglevel','error','-y','-i',input,'-vn','-c:a','libopus','-ar','48000','-ac','2','-b:a','64k','-frame_duration','20','-application','voip','-f','ogg',output],{path:this.path,cwd:directory,signal});
    return oggPackets(await readFile(output));
   }
   const output=join(directory,'out.caf');
   await runTool(tool.file,['-f','caff','-d','opus@48000','-c','2',input,output],{path:this.path,cwd:directory,signal});
   return cafPackets(await readFile(output));
  }finally{await rm(directory,{recursive:true,force:true});}
 }
}
