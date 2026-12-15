import {createReadStream} from 'node:fs';
import {open,stat} from 'node:fs/promises';
import {crc32,createGunzip,inflateRawSync} from 'node:zlib';
import {AppError} from '@agent-os/contracts';
import {agentVaultArchiveLimits,type AgentVaultArchiveFormat} from '@agent-os/contracts/agent-vault';

/*
 * A minimal, defensive reader of the archives an owner uploads for 외부 Vault 가져오기: tar (also gzip-compressed, read as a stream over
 * node:zlib) and ZIP (central directory parsed here, stored and deflate entries only). Nothing here writes a file: the caller decides
 * per entry whether it wants the bytes and stages them itself, with the folder upload's rules. Links and devices are reported as such
 * and never materialised. Names are checked before anything else: an absolute path, `..`, a drive letter or NUL refuses the archive.
 */

export type ArchiveEntryType='file'|'directory'|'symlink'|'hardlink'|'other';
export interface ArchiveEntry {
 /** The entry's path inside the archive, normalised (no `.` or empty segments, no trailing slash); '' for the root itself. */
 name:string;type:ArchiveEntryType;size:number;mtime:number|null;
}
export interface ArchiveVisitor {
 /** Whether the bytes of this file entry are needed (they are skipped otherwise). */
 want(entry:ArchiveEntry):boolean;
 /** Called for every entry in archive order, with its bytes when they were wanted. */
 visit(entry:ArchiveEntry,data:Buffer|null):Promise<void>|void;
}
export type ArchiveLimits={entries:number;expandedBytes:number;ratio:number;ratioFloorBytes:number};

const refuse=(message:string)=>new AppError('invalid_input',message,422);
const decoder=new TextDecoder('utf-8');

/** A safe relative path for an archive entry name, or the archive is refused (absolute paths, `..`, drive letters, NUL). */
export function archiveEntryPath(raw:string,options:{backslashes?:boolean}={}):string{
 if(raw.includes('\0'))throw refuse('압축 파일에 이름에 NUL 문자가 있는 항목이 있어 풀지 않습니다.');
 const name=options.backslashes?raw.replace(/\\/g,'/'):raw;
 if(name.startsWith('/')||/^[A-Za-z]:/.test(name))throw refuse('압축 파일에 절대 경로 항목('+name.slice(0,120)+')이 있어 풀지 않습니다.');
 const parts=name.split('/').filter(part=>part!==''&&part!=='.');
 if(parts.includes('..'))throw refuse('압축 파일에 폴더 밖을 가리키는 항목(..: '+name.slice(0,120)+')이 있어 풀지 않습니다.');
 return parts.join('/');
}

/** The format by the file's first bytes (gzip, ZIP, ustar/GNU tar), or null. */
export async function sniffArchive(file:string):Promise<AgentVaultArchiveFormat|null>{
 const handle=await open(file,'r');
 try{
  const head=Buffer.alloc(512);const {bytesRead}=await handle.read(head,0,512,0);
  if(bytesRead>=2&&head[0]===0x1f&&head[1]===0x8b)return 'tar.gz';
  if(bytesRead>=4&&head.readUInt32LE(0)===0x04034b50||bytesRead>=4&&head.readUInt32LE(0)===0x06054b50)return 'zip';
  if(bytesRead>=262&&head.subarray(257,262).toString('latin1')==='ustar')return 'tar';
  return null;
 }finally{await handle.close();}
}

