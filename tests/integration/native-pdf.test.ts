import {execFile} from 'node:child_process';
import {access,chmod,mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {pdfReport,readPdf} from '../../apps/control/src/native-pdf.ts';
import {workspaceTools,type NativeToolContext} from '../../apps/control/src/native-agent-tools.ts';
import {attachmentNote,NativeAttachmentStore} from '../../apps/control/src/native-attachments.ts';

const run=promisify(execFile);
const mac=process.platform==='darwin'&&await access('/usr/bin/osascript').then(()=>true,()=>false);
const cupsfilter=mac&&await access('/usr/sbin/cupsfilter').then(()=>true,()=>false);

/** A small valid PDF written byte by byte: one Helvetica text page per entry (lines of ASCII), with Title and Author. */
function minimalPdf(pages:string[][],info:{title:string;author:string}):Buffer{
 const escape=(text:string)=>text.replace(/[\\()]/g,match=>'\\'+match);
 const objects:string[]=[];
 const pageIds=pages.map((_,index)=>4+index*2);
 objects[1]='<< /Type /Catalog /Pages 2 0 R >>';
 objects[2]='<< /Type /Pages /Kids ['+pageIds.map(id=>id+' 0 R').join(' ')+'] /Count '+pages.length+' >>';
 objects[3]='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
 pages.forEach((lines,index)=>{
  const stream='BT /F1 11 Tf 14 TL 50 760 Td '+lines.map(line=>'('+escape(line)+') Tj T*').join(' ')+' ET';
  objects[pageIds[index]!]='<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(pageIds[index]!+1)+' 0 R >>';
  objects[pageIds[index]!+1]='<< /Length '+Buffer.byteLength(stream,'latin1')+' >>\nstream\n'+stream+'\nendstream';
 });
 const infoId=objects.length;
 objects[infoId]='<< /Title ('+escape(info.title)+') /Author ('+escape(info.author)+') >>';
 let body='%PDF-1.4\n';const offsets:number[]=[];
 for(let id=1;id<objects.length;id++){offsets[id]=Buffer.byteLength(body,'latin1');body+=id+' 0 obj\n'+objects[id]+'\nendobj\n';}
 const xref=Buffer.byteLength(body,'latin1');
 body+='xref\n0 '+objects.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('');
 body+='trailer\n<< /Size '+objects.length+' /Root 1 0 R /Info '+infoId+' 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
 return Buffer.from(body,'latin1');
}

describe('read_pdf',()=>{
 let base:string,root:string,pdf:string;
 const long=Array.from({length:40},(_,n)=>'Long page line '+n+' with some words to fill the page');
 beforeEach(async()=>{
  base=await realpath(await mkdtemp(join(tmpdir(),'native-pdf-')));root=join(base,'ws');await mkdir(root);
  pdf=join(root,'doc.pdf');
  await writeFile(pdf,minimalPdf([['Alpha page one','error: first page warning'],['Beta page two'],long],{title:'Fixture Title',author:'AgentOS Test'}));
 });
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});

 describe.skipIf(!mac)('macOS PDFKit',()=>{
  it('reads page count, metadata and the text of a page range',async()=>{
   const all=await readPdf(pdf);
   expect(all.engine).toBe('pdfkit');expect(all.pages).toBe(3);
   expect(all.metadata).toMatchObject({Title:'Fixture Title',Author:'AgentOS Test'});
   expect(all.read.map(page=>page.page)).toEqual([1,2,3]);
   expect(all.read[0]!.text).toContain('Alpha page one');expect(all.read[1]!.text).toContain('Beta page two');
   expect(all.truncated).toBe(false);expect(all.nextPage).toBeNull();
   const two=await readPdf(pdf,{from:2,to:2});
   expect(two.read).toHaveLength(1);expect(two.read[0]).toMatchObject({page:2});expect(two.read[0]!.text).toContain('Beta');
   const report=pdfReport(two);
   expect(report).toContain('3쪽');expect(report).toContain('Title: Fixture Title');expect(report).toContain('--- 2쪽 ---');expect(report).toContain('from:3');
  },60000);
  it('stops at maxChars and says where to go on',async()=>{
   const cut=await readPdf(pdf,{from:2,maxChars:500});
   expect(cut.truncated).toBe(true);expect(cut.cutPage).toBe(3);expect(cut.nextPage).toBeNull();
   expect(cut.read.map(page=>page.text).join('').length).toBe(500);
   expect(pdfReport(cut)).toContain('maxChars');
   const stop=await readPdf(pdf,{maxChars:500,to:3});
   expect(stop.read.map(page=>page.page)).toEqual([1,2,3]);
  },60000);
  it.skipIf(!cupsfilter)('extracts Korean text from a PDF macOS printed',async()=>{
   const text=join(base,'ko.txt'),made=join(root,'ko.pdf');
   await writeFile(text,'안녕하세요 PDF 테스트입니다\n두 번째 줄\n');
   const {stdout}=await run('/bin/sh',['-c','/usr/sbin/cupsfilter -m application/pdf "$1" 2>/dev/null > "$2"; echo done','sh',text,made],{timeout:60000});
   expect(stdout).toContain('done');
   const result=await readPdf(made);
   expect(result.pages).toBeGreaterThanOrEqual(1);
   expect(result.read[0]!.text).toContain('안녕하세요 PDF 테스트입니다');
  },60000);
  it('is a workspace tool with the file tools\' path policy',async()=>{
   const context:NativeToolContext={scope:'workspace',root,protectedRoots:[join(base,'private')],audit:async()=>{}};
   const tool=workspaceTools(context).find(item=>item.name==='read_pdf') as AgentTool;
   expect(tool).toBeTruthy();
   const result=await tool.execute('c1',{path:'doc.pdf',from:1,to:1});
   expect((result.content[0] as {text:string}).text).toContain('Alpha page one');
   expect(result.details).toMatchObject({pages:3,from:1,to:1,engine:'pdfkit'});
   const outside=join(base,'outside.pdf');await writeFile(outside,minimalPdf([['x']],{title:'t',author:'a'}));
   await expect(tool.execute('c2',{path:outside})).rejects.toThrow(/outside the agent workspace/);
   await mkdir(join(base,'private'));await writeFile(join(base,'private','p.pdf'),'%PDF-1.4');
   await expect(workspaceTools({...context,scope:'host'}).find(item=>item.name==='read_pdf')!.execute('c3',{path:join(base,'private','p.pdf')})).rejects.toThrow(/protected AgentOS state/);
   await expect(tool.execute('c4',{path:'doc.pdf',maxChars:10})).rejects.toThrow();
  },60000);
 });

 it('falls back to pdftotext (with pdfinfo) when PDFKit is not there',async()=>{
  const bin=join(base,'bin');await mkdir(bin);
  await writeFile(join(bin,'pdftotext'),'#!/bin/sh\nprintf "first page text\\fsecond page text\\f"\n');
  await writeFile(join(bin,'pdfinfo'),'#!/bin/sh\nprintf "Title:          Fake Doc\\nPages:          2\\n"\n');
  await chmod(join(bin,'pdftotext'),0o755);await chmod(join(bin,'pdfinfo'),0o755);
  const result=await readPdf(pdf,{osascript:null,pdftotext:join(bin,'pdftotext'),pdfinfo:join(bin,'pdfinfo')});
  expect(result).toMatchObject({engine:'pdftotext',pages:2,metadata:{Title:'Fake Doc'},read:[{page:1,text:'first page text'},{page:2,text:'second page text'}],truncated:false});
  // PDFKit failing (a broken osascript) also falls back.
  await writeFile(join(bin,'broken'),'#!/bin/sh\nexit 3\n');await chmod(join(bin,'broken'),0o755);
  expect((await readPdf(pdf,{osascript:join(bin,'broken'),pdftotext:join(bin,'pdftotext'),pdfinfo:null})).engine).toBe('pdftotext');
 });

 it('refuses what is not a PDF and says when no reader is available',async()=>{
  await writeFile(join(root,'fake.pdf'),'hello');
  await expect(readPdf(join(root,'fake.pdf'))).rejects.toThrow(/PDF 파일이 아닙니다/);
  await expect(readPdf(join(root,'missing.pdf'))).rejects.toThrow(/Not a regular file/);
  await expect(readPdf(pdf,{osascript:null,pdftotext:null})).rejects.toThrow(/PDF를 읽을 도구가 없습니다/);
  await expect(readPdf(pdf,{from:3,to:2})).rejects.toThrow(/from/);
 });

 it('tells the agent to read an attached PDF with read_document',()=>{
  const store=new NativeAttachmentStore(join(base,'attachments'));
  const item={id:'7c0b2a52-8b8f-4f5e-9d0b-6a3f3c2b1a00',name:'report.pdf',mimeType:'application/pdf',bytes:2048};
  const note=attachmentNote(store,[item],false);
  expect(note).toContain(store.path(item));expect(note).toContain('read_document');
  expect(attachmentNote(store,[{...item,name:'a.py',mimeType:'text/plain'}],false)).not.toContain('read_document');
 });
});
