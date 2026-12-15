import {crc32,deflateSync} from 'node:zlib';

/** A real PNG (RGBA, 8 bit) of the given size whose pixels come from `pixel`. */
export function makePng(width:number,height:number,pixel:(x:number,y:number)=>[number,number,number,number]=()=>[255,255,255,255]):Buffer{
 const raw=Buffer.alloc((width*4+1)*height);
 for(let y=0;y<height;y++){raw[y*(width*4+1)]=0;for(let x=0;x<width;x++){const [r,g,b,a]=pixel(x,y),o=y*(width*4+1)+1+x*4;raw[o]=r;raw[o+1]=g;raw[o+2]=b;raw[o+3]=a;}}
 const chunk=(type:string,data:Buffer)=>{const head=Buffer.alloc(8);head.writeUInt32BE(data.length,0);head.write(type,4,'ascii');const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4),data]))>>>0,0);return Buffer.concat([head,data,crc]);};
 const header=Buffer.alloc(13);header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=8;header[9]=6;
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
