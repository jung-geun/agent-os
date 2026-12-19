import {deflateRawSync} from 'node:zlib';

/*
 * Small real-format documents built in the test (no binary files in the repository): a ZIP writer (stored or deflated entries, as
 * Office/한글/LibreOffice write them) for docx, pptx, xlsx, hwpx, odt and ods, and a CFB (OLE2) writer with a mini stream for HWP 5.
 */

const crcTable=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const crc32=(data:Buffer)=>{let c=0xffffffff;for(const byte of data)c=crcTable[(c^byte)&0xff]!^(c>>>8);return (c^0xffffffff)>>>0;};

export interface ZipEntry {name:string;data:Buffer|string;store?:boolean;/** Claim this uncompressed size in the headers (a lying archive). */claimSize?:number}
export function zip(entries:readonly ZipEntry[]):Buffer{
 const locals:Buffer[]=[],central:Buffer[]=[];let offset=0;
 for(const entry of entries){
  const raw=Buffer.isBuffer(entry.data)?entry.data:Buffer.from(entry.data,'utf8'),name=Buffer.from(entry.name,'utf8');
  const body=entry.store?raw:deflateRawSync(raw),method=entry.store?0:8,crc=crc32(raw),size=entry.claimSize??raw.length;
  const local=Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(0x800,6);local.writeUInt16LE(method,8);
  local.writeUInt32LE(crc,14);local.writeUInt32LE(body.length,18);local.writeUInt32LE(size,22);local.writeUInt16LE(name.length,26);
  locals.push(local,name,body);
  const head=Buffer.alloc(46);
  head.writeUInt32LE(0x02014b50,0);head.writeUInt16LE(20,4);head.writeUInt16LE(20,6);head.writeUInt16LE(0x800,8);head.writeUInt16LE(method,10);
  head.writeUInt32LE(crc,16);head.writeUInt32LE(body.length,20);head.writeUInt32LE(size,24);head.writeUInt16LE(name.length,28);head.writeUInt32LE(offset,42);
  central.push(head,name);
  offset+=30+name.length+body.length;
 }
 const directory=Buffer.concat(central),end=Buffer.alloc(22);
 end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...locals,directory,end]);
}

const esc=(text:string)=>text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const xmlHead='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

