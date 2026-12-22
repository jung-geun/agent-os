import type {StudioDocument} from '@agent-os/contracts/studio';
import {parseMarkdown,type Block,type Inline} from './agent-chat-model.ts';
import {xmlHead,xmlText} from './studio-xml.ts';
import {writeZip} from './studio-zip.ts';

/*
 * A document as DOCX (docs/artifacts.md): our own small writer. Text only ever goes in through xmlText. The file holds no macro, field,
 * embedded object or external relationship: a link is written as its text with the address behind it.
 */
interface Marks {bold?:boolean;italic?:boolean;code?:boolean}
/** Inline Markdown as pieces of text with their marks; shared with the slides writer. */
export function textRuns(items:readonly Inline[],marks:Marks={}):{text:string;marks:Marks}[]{
 return items.flatMap(item=>{
  switch(item.type){
   case 'text':return [{text:item.text,marks}];
   case 'code':return [{text:item.text,marks:{...marks,code:true}}];
   case 'strong':return textRuns(item.children,{...marks,bold:true});
   case 'em':return textRuns(item.children,{...marks,italic:true});
   case 'link':return [{text:item.text===item.href?item.href:item.text+' ('+item.href+')',marks}];
  }
 });
}
export const officeTypes='application/vnd.openxmlformats-officedocument.',officeRels='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const contentTypes=(parts:readonly (readonly [string,string])[],extensions:readonly (readonly [string,string])[]=[])=>xmlHead+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
 +extensions.map(([extension,type])=>`<Default Extension="${extension}" ContentType="${type}"/>`).join('')+parts.map(([name,type])=>`<Override PartName="/${name}" ContentType="${type}"/>`).join('')+'</Types>';
export const relationships=(items:readonly (readonly [id:string,type:string,target:string])[])=>xmlHead+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+items.map(([id,type,target])=>`<Relationship Id="${id}" Type="${type.startsWith('http')?type:officeRels+'/'+type}" Target="${xmlText(target)}"/>`).join('')+'</Relationships>';
export const coreProperties=(title:string)=>xmlHead+'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>'+xmlText(title)+'</dc:title><dc:creator>AgentOS</dc:creator></cp:coreProperties>';
export const corePart=['docProps/core.xml','application/vnd.openxmlformats-package.core-properties+xml'] as const;
export const coreRelation=['rIdCore','http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties','docProps/core.xml'] as const;

const run=(text:string,{bold,italic,code}:Marks)=>'<w:r>'+(bold||italic||code?'<w:rPr>'+(code?'<w:rStyle w:val="CodeText"/>':'')+(bold?'<w:b/>':'')+(italic?'<w:i/>':'')+'</w:rPr>':'')+text.split('\n').map((line,index)=>(index?'<w:br/>':'')+'<w:t xml:space="preserve">'+xmlText(line)+'</w:t>').join('')+'</w:r>';
const runs=(items:readonly Inline[],marks:Marks={})=>textRuns(items,marks).map(piece=>run(piece.text,piece.marks)).join('');
const paragraph=(inner:string,properties='')=>'<w:p>'+(properties?'<w:pPr>'+properties+'</w:pPr>':'')+inner+'</w:p>';
const style=(id:string)=>`<w:pStyle w:val="${id}"/>`,align=(side:string|null|undefined)=>side&&side!=='left'?`<w:jc w:val="${side}"/>`:'';
const textWidth=9_638;

