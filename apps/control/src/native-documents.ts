import {hostProfile} from './machine-profile.ts';
import {lstat,readFile} from 'node:fs/promises';
import {extname} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {CfbReader,isCfb} from './native-cfb.ts';
import {readHwp} from './native-hwp.ts';
import {readDocx,readHwpx,readOdf,readPptx,readXlsx,type DocPart,type OfficeText} from './native-office.ts';
import {pdfLimits,readPdf,type PdfReadOptions} from './native-pdf.ts';
import {decodeEntities} from './native-xml.ts';
import {isZip,ZipReader} from './native-zip.ts';

/*
 * read_document: the text of a document file, kept in shape (headings, lists, tables as Markdown tables), by part: PDF pages,
 * slides, sheets, HWP/HWPX sections. Nothing new is installed: ZIP formats (docx, pptx, xlsx, hwpx, odt/odp/ods) are read by
 * native-zip.ts + native-xml.ts, old binary HWP by native-cfb.ts + native-hwp.ts, PDF by native-pdf.ts (macOS PDFKit or
 * poppler), plain text as it is (HTML as its text). Files are only read, never run; there are limits on the file size, what a
 * ZIP may inflate to, and the time a read may take.
 */

export type DocumentFormat='pdf'|'docx'|'pptx'|'xlsx'|'hwpx'|'hwp'|'odt'|'odp'|'ods'|'text'|'markdown'|'csv'|'json'|'html';
interface FormatInfo {label:string;unit:string|null;extensions:readonly string[];mimeType:string}
export const documentFormats:Readonly<Record<DocumentFormat,FormatInfo>>={
 pdf:{label:'PDF',unit:'쪽',extensions:['pdf'],mimeType:'application/pdf'},
 docx:{label:'Word(DOCX)',unit:null,extensions:['docx'],mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
 pptx:{label:'PowerPoint(PPTX)',unit:'슬라이드',extensions:['pptx'],mimeType:'application/vnd.openxmlformats-officedocument.presentationml.presentation'},
 xlsx:{label:'Excel(XLSX)',unit:'시트',extensions:['xlsx'],mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},
 hwpx:{label:'한글(HWPX)',unit:'구역',extensions:['hwpx'],mimeType:'application/hwp+zip'},
 hwp:{label:'한글(HWP)',unit:'구역',extensions:['hwp'],mimeType:'application/x-hwp'},
 odt:{label:'OpenDocument 텍스트(ODT)',unit:null,extensions:['odt'],mimeType:'application/vnd.oasis.opendocument.text'},
 odp:{label:'OpenDocument 프레젠테이션(ODP)',unit:'슬라이드',extensions:['odp'],mimeType:'application/vnd.oasis.opendocument.presentation'},
 ods:{label:'OpenDocument 스프레드시트(ODS)',unit:'시트',extensions:['ods'],mimeType:'application/vnd.oasis.opendocument.spreadsheet'},
 text:{label:'텍스트',unit:null,extensions:['txt','text','log'],mimeType:'text/plain'},
 markdown:{label:'Markdown',unit:null,extensions:['md','markdown'],mimeType:'text/markdown'},
 csv:{label:'CSV',unit:null,extensions:['csv','tsv'],mimeType:'text/csv'},
 json:{label:'JSON',unit:null,extensions:['json'],mimeType:'application/json'},
 html:{label:'HTML',unit:null,extensions:['html','htm','xhtml'],mimeType:'text/html'},
};
export const documentLimits={fileBytes:50*1024*1024,defaultChars:40_000,maxChars:200_000,minChars:500,timeoutMs:60_000,
 /** What one read keeps of a document at most (past it, use from/to). */bodyChars:5_000_000,previewChars:1_500,previewTimeoutMs:10_000} as const;
/** The formats as said to people, in one line (the channels' refusal names exactly these). */
export const documentFormatList='PDF·HWP·HWPX·DOCX·PPTX·XLSX·ODT·ODP·ODS·TXT·MD·CSV·JSON·HTML';
const extensionFormat=new Map(Object.entries(documentFormats).flatMap(([format,info])=>info.extensions.map(extension=>[extension,format as DocumentFormat] as const)));
const mimeFormats=new Map<string,DocumentFormat>([
 ...Object.entries(documentFormats).map(([format,info])=>[info.mimeType,format as DocumentFormat] as const),
 ['application/haansofthwp','hwp'],['application/vnd.hancom.hwp','hwp'],['application/x-hwp','hwp'],['application/vnd.hancom.hwpx','hwpx'],['application/haansofthwpx','hwpx'],
 ['text/x-markdown','markdown'],['text/tab-separated-values','csv'],['application/xhtml+xml','html'],['application/x-pdf','pdf'],
]);
const extensionOf=(name:string)=>extname(name).slice(1).toLowerCase();
/**
 * Whether a channel should take this file as a document, from its name and the sender's type (before downloading it; the bytes
 * decide later what it really is). A known extension wins: Discord and Slack often call an HWP file application/octet-stream.
 */
export function documentFormatOf(name:string,mimeType=''):DocumentFormat|null{
 const byName=extensionFormat.get(extensionOf(name));
 if(byName)return byName;
 if(/\.[a-z0-9]{1,8}$/i.test(name))return null;
 return mimeFormats.get(mimeType.split(';')[0]!.trim().toLowerCase())??null;
}
/** Whether a stored attachment (its kept name and sniffed type) is a document read_document reads. */
export function isDocumentAttachment(item:{name:string;mimeType:string}){
 if(item.mimeType.startsWith('image/')||item.mimeType.startsWith('audio/'))return false;
 return documentFormatOf(item.name,item.mimeType)!==null;
}
/** The MIME type a stored document is kept as, from its bytes and name (null: not one of the formats here). */
export function documentMimeType(data:Uint8Array,name:string):string|null{
 const format=extensionFormat.get(extensionOf(name));
 if(!format)return null;
 if(['docx','pptx','xlsx','hwpx','odt','odp','ods'].includes(format))return isZip(data)?documentFormats[format].mimeType:null;
 if(format==='hwp')return isCfb(data)?documentFormats.hwp.mimeType:null;
 return null;
}

export interface DocumentReadOptions {
 /** Bytes already received from a sandbox; its name is display-only, never a local file or cache key. */
 source?:{data:Buffer;pdf:(range:{from:number;to:number|undefined})=>ReturnType<typeof readPdf>};
 /** First part (page, slide, sheet, section; 1-based). */from?:number|undefined;
 /** Last part (default: as far as maxChars reaches). */to?:number|undefined;
 maxChars?:number|undefined;
 /** Characters of the selected text to skip (continue where the last read stopped). */offset?:number|undefined;
 timeoutMs?:number|undefined;
 /** PDF readers (tests). */pdf?:Pick<PdfReadOptions,'osascript'|'pdftotext'|'pdfinfo'>|undefined;
}
export interface DocumentText {
 path:string;format:DocumentFormat;label:string;
 /** What a part is (쪽, 슬라이드, 시트, 구역), null for a document read as one piece. */unit:string|null;
 /** Parts of the whole document (1 for one piece). */parts:number;
 /** First and last part read, null when the range is outside the document. */from:number|null;to:number|null;
 metadata:Record<string,string>;version?:string;engine?:string;
 /** The text read: offset..offset+text.length of the selected range. */text:string;offset:number;
 /** Characters of the selected range as far as it was read (`more` when it goes on past what was read). */total:number;more:boolean;
 /** Where to go on: offset within the same range, or the next part. */nextOffset:number|null;nextFrom:number|null;
 truncated:boolean;notes:string[];
}

class Deadline {
 readonly #end:number;
 constructor(ms:number){this.#end=Date.now()+ms;}
 check=()=>{if(Date.now()>this.#end)throw new AppError('invalid_input','문서를 읽는 데 시간이 너무 오래 걸려 멈췄습니다(시간 제한). from/to로 범위를 좁혀 다시 시도하세요.',422);};
}

function decodeText(data:Buffer){
 if(data[0]===0xef&&data[1]===0xbb&&data[2]===0xbf)return data.subarray(3).toString('utf8');
 if(data[0]===0xff&&data[1]===0xfe)return data.subarray(2).toString('utf16le');
 if(data[0]===0xfe&&data[1]===0xff){const even=Buffer.from(data.subarray(2,2+((data.length-2)&~1)));even.swap16();return even.toString('utf16le');}
 try{return new TextDecoder('utf-8',{fatal:true}).decode(data);}
 // Korean text files saved by older Windows programs are CP949 (WHATWG euc-kr).
 catch{try{return new TextDecoder('euc-kr',{fatal:true}).decode(data);}catch{return new TextDecoder('utf-8').decode(data);}}
}
/** An HTML page's readable text: no scripts or styles, block ends as line breaks, headings and list items marked. */
export function htmlText(html:string){
 return decodeEntities(html
  .replace(/<!--[\s\S]*?-->/g,'')
  .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi,'')
  .replace(/<h([1-6])\b[^>]*>/gi,(_,level:string)=>'\n\n'+'#'.repeat(Number(level))+' ')
  .replace(/<li\b[^>]*>/gi,'\n- ')
  .replace(/<(td|th)\b[^>]*>/gi,' | ')
  .replace(/<br\s*\/?>/gi,'\n')
  .replace(/<\/(p|div|h[1-6]|li|tr|table|section|article|header|footer|ul|ol|blockquote|pre|title)\s*>/gi,'\n')
  .replace(/<[^>]+>/g,'')
  .replace(/&nbsp;/g,' '))
  .replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
}

/** The format from the bytes (signatures, a ZIP's own parts), then the name for plain text; null with a reason when not readable. */
export function detectDocument(data:Buffer,name:string):{format:DocumentFormat;zip?:ZipReader}|{format:null;reason:string}{
 const head=data.subarray(0,1024);
 if(head.includes('%PDF-'))return {format:'pdf'};
 if(isZip(data)){
  const zip=new ZipReader(data);
  const mimetype=zip.has('mimetype')?(zip.text('mimetype')??'').trim():'';
  if(mimetype==='application/hwp+zip'||zip.has('Contents/content.hpf')||zip.has('Contents/section0.xml'))return {format:'hwpx',zip};
  if(mimetype==='application/vnd.oasis.opendocument.text')return {format:'odt',zip};
  if(mimetype==='application/vnd.oasis.opendocument.presentation')return {format:'odp',zip};
  if(mimetype==='application/vnd.oasis.opendocument.spreadsheet')return {format:'ods',zip};
  if(zip.has('word/document.xml'))return {format:'docx',zip};
  if(zip.has('ppt/presentation.xml'))return {format:'pptx',zip};
  if(zip.has('xl/workbook.xml'))return {format:'xlsx',zip};
  return {format:null,reason:'문서가 아닌 ZIP 압축 파일입니다(지원 형식: '+documentFormatList+').'};
 }
 if(isCfb(data)){
  let cfb:CfbReader|undefined;try{cfb=new CfbReader(data);}catch{/* reported below */}
  if(cfb?.has('FileHeader'))return {format:'hwp'};
  if(cfb?.has('EncryptedPackage'))return {format:null,reason:'암호가 걸린 Office 문서라 읽을 수 없습니다. 암호를 푼 뒤 다시 보내 주세요.'};
  const old=cfb?.has('WordDocument')?'Word 97-2003(doc)':cfb?.has('Workbook')||cfb?.has('Book')?'Excel 97-2003(xls)':cfb?.has('PowerPoint Document')?'PowerPoint 97-2003(ppt)':'';
  return {format:null,reason:old?old+' 형식은 읽을 수 없습니다. docx·xlsx·pptx나 PDF로 저장해 보내 주세요.':'알 수 없는 OLE 복합 문서입니다(지원 형식: '+documentFormatList+').'};
 }
 if(data.subarray(0,32).toString('latin1').startsWith('HWP Document File'))return {format:'hwp'};
 const sample=data.subarray(0,65536);
 const utf16=sample[0]===0xff&&sample[1]===0xfe||sample[0]===0xfe&&sample[1]===0xff;
 if(utf16||!sample.includes(0)){
  const byName=extensionFormat.get(extensionOf(name));
  if(byName&&['markdown','csv','json','html','text'].includes(byName))return {format:byName};
  if(/^\s*<(!doctype html|html)\b/i.test(decodeText(sample).slice(0,200)))return {format:'html'};
  return {format:'text'};
 }
 return {format:null,reason:'읽을 수 있는 문서 형식이 아닙니다(지원 형식: '+documentFormatList+').'};
}

interface Extracted {parts:DocPart[];total:number;metadata:Record<string,string>;notes:string[];version?:string;engine?:string;more?:boolean;nextFrom?:number|null}

async function extract(path:string,data:Buffer,name:string,range:{from:number;to:number|undefined},room:number,deadline:Deadline,options:DocumentReadOptions):Promise<{format:DocumentFormat}&Extracted>{
 const found=detectDocument(data,name);
 if(found.format===null)throw new AppError('invalid_input',found.reason+' '+path,422);
 const {format}=found,want=(index:number)=>index>=range.from&&(range.to===undefined||index<=range.to);
 const office=(read:()=>OfficeText)=>{
  try{return read();}
  catch(error){if(error instanceof AppError)throw error;throw new AppError('invalid_input',documentFormats[format].label+' 문서를 읽지 못했습니다('+(error instanceof Error?error.message:String(error)).slice(0,300)+'): '+path,422);}
 };
 const officeOptions={want,check:deadline.check};
 switch(format){
  case 'pdf':{
   const result=options.source?await options.source.pdf(range):await readPdf(path,{from:range.from,to:range.to,maxChars:Math.min(pdfLimits.maxChars,Math.max(pdfLimits.minChars,room)),timeoutMs:options.timeoutMs,...options.pdf});
   const parts=result.read.map(page=>({index:page.page,text:page.text.trim()}));
   const notes=parts.length&&parts.every(part=>!part.text)?['텍스트 층이 없는 PDF로 보입니다(스캔 이미지). 글자를 읽으려면 OCR이 필요합니다.']:[];
   return {format,parts,total:result.pages,metadata:result.metadata,notes,engine:result.engine,more:result.truncated,nextFrom:result.nextPage};
  }
  case 'docx':return {format,...office(()=>readDocx(found.zip!,officeOptions))};
  case 'pptx':return {format,...office(()=>readPptx(found.zip!,officeOptions))};
  case 'xlsx':return {format,...office(()=>readXlsx(found.zip!,officeOptions))};
  case 'hwpx':return {format,...office(()=>readHwpx(found.zip!,officeOptions))};
  case 'odt':case 'odp':case 'ods':return {format,...office(()=>readOdf(found.zip!,format,officeOptions))};
  case 'hwp':{
   const document=readHwp(data,{check:deadline.check});
   const parts=document.sections.map((text,index)=>({index:index+1,text})).filter(part=>want(part.index));
   return {format,parts,total:document.sections.length,metadata:document.metadata,notes:[],version:document.version};
  }
  default:{
   const text=decodeText(data);
   return {format,parts:[{index:1,text:format==='html'?htmlText(text):text}],total:1,metadata:{},notes:[]};
  }
 }
}

/** The selected parts as one text, each part under its own marker when the document has parts. */
function joinParts(format:DocumentFormat,parts:readonly DocPart[],total:number){
 const unit=documentFormats[format].unit;
 // A one-section HWP needs no marker; pages, slides and sheets always have theirs (a sheet's name is in it).
 if(!unit||total<=1&&(format==='hwp'||format==='hwpx'))return parts.map(part=>part.text).join('\n\n');
 return parts.map(part=>{
  const head=format==='pdf'?'--- '+part.index+'쪽 ---':'## '+unit+' '+part.index+(part.title?': '+part.title:'');
  const empty=format==='pdf'?'(이 쪽에는 텍스트가 없습니다 — 스캔한 이미지일 수 있습니다)':'(텍스트 없음)';
  return head+'\n'+(part.text.trim()||empty);
 }).join('\n\n');
}

// The last few reads, so going on with offset does not parse the document again.
const cache=new Map<string,{format:DocumentFormat}&Extracted&{body:string}>();

/** The text of parts from..to of a document, at most maxChars characters from offset, with what it is and how to go on. */
export async function readDocument(path:string,options:DocumentReadOptions={}):Promise<DocumentText>{
 const info=options.source?{size:options.source.data.length,mtimeMs:0,isFile:()=>true}:await lstat(path).catch(()=>undefined);
 if(!info?.isFile())throw new AppError('not_found','Not a regular file: '+path,404);
 if(info.size>documentLimits.fileBytes)throw new AppError('invalid_input','문서가 너무 큽니다('+Math.ceil(info.size/1024/1024)+'MB, 최대 '+documentLimits.fileBytes/1024/1024+'MB): '+path,422);
 if(!info.size)throw new AppError('invalid_input','비어 있는 파일입니다: '+path,422);
 const from=Math.max(1,Math.floor(options.from??1)),to=options.to===undefined?undefined:Math.floor(options.to);
 if(to!==undefined&&to<from)throw new AppError('invalid_input','to('+to+')가 from('+from+')보다 작습니다.',422);
 const maxChars=Math.min(documentLimits.maxChars,Math.max(documentLimits.minChars,Math.floor(options.maxChars??documentLimits.defaultChars)));
 const offset=Math.max(0,Math.floor(options.offset??0));
 const deadline=new Deadline(options.timeoutMs??documentLimits.timeoutMs);
 const key=[path,info.size,info.mtimeMs,from,to??''].join('\0');
 let read=options.source?undefined:cache.get(key);
 // A PDF is read page by page up to what is asked; the others are parsed whole (within their limits) and kept for a while.
 if(!read||read.format==='pdf'&&read.more&&read.body.length<offset+maxChars){
  const data=options.source?options.source.data:await readFile(path);
  const extracted=await extract(path,data,path,{from,to},offset+maxChars+1,deadline,options);
  let body=joinParts(extracted.format,extracted.parts,extracted.total);
  if(body.length>documentLimits.bodyChars){extracted.notes.push('문서가 길어 앞 '+documentLimits.bodyChars.toLocaleString('en-US')+'자까지만 다룹니다. 나머지는 from/to로 범위를 정해 읽으세요.');body=body.slice(0,documentLimits.bodyChars);}
  read={...extracted,body};
  if(!options.source&&extracted.format!=='pdf'){cache.delete(key);cache.set(key,read);while(cache.size>hostProfile.documentCacheEntries)cache.delete(cache.keys().next().value!);}
 }
 const {format,body}=read;
 if(offset>0&&offset>=body.length)throw new AppError('invalid_input','offset('+offset+')이 읽은 범위의 끝('+body.length+'자) 밖입니다.',422);
 const text=body.slice(offset,offset+maxChars),end=offset+text.length;
 const leftHere=end<body.length||!!read.more&&format==='pdf';
 const first=read.parts[0]?.index??null,last=read.parts.at(-1)?.index??null;
 const unit=documentFormats[format].unit;
 // Past what was read: the same range from a later offset; at its end, the next part (a PDF cut at its own limit: its next page).
 const nextFrom=end<body.length?null:format==='pdf'&&read.more?read.nextFrom??null:unit&&last!==null&&last<read.total?last+1:null;
 const notes=[...read.notes];
 if(!unit&&(from>1||to!==undefined))notes.push(documentFormats[format].label+' 문서는 쪽·구역으로 나뉘어 있지 않아 from/to를 쓰지 않았습니다. 이어 읽기는 offset으로 하세요.');
 return {path,format,label:documentFormats[format].label,unit,parts:read.total,from:first,to:last,metadata:read.metadata,
  ...read.version?{version:read.version}:{},...read.engine?{engine:read.engine}:{},
  text,offset,total:body.length,more:!!read.more,nextOffset:end<body.length?end:null,nextFrom,truncated:leftHere,notes};
}

const shownMeta=['Title','Subject','Author','Keywords','Creator','Producer','CreationDate','ModDate','Modified'];
/** The result as the model reads it: one header, the text, then how to go on. */
export function documentReport(result:DocumentText):string{
 const meta=Object.entries(result.metadata).filter(([key,value])=>shownMeta.includes(key)&&value.trim()).map(([key,value])=>key+': '+value.replace(/\s+/g,' ').slice(0,200));
 const size=result.unit?(result.unit==='쪽'?result.parts+'쪽':result.unit+' '+result.parts+'개'):'';
 const lines=['문서: '+result.path+' — '+result.label+(result.version?' '+result.version:'')+(size?' · '+size:'')+(meta.length?' · '+meta.join(' · '):'')];
 if(result.from===null)lines.push('읽은 범위 없음 (요청한 범위가 문서 밖입니다; 전체 '+(result.unit??'부분')+' '+result.parts+'개)');
 else lines.push('읽은 범위: '+(result.unit?result.unit+' '+result.from+(result.to!==result.from?'–'+result.to:'')+' / '+result.parts+' · ':'')+'글자 '+result.offset.toLocaleString('en-US')+'–'+(result.offset+result.text.length).toLocaleString('en-US')+' / '+result.total.toLocaleString('en-US')+(result.more?'+':'')+(result.engine?' ('+result.engine+')':''));
 lines.push('',result.text.trim()||'(텍스트가 없습니다)');
 for(const note of result.notes)lines.push('','['+note+']');
 if(result.nextOffset!==null)lines.push('','[maxChars에 닿아 여기서 멈췄습니다; 이어 읽으려면 같은 from/to에 offset:'+result.nextOffset+']');
 else if(result.nextFrom!==null)lines.push('','['+(result.truncated?'maxChars에 닿아 여기서 멈췄습니다':'요청한 범위까지 읽었습니다')+'; 다음은 from:'+result.nextFrom+']');
 return lines.join('\n');
}

/** A short look at a document for an attachment note: its format, parts and first characters, or why it could not be read. */
export async function documentPreview(path:string,chars:number=documentLimits.previewChars,options:Pick<DocumentReadOptions,'pdf'|'timeoutMs'>={}):Promise<{ok:true;label:string;unit:string|null;parts:number;text:string;more:boolean}|{ok:false;reason:string}>{
 try{
  const result=await readDocument(path,{maxChars:Math.max(documentLimits.minChars,chars),timeoutMs:options.timeoutMs??documentLimits.previewTimeoutMs,...options.pdf?{pdf:options.pdf}:{}});
  const text=result.text.slice(0,chars);
  return {ok:true,label:result.label,unit:result.unit,parts:result.parts,text,more:text.length<result.text.length||result.truncated};
 }catch(error){return {ok:false,reason:(error instanceof Error?error.message:String(error)).replace(/:\s*\/\S.*$/,'').slice(0,300)};}
}


// ---- channels (Discord, Telegram, Slack) -----------------------------------------------------------------------------------------

/** Whether downloaded bytes are what the name said (a PDF that is a PDF, a docx that is a ZIP…), before the attachment store takes them. */
export function documentBytesMatch(data:Uint8Array,format:DocumentFormat):boolean{
 if(!data.byteLength)return false;
 if(format==='pdf')return Buffer.from(data.subarray(0,1024)).includes('%PDF-');
 if(['docx','pptx','xlsx','hwpx','odt','odp','ods'].includes(format))return isZip(data);
 if(format==='hwp')return isCfb(data);
 const head=data.subarray(0,65536);
 return head[0]===0xff&&head[1]===0xfe||head[0]===0xfe&&head[1]===0xff||!head.includes(0);
}
/** What a channel says about a file it does not take: the formats it does take, exactly. */
export const unsupportedFileNotice=(name:string)=>name+': 지원하지 않는 형식이라 읽지 않았습니다(받는 형식: 사진 PNG·JPEG·GIF·WEBP, 음성, 문서 '+documentFormatList+').';
/** The message a channel sends for documents sent without words. */
export const documentsOnlyMessage='(문서만 보냈습니다. 문서를 읽고 무엇을 원하는지 판단하거나 물어보세요.)';
