/* A picture file as an embedded image of a slide (docs/artifacts.md): checked by its first bytes, made smaller when it is large. */
const kinds:readonly {type:string;starts:readonly number[];at?:number}[]=[{type:'image/png',starts:[0x89,0x50,0x4e,0x47]},{type:'image/jpeg',starts:[0xff,0xd8,0xff]},{type:'image/gif',starts:[0x47,0x49,0x46,0x38]},{type:'image/webp',starts:[0x57,0x45,0x42,0x50],at:8}];
export const pictureType=(bytes:Uint8Array):string|null=>kinds.find(kind=>kind.starts.every((byte,index)=>bytes[(kind.at??0)+index]===byte))?.type??null;
const asData=(bytes:Uint8Array,type:string)=>{let text='';for(let at=0;at<bytes.length;at+=0x8000)text+=String.fromCharCode(...bytes.subarray(at,at+0x8000));return 'data:'+type+';base64,'+btoa(text);};
const keep=400*1024,largest=20*1024*1024;
export async function pictureData(file:File):Promise<{source:string;note:string}>{
 if(file.size>largest)throw new Error('그림은 '+largest/1024/1024+' MB까지 넣을 수 있습니다.');
 const bytes=new Uint8Array(await file.arrayBuffer()),type=pictureType(bytes);
 if(!type)throw new Error('PNG, JPEG, GIF, WebP 그림만 넣을 수 있습니다.');
 if(bytes.length<=keep)return {source:asData(bytes,type),note:''};
 const image=await createImageBitmap(new Blob([bytes],{type})).catch(()=>{throw new Error('그림을 읽지 못했습니다.');}),scale=Math.min(1,1600/Math.max(image.width,image.height)),canvas=document.createElement('canvas');
 canvas.width=Math.max(1,Math.round(image.width*scale));canvas.height=Math.max(1,Math.round(image.height*scale));
 const context=canvas.getContext('2d')!;context.fillStyle='#ffffff';context.fillRect(0,0,canvas.width,canvas.height);context.drawImage(image,0,0,canvas.width,canvas.height);
 const small=await new Promise<Blob|null>(done=>canvas.toBlob(done,'image/jpeg',.85));
 if(!small||small.size>900*1024)throw new Error('그림이 너무 큽니다. 한 버전은 2 MB까지입니다.');
 return {source:asData(new Uint8Array(await small.arrayBuffer()),'image/jpeg'),note:'큰 그림을 '+canvas.width+'×'+canvas.height+' JPEG로 줄여 넣었습니다.'};
}
