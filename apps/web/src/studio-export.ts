import {studioContentSchemas,type StudioData,type StudioDocument,type StudioSlides,type StudioSpreadsheet,type StudioStructuredKind,type StudioWhiteboard} from '@agent-os/contracts/studio';
import {delimitedText} from './studio-csv.ts';
import {chartsOf} from './studio-data-edit.ts';
import {documentMarkdown} from './studio-document.ts';
import {documentDocx} from './studio-export-docx.ts';
import {documentHtml} from './studio-export-html.ts';
import {slidesPptx,type Rasterize} from './studio-export-pptx.ts';
import {boardSvg,chartSvg} from './studio-export-svg.ts';
import {spreadsheetXlsx} from './studio-export-xlsx.ts';
import {safeName} from './studio-model.ts';
import {sheetRows} from './studio-sheet-edit.ts';
import {writeZip} from './studio-zip.ts';

/*
 * Files made from an artifact (docs/artifacts.md), in this browser: nothing is sent anywhere. Loaded when the first file is asked for.
 * PDF is not here: it goes through the browser's own printing (studio-print.tsx).
 */
export type ExportFormat='docx'|'md'|'html'|'pptx'|'xlsx'|'csv'|'svg'|'png';
export interface ExportedFile {name:string;blob:Blob;notes:string[]}
const mime:Readonly<Record<ExportFormat|'zip',string>>={docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
 md:'text/markdown;charset=utf-8',html:'application/octet-stream',csv:'text/csv;charset=utf-8',svg:'application/octet-stream',png:'image/png',zip:'application/zip'};
const bom='\ufeff';

const load=(source:string)=>new Promise<HTMLImageElement>((done,fail)=>{const image=new Image();image.onload=()=>done(image);image.onerror=()=>fail(new Error('그림을 읽지 못했습니다.'));image.src=source;});
const draw=async(source:string,width:number,height:number):Promise<Blob>=>{
 const image=await load(source),canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(width));canvas.height=Math.max(1,Math.round(height));
 const context=canvas.getContext('2d');if(!context)throw new Error('그림을 만들 수 없는 브라우저입니다.');
 context.drawImage(image,0,0,canvas.width,canvas.height);
 return new Promise((done,fail)=>canvas.toBlob(blob=>blob?done(blob):fail(new Error('그림이 너무 커서 만들지 못했습니다.')),'image/png'));
};
/** A picture as PNG bytes through a canvas; an SVG drawn as an image runs no script and loads nothing. */
export const rasterize:Rasterize=async source=>{const image=await load(source),width=image.naturalWidth||1280,height=image.naturalHeight||720,scale=Math.min(1,2400/Math.max(width,height));return new Uint8Array(await (await draw(source,width*scale,height*scale)).arrayBuffer());};
const pngSide=8_000,pngArea=32_000_000;

/** Reads the version's JSON again by its schema, then writes the file. */
export async function exportFile(kind:StudioStructuredKind,source:string,title:string,format:ExportFormat):Promise<ExportedFile>{
 const content=studioContentSchemas[kind].parse(JSON.parse(source)),name=safeName(title);
 const one=(data:BlobPart,notes:string[]=[]):ExportedFile=>({name:name+'.'+format,blob:new Blob([data],{type:mime[format]}),notes});
 /** One file, or a ZIP when there are several. */
 const several=(files:readonly {title:string;text:string}[],notes:string[]=[]):ExportedFile=>{
  if(files.length===1)return one(files[0]!.text,notes);
  const used=new Set<string>();
  return {name:name+' '+format+'.zip',blob:new Blob([writeZip(files.map((file,index)=>{let label=safeName(file.title);if(used.has(label.toLowerCase()))label+=' '+(index+1);used.add(label.toLowerCase());return [label+'.'+format,file.text] as const;}))],{type:mime.zip}),notes};
 };
 switch(kind+' '+format){
  case 'document docx':return one(documentDocx(content as StudioDocument,title));
  case 'document md':return one(documentMarkdown(content as StudioDocument));
  case 'document html':return one(documentHtml(content as StudioDocument,title));
  case 'slides pptx':{const made=await slidesPptx(content as StudioSlides,title,rasterize);return one(made.bytes,made.notes);}
  case 'spreadsheet xlsx':return one(spreadsheetXlsx(content as StudioSpreadsheet,title));
  case 'spreadsheet csv':{const book=content as StudioSpreadsheet;return several(book.sheets.map(sheet=>({title:sheet.name,text:bom+delimitedText(sheetRows(book,sheet))+'\r\n'})));}
  case 'data csv':{const data=content as StudioData;return one(bom+delimitedText([data.columns.map(column=>column.label||column.key),...data.rows])+'\r\n');}
  case 'data svg':{const charts=chartsOf(content as StudioData);if(!charts.length)throw new Error('SVG로 만들 차트가 없습니다. 편집에서 차트를 추가하세요.');return several(charts.map((chart,index)=>({title:index+1+' '+(chart.title||'차트'),text:chartSvg(chart)})));}
  case 'whiteboard svg':return one(boardSvg(content as StudioWhiteboard).svg);
  case 'whiteboard png':{
   const {svg,width,height}=boardSvg(content as StudioWhiteboard),scale=Math.min(2,pngSide/width,pngSide/height,Math.sqrt(pngArea/(width*height)));
   return one(await draw('data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg),width*scale,height*scale),scale<1?['화이트보드가 커서 '+Math.round(scale*100)+'% 크기로 만들었습니다.']:[]);
  }
  default:throw new Error('이 종류에서 만들 수 없는 형식입니다.');
 }
}
