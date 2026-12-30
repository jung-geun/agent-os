import {deflateRawSync} from 'node:zlib';
import {expect,it} from 'vitest';
import {StudioDocument} from '@agent-os/contracts/studio';
import {delimitedText,readDelimited} from '../../apps/web/src/studio-csv.ts';
import {fileText,importCsv,importXlsx} from '../../apps/web/src/studio-import.ts';
import {importedArtifact} from '../../apps/web/src/studio-import-file.ts';
import {xmlText} from '../../apps/web/src/studio-xml.ts';
import {writeZip,zipLimits} from '../../apps/web/src/studio-zip.ts';

/* Files brought into an artifact, friendly and hostile (docs/artifacts.md, step 4). */
it('CSV: separators, quotes, encodings, numbers; formulas stay texts',()=>{
 const {book,notes}=importCsv('이름;값\r\n"가; ""나""";1,5\r\n=1+1;12%\r\n\'=2;-3\r\n0012;TRUE','보고.csv');
 expect(book.sheets[0]).toEqual({name:'보고',cells:{A1:{value:'이름'},B1:{value:'값'},A2:{value:'가; "나"'},B2:{value:'1,5'},A3:{value:'=1+1'},B3:{value:.12,format:{number:'0%'}},A4:{value:'=2'},B4:{value:-3},A5:{value:'0012'},B5:{value:true}}});
 expect(notes.join(' ')).toMatch(/=로 시작하는 칸 2개/);
 expect(fileText(new Uint8Array([0xc0,0xcc,0xb8,0xa7]))).toBe('이름');
 expect(fileText(new Uint8Array([0xff,0xfe,0x74,0xc7]))).toBe('이');
 expect(()=>fileText(new Uint8Array([65,0,66]))).toThrow(/텍스트/);expect(()=>fileText(new Uint8Array(5*1024*1024))).toThrow(/MB/);
 expect(()=>importCsv('\n\n','x.csv')).toThrow(/없습니다/);
 expect(()=>importCsv(Array.from({length:50_001},()=>'1').join('\n'),'x.csv')).toThrow(/50,000/);
 expect(()=>importCsv(','.repeat(600_000),'x.csv')).toThrow(/너무 많/);
 expect(readDelimited('a\tb\n"c\nd"\t',{separator:'\t'})).toEqual([['a','b'],['c\nd','']]);
 expect(readDelimited(delimitedText([['=a','b,c'],[1,null]],'\t','\n'),{separator:'\t'})).toEqual([["'=a",'b,c'],['1','']]);
});

const xml='<?xml version="1.0"?>',workbook=xml+'<workbook xmlns="x" xmlns:r="y"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',rels=(items='<Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/>')=>xml+'<Relationships>'+items+'</Relationships>';
const xlsx=(sheet:string,extra:readonly (readonly [string,string])[]=[],links=rels())=>writeZip([['xl/workbook.xml',workbook],['xl/_rels/workbook.xml.rels',links],['xl/worksheets/sheet1.xml',xml+'<worksheet>'+sheet+'</worksheet>'],...extra]);
it('XLSX: shared texts and formulas, dates, prefixes, rich text without its reading aid',async()=>{
 const sheet='<cols><col min="1" max="2" width="20"/></cols><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>46012.5</v></c><c r="C1" s="2"><v>46012</v></c></row><row r="2"><c r="A2"><f t="shared" ref="A2:A3" si="0">$B$1+B2</f><v>3</v></c></row><row r="3"><c r="A3"><f t="shared" si="0"/><v>4</v></c><c><v>7</v></c><c r="D3" t="e"><v>#N/A</v></c></row></sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells>';
 const {book,notes}=await importXlsx(xlsx(sheet,[['xl/sharedStrings.xml',xml+'<x:sst xmlns:x="m"><x:si><x:r><x:t>가</x:t></x:r><x:r><x:t>나 &amp; _x0041_</x:t></x:r><x:rPh><x:t>읽기</x:t></x:rPh></x:si></x:sst>'],['xl/styles.xml',xml+'<styleSheet><numFmts><numFmt numFmtId="170" formatCode="yyyy\\-mm\\-dd hh:mm"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="170"/><xf numFmtId="14"/></cellXfs></styleSheet>'],['xl/vbaProject.bin','x']]));
 expect(book.sheets[0]).toEqual({name:'S',columnWidths:{A:145,B:145},cells:{A1:{value:'가나 & A'},B1:{value:'2025-12-21 12:00'},C1:{value:'2025-12-21'},A2:{value:3,formula:'=$B$1+B2'},A3:{value:4,formula:'=$B$1+B3'},B3:{value:7},D3:{value:'#N/A'}}});
 expect(notes.join(' ')).toMatch(/날짜 2칸.*병합.*매크로/);
});

