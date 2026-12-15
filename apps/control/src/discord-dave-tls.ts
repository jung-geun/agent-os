/*
 * The TLS presentation language as MLS uses it (RFC 9420 §2.1, https://www.rfc-editor.org/rfc/rfc9420.html#section-2.1):
 * big-endian integers, `opaque x<V>` and vectors with the variable-size length header of §2.1.2 (QUIC-style 1/2/4-byte varint,
 * the 0b11 prefix is invalid and the shortest encoding is required), `optional<T>` as a presence byte. The DAVE binary voice
 * gateway messages use the same encoding (https://github.com/discord/dave-protocol/blob/main/protocol.md#voice-gateway-opcodes).
 */

export class TlsError extends Error {constructor(message:string){super(message);this.name='TlsError';}}

/** The §2.1.2 length header for a vector of `length` bytes. */
export function varint(length:number):Buffer{
 if(!Number.isInteger(length)||length<0)throw new TlsError('invalid length');
 if(length<0x40)return Buffer.from([length]);
 if(length<0x4000)return Buffer.from([0x40|(length>>8),length&0xff]);
 if(length<0x40000000){const out=Buffer.alloc(4);out.writeUInt32BE((0x80000000|length)>>>0);return out;}
 throw new TlsError('vector too long');
}

export class TlsWriter {
 private readonly parts:Buffer[]=[];
 u8(value:number){this.parts.push(Buffer.from([value&0xff]));return this;}
 u16(value:number){const b=Buffer.alloc(2);b.writeUInt16BE(value);this.parts.push(b);return this;}
 u32(value:number){const b=Buffer.alloc(4);b.writeUInt32BE(value>>>0);this.parts.push(b);return this;}
 u64(value:bigint|number){const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(value));this.parts.push(b);return this;}
 raw(bytes:Uint8Array){this.parts.push(Buffer.from(bytes));return this;}
 /** opaque x<V> */
 opaque(bytes:Uint8Array){this.parts.push(varint(bytes.length),Buffer.from(bytes));return this;}
 /** A vector<V> whose items `each` writes. */
 vector<T>(items:readonly T[],each:(writer:TlsWriter,item:T)=>void){
  const inner=new TlsWriter();
  for(const item of items)each(inner,item);
  return this.opaque(inner.bytes());
 }
 optional<T>(value:T|null|undefined,write:(writer:TlsWriter,value:T)=>void){
  if(value===null||value===undefined)return this.u8(0);
  this.u8(1);write(this,value);return this;
 }
 bytes():Buffer{return Buffer.concat(this.parts);}
}

/** Builds bytes with a writer function. */
export function encode(write:(writer:TlsWriter)=>void):Buffer{const writer=new TlsWriter();write(writer);return writer.bytes();}

export class TlsReader {
 offset=0;
 constructor(readonly buffer:Buffer,private readonly end=buffer.length){}
 static of(bytes:Uint8Array){return new TlsReader(Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength));}
 get remaining(){return this.end-this.offset;}
 private need(count:number){if(this.offset+count>this.end)throw new TlsError('truncated input');}
 u8(){this.need(1);return this.buffer[this.offset++]!;}
 u16(){this.need(2);const v=this.buffer.readUInt16BE(this.offset);this.offset+=2;return v;}
 u32(){this.need(4);const v=this.buffer.readUInt32BE(this.offset);this.offset+=4;return v;}
 u64(){this.need(8);const v=this.buffer.readBigUInt64BE(this.offset);this.offset+=8;return v;}
 raw(count:number){this.need(count);const v=Buffer.from(this.buffer.subarray(this.offset,this.offset+count));this.offset+=count;return v;}
 length(){
  const first=this.u8(),prefix=first>>6;
  if(prefix===0)return first&0x3f;
  if(prefix===1){const v=((first&0x3f)<<8)|this.u8();if(v<0x40)throw new TlsError('non-minimal varint');return v;}
  if(prefix===2){this.need(3);const v=((first&0x3f)*0x1000000)+this.buffer.readUIntBE(this.offset,3);this.offset+=3;if(v<0x4000)throw new TlsError('non-minimal varint');return v;}
  throw new TlsError('invalid varint prefix');
 }
 opaque(){return this.raw(this.length());}
 vector<T>(each:(reader:TlsReader)=>T):T[]{
  const size=this.length();this.need(size);
  const inner=new TlsReader(this.buffer,this.offset+size);inner.offset=this.offset;
  const items:T[]=[];
  while(inner.remaining>0)items.push(each(inner));
  this.offset+=size;
  return items;
 }
 optional<T>(read:(reader:TlsReader)=>T):T|null{
  const present=this.u8();
  if(present===0)return null;
  if(present!==1)throw new TlsError('invalid optional');
  return read(this);
 }
 done(){if(this.remaining!==0)throw new TlsError('trailing bytes');}
}

/** Decodes all of `bytes` with `read` (trailing bytes are an error). */
export function decode<T>(bytes:Uint8Array,read:(reader:TlsReader)=>T):T{const reader=TlsReader.of(bytes);const value=read(reader);reader.done();return value;}
