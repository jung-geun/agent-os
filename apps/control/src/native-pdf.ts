import {execFile} from 'node:child_process';
import {access,constants,lstat,open} from 'node:fs/promises';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';

/*
 * Text of a PDF without any new dependency: macOS PDFKit through JXA (`osascript -l JavaScript`, ObjC.import('PDFKit')), and where
 * that is not available or fails, poppler's `pdftotext` (with `pdfinfo` for the page count and metadata) when it is installed.
 * The path is decided by the caller (the file tools' path policy, native-agent-tools.ts). Every run has a time limit and an
 * output limit; the PDF is only read, never executed or changed.
 */

export const pdfLimits={defaultChars:40_000,maxChars:200_000,minChars:500,timeoutMs:60_000} as const;
export interface PdfReadOptions {
 /** First page to read (1-based, default 1). */
 from?:number|undefined;
 /** Last page to read (default: as far as maxChars reaches). */
 to?:number|undefined;
 maxChars?:number|undefined;
 timeoutMs?:number|undefined;
 /** Programs to use; null turns one off (tests). Default: /usr/bin/osascript on macOS, pdftotext/pdfinfo found on PATH. */
 osascript?:string|null|undefined;
 pdftotext?:string|null|undefined;
 pdfinfo?:string|null|undefined;
}
export interface PdfPage {page:number;text:string}
export interface PdfText {
 path:string;engine:'pdfkit'|'pdftotext';pages:number;metadata:Record<string,string>;
 /** The pages read (in order); the last may be cut at maxChars. */
 read:PdfPage[];
 /** Whether maxChars stopped the reading before `to` (or the end). */
 truncated:boolean;
 /** The page to continue with (from), or null when nothing is left in the asked range. */
 nextPage:number|null;
 /** A page maxChars cut in the middle (only its start was read), or null. */
 cutPage:number|null;
}

/** Runs in osascript: argv = path, from, to (0 = to the end), maxChars. Prints one JSON object. */
const jxa=`ObjC.import('Foundation');ObjC.import('PDFKit');
function run(argv){
 const path=argv[0],from=Math.max(1,Number(argv[1])||1),wanted=Number(argv[2])||0,max=Number(argv[3])||40000;
 const doc=$.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path));
 if(!doc||doc.isNil())return JSON.stringify({error:'open'});
 if(doc.isLocked)return JSON.stringify({error:'locked'});
 const pages=Number(doc.pageCount),meta={},attrs=doc.documentAttributes;
 if(attrs&&!attrs.isNil()){const keys=attrs.allKeys;for(let i=0;i<Number(keys.count);i++){const key=ObjC.unwrap(keys.objectAtIndex(i)),value=attrs.objectForKey(key);
  try{meta[key]=value.isKindOfClass($.NSString)?ObjC.unwrap(value):value.isKindOfClass($.NSArray)?ObjC.deepUnwrap(value).map(String).join(', '):ObjC.unwrap(value.description);}catch(e){}}}
 const to=Math.min(pages,wanted>0?wanted:pages),read=[];let used=0,truncated=false,next=null,cut=null;
 for(let page=from;page<=to;page++){
  if(used>=max){truncated=true;next=page;break;}
  const item=doc.pageAtIndex(page-1);let text='';
  if(item&&!item.isNil()){const value=item.string;if(value&&!value.isNil())text=ObjC.unwrap(value);}
  text=String(text||'');
  if(used+text.length>max){read.push({page,text:text.slice(0,max-used)});used=max;truncated=true;cut=page;next=page<to?page+1:null;break;}
  read.push({page,text});used+=text.length;
 }
 return JSON.stringify({pages,meta,read,truncated,next,cut});
}`;

