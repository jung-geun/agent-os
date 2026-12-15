/*
 * Minimal QR Code encoder (ISO/IEC 18004) for the OTP enrollment QR: byte mode, error correction level M, versions 1-20 (up to 666 bytes),
 * all eight masks with the standard penalty rules. No dependency (package.json may not change). The structure follows Project Nayuki's
 * reference generator (https://www.nayuki.io/page/qr-code-generator-library, MIT). Returns a module matrix (true = dark) that
 * qrSvgPath() turns into one SVG path.
 */
const eccPerBlockM=[-1,10,16,26,18,24,16,18,22,22,26,30,22,22,24,24,28,28,26,26,26];
const blocksM=[-1,1,1,1,2,2,4,4,4,5,5,5,8,9,9,10,10,11,13,14,16];
const maxVersion=20;

function rawDataModules(version:number):number{
 let result=(16*version+128)*version+64;
 if(version>=2){const align=Math.floor(version/7)+2;result-=(25*align-10)*align-55;if(version>=7)result-=36;}
 return result;
}
const dataCodewords=(version:number)=>Math.floor(rawDataModules(version)/8)-eccPerBlockM[version]!*blocksM[version]!;

function gfMultiply(x:number,y:number):number{let z=0;for(let i=7;i>=0;i--){z=(z<<1)^((z>>>7)*0x11d);z^=((y>>>i)&1)*x;}return z&0xff;}
function rsDivisor(degree:number):number[]{
 const result:number[]=new Array(degree-1).fill(0);result.push(1);let root=1;
 for(let i=0;i<degree;i++){for(let j=0;j<result.length;j++){result[j]=gfMultiply(result[j]!,root);if(j+1<result.length)result[j]!^=result[j+1]!;}root=gfMultiply(root,2);}
 return result;
}
function rsRemainder(data:number[],divisor:number[]):number[]{
 const result=divisor.map(()=>0);
 for(const byte of data){const factor=byte^result.shift()!;result.push(0);divisor.forEach((coefficient,index)=>{result[index]!^=gfMultiply(coefficient,factor);});}
 return result;
}

