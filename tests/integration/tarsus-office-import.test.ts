import {describe,expect,it} from 'vitest';
import {deflateRawSync} from 'node:zlib';
import {importDocx} from '../../apps/web/src/studio-import-docx.ts';
import {importPptx} from '../../apps/web/src/studio-import-office.ts';
import {importedArtifact} from '../../apps/web/src/studio-import-file.ts';
import {documentDocx} from '../../apps/web/src/studio-export-docx.ts';
import {slidesPptx} from '../../apps/web/src/studio-export-pptx.ts';
import {writeZip,zipLimits} from '../../apps/web/src/studio-zip.ts';
import {StudioDocument,StudioSlides} from '@agent-os/contracts/studio';

const doc=(xml:string)=>writeZip([['word/document.xml',xml]]);
const presentation='<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="two"/><p:sldId r:id="one"/></p:sldIdLst><p:sldSz cx="1600" cy="900"/></p:presentation>';
const rels=(target='slides/slide2.xml',mode='')=>`<Relationships><Relationship Id="one" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="two" Type="x/slide" Target="${target}" ${mode}/></Relationships>`;
const shape=(text:string)=>`<p:sld xmlns:p="p" xmlns:a="a"><p:sp><p:spPr><a:xfrm><a:off x="160" y="90"/><a:ext cx="800" cy="180"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:sld>`;
const deck=(relationships=rels())=>writeZip([['ppt/presentation.xml',presentation],['ppt/_rels/presentation.xml.rels',relationships],['ppt/slides/slide1.xml',shape('one')],['ppt/slides/slide2.xml',shape('two')],['ppt/vbaProject.bin','never executed']]);

describe('tarsus: Office import',()=>{
 it('imports paragraphs literally into a separate artifact and warns about fidelity',async()=>{
  const bytes=doc('<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>안녕 &amp; [link](https://example.invalid)</w:t></w:r></w:p><w:p><w:r><w:t>둘째</w:t></w:r></w:p></w:body></w:document>'),before=bytes.slice();
  const imported=await importedArtifact(new File([bytes],'원본.docx'));
  expect(imported).toMatchObject({kind:'document',entry:'document.json',title:'원본 (가져옴)'});expect(bytes).toEqual(before);
  const content=StudioDocument.parse(JSON.parse(imported.content));expect(content.blocks).toHaveLength(2);expect(content.blocks[0]!.text).toContain('[link]');
  expect(imported.notes.join(' ')).toMatch(/원본은 변경하지 않습니다.*보존되지 않습니다/);
 });
 it('tarsus: suggests a distinct Office export filename, including for long names',async()=>{
  const bytes=doc('<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>');
  const {exportFile}=await import('../../apps/web/src/studio-export.ts');
  for(const name of ['보고서','a'.repeat(100)]){
   const imported=await importedArtifact(new File([bytes],name+'.docx'));
   const exported=await exportFile('document',imported.content,imported.title,'docx');
   expect(exported.name).toMatch(/ \(가져옴\)\.docx$/);expect(exported.name).not.toBe(name+'.docx');
  }
  expect((await importedArtifact(new File([deck()],'발표.pptx'))).title).toBe('발표 (가져옴)');
 });
 it('uses presentation order, selected text boxes and their positions',async()=>{
  const {content,notes}=await importPptx(deck());const slides=StudioSlides.parse(JSON.parse(content)).slides;
  expect(slides).toHaveLength(2);expect(slides[0]!.elements[0]).toMatchObject({type:'markdown',text:'two',x:10,y:10,w:50,h:20});expect(slides[1]!.elements[0]).toMatchObject({text:'one'});expect(notes.join(' ')).toMatch(/매크로.*외부 연결/);
 });
 it('imports the output of existing Office exporters, but never claims exact preservation',async()=>{
  const bytes=documentDocx({blocks:[{type:'markdown',text:'Hello'}]},'test');expect(JSON.parse((await importDocx(bytes)).content).blocks[0].text).toBe('Hello');
  const ppt=await slidesPptx({slides:[{layout:'blank',elements:[{type:'markdown',x:10,y:10,w:50,h:20,text:'Hello'}]}]},'test',async()=>{throw new Error('unexpected rasterization');});
  const imported=await importPptx(ppt.bytes);expect(JSON.parse(imported.content).slides[0].elements[0].text).toBe('Hello');
 });
 it('rejects foreign slide relationships, unsafe paths, DTD and large archives',async()=>{
  await expect(importPptx(deck(rels('https://example.invalid/a.xml','TargetMode="External"')))).rejects.toThrow(/연결/);
  await expect(importPptx(deck(rels('../../evil.xml')))).rejects.toThrow(/연결/);
  await expect(importDocx(doc('<!DOCTYPE x [<!ENTITY a "x">]><w:document>&a;</w:document>'))).rejects.toThrow(/DOCTYPE/);
  await expect(importDocx(writeZip([['../evil','x']]))).rejects.toThrow(/경로/);
  await expect(importDocx(new Uint8Array(zipLimits.fileBytes+1))).rejects.toThrow(/MB/);
  const packed=deflateRawSync(new Uint8Array(20*1024*1024)),name='word/document.xml',crafted=writeZip([[name,new Uint8Array(packed)]]),view=new DataView(crafted.buffer),central=30+name.length+packed.length;
  view.setUint16(8,8,true);view.setUint32(22,20*1024*1024,true);view.setUint16(central+10,8,true);view.setUint32(central+24,20*1024*1024,true);
  await expect(importDocx(crafted)).rejects.toThrow(/너무 커지는/);
 });
});

it('tarsus: original Office skill is present for owner and coding sessions',async()=>{
 const {builtinSkills}=await import('../../apps/control/src/skill-workshop.ts');
 for(const role of ['main','coding'] as const){const skill=builtinSkills(role).find(item=>item.name==='office-artifacts');expect(skill?.content).toMatch(/Never execute macros/);expect(skill?.content).toMatch(/baseVersion/);}
});

it('tarsus: cell range selection is bounded, normalized, and tied to the picked sheet',async()=>{
 const {studioCellRange,studioQuestion}=await import('../../apps/web/src/studio-model.ts');
 const selected={tag:'cell',selector:'Sales!Q1!B3',text:'B3: 1'};
 expect(studioCellRange(selected,'b3')).toEqual(selected);
 const range=studioCellRange(selected,'c5:a1');expect(range).toEqual({tag:'cell-range',selector:'Sales!Q1!A1:C5',text:'선택한 범위: A1:C5 (각 셀의 내용은 해당 아티팩트 버전에서 확인)'});
 expect(studioCellRange(selected,'XFE1')).toBeNull();expect(studioCellRange(selected,'A1:A50001')).toBeNull();expect(studioCellRange(selected,'A0')).toBeNull();expect(studioCellRange(selected,'A1!B2')).toBeNull();
 const prompt=studioQuestion({id:'id',title:'x',kind:'spreadsheet'},2,'이 범위를 고쳐 주세요',range);expect(prompt).toContain('Sales!Q1!A1:C5');expect(prompt).toContain('baseVersion: 2');
});
