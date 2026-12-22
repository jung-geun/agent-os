/*
 * ZIP for the artifact windows (docs/artifacts.md): writing (downloads, Office files) and reading (an imported XLSX). Reading treats the
 * file as hostile: nothing is unpacked to a disk, declared sizes are never believed, and every limit is checked before and while inflating.
 */
const crcTable=Uint32Array.from({length:256},(_,index)=>{let value=index;for(let bit=0;bit<8;bit++)value=value&1?0xedb88320^(value>>>1):value>>>1;return value>>>0;});
const crc32=(bytes:Uint8Array)=>{let value=0xffffffff;for(const byte of bytes)value=crcTable[(value^byte)&255]!^(value>>>8);return (value^0xffffffff)>>>0;};
const concat=(parts:readonly Uint8Array[],size:number)=>{const out=new Uint8Array(size);let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};

/** A ZIP stored without compression, with a fixed date (1980-01-01): the same files always give the same bytes. */
export function writeZip(files:readonly (readonly [path:string,content:string|Uint8Array])[]):Uint8Array<ArrayBuffer>{
 const encoder=new TextEncoder(),parts:Uint8Array[]=[],central:Uint8Array[]=[];
 let offset=0;
 const header=(signature:number,name:Uint8Array,data:Uint8Array,crc:number,extra:number)=>{
  const bytes=new Uint8Array(extra?46:30),view=new DataView(bytes.buffer),at=extra?6:4;
  view.setUint32(0,signature,true);
  if(extra)view.setUint16(4,20,true);
  view.setUint16(at,20,true);view.setUint16(at+2,0x800,true);view.setUint16(at+8,0x21,true);
  view.setUint32(at+10,crc,true);view.setUint32(at+14,data.length,true);view.setUint32(at+18,data.length,true);view.setUint16(at+22,name.length,true);
  return {bytes,view};
 };
 for(const [path,content] of files){
  const name=encoder.encode(path),data=typeof content==='string'?encoder.encode(content):content,crc=crc32(data);
  parts.push(header(0x04034b50,name,data,crc,0).bytes,name,data);
  const entry=header(0x02014b50,name,data,crc,1);entry.view.setUint32(42,offset,true);
  central.push(entry.bytes,name);
  offset+=30+name.length+data.length;
 }
 const centralSize=central.reduce((sum,part)=>sum+part.length,0),end=new Uint8Array(22),view=new DataView(end.buffer);
 view.setUint32(0,0x06054b50,true);view.setUint16(8,files.length,true);view.setUint16(10,files.length,true);view.setUint32(12,centralSize,true);view.setUint32(16,offset,true);
 return concat([...parts,...central,end],offset+centralSize+22);
}

export const zipLimits={fileBytes:10*1024*1024,entries:2_000,entryBytes:30*1024*1024,totalBytes:60*1024*1024,ratio:200} as const;
export class ImportProblem extends Error{}
const refuse=(message:string):never=>{throw new ImportProblem(message);};
/** A plain relative name: no `..`, no absolute path, no drive, no backslash, no control character. */
export const safeZipName=(name:string)=>name.length>0&&name.length<=500&&!/[\u0000-\u001f\\:]/.test(name)&&!name.startsWith('/')&&name.replace(/\/$/,'').split('/').every(part=>part!==''&&part!=='.'&&part!=='..');