function blockXml(block:Block,ordered:()=>number):string{
 switch(block.type){
  case 'paragraph':return paragraph(runs(block.inline));
  case 'heading':return paragraph(runs(block.inline),style('Heading'+block.level));
  case 'quote':return paragraph(runs(block.inline),style('Quote'));
  case 'code':return paragraph(run(block.text,{}),style('CodeBlock'));
  case 'rule':return paragraph('','<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="A0A8B0"/></w:pBdr>');
  case 'list':{const number=block.ordered?ordered():1;return block.items.map(item=>paragraph(runs(item),style('ListParagraph')+`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${number}"/></w:numPr>`)).join('');}
  case 'table':{
   const columns=block.header.length,width=Math.floor(textWidth/columns);
   const cell=(items:readonly Inline[],index:number,head:boolean)=>`<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${head?'<w:shd w:val="clear" w:color="auto" w:fill="EDF1F5"/>':''}</w:tcPr>${paragraph(runs(items,head?{bold:true}:{}),'<w:spacing w:after="0"/>'+align(block.align[index]))}</w:tc>`;
   const row=(cells:readonly (readonly Inline[])[],head=false)=>'<w:tr>'+(head?'<w:trPr><w:tblHeader/></w:trPr>':'')+cells.map((items,index)=>cell(items,index,head)).join('')+'</w:tr>';
   const border=['top','left','bottom','right','insideH','insideV'].map(side=>`<w:${side} w:val="single" w:sz="4" w:space="0" w:color="A0A8B0"/>`).join('');
   return `<w:tbl><w:tblPr><w:tblW w:w="${width*columns}" w:type="dxa"/><w:tblBorders>${border}</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>${row(block.header,true)}${block.rows.map(cells=>row(cells)).join('')}</w:tbl>`+paragraph('','<w:spacing w:after="60"/>');
  }
 }
}
const main='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const fonts='<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="맑은 고딕" w:cs="Calibri"/>',mono='<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="맑은 고딕" w:cs="Consolas"/>';
const heading=(level:number,size:number)=>`<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${360-level*40}" w:after="100"/><w:outlineLvl w:val="${level-1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
const styles=xmlHead+`<w:styles xmlns:w="${main}"><w:docDefaults><w:rPrDefault><w:rPr>${fonts}<w:sz w:val="22"/><w:lang w:val="ko-KR" w:eastAsia="ko-KR"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="290" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>`
 +`<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${heading(1,36)}${heading(2,30)}${heading(3,26)}${heading(4,23)}`
 +`<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="A0A8B0"/></w:pBdr><w:ind w:left="360"/></w:pPr><w:rPr><w:color w:val="46586B"/></w:rPr></w:style>`
 +`<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/><w:spacing w:line="250" w:lineRule="auto"/></w:pPr><w:rPr>${mono}<w:sz w:val="19"/></w:rPr></w:style>`
 +`<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/><w:ind w:left="720"/></w:pPr></w:style>`
 +`<w:style w:type="character" w:styleId="CodeText"><w:name w:val="Code Text"/><w:rPr>${mono}<w:sz w:val="20"/></w:rPr></w:style></w:styles>`;
const numbering=(ordered:number)=>{
 const level=(format:string,text:string)=>`<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>`;
 // One definition for each numbered list, so that each starts at 1 in every program.
 const all=Array.from({length:ordered+1},(_,index)=>index),kind=(index:number)=>index?level('decimal','%1.'):level('bullet','•');
 return xmlHead+`<w:numbering xmlns:w="${main}">`+all.map(index=>`<w:abstractNum w:abstractNumId="${index}"><w:multiLevelType w:val="singleLevel"/>${kind(index)}</w:abstractNum>`).join('')+all.map(index=>`<w:num w:numId="${index+1}"><w:abstractNumId w:val="${index}"/></w:num>`).join('')+'</w:numbering>';
};
export function documentDocx(document:StudioDocument,title:string):Uint8Array<ArrayBuffer>{
 let lists=0;
 const body=document.blocks.flatMap(block=>parseMarkdown(block.text,{emphasis:true})).map(block=>blockXml(block,()=>++lists+1)).join('')||paragraph('');
 const word=officeTypes+'wordprocessingml.';
 return writeZip([
  ['[Content_Types].xml',contentTypes([['word/document.xml',word+'document.main+xml'],['word/styles.xml',word+'styles+xml'],['word/numbering.xml',word+'numbering+xml'],corePart])],
  ['_rels/.rels',relationships([['rId1','officeDocument','word/document.xml'],coreRelation])],
  ['docProps/core.xml',coreProperties(title)],
  ['word/document.xml',xmlHead+`<w:document xmlns:w="${main}"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`],
  ['word/_rels/document.xml.rels',relationships([['rId1','styles','styles.xml'],['rId2','numbering','numbering.xml']])],
  ['word/styles.xml',styles],['word/numbering.xml',numbering(lists)],
 ]);
}
