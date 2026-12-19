import {inflateRawSync} from 'node:zlib';
import {AppError} from '@agent-os/contracts';

/*
 * A small read-only ZIP reader for documents (OOXML docx/pptx/xlsx, HWPX, ODF): the central directory, stored and deflated entries
 * (node:zlib inflateRaw), ZIP64 sizes. Nothing is ever written to disk, so an entry's name is only a key; names that would climb
 * out of a folder (`..`, absolute, drive letters) are left out all the same. Every inflate has an output limit, and what all reads
 * of one archive inflate together is bounded too (zip bombs), as is the number of entries.
 */

export interface ZipLimits {entries:number;entryBytes:number;totalBytes:number}
export const zipLimits:ZipLimits={entries:10_000,entryBytes:64*1024*1024,totalBytes:256*1024*1024};
interface Entry {name:string;method:number;flags:number;compressed:number;size:number;offset:number}

const bomb=(what:string)=>new AppError('invalid_input','압축을 풀면 너무 커지는 파일이라 읽지 않았습니다('+what+'). 압축 폭탄일 수 있습니다.',422);
const broken=(what:string)=>new AppError('invalid_input','ZIP 구조가 손상된 파일입니다('+what+').',422);

/** Whether an entry name stays inside the archive's own tree. */
export function safeEntryName(name:string){
 if(!name||name.includes('\0')||name.includes('\\')||name.startsWith('/')||/^[a-z]:/i.test(name))return false;
 return !name.split('/').some(part=>part==='..');
}

