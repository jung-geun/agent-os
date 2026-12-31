import {describe,expect,it} from 'vitest';
import {importDocx} from '../../apps/web/src/studio-import-docx.ts';
import {documentDocx} from '../../apps/web/src/studio-export-docx.ts';
import {writeZip} from '../../apps/web/src/studio-zip.ts';
import {StudioDocument} from '@agent-os/contracts/studio';

const styles=`<w:styles xmlns:w="w">
<w:style w:type="paragraph" w:styleId="a"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/><w:basedOn w:val="a"/></w:style>
<w:style w:type="paragraph" w:styleId="6"><w:name w:val="heading 6"/></w:style>
<w:style w:type="paragraph" w:styleId="my"><w:name w:val="내 제목"/><w:basedOn w:val="1"/></w:style>
<w:style w:type="paragraph" w:styleId="outlined"><w:name w:val="장"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="listed"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
<w:style w:type="character" w:styleId="strong"><w:name w:val="Strong"/><w:rPr><w:b/></w:rPr></w:style>
</w:styles>`;
const numbering=`<w:numbering xmlns:w="w">
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`;
const body=(inner:string,parts:[string,string][]=[['word/styles.xml',styles],['word/numbering.xml',numbering]])=>writeZip([['word/document.xml','<w:document xmlns:w="w"><w:body>'+inner+'</w:body></w:document>'],...parts]);
const r=(text:string,properties='')=>`<w:r>${properties?`<w:rPr>${properties}</w:rPr>`:''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const p=(inner:string,properties='')=>`<w:p>${properties?`<w:pPr>${properties}</w:pPr>`:''}${inner}</w:p>`;
const styled=(id:string)=>`<w:pStyle w:val="${id}"/>`,item=(num:number,level=0)=>`<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${num}"/></w:numPr>`;
const tc=(text:string,properties='')=>`<w:tc><w:tcPr>${properties}</w:tcPr>${p(r(text))}</w:tc>`,tr=(...cells:string[])=>`<w:tr>${cells.join('')}</w:tr>`,tbl=(...rows:string[])=>`<w:tbl>${rows.join('')}</w:tbl>`;
const read=async(bytes:Uint8Array)=>{const {content,notes}=await importDocx(bytes);return {texts:StudioDocument.parse(JSON.parse(content)).blocks.map(block=>block.text),notes};};
const texts=async(inner:string)=>(await read(body(inner))).texts;

describe('tarsus: DOCX structure import',()=>{
 it('reads headings by style name, basedOn, outline level and, without styles.xml, by style id',async()=>{
  expect(await texts(p(r('하나'),styled('1'))+p(r('여섯'),styled('6'))+p(r('상속'),styled('my'))+p(r('개요'),styled('outlined'))+p(r('직접'),'<w:outlineLvl w:val="2"/>')+p(r('본문'),styled('1')+'<w:outlineLvl w:val="9"/>')))
   .toEqual(['# 하나','#### 여섯','# 상속','## 개요','### 직접','본문']);
  expect((await read(body(p(r('C#'),styled('Heading2')),[]))).texts).toEqual(['## C# #']);
 });
 it('joins list items, counts numbers and separates kinds and numId 0',async()=>{
  expect(await texts(p(r('가'),item(1))+p(r('나'),styled('listed'))+p(r('일'),item(2))+p(r('일-a'),item(2,1))+p(r('일-b'),item(2,1))+p(r('이'),item(2))+p(r('아님'),styled('listed')+'<w:numPr><w:numId w:val="0"/></w:numPr>')+p(r('삼'),item(2))))
   .toEqual(['- 가\n- 나','1. 일\n  1. 일-a\n  2. 일-b\n2. 이','아님','3. 삼']);
 });
 it('keeps bold and italic, also from a character style, and leaves out marks that would change the words',async()=>{
  const bold='<w:b/>',italic='<w:i/>';
  expect(await texts(p(r('앞 ')+r('굵게 ',bold)+r('이어',bold)+r(' 뒤 ')+r('기울임',italic)+r(' ')+r('둘 다',bold+italic)))).toEqual(['앞 **굵게 이어** 뒤 *기울임* ***둘 다***']);
  expect(await texts(p(r('스타일','<w:rStyle w:val="strong"/>')+r(' 끔','<w:b w:val="0"/>')))).toEqual(['**스타일** 끔']);
  expect(await texts(p(r('a*b',bold)+r(' c')))).toEqual(['a*b c']);
  expect(await texts(p(r('굵게',bold)+r(' 단어')+r('중간',italic)))).toEqual(['**굵게** 단어중간']);
  expect(await texts(p(r('본문'),'<w:rPr><w:b/></w:rPr>'))).toEqual(['본문']);
 });
 it('reads tables with pipes, merged cells and nested content',async()=>{
  const {texts:found,notes}=await read(body(tbl(tr(tc('이름'),tc('값')),tr(tc('a|b'),`<w:tc>${p(r('줄1'))}${p(r('줄2','<w:b/>'))}${tbl(tr(tc('안')))}${p('')}</w:tc>`),tr(tc('합','<w:gridSpan w:val="2"/>')))+p(r('뒤'))));
  expect(found).toEqual(['| 이름 | 값 |\n| --- | --- |\n| a\\|b | 줄1 **줄2** 안 |\n| 합 |  |','뒤']);
  expect(notes.join(' ')).toMatch(/병합한 셀이 있는 표 1개/);
 });
 it('falls back to paragraphs when a table cannot be written without changing it',async()=>{
  const {texts:found,notes}=await read(body(tbl(tr(tc('a`'),tc('b`')),tr(tc('c'),tc('d')))));
  expect(found).toEqual(['a`','b`','c','d']);expect(notes.join(' ')).toMatch(/표로 옮길 수 없는 표 1개/);
  const boxed=await read(body(tbl(tr(tc('상자 글')))));expect(boxed.texts).toEqual(['상자 글']);expect(boxed.notes).toHaveLength(1);
 });
 it('bounds the cells a small file can ask for',async()=>{
  const {texts:found}=await read(body(tbl(...Array.from({length:1_000},(_,index)=>tr(tc(index?'':'끝','<w:gridSpan w:val="999999999"/>'))))));
  expect(found).toEqual(['끝']);
 });
 it('leaves out deleted, moved and duplicated text and tab stops, and keeps text boxes apart',async()=>{
  const box=(name:string)=>`<mc:${name}><w:txbxContent>${p(r('상자'))}</w:txbxContent></mc:${name}>`;
  expect(await texts(p(r('남음')+`<w:del><w:r><w:delText>지움</w:delText></w:r></w:del><w:moveFrom>${r('옮김')}</w:moveFrom><w:ins>${r(' 추가')}</w:ins>`,'<w:tabs><w:tab w:val="left" w:pos="100"/></w:tabs>')
   +p(r('앞')+`<w:r><mc:AlternateContent>${box('Choice')}${box('Fallback')}</mc:AlternateContent></w:r>`+r('뒤')))).toEqual(['남음 추가','앞뒤','상자']);
 });
 it('reads back what the DOCX export writes',async()=>{
  const source=['# 제목','본문 **굵게** 그리고 *기울임*','- 하나\n- 둘','1. 첫째\n2. 둘째','> 인용','| 이름 | 값 |\n| --- | --- |\n| **a** | 1 |'];
  expect((await read(documentDocx({blocks:source.map(text=>({type:'markdown' as const,text}))},'test'))).texts).toEqual(source);
 });
});