/** Bytes of a stream, read exactly n at a time; counts what came out of the (decompressing) source. */
class ByteReader {
 private chunks:Buffer[]=[];private length=0;private ended=false;
 private readonly iterator:AsyncIterator<Buffer>;
 constructor(source:AsyncIterable<Buffer>,private readonly onBytes:(bytes:number)=>void){this.iterator=source[Symbol.asyncIterator]();}
 private async fill(n:number){
  while(this.length<n&&!this.ended){
   const next=await this.iterator.next();
   if(next.done){this.ended=true;break;}
   const chunk=Buffer.isBuffer(next.value)?next.value:Buffer.from(next.value as Uint8Array);
   this.onBytes(chunk.length);this.chunks.push(chunk);this.length+=chunk.length;
  }
 }
 /** Exactly n bytes, or null at the end of the stream (fewer bytes left). */
 async read(n:number):Promise<Buffer|null>{
  await this.fill(n);
  if(this.length<n)return null;
  const all=this.chunks.length===1?this.chunks[0]!:Buffer.concat(this.chunks,this.length);
  const out=all.subarray(0,n),rest=all.subarray(n);
  this.chunks=rest.length?[rest]:[];this.length=rest.length;
  return out;
 }
 async skip(n:number):Promise<boolean>{
  while(n>0){
   await this.fill(1);
   if(!this.length)return false;
   const first=this.chunks[0]!;
   if(first.length<=n){this.chunks.shift();this.length-=first.length;n-=first.length;}
   else{this.chunks[0]=first.subarray(n);this.length-=n;n=0;}
  }
  return true;
 }
 async close(){await this.iterator.return?.();}
}

const cString=(buffer:Buffer)=>{const end=buffer.indexOf(0);return decoder.decode(end<0?buffer:buffer.subarray(0,end));};
/** A tar number field: octal text, or GNU base-256 (high bit set). */
function tarNumber(field:Buffer):number{
 if(field[0]!==undefined&&field[0]&0x80){
  let value=field[0]&0x7f;
  for(let index=1;index<field.length;index++)value=value*256+field[index]!;
  return value;
 }
 const text=field.toString('latin1').replace(/\0.*$/s,'').trim();
 if(!text)return 0;
 if(!/^[0-7]+$/.test(text))throw refuse('올바른 tar 파일이 아닙니다 (숫자 칸이 깨져 있음).');
 return parseInt(text,8);
}
/** `<length> key=value\n` records of a pax extended header. */
function paxRecords(data:Buffer):Record<string,string>{
 const out:Record<string,string>={};
 let offset=0;
 while(offset<data.length){
  const space=data.indexOf(0x20,offset);if(space<0)break;
  const length=Number(data.subarray(offset,space).toString('latin1'));
  if(!Number.isInteger(length)||length<=0||offset+length>data.length)break;
  const record=decoder.decode(data.subarray(space+1,offset+length-1)),equals=record.indexOf('=');
  if(equals>0)out[record.slice(0,equals)]=record.slice(equals+1);
  offset+=length;
 }
 return out;
}
const tarType=(flag:string):ArchiveEntryType=>flag==='0'||flag==='\0'||flag==='7'?'file':flag==='5'?'directory':flag==='2'?'symlink':flag==='1'?'hardlink':'other';

function guard(limits:ArchiveLimits,archiveBytes:number){
 return (expanded:number)=>{
  if(expanded>limits.expandedBytes)throw refuse('압축을 풀면 '+(limits.expandedBytes/1024/1024/1024).toFixed(0)+'GB를 넘습니다. 가져올 폴더만 따로 압축하세요.');
  if(expanded>limits.ratioFloorBytes&&expanded>archiveBytes*limits.ratio)throw refuse('압축 비율이 비정상적으로 큽니다(압축 폭탄으로 보임). 이 압축 파일은 풀지 않습니다.');
 };
}