export class ZipReader {
 readonly #entries=new Map<string,Entry>();
 readonly #lower=new Map<string,string>();
 #used=0;
 /** Entries left out because their name would leave the archive's tree. */
 readonly skipped:string[]=[];
 constructor(private readonly data:Buffer,private readonly limits:ZipLimits=zipLimits){
  const end=this.#endRecord();
  let count=data.readUInt16LE(end+10),size=data.readUInt32LE(end+12),offset=data.readUInt32LE(end+16);
  if(count===0xffff||size===0xffffffff||offset===0xffffffff){
   const locator=end-20;
   if(locator<0||data.readUInt32LE(locator)!==0x07064b50)throw broken('ZIP64 위치 정보 없음');
   const record=this.#number(data.readBigUInt64LE(locator+8));
   if(record+56>data.length||data.readUInt32LE(record)!==0x06064b50)throw broken('ZIP64 끝 레코드 없음');
   count=this.#number(data.readBigUInt64LE(record+32));size=this.#number(data.readBigUInt64LE(record+40));offset=this.#number(data.readBigUInt64LE(record+48));
  }
  if(count>limits.entries)throw bomb('항목 '+count+'개, 한도 '+limits.entries+'개');
  if(offset+size>data.length)throw broken('중앙 디렉터리가 파일 밖');
  let at=offset;
  for(let index=0;index<count;index++){
   if(at+46>data.length||data.readUInt32LE(at)!==0x02014b50)throw broken('중앙 디렉터리 항목 '+(index+1));
   const flags=data.readUInt16LE(at+8),method=data.readUInt16LE(at+10);
   let compressed=data.readUInt32LE(at+20),length=data.readUInt32LE(at+24),local=data.readUInt32LE(at+42);
   const nameLength=data.readUInt16LE(at+28),extraLength=data.readUInt16LE(at+30),commentLength=data.readUInt16LE(at+32);
   if(at+46+nameLength+extraLength>data.length)throw broken('항목 이름이 파일 밖');
   // Names are UTF-8 when bit 11 says so, else CP437; documents use ASCII part names either way.
   const name=data.toString(flags&0x800?'utf8':'latin1',at+46,at+46+nameLength);
   // ZIP64 extra field: the 64-bit values, in order, of the fields that are 0xffffffff above.
   let extra=at+46+nameLength;const extraEnd=extra+extraLength;
   while(extra+4<=extraEnd){
    const id=data.readUInt16LE(extra),fieldLength=data.readUInt16LE(extra+2);let field=extra+4;
    if(id===0x0001){
     const next=()=>{if(field+8>extra+4+fieldLength)throw broken('ZIP64 추가 필드');const value=this.#number(data.readBigUInt64LE(field));field+=8;return value;};
     if(length===0xffffffff)length=next();
     if(compressed===0xffffffff)compressed=next();
     if(local===0xffffffff)local=next();
    }
    extra+=4+fieldLength;
   }
   at=extraEnd+commentLength;
   if(name.endsWith('/'))continue;
   if(!safeEntryName(name)){if(this.skipped.length<20)this.skipped.push(name.slice(0,200));continue;}
   this.#entries.set(name,{name,method,flags,compressed,size:length,offset:local});
   this.#lower.set(name.toLowerCase(),name);
  }
 }
 #number(value:bigint){if(value>BigInt(this.data.length)*1024n)throw broken('크기 값이 비정상');return Number(value);}
 #endRecord(){
  const data=this.data;
  if(data.length<22)throw broken('너무 짧음');
  for(let at=data.length-22;at>=Math.max(0,data.length-22-65535);at--)if(data.readUInt32LE(at)===0x06054b50)return at;
  throw broken('끝 레코드 없음');
 }
 names(){return [...this.#entries.keys()];}
 /** The entry's real name, matched without case (OOXML part names ignore case). */
 resolve(name:string){return this.#entries.has(name)?name:this.#lower.get(name.toLowerCase());}
 has(name:string){return this.resolve(name)!==undefined;}
 /** The entry's bytes, or null when the archive has no such entry. */
 read(name:string):Buffer|null{
  const key=this.resolve(name);if(key===undefined)return null;
  const entry=this.#entries.get(key)!,data=this.data;
  if(entry.flags&1)throw new AppError('invalid_input','암호가 걸린 문서(암호화된 ZIP 항목)라 읽을 수 없습니다.',422);
  if(entry.size>this.limits.entryBytes)throw bomb(key+' '+Math.ceil(entry.size/1024/1024)+'MB');
  const room=Math.min(this.limits.entryBytes,this.limits.totalBytes-this.#used);
  if(room<=0||entry.size>room)throw bomb('압축 해제 총량 한도 '+Math.round(this.limits.totalBytes/1024/1024)+'MB');
  if(entry.offset+30>data.length||data.readUInt32LE(entry.offset)!==0x04034b50)throw broken(key+' 로컬 헤더');
  const start=entry.offset+30+data.readUInt16LE(entry.offset+26)+data.readUInt16LE(entry.offset+28);
  if(start+entry.compressed>data.length)throw broken(key+' 데이터가 파일 밖');
  const raw=data.subarray(start,start+entry.compressed);
  let out:Buffer;
  if(entry.method===0)out=Buffer.from(raw);
  else if(entry.method===8){
   try{out=inflateRawSync(raw,{maxOutputLength:Math.max(1,room)});}
   catch(error){
    if((error as {code?:string}).code==='ERR_BUFFER_TOO_LARGE'||error instanceof RangeError)throw bomb(key+': 압축 해제 한도 초과');
    throw broken(key+' 압축 해제 실패');
   }
  }else throw new AppError('invalid_input','지원하지 않는 ZIP 압축 방식('+entry.method+')입니다: '+key,422);
  this.#used+=out.length;
  if(this.#used>this.limits.totalBytes)throw bomb('압축 해제 총량 한도 '+Math.round(this.limits.totalBytes/1024/1024)+'MB');
  return out;
 }
 /** The entry as UTF-8 text (a byte-order mark dropped; UTF-16 when it starts with one), or null. */
 text(name:string):string|null{
  const bytes=this.read(name);if(!bytes)return null;
  if(bytes[0]===0xff&&bytes[1]===0xfe)return bytes.subarray(2).toString('utf16le');
  const text=bytes.toString('utf8');
  return text.charCodeAt(0)===0xfeff?text.slice(1):text;
 }
}

/** Whether the bytes start like a ZIP archive. */
export const isZip=(data:Uint8Array)=>data[0]===0x50&&data[1]===0x4b&&(data[2]===3&&data[3]===4||data[2]===5&&data[3]===6);