const refused=(bytes:Uint8Array,why:RegExp)=>expect(importXlsx(bytes)).rejects.toThrow(why);
/** One entry whose stored sizes and flags can lie. */
const crafted=(name:string,packed:Uint8Array,claimed:number,flags=0x800)=>{
 const plain=writeZip([[name,new Uint8Array(packed)]]),view=new DataView(plain.buffer),central=30+name.length+packed.length;
 view.setUint16(8,8,true);view.setUint32(22,claimed,true);view.setUint16(central+8,flags,true);view.setUint16(central+10,8,true);view.setUint32(central+24,claimed,true);
 return plain;
};
it('refuses zip bombs: a declared giant, a lie about the size, too many entries, shared bytes',async()=>{
 const giant=deflateRawSync(new Uint8Array(20*1024*1024));
 await refused(crafted('xl/workbook.xml',giant,20*1024*1024),/너무 커지는/);
 await refused(crafted('xl/workbook.xml',giant,1000),/표시된 크기보다/);
 await refused(crafted('xl/workbook.xml',giant,31*1024*1024),/너무 커지는/);
 await refused(writeZip(Array.from({length:zipLimits.entries+1},(_,index)=>['a'+index,''] as const)),/항목이 너무 많/);
 // Two entries of the directory that point at the same bytes.
 const two=writeZip([['a','xxxx'],['b','yyyy']]),view=new DataView(two.buffer);view.setUint32(2*(31+4)+47+42,0,true);
 await refused(two,/겹칩니다/);
 await refused(new Uint8Array(zipLimits.fileBytes+1),/MB까지/);
});
it('refuses a small file whose cells all repeat one long text',async()=>{
 const long='가'.repeat(30_000),cells=Array.from({length:200},(_,index)=>`<row r="${index+1}"><c r="A${index+1}" t="s"><v>0</v></c></row>`).join('');
 await refused(xlsx('<sheetData>'+cells+'</sheetData>',[['xl/sharedStrings.xml',xml+'<sst><si><t>'+long+'</t></si></sst>']]),/모두 합치면/);
});
it('refuses paths that leave the archive, encrypted, broken and repeated entries',async()=>{
 for(const name of ['../evil.xml','/etc/passwd','a/../../b','C:\\x','a\\..\\b','a//b','./a','a\u0001'])await refused(writeZip([[name,'x']]),/경로/);
 await refused(writeZip([['a','1'],['A','2']]),/두 번/);
 await refused(crafted('xl/workbook.xml',deflateRawSync('x'),1,0x801),/암호/);
 await refused(new TextEncoder().encode('PK\u0003\u0004 not a zip at all'),/ZIP/);
 const damaged=xlsx('<sheetData/>');damaged[60]=damaged[60]!^1;await refused(damaged,/손상/);
});
it('refuses XML with a document type or entities, runaway nesting, wrong cells and foreign parts',async()=>{
 const bomb='<?xml version="1.0"?><!DOCTYPE a [<!ENTITY b "x"><!ENTITY c "&b;&b;">]><worksheet>&c;</worksheet>';
 await refused(writeZip([['xl/workbook.xml',workbook],['xl/_rels/workbook.xml.rels',rels()],['xl/worksheets/sheet1.xml',bomb]]),/DOCTYPE/);
 await refused(xlsx('<sheetData><row><c t="str"><v>&xxe;</v></c></row></sheetData>'),/엔터티/);
 await refused(xlsx('<a>'.repeat(100)+'</a>'.repeat(100)),/깊이/);
 await refused(xlsx('<sheetData><row r="1"><c r="ZZZZ1"><v>1</v></c></row></sheetData>'),/주소/);
 await refused(xlsx('<sheetData><row r="9999999"/></sheetData>'),/행 번호/);
 await refused(xlsx('<sheetData>'+Array.from({length:50_001},(_,index)=>`<row r="${index+1}"><c r="A${index+1}"><v>1</v></c></row>`).join('')+'</sheetData>'),/50,000/);
 await refused(xlsx('',[],rels('<Relationship Id="rId1" Target="http://evil.invalid/s.xml" TargetMode="External"/>')),/시트가 없습니다/);
 await refused(xlsx('',[],rels('<Relationship Id="rId1" Target="../../../etc/passwd"/>')),/시트가 없습니다/);
 await refused(writeZip([['a.txt','x']]),/XLSX 통합 문서가 아닙니다/);
 expect(xmlText('a\u0000\u0008\ud800<b "\'&')).toBe('a&lt;b &quot;&#39;&amp;');
});
it('a file becomes an artifact body: Markdown a document with raw HTML as text, others by their ending',async()=>{
 const file=(name:string,text:string)=>new File([text],name),document=await importedArtifact(file('메모.md','# 제목\n\n<script>1</script>\n\n- a\n- b'));
 expect(document).toMatchObject({title:'메모',kind:'document',note:'메모.md에서 가져옴'});
 expect(StudioDocument.parse(JSON.parse(document.content)).blocks.map(block=>block.text)).toEqual(['# 제목','<script>1</script>','- a\n- b']);
 expect(await importedArtifact(file('표.tsv','a\tb'))).toMatchObject({kind:'spreadsheet',entry:'spreadsheet.json'});
 const office=await importedArtifact(new File([xlsx('<sheetData/>')],'표.xlsx'));
 expect(office.title).toBe('표 (가져옴)');
 await expect(importedArtifact(file('x.exe','MZ'))).rejects.toThrow(/파일만/);await expect(importedArtifact(file('x.md','a\u0000b'))).rejects.toThrow(/텍스트/);
});
