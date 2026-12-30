import {StudioDocument,StudioSlides,studioLimits,studioFilesBytes} from '@agent-os/contracts/studio';
import {readXml} from './studio-xml.ts';
import {ImportProblem,openZip,zipLimits,type ZipArchive} from './studio-zip.ts';

/* Import into Studio's independent representation, not an Office round-trip editor. Never dereference relationships outside the ZIP. */
const refuse=(message:string):never=>{throw new ImportProblem(message);};
// Studio uses a Markdown subset rather than a literal-text block; punctuation may be interpreted as formatting.
const literal=(value:string)=>value.replace(/\r/g,'');
const part=async(zip:ZipArchive,name:string)=>{
 if(!zip.has(name))return refuse('문서에 필요한 부분이 없습니다: '+name);
 try{return new TextDecoder('utf-8',{fatal:true}).decode(await zip.read(name));}catch(error){if(error instanceof ImportProblem)throw error;return refuse('문서의 글자 인코딩을 읽을 수 없습니다.');}
};
const fits=(entry:string,content:unknown)=>{const text=JSON.stringify(content);if(studioFilesBytes({[entry]:text})>studioLimits.versionBytes)refuse('가져온 내용이 한 버전의 한도를 넘습니다.');return text;};
const notesDoc=['원본은 변경하지 않습니다. 문단의 글자만 가져옵니다. 글꼴·서식·목록 번호·표 구조·머리글/바닥글·주석·그림·차트·도형·수식 등은 보존되지 않습니다. 매크로와 외부 연결은 읽거나 실행하지 않습니다. 글자의 Markdown 기호와 URL은 서식이나 링크로 해석될 수 있습니다. 내보낸 파일은 원본과 다르므로 확인하세요.'];
const notesSlides=['원본은 변경하지 않습니다. 슬라이드의 텍스트 상자와 일부 위치만 가져옵니다. 서식·테마·레이아웃·마스터·이미지·도형·차트·애니메이션·전환·발표자 메모와 그룹 변환은 보존되지 않습니다. 위치가 달라질 수 있습니다. 매크로와 외부 연결은 읽거나 실행하지 않습니다. 글자의 Markdown 기호와 URL은 서식이나 링크로 해석될 수 있습니다. 내보낸 파일을 확인하세요.'];

export async function importDocx(bytes:Uint8Array):Promise<{content:string;notes:string[]}>{
 const zip=openZip(bytes,zipLimits),source=await part(zip,'word/document.xml');
 const blocks:{type:'markdown';text:string}[]=[];let body=false,paragraph=false,reading=false,text='';
 readXml(source,{
  open(name){if(name==='body')body=true;else if(body&&name==='p'){paragraph=true;text='';}else if(paragraph&&name==='t')reading=true;else if(paragraph&&(name==='br'||name==='cr'))text+='\n';else if(paragraph&&name==='tab')text+='\t';},
  text(value){if(reading){text+=value;if(text.length>200_000)refuse('문단이 너무 깁니다.');}},
  close(name){if(name==='t')reading=false;else if(name==='p'&&paragraph){paragraph=false;if(text.trim()){if(blocks.length>=2_000)refuse('문단이 너무 많습니다.');blocks.push({type:'markdown',text:literal(text)});}}else if(name==='body')body=false;},
 });
 if(!blocks.length)refuse('가져올 본문 글자가 없습니다.');
 const doc=StudioDocument.safeParse({blocks});if(!doc.success)refuse('문서가 Studio의 크기 한도를 넘습니다.');
 return {content:fits('document.json',doc.data),notes:notesDoc};
}

/** Only a relative slide part is accepted. No URL or relationship from a slide is opened. */
function slideTarget(target:string):string|null{
 if(/^[a-z][a-z0-9+.-]*:/i.test(target)||/[\\?#%]/.test(target))return null;
 const pieces:string[]=target.startsWith('/')?[]:['ppt'];
 for(const piece of target.replace(/^\//,'').split('/')){if(piece==='..'){if(!pieces.length)return null;pieces.pop();}else if(piece&&piece!=='.')pieces.push(piece);}
 const result=pieces.join('/');return /^ppt\/slides\/[^/]+\.xml$/i.test(result)?result:null;
}
export async function importPptx(bytes:Uint8Array):Promise<{content:string;notes:string[]}>{
 const zip=openZip(bytes,zipLimits),presentation=await part(zip,'ppt/presentation.xml'),rels=await part(zip,'ppt/_rels/presentation.xml.rels');
 const targets=new Map<string,string>();
 readXml(rels,{open(name,a){if(name==='Relationship'&&a.Id&&a.Target&&a.TargetMode?.toLowerCase()!=='external'&&/\/slide$/.test(a.Type??'')){const path=slideTarget(a.Target);if(path)targets.set(a.Id,path);}}});
 const paths:string[]=[];let width=0,height=0;
 readXml(presentation,{open(name,a){if(name==='sldSz'){width=Number(a.cx);height=Number(a.cy);}else if(name==='sldId'){const id=a['r:id']??Object.entries(a).find(([key])=>key.endsWith(':id'))?.[1],path=id&&targets.get(id);if(path)paths.push(path);else refuse('슬라이드 연결을 읽을 수 없습니다.');if(paths.length>300)refuse('슬라이드가 너무 많습니다.');}}});
 if(!paths.length)refuse('가져올 슬라이드가 없습니다.');
 if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0)refuse('슬라이드 크기를 읽을 수 없습니다.');
 const slides:StudioSlides['slides']=[];let total=0;
 for(const path of paths){
  const source=await part(zip,path),elements:StudioSlides['slides'][number]['elements']=[];
  let inShape=false,inText=false,inTransform=false,inTextBody=false,text='',x=NaN,y=NaN,w=NaN,h=NaN;
  readXml(source,{
   open(name,a){
    if(name==='sp'){inShape=true;text='';x=y=w=h=NaN;}
    else if(inShape&&name==='txBody')inTextBody=true;
    else if(inShape&&name==='xfrm')inTransform=true;
    else if(inShape&&inTransform&&name==='off'){x=Number(a.x);y=Number(a.y);}
    else if(inShape&&inTransform&&name==='ext'){w=Number(a.cx);h=Number(a.cy);}
    else if(inShape&&inTextBody&&name==='t')inText=true;
    else if(inShape&&inTextBody&&(name==='br'||name==='p')&&text)text+='\n';
   },
   text(value){if(inText){text+=value;total+=value.length;if(text.length>200_000||total>studioLimits.versionBytes)refuse('슬라이드의 글자가 너무 깁니다.');}},
   close(name){if(name==='t')inText=false;else if(name==='txBody')inTextBody=false;else if(name==='xfrm')inTransform=false;else if(name==='sp'&&inShape){
    inShape=false;if(!text.trim())return;if(elements.length>=200)refuse('슬라이드의 텍스트 상자가 너무 많습니다.');
    const bounded=(value:number,min:number,max:number,fallback:number)=>Number.isFinite(value)?Math.min(max,Math.max(min,value)):fallback;
    elements.push({type:'markdown',x:bounded(x/width*100,-100,200,10),y:bounded(y/height*100,-100,200,10),w:bounded(w/width*100,0,300,80),h:bounded(h/height*100,0,300,20),text:literal(text)});
   }},
  });
  slides.push({layout:'blank',elements});
 }
 const deck=StudioSlides.safeParse({aspect:Math.abs(width/height-4/3)<0.05?'4:3':'16:9',slides});if(!deck.success)refuse('슬라이드가 Studio의 크기 한도를 넘습니다.');
 return {content:fits('slides.json',deck.data),notes:notesSlides};
}