async function walkTar(file:string,gzip:boolean,visitor:ArchiveVisitor,limits:ArchiveLimits):Promise<{entries:number;expanded:number}>{
 const size=(await stat(file)).size,check=guard(limits,size);
 let expanded=0;
 const raw=createReadStream(file,{highWaterMark:256*1024});
 const source=gzip?raw.pipe(createGunzip()):raw;
 const reader=new ByteReader(source as AsyncIterable<Buffer>,bytes=>{expanded+=bytes;if(gzip)check(expanded);});
 let entries=0,pax:Record<string,string>|null=null,longName:string|null=null;
 try{
  for(;;){
   const header=await reader.read(512);
   if(!header)break;
   if(header.every(byte=>byte===0))break;
   let sum=0;for(let index=0;index<512;index++)sum+=index>=148&&index<156?32:header[index]!;
   if(tarNumber(header.subarray(148,156))!==sum)throw refuse('올바른 tar 파일이 아닙니다 (머리글 검사합이 맞지 않음). 압축 파일이 깨졌거나 다른 형식입니다.');
   const flag=String.fromCharCode(header[156]!);
   let size=tarNumber(header.subarray(124,136));
   if(flag==='x'||flag==='g'||flag==='L'||flag==='K'){
    if(size>1024*1024)throw refuse('올바른 tar 파일이 아닙니다 (확장 머리글이 너무 큼).');
    const data=await reader.read(Math.ceil(size/512)*512);
    if(!data)throw refuse('압축 파일이 중간에 끝났습니다. 다시 올리세요.');
    if(flag==='x')pax=paxRecords(data.subarray(0,size));
    else if(flag==='L')longName=cString(data.subarray(0,size));
    continue;
   }
   const prefix=header.subarray(257,262).toString('latin1')==='ustar'?cString(header.subarray(345,500)):'';
   const base=cString(header.subarray(0,100));
   const rawName=pax?.path??longName??(prefix?prefix+'/'+base:base);
   if(pax?.size!==undefined&&/^\d+$/.test(pax.size))size=Number(pax.size);
   const mtime=pax?.mtime!==undefined&&Number.isFinite(Number(pax.mtime))?Math.round(Number(pax.mtime)*1000):tarNumber(header.subarray(136,148))*1000;
   pax=null;longName=null;
   if(++entries>limits.entries)throw refuse('압축 파일 안의 항목이 '+limits.entries.toLocaleString()+'개를 넘습니다. 가져올 폴더만 따로 압축하세요.');
   const type=tarType(flag);
   const entry:ArchiveEntry={name:archiveEntryPath(rawName),type,size:type==='file'?size:0,mtime:mtime>0?mtime:null};
   const padded=Math.ceil(size/512)*512;
   if(type==='file'&&visitor.want(entry)){
    const data=await reader.read(size);
    if(!data)throw refuse('압축 파일이 중간에 끝났습니다. 다시 올리세요.');
    if(!await reader.skip(padded-size))throw refuse('압축 파일이 중간에 끝났습니다. 다시 올리세요.');
    await visitor.visit(entry,Buffer.from(data));
   }else{
    if(!await reader.skip(padded))throw refuse('압축 파일이 중간에 끝났습니다. 다시 올리세요.');
    await visitor.visit(entry,null);
   }
  }
 }catch(error){
  if(error instanceof AppError)throw error;
  const code=(error as NodeJS.ErrnoException).code??'';
  if(/^Z_/.test(code)||/incorrect header|invalid|unexpected end/i.test(error instanceof Error?error.message:''))throw refuse('gzip 압축을 풀지 못했습니다 (파일이 깨졌거나 다른 형식입니다).');
  throw error;
 }finally{await reader.close().catch(()=>undefined);raw.destroy();}
 return {entries,expanded};
}

