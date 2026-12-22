import type {StudioKind} from '@agent-os/contracts/studio';
import {importMarkdown,writeDocument} from './studio-document.ts';
import {fileText,importSheetFile} from './studio-import.ts';
import {ImportProblem} from './studio-zip.ts';

/** The body of POST /api/studio/artifacts for a picked file (docs/artifacts.md): CSV, TSV and XLSX become a spreadsheet, Markdown a document. */
export async function importedArtifact(file:File):Promise<{title:string;kind:StudioKind;entry:string;content:string;note:string;notes:string[]}>{
 const title=file.name.replace(/\.[^.]*$/,'').trim().slice(0,200)||'가져온 파일',note=(file.name+'에서 가져옴').slice(-500);
 if(/\.(?:md|markdown)$/i.test(file.name)){
  const text=fileText(new Uint8Array(await file.arrayBuffer()));
  return {title,kind:'document',entry:'document.json',content:JSON.stringify(writeDocument(importMarkdown(text)),null,1),note,notes:[]};
 }
 if(!/\.(?:csv|tsv|xls[xm])$/i.test(file.name))throw new ImportProblem('CSV, TSV, XLSX, Markdown 파일만 가져올 수 있습니다.');
 const {book,notes}=await importSheetFile(file);
 return {title,kind:'spreadsheet',entry:'spreadsheet.json',content:JSON.stringify(book),note,notes};
}
