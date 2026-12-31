import type {StudioKind} from '@agent-os/contracts/studio';
import {importMarkdown,writeDocument} from './studio-document.ts';
import {fileText,importSheetFile} from './studio-import.ts';
import {ImportProblem,zipLimits} from './studio-zip.ts';
import {importDocx} from './studio-import-docx.ts';
import {importPptx} from './studio-import-office.ts';

/** The body of POST /api/studio/artifacts for a picked file; Office imports are independent, lossy artifacts (docs/office-artifacts.md). */
export async function importedArtifact(file:File):Promise<{title:string;kind:StudioKind;entry:string;content:string;note:string;notes:string[]}>{
 const base=file.name.replace(/\.[^.]*$/,'').trim()||'가져온 파일';
 // Office export uses the title as its suggested filename (limited to 80 characters). Leave room for this suffix.
 const title=/\.(?:docx|pptx|xls[xm])$/i.test(file.name)?base.slice(0,65)+' (가져옴)':base.slice(0,200),note=(file.name+'에서 가져옴').slice(-500);
 if(/\.(?:docx|pptx)$/i.test(file.name)){
  if(file.size>zipLimits.fileBytes)throw new ImportProblem('파일은 '+zipLimits.fileBytes/1024/1024+' MB까지 가져올 수 있습니다.');
  const bytes=new Uint8Array(await file.arrayBuffer()),doc=/\.docx$/i.test(file.name);
  const {content,notes}=await (doc?importDocx(bytes):importPptx(bytes));
  return {title,kind:doc?'document':'slides',entry:doc?'document.json':'slides.json',content,note,notes};
 }
 if(/\.(?:md|markdown)$/i.test(file.name)){
  const text=fileText(new Uint8Array(await file.arrayBuffer()));
  return {title,kind:'document',entry:'document.json',content:JSON.stringify(writeDocument(importMarkdown(text)),null,1),note,notes:[]};
 }
 if(!/\.(?:csv|tsv|xls[xm])$/i.test(file.name))throw new ImportProblem('DOCX, PPTX, CSV, TSV, XLSX, Markdown 파일만 가져올 수 있습니다.');
 const {book,notes}=await importSheetFile(file);
 return {title,kind:'spreadsheet',entry:'spreadsheet.json',content:JSON.stringify(book),note,notes};
}
