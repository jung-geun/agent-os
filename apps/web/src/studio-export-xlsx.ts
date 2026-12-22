import type {StudioSpreadsheet} from '@agent-os/contracts/studio';
import {contentTypes,coreProperties,corePart,coreRelation,officeRels,officeTypes,relationships} from './studio-export-docx.ts';
import {neutralText} from './studio-csv.ts';
import {cellAt,columnIndex,evaluateBook,knownFormula} from './studio-sheet.ts';
import {freeName,renameSheet,type Cell,type CellFormat,type Sheet} from './studio-sheet-edit.ts';
import {xmlHead,xmlText} from './studio-xml.ts';
import {writeZip} from './studio-zip.ts';

/*
 * A spreadsheet as XLSX (docs/artifacts.md): our own small writer. A text is always written as a text (never as something to calculate), one
 * that looks like a formula also carries the "quote prefix" that keeps it a text when it is edited. A formula is written only when every
 * part of it is one of our own functions (knownFormula): WEBSERVICE, HYPERLINK, DDE, other workbooks and the like become their stored value.
 */
const main='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const argb=(color:string)=>{const hex=color.slice(1),full=hex.length===3?[...hex].map(char=>char+char).join(''):hex;return ('FF'+full.slice(0,6)).toUpperCase();};
/** Newer function names carry a prefix inside the file. */
const fileFormula=(formula:string)=>formula.slice(1).replace(/"(?:[^"]|"")*"|\bCONCAT(?=\s*\()/gi,part=>part.startsWith('"')?part:'_xlfn.CONCAT');