// ---- docx ----
const W='xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const wp=(text:string,props='')=>'<w:p>'+(props?'<w:pPr>'+props+'</w:pPr>':'')+'<w:r><w:t xml:space="preserve">'+esc(text)+'</w:t></w:r></w:p>';
export function docx(options:{body?:string;doctype?:string;extra?:ZipEntry[]}={}):Buffer{
 const body=options.body??[
  wp('Quarterly Report','<w:pStyle w:val="Heading1"/>'),
  wp('Intro paragraph with details.'),
  wp('First bullet','<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
  wp('Second bullet','<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
  '<w:p><w:r><w:t>Tab</w:t></w:r><w:r><w:tab/><w:t>after</w:t></w:r><w:r><w:delText>deleted words</w:delText></w:r></w:p>',
  '<w:tbl><w:tr><w:tc>'+wp('Name')+'</w:tc><w:tc>'+wp('Score')+'</w:tc></w:tr><w:tr><w:tc>'+wp('Alpha | one')+'</w:tc><w:tc>'+wp('42')+'</w:tc></w:tr></w:tbl>',
  wp('한글 문단도 읽습니다.'),
 ].join('');
 return zip([
  {name:'[Content_Types].xml',data:xmlHead+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'},
  {name:'_rels/.rels',data:xmlHead+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'},
  {name:'word/document.xml',data:xmlHead+(options.doctype??'')+'<w:document '+W+'><w:body>'+body+'<w:sectPr/></w:body></w:document>'},
  {name:'word/styles.xml',data:xmlHead+'<w:styles '+W+'><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>'},
  {name:'word/numbering.xml',data:xmlHead+'<w:numbering '+W+'><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>'},
  {name:'docProps/core.xml',data:xmlHead+'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Fixture Report</dc:title><dc:creator>AgentOS Test</dc:creator></cp:coreProperties>'},
  ...options.extra??[],
 ]);
}

// ---- pptx ----
const P='xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const shape=(type:string|null,lines:string[])=>'<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>'+(type?'<p:ph type="'+type+'"/>':'')+'</p:nvPr></p:nvSpPr><p:txBody>'+lines.map(line=>'<a:p><a:r><a:t>'+esc(line)+'</a:t></a:r></a:p>').join('')+'</p:txBody></p:sp>';
const slide=(content:string)=>xmlHead+'<p:sld '+P+'><p:cSld><p:spTree>'+content+'</p:spTree></p:cSld></p:sld>';
const rels=(items:[string,string,string][])=>xmlHead+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+items.map(([id,type,target])=>'<Relationship Id="'+id+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'+type+'" Target="'+target+'"/>').join('')+'</Relationships>';
export function pptx():Buffer{
 const table='<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Sales</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>North</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>120</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
 return zip([
  {name:'[Content_Types].xml',data:xmlHead+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'},
  // The presentation lists slide2.xml first: the order is the presentation's, not the file names'.
  {name:'ppt/presentation.xml',data:xmlHead+'<p:presentation '+P+'><p:sldIdLst><p:sldId id="256" r:id="rId7"/><p:sldId id="257" r:id="rId8"/></p:sldIdLst></p:presentation>'},
  {name:'ppt/_rels/presentation.xml.rels',data:rels([['rId7','slide','slides/slide2.xml'],['rId8','slide','slides/slide1.xml']])},
  {name:'ppt/slides/slide2.xml',data:slide(shape('ctrTitle',['Opening Slide'])+shape('body',['Point one','Point two']))},
  {name:'ppt/slides/_rels/slide2.xml.rels',data:rels([['rId1','notesSlide','../notesSlides/notesSlide1.xml']])},
  {name:'ppt/notesSlides/notesSlide1.xml',data:xmlHead+'<p:notes '+P+'><p:cSld><p:spTree>'+shape('sldImg',[])+shape('body',['Say hello first'])+'</p:spTree></p:cSld></p:notes>'},
  {name:'ppt/slides/slide1.xml',data:slide(shape('title',['Numbers'])+table+shape(null,['Free text box']))},
 ]);
}

// ---- xlsx ----
const S='xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
export function xlsx():Buffer{
 return zip([
  {name:'[Content_Types].xml',data:xmlHead+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'},
  {name:'xl/workbook.xml',data:xmlHead+'<workbook '+S+'><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2" state="hidden"/></sheets></workbook>'},
  {name:'xl/_rels/workbook.xml.rels',data:rels([['rId1','worksheet','worksheets/sheet1.xml'],['rId2','worksheet','/xl/worksheets/sheet2.xml']])},
  {name:'xl/sharedStrings.xml',data:xmlHead+'<sst '+S+'><si><t>Item</t></si><si><t>Cost</t></si><si><r><t>Pa</t></r><r><t>per</t></r><rPh><t>ignored</t></rPh></si><si><t>Due</t></si></sst>'},
  {name:'xl/styles.xml',data:xmlHead+'<styleSheet '+S+'><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'},
  {name:'xl/worksheets/sheet1.xml',data:xmlHead+'<worksheet '+S+'><sheetData>'+
   '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>3</v></c></row>'+
   '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12.5</v></c><c r="C2" s="1"><v>45292</v></c></row>'+
   '<row r="4"><c r="A4" t="inlineStr"><is><t>Total</t></is></c><c r="B4"><f>SUM(B2:B3)</f><v>12.5</v></c><c r="D4" t="b"><v>1</v></c></row>'+
   '</sheetData></worksheet>'},
  {name:'xl/worksheets/sheet2.xml',data:xmlHead+'<worksheet '+S+'><sheetData><row r="1"><c r="A1" t="str"><v>second sheet text</v></c></row></sheetData></worksheet>'},
 ]);
}

// ---- hwpx ----
const H='xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph" xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head"';
const hp=(text:string,style='0')=>'<hp:p id="1" paraPrIDRef="0" styleIDRef="'+style+'"><hp:run charPrIDRef="0"><hp:t>'+esc(text)+'</hp:t></hp:run></hp:p>';
export function hwpx():Buffer{
 const cell=(row:number,col:number,text:string)=>'<hp:tc><hp:subList>'+hp(text)+'</hp:subList><hp:cellAddr colAddr="'+col+'" rowAddr="'+row+'"/><hp:cellSpan colSpan="1" rowSpan="1"/></hp:tc>';
 const table='<hp:p id="2" paraPrIDRef="0" styleIDRef="0"><hp:run charPrIDRef="0"><hp:tbl rowCnt="2" colCnt="2"><hp:tr>'+cell(0,0,'항목')+cell(0,1,'값')+'</hp:tr><hp:tr>'+cell(1,0,'주소')+cell(1,1,'http://cctv.example.invalid/api')+'</hp:tr></hp:tbl></hp:run></hp:p>';
 return zip([
  {name:'mimetype',data:'application/hwp+zip',store:true},
  {name:'version.xml',data:xmlHead+'<hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" major="5" minor="1"/>'},
  {name:'Contents/content.hpf',data:xmlHead+'<opf:package xmlns:opf="http://www.idpf.org/2007/opf/"><opf:metadata><opf:title>공공데이터 API 안내</opf:title></opf:metadata><opf:manifest><opf:item id="header" href="Contents/header.xml"/><opf:item id="section0" href="Contents/section0.xml"/><opf:item id="section1" href="Contents/section1.xml"/></opf:manifest><opf:spine><opf:itemref idref="header"/><opf:itemref idref="section0"/><opf:itemref idref="section1"/></opf:spine></opf:package>'},
  {name:'Contents/header.xml',data:xmlHead+'<hh:head '+H+'><hh:refList><hh:styles><hh:style id="0" name="바탕글" engName="Normal"/><hh:style id="2" name="개요 1" engName="Outline 1"/></hh:styles></hh:refList></hh:head>'},
  {name:'Contents/section0.xml',data:xmlHead+'<hs:sec '+H+'>'+hp('CCTV 오픈 API','2')+'<hp:p id="3" paraPrIDRef="0" styleIDRef="0"><hp:run charPrIDRef="0"><hp:t>요청<hp:tab/>방식은 GET입니다.</hp:t></hp:run></hp:p>'+table+'</hs:sec>'},
  {name:'Contents/section1.xml',data:xmlHead+'<hs:sec '+H+'>'+hp('두 번째 구역의 문단')+'</hs:sec>'},
 ]);
}

// ---- odt / ods ----
const O='xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"';
export function odt():Buffer{
 return zip([
  {name:'mimetype',data:'application/vnd.oasis.opendocument.text',store:true},
  {name:'content.xml',data:xmlHead+'<office:document-content '+O+'><office:body><office:text><text:h text:outline-level="2">Open Heading</text:h><text:p>Word<text:s text:c="2"/>gap<text:tab/>tab</text:p><text:list><text:list-item><text:p>Item one</text:p></text:list-item><text:list-item><text:p>Item two</text:p></text:list-item></text:list><table:table><table:table-row><table:table-cell><text:p>K</text:p></table:table-cell><table:table-cell><text:p>V</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell><text:p>1</text:p></table:table-cell></table:table-row></table:table></office:text></office:body></office:document-content>'},
 ]);
}
export function ods():Buffer{
 return zip([
  {name:'mimetype',data:'application/vnd.oasis.opendocument.spreadsheet',store:true},
  {name:'content.xml',data:xmlHead+'<office:document-content '+O+'><office:body><office:spreadsheet><table:table table:name="Sheet1"><table:table-row><table:table-cell><text:p>x</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"><text:p>y</text:p></table:table-cell><table:table-cell table:number-columns-repeated="16380"/></table:table-row><table:table-row table:number-rows-repeated="1048575"><table:table-cell table:number-columns-repeated="16384"/></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>'},
 ]);
}

// ---- CFB (OLE2) and HWP 5 ----
const END=0xfffffffe,FREE=0xffffffff,FATSECT=0xfffffffd;
/** A version 3 compound file (512-byte sectors) with the given streams; paths with "/" go into storages. Small streams use the mini stream. */
export function cfb(streams:readonly {path:string;data:Buffer}[]):Buffer{
 const sector=512;
 interface Dir {name:string;type:number;children:number[];start:number;size:number;data?:Buffer}
 const dirs:Dir[]=[{name:'Root Entry',type:5,children:[],start:END,size:0}];
 const storage=(path:string[])=>{let at=0;for(const name of path){let found=dirs[at]!.children.find(id=>dirs[id]!.name===name&&dirs[id]!.type===1);if(found===undefined){found=dirs.push({name,type:1,children:[],start:0,size:0})-1;dirs[at]!.children.push(found);}at=found;}return at;};
 for(const stream of streams){const parts=stream.path.split('/');const parent=storage(parts.slice(0,-1));const id=dirs.push({name:parts.at(-1)!,type:2,children:[],start:END,size:stream.data.length,data:stream.data})-1;dirs[parent]!.children.push(id);}
 // Mini stream: every stream under 4096 bytes, in 64-byte mini sectors.
 const mini:Buffer[]=[],miniFat:number[]=[];
 for(const dir of dirs)if(dir.type===2&&dir.size<4096&&dir.size>0){
  const count=Math.ceil(dir.size/64);dir.start=miniFat.length;
  for(let index=0;index<count;index++)miniFat.push(index===count-1?END:miniFat.length+1);
  mini.push(Buffer.concat([dir.data!,Buffer.alloc(count*64-dir.size)]));
 }
 const miniStream=Buffer.concat(mini);
 const big=dirs.filter(dir=>dir.type===2&&dir.size>=4096);
 const sectorsOf=(bytes:number)=>Math.ceil(bytes/sector);
 const dirSectors=sectorsOf(dirs.length*128),miniFatSectors=sectorsOf(miniFat.length*4),miniSectors=sectorsOf(miniStream.length);
 const bigSectors=big.reduce((sum,dir)=>sum+sectorsOf(dir.size),0);
 const other=dirSectors+miniFatSectors+miniSectors+bigSectors;
 let fatSectors=1;while(fatSectors*128<other+fatSectors)fatSectors++;
 const fat:number[]=[];
 const chain=(count:number)=>{const start=fat.length;for(let index=0;index<count;index++)fat.push(index===count-1?END:fat.length+1);return count?start:END;};
 for(let index=0;index<fatSectors;index++)fat.push(FATSECT);
 const dirStart=chain(dirSectors),miniFatStart=chain(miniFatSectors),miniStart=chain(miniSectors);
 for(const dir of big)dir.start=chain(sectorsOf(dir.size));
 dirs[0]!.start=miniStream.length?miniStart:END;dirs[0]!.size=miniStream.length;
 while(fat.length%128)fat.push(FREE);
 const header=Buffer.alloc(512);
 Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]).copy(header,0);
 header.writeUInt16LE(0x3e,0x18);header.writeUInt16LE(3,0x1a);header.writeUInt16LE(0xfffe,0x1c);header.writeUInt16LE(9,0x1e);header.writeUInt16LE(6,0x20);
 header.writeUInt32LE(fatSectors,0x2c);header.writeUInt32LE(dirStart,0x30);header.writeUInt32LE(4096,0x38);
 header.writeUInt32LE(miniFat.length?miniFatStart:END,0x3c);header.writeUInt32LE(miniFatSectors,0x40);header.writeUInt32LE(END,0x44);header.writeUInt32LE(0,0x48);
 for(let index=0;index<109;index++)header.writeUInt32LE(index<fatSectors?index:FREE,0x4c+index*4);
 const pad=(data:Buffer)=>Buffer.concat([data,Buffer.alloc(sectorsOf(data.length)*sector-data.length)]);
 const fatBytes=Buffer.alloc(fat.length*4);fat.forEach((value,index)=>fatBytes.writeUInt32LE(value>>>0,index*4));
 const dirBytes=Buffer.alloc(dirSectors*sector);
 dirs.forEach((dir,id)=>{
  const at=id*128,name=Buffer.from(dir.name+'\0','utf16le');name.copy(dirBytes,at);
  dirBytes.writeUInt16LE(name.length,at+64);dirBytes[at+66]=dir.type;dirBytes[at+67]=1;
  // Siblings as a chain through the right pointers (a valid, if unbalanced, tree).
  const parent=dirs.find(item=>item.children.includes(id)),siblings=parent?.children??[],position=siblings.indexOf(id);
  dirBytes.writeUInt32LE(FREE,at+68);dirBytes.writeUInt32LE(position>=0&&position<siblings.length-1?siblings[position+1]!:FREE,at+72);
  dirBytes.writeUInt32LE(dir.children[0]??FREE,at+76);
  dirBytes.writeUInt32LE(dir.type===1?0:dir.start>>>0,at+116);dirBytes.writeUInt32LE(dir.type===1?0:dir.size,at+120);
 });
 for(let index=dirs.length;index<dirSectors*4;index++){const at=index*128;dirBytes.writeUInt32LE(FREE,at+68);dirBytes.writeUInt32LE(FREE,at+72);dirBytes.writeUInt32LE(FREE,at+76);}
 const miniFatBytes=Buffer.alloc(miniFatSectors*sector,0xff);miniFat.forEach((value,index)=>miniFatBytes.writeUInt32LE(value>>>0,index*4));
 return Buffer.concat([header,fatBytes,dirBytes,miniFatBytes,pad(miniStream),...big.map(dir=>pad(dir.data!))]);
}

/** One HWP record: tag, level and data (sizes of 4095 bytes and more use the extended size field). */
export function hwpRecord(tag:number,level:number,data:Buffer){
 const long=data.length>=0xfff,head=Buffer.alloc(long?8:4);
 head.writeUInt32LE(((tag&0x3ff)|((level&0x3ff)<<10)|((long?0xfff:data.length)<<20))>>>0,0);
 if(long)head.writeUInt32LE(data.length,4);
 return Buffer.concat([head,data]);
}
const utf16=(text:string)=>Buffer.from(text,'utf16le');
const unit=(code:number)=>{const value=Buffer.alloc(2);value.writeUInt16LE(code);return value;};
/** An eight-unit control in PARA_TEXT: the code, six units of data (here the control id), the code again. */
const control=(code:number,id='    ')=>Buffer.concat([unit(code),Buffer.from(id.split('').reverse().join(''),'latin1'),Buffer.alloc(8),unit(code)]);
const paragraph=(level:number,text:Buffer)=>Buffer.concat([hwpRecord(66,level,Buffer.alloc(22)),hwpRecord(67,level+1,Buffer.concat([text,unit(13)]))]);
const ctrlId=(id:string)=>{const value=Buffer.alloc(4);value.writeUInt32LE(((id.charCodeAt(0)<<24)|(id.charCodeAt(1)<<16)|(id.charCodeAt(2)<<8)|id.charCodeAt(3))>>>0);return value;};
/** The records of a section with a heading line, a tab, a long paragraph, and a 2×2 table. */
export function hwpSection(texts:{title:string;long?:string;table?:[string,string,string,string]}):Buffer{
 const records:Buffer[]=[paragraph(0,utf16(texts.title)),paragraph(0,Buffer.concat([utf16('키'),control(9),utf16('값')]))];
 if(texts.long)records.push(paragraph(0,utf16(texts.long)));
 if(texts.table){
  const tableInfo=Buffer.alloc(24);tableInfo.writeUInt16LE(2,4);tableInfo.writeUInt16LE(2,6);
  const cell=(row:number,col:number,text:string)=>{const list=Buffer.alloc(34);list.writeUInt16LE(1,0);list.writeUInt16LE(col,8);list.writeUInt16LE(row,10);list.writeUInt16LE(1,12);list.writeUInt16LE(1,14);return Buffer.concat([hwpRecord(72,2,list),paragraph(2,utf16(text))]);};
  records.push(hwpRecord(66,0,Buffer.alloc(22)),hwpRecord(67,1,Buffer.concat([control(11,'tbl '),unit(13)])),
   hwpRecord(71,1,Buffer.concat([ctrlId('tbl '),Buffer.alloc(40)])),hwpRecord(77,2,tableInfo),
   cell(0,0,texts.table[0]),cell(0,1,texts.table[1]),cell(1,0,texts.table[2]),cell(1,1,texts.table[3]));
 }
 return Buffer.concat(records);
}
/** An HWP 5.1 file: FileHeader with the flags (1 compressed, 2 password, 4 distribution), DocInfo, BodyText sections, PrvText. */
export function hwp(sections:Buffer[],flags=1):Buffer{
 const header=Buffer.alloc(256);header.write('HWP Document File','latin1');header.writeUInt32LE(0x05010001,32);header.writeUInt32LE(flags,36);
 return cfb([
  {path:'FileHeader',data:header},
  {path:'DocInfo',data:flags&1?deflateRawSync(Buffer.alloc(64)):Buffer.alloc(64)},
  ...sections.map((section,index)=>({path:'BodyText/Section'+index,data:flags&1?deflateRawSync(section):section})),
  {path:'PrvText',data:utf16('미리보기 텍스트')},
 ]);
}