function run(file:string,args:string[],timeoutMs:number,maxBuffer:number,env:NodeJS.ProcessEnv=process.env):Promise<string>{
 return new Promise((done,fail)=>execFile(file,args,{timeout:timeoutMs,maxBuffer,encoding:'utf8',env,killSignal:'SIGKILL'},(error,stdout,stderr)=>{
  if(error)fail(Object.assign(new Error((stderr||error.message).trim().slice(0,500)),{cause:error}));
  else done(stdout);
 }));
}
async function executable(path:string){return access(path,constants.X_OK).then(()=>true,()=>false);}
/** A program on PATH or in the usual Homebrew/system places. */
export async function findProgram(name:string):Promise<string|null>{
 const dirs=[...(process.env.PATH??'').split(':').filter(Boolean),'/opt/homebrew/bin','/usr/local/bin','/usr/bin'];
 for(const dir of [...new Set(dirs)])if(await executable(join(dir,name)))return join(dir,name);
 return null;
}

/** Whether the bytes are a PDF: `%PDF-` within the first KB (some files carry a few junk bytes before it). */
async function isPdf(path:string){
 const handle=await open(path,'r');
 try{const buffer=Buffer.alloc(1024),{bytesRead}=await handle.read(buffer,0,1024,0);return buffer.subarray(0,bytesRead).includes('%PDF-');}finally{await handle.close();}
}

async function viaPdfKit(osascript:string,path:string,from:number,to:number|undefined,maxChars:number,timeoutMs:number):Promise<Omit<PdfText,'path'|'engine'>>{
 const out=await run(osascript,['-l','JavaScript','-e',jxa,path,String(from),String(to??0),String(maxChars)],timeoutMs,maxChars*8+1024*1024,{PATH:'/usr/bin:/bin',HOME:process.env.HOME??'/',LANG:'en_US.UTF-8'});
 const parsed=JSON.parse(out.trim()) as {error?:string;pages:number;meta:Record<string,string>;read:PdfPage[];truncated:boolean;next:number|null;cut:number|null};
 if(parsed.error==='locked')throw new AppError('invalid_input','암호로 잠긴 PDF라 텍스트를 읽을 수 없습니다: '+path,422);
 if(parsed.error)throw new Error('PDFKit could not open the file');
 return {pages:parsed.pages,metadata:parsed.meta,read:parsed.read,truncated:parsed.truncated,nextPage:parsed.next,cutPage:parsed.cut??null};
}

async function viaPdftotext(pdftotext:string,pdfinfo:string|null,path:string,from:number,to:number|undefined,maxChars:number,timeoutMs:number):Promise<Omit<PdfText,'path'|'engine'>>{
 const metadata:Record<string,string>={};let pages=0;
 if(pdfinfo){
  const info=await run(pdfinfo,['-enc','UTF-8',path],timeoutMs,1024*1024).catch(()=>'');
  for(const line of info.split('\n')){
   const match=/^([A-Za-z ]+):\s+(.*)$/.exec(line);if(!match)continue;
   if(match[1]==='Pages')pages=Number(match[2])||0;
   else if(['Title','Author','Subject','Keywords','Creator','Producer','CreationDate','ModDate'].includes(match[1]!)&&match[2]!.trim())metadata[match[1]!]=match[2]!.trim();
  }
 }
 const last=to??(pages||undefined);
 const out=await run(pdftotext,['-enc','UTF-8','-layout','-f',String(from),...last?['-l',String(last)]:[],path,'-'],timeoutMs,maxChars*8+4*1024*1024);
 // pdftotext ends every page with a form feed.
 const texts=out.split('\f');if(texts.length>1&&texts.at(-1)!.trim()==='')texts.pop();
 if(!pages)pages=from-1+texts.length;
 const read:PdfPage[]=[];let used=0,truncated=false,nextPage:number|null=null,cutPage:number|null=null;
 for(const [index,text] of texts.entries()){
  const page=from+index;
  if(used>=maxChars){truncated=true;nextPage=page;break;}
  if(used+text.length>maxChars){read.push({page,text:text.slice(0,maxChars-used)});used=maxChars;truncated=true;cutPage=page;nextPage=index<texts.length-1?page+1:null;break;}
  read.push({page,text});used+=text.length;
 }
 return {pages,metadata,read,truncated,nextPage,cutPage};
}