/** Names a spreadsheet program accepts: 31 characters, none of []:*?/\, unique. Formulas follow the new name. */
function fileNames(book:StudioSpreadsheet):StudioSpreadsheet{
 let next=book;
 book.sheets.forEach((sheet,index)=>{
  const plain=sheet.name.replace(/[\[\]:*?/\\\u0000-\u001f]/g,'_').replace(/^'+|'+$/g,'').slice(0,31)||'Sheet'+(index+1);
  if(plain===sheet.name)return;
  const others={sheets:next.sheets.filter((_,at)=>at!==index)};
  let name=freeName(others,plain);if(name.length>31)name=freeName(others,plain.slice(0,26));
  next=renameSheet(next,index,name);
 });
 return next;
}
export function spreadsheetXlsx(source:StudioSpreadsheet,title:string):Uint8Array<ArrayBuffer>{
 const book=fileNames(source),value=evaluateBook(book),styles=new Map<string,number>(),fonts=['<font><sz val="11"/><name val="Calibri"/></font>'],fills=['<fill><patternFill patternType="none"/></fill>','<fill><patternFill patternType="gray125"/></fill>'],formats:string[]=[],records=['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
 const place=(list:string[],item:string)=>{const at=list.indexOf(item);return at<0?list.push(item)-1:at;};
 const styleOf=(format:CellFormat|undefined,quoted:boolean):number=>{
  if(!format&&!quoted)return 0;
  const key=JSON.stringify([format?.number,format?.bold,format?.italic,format?.align,format?.color,format?.fill,quoted]),known=styles.get(key);
  if(known !== undefined)return known;
  const font=place(fonts,'<font>'+(format?.bold?'<b/>':'')+(format?.italic?'<i/>':'')+'<sz val="11"/>'+(format?.color?`<color rgb="${argb(format.color)}"/>`:'')+'<name val="Calibri"/></font>'),fill=format?.fill?place(fills,`<fill><patternFill patternType="solid"><fgColor rgb="${argb(format.fill)}"/><bgColor indexed="64"/></patternFill></fill>`):0,number=format?.number?164+place(formats,format.number):0;
  const at=records.push(`<xf numFmtId="${number}" fontId="${font}" fillId="${fill}" borderId="0" xfId="0"${quoted?' quotePrefix="1"':''}${number?' applyNumberFormat="1"':''}${font?' applyFont="1"':''}${fill?' applyFill="1"':''}${format?.align?` applyAlignment="1"><alignment horizontal="${format.align}"/></xf>`:'/>'}`)-1;
  styles.set(key,at);
  return at;
 };
 const text=(address:string,style:number,content:string)=>`<c r="${address}"${style?` s="${style}"`:''} t="inlineStr"><is><t xml:space="preserve">${xmlText(content.slice(0,32_767))}</t></is></c>`;
 const cellXml=(sheet:Sheet,address:string,cell:Cell):string=>{
  const result=cell.formula === undefined?null:value(sheet.name,address),live=!!result&&!result.from&&result.error!=='#LIMIT'&&result.error!=='#CIRC!'&&knownFormula(cell.formula!),content=result?result.error&&!live?result.error:result.value:cell.value??null;
  const quoted=!live&&typeof content==='string'&&neutralText(content)!==content,style=styleOf(cell.format,quoted),shared=`<c r="${address}"${style?` s="${style}"`:''}`;
  if(live){
   const formula='<f>'+xmlText(fileFormula(cell.formula!))+'</f>';
   if(result.error)return `${shared} t="e">${formula}<v>${xmlText(result.error)}</v></c>`;
   if(typeof content==='string')return `${shared} t="str">${formula}<v>${xmlText(content)}</v></c>`;
   return `${shared}${typeof content==='boolean'?' t="b"':''}>${formula}<v>${Number(content)}</v></c>`;
  }
  if(content === null)return shared+'/>';
  if(typeof content==='string')return text(address,style,content);
  return typeof content==='boolean'?`${shared} t="b"><v>${Number(content)}</v></c>`:`${shared}><v>${content}</v></c>`;
 };
 const sheets=book.sheets.map(sheet=>{
  const rows=new Map<number,[number,string][]>();
  for(const [address,cell] of Object.entries(sheet.cells)){const {row,column}=cellAt(address)!,line=rows.get(row)??[];line.push([column,cellXml(sheet,address,cell)]);rows.set(row,line);}
  const widths=Object.entries(sheet.columnWidths??{}).map(([name,width])=>[columnIndex(name)+1,width] as const).filter(([column])=>column<=16_384).sort((a,b)=>a[0]-b[0]).map(([column,width])=>`<col min="${column}" max="${column}" width="${(Math.max(5,width-5)/7).toFixed(2)}" customWidth="1"/>`).join('');
  return xmlHead+`<worksheet xmlns="${main}">${widths?'<cols>'+widths+'</cols>':''}<sheetData>`+[...rows].sort((a,b)=>a[0]-b[0]).map(([row,cells])=>`<row r="${row+1}">${cells.sort((a,b)=>a[0]-b[0]).map(item=>item[1]).join('')}</row>`).join('')+'</sheetData></worksheet>';
 });
 const list=(name:string,items:readonly string[])=>`<${name} count="${items.length}">${items.join('')}</${name}>`,kind=officeTypes+'spreadsheetml.';
 return writeZip([
  ['[Content_Types].xml',contentTypes([['xl/workbook.xml',kind+'sheet.main+xml'],['xl/styles.xml',kind+'styles+xml'],...sheets.map((_,index)=>['xl/worksheets/sheet'+(index+1)+'.xml',kind+'worksheet+xml'] as const),corePart])],
  ['_rels/.rels',relationships([['rId1','officeDocument','xl/workbook.xml'],coreRelation])],
  ['docProps/core.xml',coreProperties(title)],
  ['xl/workbook.xml',xmlHead+`<workbook xmlns="${main}" xmlns:r="${officeRels}"><sheets>${book.sheets.map((sheet,index)=>`<sheet name="${xmlText(sheet.name)}" sheetId="${index+1}" r:id="rId${index+1}"/>`).join('')}</sheets></workbook>`],
  ['xl/_rels/workbook.xml.rels',relationships([...sheets.map((_,index)=>['rId'+(index+1),'worksheet','worksheets/sheet'+(index+1)+'.xml'] as const),['rIdStyles','styles','styles.xml']])],
  ['xl/styles.xml',xmlHead+`<styleSheet xmlns="${main}">${formats.length?list('numFmts',formats.map((format,index)=>`<numFmt numFmtId="${164+index}" formatCode="${xmlText(format)}"/>`)):''}${list('fonts',fonts)}${list('fills',fills)}<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>${list('cellXfs',records)}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
  ...sheets.map((sheet,index)=>['xl/worksheets/sheet'+(index+1)+'.xml',sheet] as const),
 ]);
}