export function qrMatrix(text:string):boolean[][]{
 const bytes=[...new TextEncoder().encode(text)];
 let version=1;
 for(;version<=maxVersion;version++){const countBits=version<10?8:16;if(4+countBits+bytes.length*8<=dataCodewords(version)*8)break;}
 if(version>maxVersion)throw new Error('Text is too long for this QR encoder');
 // Data bits: mode 0100 (byte), length, bytes, terminator, byte padding, pad codewords.
 const bits:number[]=[];const push=(value:number,length:number)=>{for(let i=length-1;i>=0;i--)bits.push((value>>>i)&1);};
 push(4,4);push(bytes.length,version<10?8:16);for(const byte of bytes)push(byte,8);
 const capacity=dataCodewords(version)*8;
 push(0,Math.min(4,capacity-bits.length));push(0,(8-bits.length%8)%8);
 for(let pad=0xec;bits.length<capacity;pad^=0xec^0x11)push(pad,8);
 const data:number[]=[];for(let i=0;i<bits.length;i+=8)data.push(bits.slice(i,i+8).reduce((value,bit)=>(value<<1)|bit,0));
 // Error correction blocks, interleaved.
 const blockCount=blocksM[version]!,eccLength=eccPerBlockM[version]!,raw=Math.floor(rawDataModules(version)/8);
 const shortBlocks=blockCount-raw%blockCount,shortLength=Math.floor(raw/blockCount),divisor=rsDivisor(eccLength);
 const blocks:number[][]=[];
 for(let i=0,k=0;i<blockCount;i++){const chunk=data.slice(k,k+shortLength-eccLength+(i<shortBlocks?0:1));k+=chunk.length;const ecc=rsRemainder(chunk,divisor);if(i<shortBlocks)chunk.push(0);blocks.push(chunk.concat(ecc));}
 const codewords:number[]=[];
 for(let i=0;i<blocks[0]!.length;i++)blocks.forEach((block,j)=>{if(i!==shortLength-eccLength||j>=shortBlocks)codewords.push(block[i]!);});

 const size=version*4+17;
 const modules=Array.from({length:size},()=>new Array<boolean>(size).fill(false));
 const fixed=Array.from({length:size},()=>new Array<boolean>(size).fill(false));
 const set=(x:number,y:number,dark:boolean)=>{modules[y]![x]=dark;fixed[y]![x]=true;};
 for(let i=0;i<size;i++){set(6,i,i%2===0);set(i,6,i%2===0);}
 for(const [cx,cy] of [[3,3],[size-4,3],[3,size-4]] as const)for(let dy=-4;dy<=4;dy++)for(let dx=-4;dx<=4;dx++){const x=cx+dx,y=cy+dy;if(x>=0&&x<size&&y>=0&&y<size){const distance=Math.max(Math.abs(dx),Math.abs(dy));set(x,y,distance!==2&&distance!==4);}}
 if(version>1){
  const count=Math.floor(version/7)+2,step=Math.floor((version*8+count*3+5)/(count*4-4))*2,positions=[6];
  for(let pos=size-7;positions.length<count;pos-=step)positions.splice(1,0,pos);
  positions.forEach((y,i)=>positions.forEach((x,j)=>{if((i===0&&j===0)||(i===0&&j===count-1)||(i===count-1&&j===0))return;for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)set(x+dx,y+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1);}));
 }
 const drawFormat=(mask:number)=>{
  const value=(0<<3)|mask;let rem=value;for(let i=0;i<10;i++)rem=(rem<<1)^((rem>>>9)*0x537);
  const format=((value<<10)|rem)^0x5412,bit=(i:number)=>((format>>>i)&1)===1;
  for(let i=0;i<=5;i++)set(8,i,bit(i));set(8,7,bit(6));set(8,8,bit(7));set(7,8,bit(8));for(let i=9;i<15;i++)set(14-i,8,bit(i));
  for(let i=0;i<8;i++)set(size-1-i,8,bit(i));for(let i=8;i<15;i++)set(8,size-15+i,bit(i));set(8,size-8,true);
 };
 drawFormat(0);
 if(version>=7){let rem=version;for(let i=0;i<12;i++)rem=(rem<<1)^((rem>>>11)*0x1f25);const value=(version<<12)|rem;for(let i=0;i<18;i++){const dark=((value>>>i)&1)===1,a=size-11+i%3,b=Math.floor(i/3);set(a,b,dark);set(b,a,dark);}}
 // Codewords in the zigzag order, skipping function modules.
 let index=0;
 for(let right=size-1;right>=1;right-=2){
  if(right===6)right=5;
  for(let vertical=0;vertical<size;vertical++)for(let j=0;j<2;j++){
   const x=right-j,upward=((right+1)&2)===0,y=upward?size-1-vertical:vertical;
   if(!fixed[y]![x]&&index<codewords.length*8){modules[y]![x]=((codewords[index>>>3]!>>>(7-(index&7)))&1)===1;index++;}
  }
 }
 const masked=(mask:number,x:number,y:number)=>[(x+y)%2===0,y%2===0,x%3===0,(x+y)%3===0,(Math.floor(x/3)+Math.floor(y/2))%2===0,x*y%2+x*y%3===0,(x*y%2+x*y%3)%2===0,((x+y)%2+x*y%3)%2===0][mask]!;
 const applyMask=(mask:number)=>{for(let y=0;y<size;y++)for(let x=0;x<size;x++)if(!fixed[y]![x]&&masked(mask,x,y))modules[y]![x]=!modules[y]![x];};
 const penalty=()=>{
  let score=0;const lines:string[]=[];
  for(let y=0;y<size;y++)lines.push(modules[y]!.map(dark=>dark?'1':'0').join(''));
  for(let x=0;x<size;x++)lines.push(modules.map(row=>row[x]?'1':'0').join(''));
  for(const line of lines){for(const run of line.match(/0{5,}|1{5,}/g)??[])score+=run.length-2;for(const pattern of ['10111010000','00001011101'])for(let at=line.indexOf(pattern);at>=0;at=line.indexOf(pattern,at+1))score+=40;}
  let dark=0;
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){if(modules[y]![x])dark++;if(x<size-1&&y<size-1){const c=modules[y]![x];if(c===modules[y]![x+1]&&c===modules[y+1]![x]&&c===modules[y+1]![x+1])score+=3;}}
  return score+Math.floor(Math.abs(dark*20-size*size*10)/(size*size))*10;
 };
 let best=0,bestScore=Infinity;
 for(let mask=0;mask<8;mask++){applyMask(mask);drawFormat(mask);const score=penalty();if(score<bestScore){best=mask;bestScore=score;}applyMask(mask);}
 applyMask(best);drawFormat(best);
 return modules;
}

/** One SVG path ("M x y h1 v1 h-1 z" per dark module) for a viewBox of size+2*quiet. */
export function qrSvgPath(matrix:boolean[][],quiet=4):string{
 let path='';
 matrix.forEach((row,y)=>row.forEach((dark,x)=>{if(dark)path+='M'+(x+quiet)+' '+(y+quiet)+'h1v1h-1z';}));
 return path;
}
