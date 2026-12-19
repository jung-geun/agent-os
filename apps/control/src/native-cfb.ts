import {AppError} from '@agent-os/contracts';

/*
 * A small read-only reader of Compound File Binary (OLE2/CFB) containers, the box old HWP (and old Office) files come in:
 * the header, the FAT (with its DIFAT chain), the directory tree and the mini stream. Every chain is followed with a loop guard
 * and a length bound, so a broken or hostile file ends in an error, never in a hang.
 */

const signature=Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]);
const END=0xfffffffe,FREE=0xffffffff,NONE=0xffffffff;
export const isCfb=(data:Uint8Array)=>data.length>=8&&signature.every((byte,index)=>data[index]===byte);
const broken=(what:string)=>new AppError('invalid_input','OLE(CFB) 구조가 손상된 파일입니다('+what+').',422);

interface DirEntry {name:string;type:number;left:number;right:number;child:number;start:number;size:number}

export class CfbReader {
 readonly #streams=new Map<string,DirEntry>();
 readonly #sector:number;readonly #fat:Uint32Array;readonly #miniFat:Uint32Array;readonly #mini:Buffer;readonly #cutoff:number;
 constructor(private readonly data:Buffer,private readonly maxStream=64*1024*1024){
  if(data.length<512||!isCfb(data))throw broken('서명 없음');
  const shift=data.readUInt16LE(0x1e);
  if(shift!==9&&shift!==12)throw broken('섹터 크기 '+shift);
  this.#sector=1<<shift;
  const sectors=Math.ceil((data.length-this.#sector)/this.#sector);
  const fatCount=data.readUInt32LE(0x2c),firstDir=data.readUInt32LE(0x30);
  this.#cutoff=data.readUInt32LE(0x38)||4096;
  const firstMiniFat=data.readUInt32LE(0x3c),miniFatCount=data.readUInt32LE(0x40),firstDifat=data.readUInt32LE(0x44),difatCount=data.readUInt32LE(0x48);
  if(fatCount>sectors+1||difatCount>sectors+1||miniFatCount>sectors+1)throw broken('섹터 수가 비정상');
  // Where the FAT sectors are: 109 in the header, the rest in the DIFAT chain.
  const fatSectors:number[]=[];
  for(let index=0;index<109&&fatSectors.length<fatCount;index++){const id=data.readUInt32LE(0x4c+index*4);if(id!==FREE)fatSectors.push(id);}
  const per=this.#sector/4-1,seen=new Set<number>();
  for(let id=firstDifat,count=0;id!==END&&id!==FREE&&count<difatCount&&fatSectors.length<fatCount;count++){
   if(seen.has(id))throw broken('DIFAT 순환');seen.add(id);
   const block=this.#block(id);
   for(let index=0;index<per&&fatSectors.length<fatCount;index++){const value=block.readUInt32LE(index*4);if(value!==FREE)fatSectors.push(value);}
   id=block.readUInt32LE(per*4);
  }
  const fat=new Uint32Array(fatSectors.length*(this.#sector/4));
  fatSectors.forEach((id,index)=>{const block=this.#block(id);for(let entry=0;entry<this.#sector/4;entry++)fat[index*(this.#sector/4)+entry]=block.length>=entry*4+4?block.readUInt32LE(entry*4):FREE;});
  this.#fat=fat;
  const dir=this.#chain(firstDir,undefined,this.#fat);
  const entries:DirEntry[]=[];
  for(let at=0;at+128<=dir.length;at+=128){
   const nameLength=Math.min(64,dir.readUInt16LE(at+64));
   entries.push({name:dir.toString('utf16le',at,at+Math.max(0,nameLength-2)),type:dir[at+66]!,left:dir.readUInt32LE(at+68),right:dir.readUInt32LE(at+72),child:dir.readUInt32LE(at+76),start:dir.readUInt32LE(at+116),
    // Version 3 files keep only the low 32 bits of a size (the high ones may be junk).
    size:shift===9?dir.readUInt32LE(at+120):Number(dir.readBigUInt64LE(at+120))});
  }
  const root=entries[0];
  if(!root||root.type!==5)throw broken('루트 항목 없음');
  this.#mini=root.size?this.#chain(root.start,root.size,this.#fat):Buffer.alloc(0);
  const miniFat=miniFatCount?this.#chain(firstMiniFat,undefined,this.#fat):Buffer.alloc(0);
  this.#miniFat=new Uint32Array(miniFat.length/4);
  for(let index=0;index<this.#miniFat.length;index++)this.#miniFat[index]=miniFat.readUInt32LE(index*4);
  // The directory is a red-black tree of siblings per storage: walked with a stack, each entry at most once.
  const visited=new Set<number>(),stack:{id:number;prefix:string}[]=[{id:root.child,prefix:''}];
  while(stack.length){
   const {id,prefix}=stack.pop()!;
   if(id===NONE||id>=entries.length||visited.has(id))continue;
   visited.add(id);
   const entry=entries[id]!;
   stack.push({id:entry.left,prefix},{id:entry.right,prefix});
   if(entry.type===1)stack.push({id:entry.child,prefix:prefix+entry.name+'/'});
   else if(entry.type===2)this.#streams.set((prefix+entry.name).toLowerCase(),{...entry,name:prefix+entry.name});
  }
 }
 #block(id:number){
  const at=(id+1)*this.#sector;
  if(id>=0xfffffffa||at>=this.data.length)throw broken('섹터 '+id+'이(가) 파일 밖');
  return this.data.subarray(at,Math.min(this.data.length,at+this.#sector));
 }
 #chain(start:number,size:number|undefined,fat:Uint32Array){
  const parts:Buffer[]=[],seen=new Set<number>();let total=0;
  for(let id=start;id!==END&&id!==FREE;id=fat[id]??END){
   if(seen.has(id)||id>=fat.length)throw broken('섹터 체인');
   seen.add(id);parts.push(this.#block(id));total+=this.#sector;
   if(size!==undefined&&total>=size)break;
   if(total>this.maxStream+this.#sector)throw broken('스트림이 너무 큼');
  }
  const out=Buffer.concat(parts);
  return size===undefined?out:out.subarray(0,size);
 }
 /** Stream paths, such as `BodyText/Section0`. */
 list(){return [...this.#streams.values()].map(entry=>entry.name);}
 has(path:string){return this.#streams.has(path.toLowerCase());}
 /** The stream's bytes (names match without case), or null when there is none. */
 read(path:string):Buffer|null{
  const entry=this.#streams.get(path.toLowerCase());
  if(!entry)return null;
  if(entry.size>this.maxStream)throw new AppError('invalid_input','스트림이 너무 큽니다: '+entry.name,422);
  if(entry.size<this.#cutoff){
   const parts:Buffer[]=[],seen=new Set<number>();let total=0;
   for(let id=entry.start;id!==END&&id!==FREE&&total<entry.size;id=this.#miniFat[id]??END){
    if(seen.has(id)||id>=this.#miniFat.length)throw broken('미니 섹터 체인');
    seen.add(id);
    const at=id*64;if(at+64>this.#mini.length&&at>=this.#mini.length)throw broken('미니 섹터가 밖');
    parts.push(this.#mini.subarray(at,at+64));total+=64;
   }
   const out=Buffer.concat(parts);
   if(out.length<entry.size)throw broken('미니 스트림이 짧음');
   return out.subarray(0,entry.size);
  }
  const out=this.#chain(entry.start,entry.size,this.#fat);
  if(out.length<entry.size)throw broken('스트림이 짧음');
  return out;
 }
}
