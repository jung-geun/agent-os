import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Page} from 'playwright';
import {describe,expect,it} from 'vitest';
import type {StudioDocument,StudioWhiteboard} from '@agent-os/contracts/studio';
import {openZip} from '../../apps/web/src/studio-zip.ts';
import {agent,chrome,studioWindow,type Kind} from './studio-editor-harness.ts';
import {studioContents} from './studio-ui-fixtures.ts';

/* What happens around the editors in a real browser (docs/artifacts.md, step 4): conflicts, unsaved changes, exports, printing and imports. */
describe.skipIf(chrome===null)('saving, leaving, exporting and importing in a real browser',()=>{
 const w=studioWindow(),{edit,press,saveNew,open,save}=w;

 it('a version saved meanwhile: nothing is overwritten unasked, and each choice does what it says',async()=>{
  const {artifact,page}=await edit('document'),first=page.getByRole('textbox',{name:/^1번째 블록/});
  await first.fill('내 제목');
  await w.store.update(artifact.id,{content:JSON.stringify({blocks:[{type:'markdown',text:'# 에이전트 제목'}]})},agent);
  await page.keyboard.press('Control+s');
  await page.getByText(/새 버전\(2\)이 저장되어 바로 저장하지 않았습니다/).waitFor();
  expect((await w.store.get(artifact.id)).artifact.currentVersion).toBe(2);expect(await first.inputValue()).toBe('내 제목');
  await press(page,'계속 편집');await first.fill('내 제목 2');await press(page,'새 버전으로 저장');
  await press(page,'새 아티팩트로 저장');await page.getByText(/내 편집을 새 아티팩트로 저장했습니다/).waitFor();
  const own=(await w.store.list({search:'내 편집'})).items[0]!;expect((await w.stored<StudioDocument>(own.id)).content.blocks[0]!.text).toBe('# 내 제목 2');
  expect((await w.store.get(artifact.id)).artifact.currentVersion).toBe(2);
  // On top of the newer version, which stays in the list.
  await press(page,'편집');await first.fill('셋째');
  await w.store.update(own.id,{content:JSON.stringify({blocks:[]})},agent);
  await press(page,'새 버전으로 저장');await press(page,'버전 2 위에 저장');await page.getByText('버전 3(으)로 저장했습니다.').waitFor();
  expect((await w.stored<StudioDocument>(own.id)).content.blocks[0]!.text).toBe('# 셋째');expect((await w.store.get(own.id)).versions).toHaveLength(3);
 },90_000);

 it('unsaved changes: asked before leaving, kept as a draft over a reload, dropped only when told so',async()=>{
  const {artifact,page}=await edit('data'),keys=page.keyboard,cell=page.locator('.studio-edit-grid td[data-at="0,0"]'),text=()=>cell.locator('.studio-cell-text').textContent(),dialog=page.getByRole('dialog',{name:'저장하지 않은 편집'}),closing=()=>page.evaluate(()=>(window as unknown as {closeWindow():Promise<string>}).closeWindow());
  // Nothing changed: no question.
  expect(await closing()).toBe('closed');
  await cell.click();await keys.type('바꾼 달');await keys.press('Enter');
  await press(page,'아티팩트 목록');await dialog.waitFor();
  expect(await page.evaluate(()=>document.activeElement?.textContent)).toBe('계속 편집');
  await keys.press('Escape');await dialog.waitFor({state:'detached'});expect(await text()).toBe('바꾼 달');
  const closed=closing();await dialog.waitFor();await dialog.getByRole('button',{name:'계속 편집'}).click();expect(await closed).toMatch(/저장하지 않은 편집/);
  // A reload is warned about by the browser; the text still in the cell is not lost either.
  await cell.click();await keys.type('쓰다 만 글');
  await page.reload();expect(w.dialogs).toEqual(['beforeunload']);
  await page.getByText('저장하지 않은 편집을 이어서 엽니다.').waitFor();expect(await text()).toBe('쓰다 만 글');
  // Kept as a draft, then opened again from the list.
  await press(page,'아티팩트 목록');await dialog.getByRole('button',{name:'초안으로 두고 나가기'}).click();
  await page.getByRole('link',{name:/지역별 판매/}).first().click();await expect.poll(text).toBe('쓰다 만 글');
  await press(page,'실행 취소');expect(await text()).toBe('7월');await press(page,'다시 실행');
  await press(page,'편집 끝내기');await dialog.getByRole('button',{name:'변경 버리기'}).click();
  await page.locator('.studio-area').waitFor();
  expect(await page.evaluate(id=>sessionStorage.getItem('agent-os.studio.draft.'+id),artifact.id)).toBeNull();
  expect((await w.store.get(artifact.id)).versions).toHaveLength(1);
  await press(page,'편집');await expect.poll(text).toBe('7월');
 },90_000);

 it('a failed save keeps the editor and its content, with the reason',async()=>{
  const {artifact,page}=await edit('whiteboard');
  await page.route('**/versions',route=>route.request().method()==='POST'?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'service',message:'저장소를 쓰지 못했습니다.'}})}):route.continue());
  await page.locator('[data-item=web]').focus();await page.keyboard.press('Delete');await press(page,'새 버전으로 저장');
  await page.getByText('저장소를 쓰지 못했습니다.').waitFor();expect(await page.locator('[data-item=web]').count()).toBe(0);
  await page.unroute('**/versions');await saveNew(page,2);expect((await w.stored<StudioWhiteboard>(artifact.id)).content.elements.some(item=>item.id==='web')).toBe(false);
 },60_000);

 const take=async(page:Page,label:string)=>{
  await press(page,'내보내기');const waiting=page.waitForEvent('download');await page.getByRole('dialog').getByRole('button',{name:label,exact:true}).click();
  const download=await waiting,bytes=new Uint8Array(await readFile(await download.path()));await page.getByRole('dialog').waitFor({state:'detached'});await page.getByText(/파일을 만들었습니다/).waitFor();
  return {name:download.suggestedFilename(),bytes};
 };
 const keep=async(name:string,bytes:Uint8Array)=>{const dir=process.env.STUDIO_FILES_DIR;if(dir){await mkdir(dir,{recursive:true});await writeFile(join(dir,name),bytes);}};
 it('downloads every format of every kind',async()=>{
  const wanted:[Kind,[string,RegExp][]][]=[['document',[['Word (DOCX)',/\.docx$/],['Markdown',/\.md$/],['HTML',/\.html$/]]],['slides',[['PowerPoint (PPTX)',/\.pptx$/]]],['spreadsheet',[['Excel (XLSX)',/\.xlsx$/],['CSV',/ csv\.zip$/]]],['data',[['CSV',/\.csv$/],['차트 SVG',/ svg\.zip$/]]],['whiteboard',[['SVG',/\.svg$/],['PNG',/\.png$/]]]];
  for(const [kind,formats] of wanted){
   const page=await open('/studio/'+(await save(kind)).id);
   for(const [label,name] of formats){
    const file=await take(page,label);expect(file.name).toMatch(name);await keep('browser-'+kind+'.'+file.name.split('.').at(-1)!,file.bytes);
    if(/\.(?:docx|pptx|xlsx|zip)$/.test(file.name))expect(openZip(file.bytes).names.length).toBeGreaterThan(1);
    if(file.name.endsWith('.png')){const view=new DataView(file.bytes.buffer,file.bytes.byteOffset);expect(view.getUint32(0)).toBe(0x89504e47);expect(view.getUint32(16)).toBeGreaterThan(400);}
   }
  }
 },120_000);

 it('prints a document and slides on paper of their own, in light colours, with nothing of the console',async()=>{
  for(const kind of ['document','slides'] as const){
   const page=await open('/studio/'+(await save(kind)).id);
   await page.evaluate(()=>document.documentElement.setAttribute('data-color-scheme','dark'));
   // The print window cannot open here: what it would get is taken at that moment.
   await page.evaluate(()=>Object.assign(window,{print:()=>Object.assign(window,{printed:document.querySelector('.studio-print')!.cloneNode(true),mark:document.documentElement.getAttribute('data-studio-print'),printTitle:document.title})}));
   await press(page,'내보내기');await page.getByRole('dialog').getByRole('button',{name:'PDF',exact:true}).click();
   await page.getByText(/인쇄 창을 닫았습니다/).waitFor({timeout:30_000});
   const taken=await page.evaluate(()=>{const {mark,printTitle}=window as unknown as {mark:string;printTitle:string};return {mark,printTitle,left:document.documentElement.hasAttribute('data-studio-print'),roots:document.querySelectorAll('.studio-print').length};});
   expect(taken).toEqual({mark:kind,printTitle:studioContents[kind].title,left:false,roots:0});
   await page.evaluate(mark=>{document.documentElement.setAttribute('data-studio-print',mark);document.body.append((window as unknown as {printed:HTMLElement}).printed);},kind);
   const pdf=await page.pdf({preferCSSPageSize:true,printBackground:true}),raw=pdf.toString('latin1'),pages=raw.match(/\/Type\s*\/Page\b(?!s)/g)!.length,paper=/\/MediaBox\s*\[([^\]]*)\]/.exec(raw)![1]!.trim().split(/\s+/).map(Number);
   await keep(kind+'.pdf',pdf);
   if(kind==='slides'){expect(pages).toBe(3);expect([Math.round(paper[2]!),Math.round(paper[3]!)]).toEqual([960,540]);}
   else{expect(pages).toBeGreaterThanOrEqual(1);expect(pages).toBeLessThanOrEqual(3);expect(Math.round(paper[2]!)).toBe(595);expect(await page.locator('.studio-print .studio-diagram svg').count()).toBe(1);}
   await page.emulateMedia({media:'print'});
   expect(await page.locator('#root').isVisible()).toBe(false);
   expect(await page.locator('.studio-print').evaluate(item=>getComputedStyle(item).color)).toBe('rgb(29, 39, 51)');
  }
 },120_000);

 it('the library makes artifacts from files and says what was read differently; a bad file makes none',async()=>{
  const page=await open('/studio'),input=page.locator('input[type=file]');await page.getByRole('heading',{name:'새로 만들기'}).waitFor();const before=(await w.store.list()).total;
  await input.setInputFiles({name:'x.xlsx',mimeType:'application/octet-stream',buffer:Buffer.from('this is not a zip archive')});
  await page.getByText(/ZIP 구조가 올바르지 않은/).waitFor();expect((await w.store.list()).total).toBe(before);
  await input.setInputFiles({name:'회의.md',mimeType:'text/markdown',buffer:Buffer.from('# 회의\n\n<img src=x onerror="top.hacked=1">\n\n*끝*')});
  await page.getByText('“회의.md”에서 가져왔습니다.').waitFor();
  expect(await page.locator('.studio-area em').textContent()).toBe('끝');expect(await page.locator('.studio-area img').count()).toBe(0);
  await press(page,'아티팩트 목록');await input.setInputFiles({name:'표.csv',mimeType:'text/csv',buffer:Buffer.from('a,=1\n')});
  await page.getByText(/=로 시작하는 칸 1개는 계산하지 않고/).waitFor();
  expect((await w.store.list({search:'표'})).items[0]).toMatchObject({kind:'spreadsheet',title:'표'});
 },60_000);
});
