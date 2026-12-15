import {crc32,deflateSync,inflateSync} from 'node:zlib';

/*
 * Dependency-free PNG downscaling for screenshots that go to a model (token budget). Only what screen capture produces is
 * handled: 8-bit RGB or RGBA, not interlaced. Anything else is returned unchanged (null), never guessed at.
 */
const signature=Buffer.from([137,80,78,71,13,10,26,10]);

export interface PngSize {width:number;height:number}
export function pngSize(png:Buffer):PngSize|null{
 if(png.length<33||!png.subarray(0,8).equals(signature)||png.toString('ascii',12,16)!=='IHDR')return null;
 return {width:png.readUInt32BE(16),height:png.readUInt32BE(20)};
}

/** 8-bit RGB/RGBA, non-interlaced PNG to raw pixels; null for anything else. */
export function decodePng(png:Buffer):{width:number;height:number;channels:3|4;pixels:Buffer}|null{
 const size=pngSize(png);if(!size)return null;
 const depth=png[24],color=png[25],interlace=png[28];
 if(depth!==8||(color!==2&&color!==6)||interlace!==0)return null;
 const channels=color===6?4:3,idat:Buffer[]=[];
 for(let offset=8;offset+8<=png.length;){
  const length=png.readUInt32BE(offset),type=png.toString('ascii',offset+4,offset+8);
  if(offset+12+length>png.length)return null;
  if(type==='IDAT')idat.push(png.subarray(offset+8,offset+8+length));
  if(type==='IEND')break;
  offset+=12+length;
 }
 const raw=inflateSync(Buffer.concat(idat)),stride=size.width*channels;
 if(raw.length<(stride+1)*size.height)return null;
 const pixels=Buffer.alloc(stride*size.height);
 for(let y=0;y<size.height;y++){
  const filter=raw[y*(stride+1)]!,line=raw.subarray(y*(stride+1)+1,(y+1)*(stride+1)),out=y*stride,prev=out-stride;
  for(let x=0;x<stride;x++){
   const a=x>=channels?pixels[out+x-channels]!:0,b=y>0?pixels[prev+x]!:0,c=y>0&&x>=channels?pixels[prev+x-channels]!:0;
   let value=line[x]!;
   if(filter===1)value+=a;else if(filter===2)value+=b;else if(filter===3)value+=(a+b)>>1;
   else if(filter===4){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);value+=pa<=pb&&pa<=pc?a:pb<=pc?b:c;}
   else if(filter!==0)return null;
   pixels[out+x]=value&255;
  }
 }
 return {...size,channels,pixels};
}

function chunk(type:string,data:Buffer){
 const head=Buffer.alloc(8);head.writeUInt32BE(data.length,0);head.write(type,4,'ascii');
 const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4),data]))>>>0,0);
 return Buffer.concat([head,data,crc]);
}
/** RGB PNG; each row takes the cheaper of the None/Sub/Up filters. */
function encode(width:number,height:number,rgb:Buffer):Buffer{
 const stride=width*3,raw=Buffer.alloc((stride+1)*height),candidate=Buffer.alloc(stride);
 for(let y=0;y<height;y++){
  const row=rgb.subarray(y*stride,(y+1)*stride),prev=y>0?rgb.subarray((y-1)*stride,y*stride):null;
  let best=0,bestCost=Infinity;
  for(const filter of [0,1,2]){
   if(filter===2&&!prev)continue;
   let cost=0;
   for(let x=0;x<stride;x++){const v=filter===0?row[x]!:filter===1?(row[x]!-(x>=3?row[x-3]!:0))&255:(row[x]!-prev![x]!)&255;cost+=v<128?v:256-v;}
   if(cost<bestCost){bestCost=cost;best=filter;}
  }
  raw[y*(stride+1)]=best;
  for(let x=0;x<stride;x++)candidate[x]=best===0?row[x]!:best===1?(row[x]!-(x>=3?row[x-3]!:0))&255:(row[x]!-prev![x]!)&255;
  candidate.copy(raw,y*(stride+1)+1);
 }
 const header=Buffer.alloc(13);header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
 return Buffer.concat([signature,chunk('IHDR',header),chunk('IDAT',deflateSync(raw,{level:6})),chunk('IEND',Buffer.alloc(0))]);
}

/**
 * Fits a PNG into maxWidth×maxHeight (aspect kept, area average). Returns null when it already fits or the format is not one this
 * handles; the caller then keeps the original.
 */
export function downscalePng(png:Buffer,maxWidth:number,maxHeight:number):{png:Buffer;width:number;height:number}|null{
 const size=pngSize(png);
 if(!size||size.width<=maxWidth&&size.height<=maxHeight)return null;
 const image=decodePng(png);if(!image)return null;
 const scale=Math.min(maxWidth/image.width,maxHeight/image.height);
 const width=Math.max(1,Math.round(image.width*scale)),height=Math.max(1,Math.round(image.height*scale));
 const out=Buffer.alloc(width*height*3),{channels,pixels}=image;
 for(let ty=0;ty<height;ty++){
  const y0=Math.floor(ty*image.height/height),y1=Math.max(y0+1,Math.floor((ty+1)*image.height/height));
  for(let tx=0;tx<width;tx++){
   const x0=Math.floor(tx*image.width/width),x1=Math.max(x0+1,Math.floor((tx+1)*image.width/width));
   let r=0,g=0,b=0,n=0;
   for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){const i=(y*image.width+x)*channels;r+=pixels[i]!;g+=pixels[i+1]!;b+=pixels[i+2]!;n++;}
   const o=(ty*width+tx)*3;out[o]=Math.round(r/n);out[o+1]=Math.round(g/n);out[o+2]=Math.round(b/n);
  }
 }
 return {png:encode(width,height,out),width,height};
}