/** The text of pages `from`..`to` of a PDF, at most maxChars characters, with its page count and metadata. */
export async function readPdf(path:string,options:PdfReadOptions={}):Promise<PdfText>{
 const info=await lstat(path).catch(()=>undefined);
 if(!info?.isFile())throw new AppError('not_found','Not a regular file: '+path,404);
 if(!await isPdf(path))throw new AppError('invalid_input','PDF 파일이 아닙니다(%PDF 서명이 없음): '+path,422);
 const from=Math.max(1,Math.floor(options.from??1)),to=options.to===undefined?undefined:Math.floor(options.to);
 if(to!==undefined&&to<from)throw new AppError('invalid_input','to('+to+')가 from('+from+')보다 작습니다.',422);
 const maxChars=Math.min(pdfLimits.maxChars,Math.max(pdfLimits.minChars,Math.floor(options.maxChars??pdfLimits.defaultChars)));
 const timeoutMs=options.timeoutMs??pdfLimits.timeoutMs;
 const osascript=options.osascript===undefined?(process.platform==='darwin'&&await executable('/usr/bin/osascript')?'/usr/bin/osascript':null):options.osascript;
 const problems:string[]=[];
 if(osascript){
  try{return {path,engine:'pdfkit',...await viaPdfKit(osascript,path,from,to,maxChars,timeoutMs)};}
  catch(error){if(error instanceof AppError)throw error;problems.push('PDFKit: '+(error instanceof Error?error.message:String(error)));}
 }
 const pdftotext=options.pdftotext===undefined?await findProgram('pdftotext'):options.pdftotext;
 if(pdftotext){
  const pdfinfo=options.pdfinfo===undefined?await findProgram('pdfinfo'):options.pdfinfo;
  try{return {path,engine:'pdftotext',...await viaPdftotext(pdftotext,pdfinfo,path,from,to,maxChars,timeoutMs)};}
  catch(error){problems.push('pdftotext: '+(error instanceof Error?error.message:String(error)));}
 }
 if(!osascript&&!pdftotext)throw new AppError('service_unavailable','PDF를 읽을 도구가 없습니다: macOS PDFKit(osascript)도 pdftotext(poppler)도 쓸 수 없습니다. Linux에서는 poppler-utils를 설치하세요(Fedora: sudo dnf install poppler-utils, Debian/Ubuntu: sudo apt install poppler-utils, macOS: brew install poppler). 설치 전까지 PDF 읽기 기능은 꺼져 있습니다.',503);
 throw new AppError('invalid_input','PDF를 읽지 못했습니다('+problems.join('; ').slice(0,600)+'): '+path,422);
}

/** The result as the model reads it: one header, then each page under its own marker, then how to go on. */
export function pdfReport(result:PdfText):string{
 const meta=Object.entries(result.metadata).filter(([key])=>['Title','Author','Subject','Keywords','Creator','Producer','CreationDate','ModDate'].includes(key)).map(([key,value])=>key+': '+value.replace(/\s+/g,' ').slice(0,200));
 const first=result.read[0]?.page,last=result.read.at(-1)?.page;
 const lines=['PDF: '+result.path+' — '+result.pages+'쪽'+(meta.length?' · '+meta.join(' · '):''),first===undefined?'읽은 쪽 없음 (요청한 범위가 문서 밖입니다)':'읽은 쪽: '+first+(last!==first?'–'+last:'')+' / '+result.pages+' ('+result.engine+')'];
 for(const page of result.read)lines.push('','--- '+page.page+'쪽 ---',page.text.trim()||'(이 쪽에는 텍스트가 없습니다 — 스캔한 이미지일 수 있습니다)');
 if(result.read.length&&result.read.every(page=>!page.text.trim()))lines.push('','[텍스트 층이 없는 PDF로 보입니다(스캔 이미지). 글자를 읽으려면 OCR이 필요합니다.]');
 if(result.truncated)lines.push('','[maxChars에 닿아 여기서 멈췄습니다'+(result.cutPage?'('+result.cutPage+'쪽은 앞부분만 읽음; 전체는 maxChars를 늘려 from:'+result.cutPage+')':'')+(result.nextPage?'; 이어 읽으려면 from:'+result.nextPage:'')+']');
 else if(last!==undefined&&last<result.pages)lines.push('','[요청한 범위까지 읽었습니다; 다음 쪽은 from:'+(last+1)+']');
 return lines.join('\n');
}