export interface ZipArchive {names:readonly string[];has(name:string):boolean;read(name:string):Promise<Uint8Array>}
export function openZip(bytes:Uint8Array,limits:{[K in keyof typeof zipLimits]:number}=zipLimits):ZipArchive{
 if(bytes.length>limits.fileBytes)refuse('파일은 '+Math.floor(limits.fileBytes/1024/1024)+' MB까지 가져올 수 있습니다.');
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),broken=()=>refuse('ZIP 구조가 올바르지 않은 파일입니다.');
 let end=-1;
 for(let at=bytes.length-22;at>=0&&at>=bytes.length-22-65_535;at--)if(view.getUint32(at,true)===0x06054b50&&at+22+view.getUint16(at+20,true)===bytes.length){end=at;break;}
 if(end<0)broken();
 const count=view.getUint16(end+10,true),size=view.getUint32(end+12,true),start=view.getUint32(end+16,true);
 if(view.getUint16(end+4,true)||view.getUint16(end+6,true)||view.getUint16(end+8,true)!==count)refuse('여러 조각으로 나뉜 ZIP은 읽지 않습니다.');
 if(count===0xffff||start===0xffffffff||size===0xffffffff)refuse('ZIP64 형식은 읽지 않습니다.');
 if(count>limits.entries)refuse('압축 파일 안의 항목이 너무 많습니다 ('+count.toLocaleString('ko-KR')+'개, 최대 '+limits.entries.toLocaleString('ko-KR')+'개).');
 if(start+size>end)broken();
 interface Entry {name:string;method:number;crc:number;packed:number;unpacked:number;from:number}
 const entries=new Map<string,Entry>(),seen=new Set<string>(),spans:[number,number][]=[];
 let at=start,total=0;
 for(let index=0;index<count;index++){
  if(at+46>start+size||view.getUint32(at,true)!==0x02014b50)broken();
  const flags=view.getUint16(at+8,true),method=view.getUint16(at+10,true),crc=view.getUint32(at+16,true),packed=view.getUint32(at+20,true),unpacked=view.getUint32(at+24,true),nameLength=view.getUint16(at+28,true),local=view.getUint32(at+42,true);
  if(at+46+nameLength>start+size)broken();
  let name='';try{name=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(at+46,at+46+nameLength));}catch{refuse('압축 파일 안에 읽을 수 없는 이름이 있습니다.');}
  if(!safeZipName(name))refuse('압축 파일 안에 허용하지 않는 경로가 있습니다: '+JSON.stringify(name.slice(0,80)));
  if(seen.has(name.toLowerCase()))refuse('압축 파일 안에 같은 이름이 두 번 있습니다: '+name.slice(0,80));
  seen.add(name.toLowerCase());
  if(flags&0x41)refuse('암호가 걸린 파일은 읽지 않습니다.');
  if(method!==0&&method!==8)refuse('지원하지 않는 압축 방식입니다.');
  if(unpacked>limits.entryBytes||(total+=unpacked)>limits.totalBytes||unpacked>1024*1024&&unpacked>packed*limits.ratio)refuse('압축을 풀면 너무 커지는 파일입니다.');
  if(local+30>start||view.getUint32(local,true)!==0x04034b50)broken();
  const from=local+30+view.getUint16(local+26,true)+view.getUint16(local+28,true);
  if(from+packed>start)broken();
  spans.push([local,from+packed]);
  entries.set(name,{name,method,crc,packed,unpacked,from});
  at+=46+nameLength+view.getUint16(at+30,true)+view.getUint16(at+32,true);
 }
 // Entries that share bytes are how a small file unpacks to a huge one.
 spans.sort((a,b)=>a[0]-b[0]);
 if(spans.some((span,index)=>index>0&&span[0]<spans[index-1]![1]))refuse('압축 파일 안의 항목이 서로 겹칩니다.');
 let spent=0;
 return {
  names:[...entries.keys()],has:name=>entries.has(name),
  async read(name){
   const entry=entries.get(name);
   if(!entry)return refuse('파일 안에 '+name+'이(가) 없습니다.');
   const packed=bytes.subarray(entry.from,entry.from+entry.packed);
   let data=packed;
   if(entry.method===8){
    const parts:Uint8Array[]=[];let size=0;
    const reader=new Blob([packed as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    try{
     for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.length;
      // More than was declared, or than all entries together may take: stop here, whatever is still to come.
      if(size>entry.unpacked||spent+size>limits.totalBytes){void reader.cancel().catch(()=>undefined);refuse('압축을 풀면 표시된 크기보다 커지는 파일입니다.');}
      parts.push(value);
     }
    }catch(error){if(error instanceof ImportProblem)throw error;broken();}
    data=concat(parts,size);
   }
   spent+=data.length;
   if(spent>limits.totalBytes)refuse('압축을 풀면 너무 커지는 파일입니다.');
   if(data.length!==entry.unpacked||crc32(data)!==entry.crc)refuse('손상된 파일입니다 ('+name+').');
   return data;
  },
 };
}