interface ZipEntry extends ArchiveEntry {flags:number;method:number;crc:number;compressed:number;offset:number}
const dosTime=(time:number,date:number)=>{
 const value=new Date(((date>>9)&0x7f)+1980,((date>>5)&0x0f)-1,date&0x1f,(time>>11)&0x1f,(time>>5)&0x3f,(time&0x1f)*2).getTime();
 return Number.isFinite(value)&&value>0?value:null;
};
async function zipDirectory(handle:import('node:fs/promises').FileHandle,size:number,limits:ArchiveLimits):Promise<{entries:ZipEntry[];directoryOffset:number}>{
 const tailLength=Math.min(size,22+65_535),tail=Buffer.alloc(tailLength);
 await handle.read(tail,0,tailLength,size-tailLength);
 let end=-1;
 for(let index=tailLength-22;index>=0;index--)if(tail.readUInt32LE(index)===0x06054b50){end=index;break;}
 if(end<0)throw refuse('올바른 ZIP 파일이 아닙니다 (끝 목록을 찾지 못함). 파일이 깨졌거나 다른 형식입니다.');
 const disk=tail.readUInt16LE(end+4),count=tail.readUInt16LE(end+10),directorySize=tail.readUInt32LE(end+12),directoryOffset=tail.readUInt32LE(end+16);
 if(disk!==0)throw refuse('여러 조각으로 나뉜 ZIP은 풀 수 없습니다.');
 if(count===0xffff||directorySize===0xffffffff||directoryOffset===0xffffffff)throw refuse('ZIP64 형식(아주 큰 ZIP)은 풀 수 없습니다. 폴더를 직접 고르거나 .tar.gz로 압축하세요.');
 if(count>limits.entries)throw refuse('압축 파일 안의 항목이 '+limits.entries.toLocaleString()+'개를 넘습니다. 가져올 폴더만 따로 압축하세요.');
 if(directoryOffset+directorySize>size)throw refuse('올바른 ZIP 파일이 아닙니다 (목록 위치가 파일 밖). 파일이 깨졌습니다.');
 const directory=Buffer.alloc(directorySize);
 await handle.read(directory,0,directorySize,directoryOffset);
 const entries:ZipEntry[]=[];
 let offset=0;
 for(let index=0;index<count;index++){
  if(offset+46>directory.length||directory.readUInt32LE(offset)!==0x02014b50)throw refuse('올바른 ZIP 파일이 아닙니다 (목록 항목이 깨짐).');
  const madeBy=directory.readUInt16LE(offset+4),flags=directory.readUInt16LE(offset+8),method=directory.readUInt16LE(offset+10);
  const time=directory.readUInt16LE(offset+12),date=directory.readUInt16LE(offset+14),crc=directory.readUInt32LE(offset+16);
  const compressed=directory.readUInt32LE(offset+20),uncompressed=directory.readUInt32LE(offset+24);
  const nameLength=directory.readUInt16LE(offset+28),extraLength=directory.readUInt16LE(offset+30),commentLength=directory.readUInt16LE(offset+32);
  const external=directory.readUInt32LE(offset+38),local=directory.readUInt32LE(offset+42);
  if(offset+46+nameLength>directory.length)throw refuse('올바른 ZIP 파일이 아닙니다 (목록 항목이 깨짐).');
  const rawName=decoder.decode(directory.subarray(offset+46,offset+46+nameLength));
  offset+=46+nameLength+extraLength+commentLength;
  if(compressed===0xffffffff||uncompressed===0xffffffff||local===0xffffffff)throw refuse('ZIP64 형식(아주 큰 ZIP)은 풀 수 없습니다. 폴더를 직접 고르거나 .tar.gz로 압축하세요.');
  let type:ArchiveEntryType=rawName.endsWith('/')||rawName.endsWith('\\')?'directory':'file';
  if(madeBy>>8===3){
   const mode=(external>>>16)&0o170000;
   if(mode===0o120000)type='symlink';
   else if(mode===0o040000)type='directory';
   else if(mode!==0&&mode!==0o100000)type='other';
  }
  entries.push({name:archiveEntryPath(rawName,{backslashes:true}),type,size:type==='file'?uncompressed:0,mtime:dosTime(time,date),flags,method,crc,compressed,offset:local});
 }
 return {entries,directoryOffset};
}
async function walkZip(file:string,visitor:ArchiveVisitor,limits:ArchiveLimits):Promise<{entries:number;expanded:number}>{
 const handle=await open(file,'r');
 try{
  const size=(await handle.stat()).size,check=guard(limits,size);
  const {entries,directoryOffset}=await zipDirectory(handle,size,limits);
  let expanded=0;
  for(const entry of entries){
   if(entry.type!=='file'||!visitor.want(entry)){await visitor.visit(entry,null);continue;}
   if(entry.flags&1)throw refuse('암호가 걸린 ZIP 항목('+entry.name.slice(0,120)+')은 풀 수 없습니다.');
   if(entry.method!==0&&entry.method!==8)throw refuse('ZIP 압축 방식 '+entry.method+'('+entry.name.slice(0,120)+')은 지원하지 않습니다. 저장(stored)·deflate ZIP만 풀 수 있습니다. 폴더를 직접 고르거나 .tar.gz로 압축하세요.');
   if(entry.size>limits.ratioFloorBytes&&entry.size>Math.max(entry.compressed,1)*limits.ratio)throw refuse('압축 비율이 비정상적으로 큽니다(압축 폭탄으로 보임). 이 압축 파일은 풀지 않습니다.');
   expanded+=entry.size;check(expanded);
   const local=Buffer.alloc(30);
   await handle.read(local,0,30,entry.offset);
   if(local.readUInt32LE(0)!==0x04034b50)throw refuse('올바른 ZIP 파일이 아닙니다 (항목 머리글이 깨짐).');
   const start=entry.offset+30+local.readUInt16LE(26)+local.readUInt16LE(28);
   if(start+entry.compressed>directoryOffset)throw refuse('올바른 ZIP 파일이 아닙니다 (항목이 목록과 겹침).');
   const packed=Buffer.alloc(entry.compressed);
   if(entry.compressed)await handle.read(packed,0,entry.compressed,start);
   let data:Buffer;
   if(entry.method===0){
    if(entry.compressed!==entry.size)throw refuse('올바른 ZIP 파일이 아닙니다 (크기가 맞지 않음: '+entry.name.slice(0,120)+').');
    data=packed;
   }else{
    try{data=entry.size===0&&!entry.compressed?Buffer.alloc(0):inflateRawSync(packed,{maxOutputLength:Math.max(entry.size,1)});}
    catch(error){
     if(error instanceof RangeError||(error as NodeJS.ErrnoException).code==='ERR_BUFFER_TOO_LARGE')throw refuse('압축을 풀면 적힌 크기보다 커지는 항목('+entry.name.slice(0,120)+')이 있습니다(압축 폭탄으로 보임). 풀지 않습니다.');
     throw refuse('ZIP 항목('+entry.name.slice(0,120)+')의 압축을 풀지 못했습니다. 파일이 깨졌습니다.');
    }
   }
   if(data.length!==entry.size||(crc32(data)>>>0)!==entry.crc)throw refuse('ZIP 항목('+entry.name.slice(0,120)+')이 손상되었습니다 (크기 또는 CRC가 맞지 않음).');
   await visitor.visit(entry,data);
  }
  return {entries:entries.length,expanded};
 }finally{await handle.close();}
}

/** Reads an archive entry by entry. Throws a 422 AppError with a Korean message for anything unsafe or unsupported. */
export async function walkArchive(file:string,format:AgentVaultArchiveFormat,visitor:ArchiveVisitor,limits:ArchiveLimits=agentVaultArchiveLimits):Promise<{entries:number;expanded:number}>{
 return format==='zip'?walkZip(file,visitor,limits):walkTar(file,format==='tar.gz',visitor,limits);
}
/** Every entry of an archive, without reading file bytes (a ZIP's central directory; one pass over a tar stream). */
export async function listArchive(file:string,format:AgentVaultArchiveFormat,limits:ArchiveLimits=agentVaultArchiveLimits):Promise<ArchiveEntry[]>{
 const entries:ArchiveEntry[]=[];
 await walkArchive(file,format,{want:()=>false,visit:entry=>{entries.push(entry);}},limits);
 return entries;
}
