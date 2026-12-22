import {describe,expect,it} from 'vitest';
import type {StudioData,StudioDocument,StudioSlides,StudioSpreadsheet,StudioWhiteboard} from '@agent-os/contracts/studio';
import {writeZip} from '../../apps/web/src/studio-zip.ts';
import {chrome,studioWindow} from './studio-editor-harness.ts';

/* The five artifact editors in a real browser against the real /api/studio routes (docs/artifacts.md, step 4). */
describe.skipIf(chrome===null)('artifact editors in a real browser',()=>{
 const w=studioWindow(),{edit,press,saveNew}=w;

 it('spreadsheet: types, moves with the keyboard, computes, undoes, and saves everything as one version',async()=>{
  const {artifact,page}=await edit('spreadsheet'),cell=(address:string)=>page.locator(`td[data-at="${Number(address.slice(1))-1},${address.charCodeAt(0)-65}"]`),keys=page.keyboard,text=(address:string)=>cell(address).textContent();
  await cell('B2').click();
  await keys.type('2000000');await keys.press('Enter');
  expect(await text('B2')).toBe('2,000,000');expect(await text('B4')).toBe('10,400,000');
  // Enter went down; F2 edits what is there, Escape gives it back; Tab goes right after typing.
  await keys.press('F2');await keys.type('9');await keys.press('Escape');
  expect(await text('B3')).toBe('8,400,000');
  await keys.type('=B2*2');await keys.press('Tab');await keys.type('글');await keys.press('Enter');
  expect(await text('B3')).toBe('4,000,000');expect(await text('C3')).toBe('글');
  await keys.press('Control+z');expect(await text('C3')).toBe('8,650,000');
  await keys.press('Control+Shift+z');expect(await text('C3')).toBe('글');
  await keys.press('Control+z');await keys.press('Control+z');await keys.press('Control+z');
  expect(await text('B4')).toBe('9,600,000');
  expect(await page.getByRole('button',{name:'실행 취소'}).isDisabled()).toBe(true);
  // A range: cleared at once, one undo brings it back; formats by shortcut; the field above the table edits too.
  await cell('A2').click();await keys.press('Shift+ArrowRight');await keys.press('Shift+ArrowDown');
  expect(await page.locator('output[aria-label="선택한 칸"]').textContent()).toBe('A2:B3');
  await keys.press('Delete');expect(await text('B4')).toBe('0');
  await keys.press('Control+z');expect(await text('B4')).toBe('9,600,000');
  await cell('A2').click();await keys.press('Control+b');
  await page.getByRole('textbox',{name:'칸의 내용'}).fill('=1+1');await keys.press('Enter');
  expect(await text('A2')).toBe('2');expect(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label'))).toMatch(/^A3/);
  // Rows and sheets; formulas follow.
  await cell('A2').click();await press(page,'위에 행 추가');
  expect(await text('B5')).toBe('9,600,000');
  await press(page,'시트 이름 바꾸기');await page.getByLabel('시트 이름',{exact:true}).fill('메모');await page.getByRole('dialog').getByRole('button',{name:'바꾸기'}).click();
  await page.getByText('같은 이름의 시트가 있습니다.').waitFor();
  await page.getByLabel('시트 이름',{exact:true}).fill('2026');await keys.press('Enter');await page.getByRole('tab',{name:'2026'}).waitFor();
  await press(page,'시트 추가');await page.getByRole('tab',{name:'Sheet3'}).waitFor();
  await cell('A1').click();await keys.type('저장 직전 값');
  // Not confirmed with Enter: the save takes it along.
  // The new version is slow to load: the focus must still come back to the button that opened the editor (checked at the end).
  await page.route(/\/versions\/2$/,async route=>{await new Promise(done=>setTimeout(done,700));await route.fallback();});
  await page.getByLabel('메모',{exact:true}).fill('예산 고침');await saveNew(page,2);
  const {content,author,note,version}=await w.stored<StudioSpreadsheet>(artifact.id);
  expect([version,author,note]).toEqual([2,'owner','예산 고침']);expect((await w.store.get(artifact.id)).versions).toHaveLength(2);
  expect(content.sheets.map(sheet=>sheet.name)).toEqual(['2026','메모','Sheet3']);
  expect(content.sheets[0]!.cells).toMatchObject({A3:{formula:'=1+1',format:{bold:true}},B5:{formula:'=SUM(B3:B4)'}});expect(content.sheets[0]!.cells.A2).toBeUndefined();
  expect(content.sheets[2]!.cells).toEqual({A1:{value:'저장 직전 값'}});
  await expect.poll(()=>page.evaluate(()=>document.activeElement?.textContent)).toBe('편집');
 },120_000);

 it('spreadsheet: copies and pastes with formulas inside, as TSV with other programs, and refuses too much',async()=>{
  const {artifact,page}=await edit('spreadsheet'),keys=page.keyboard,at=(row:number,column:number)=>page.locator(`td[data-at="${row},${column}"]`),clipboard=()=>page.evaluate(()=>navigator.clipboard.readText());
  await at(1,3).click();await keys.press('ControlOrMeta+c');
  expect(await clipboard()).toBe('-85000');
  await at(6,3).click();await keys.press('ControlOrMeta+v');
  await page.evaluate(()=>navigator.clipboard.writeText('이름\t값\n"줄\n바꿈"\t=1+2\n\'=글\t12%'));
  await at(8,0).click();await keys.press('ControlOrMeta+v');
  expect([await at(9,1).textContent(),await at(10,0).textContent(),await at(10,1).textContent()]).toEqual(['3','=글','12%']);
  await keys.press('ControlOrMeta+x');expect(await at(9,1).textContent()).toBe('');
  expect(await clipboard()).toContain("'=글");
  await keys.press('Control+z');
  await page.evaluate(()=>navigator.clipboard.writeText(Array.from({length:600},()=>Array(100).fill('1').join('\t')).join('\n')));
  await at(12,0).click();await keys.press('ControlOrMeta+v');
  await page.getByText(/50,000개까지입니다\. 바꾸지 않았습니다/).waitFor();
  expect(await at(12,0).textContent()).toBe('');
  await saveNew(page,2);
  const {content}=await w.stored<StudioSpreadsheet>(artifact.id);
  expect(content.sheets[0]!.cells).toMatchObject({D7:{formula:'=C7-B7',format:{number:'#,##0'}},A10:{value:'줄\n바꿈'},B10:{formula:'=1+2'},A11:{value:'=글'},B11:{value:.12}});
 },120_000);

 it('spreadsheet: Korean typed through an input method starts in the cell, and a file adds its sheets',async()=>{
  const {page}=await edit('spreadsheet'),session=await page.context().newCDPSession(page),cell=page.locator('td[data-at="7,0"]');
  await cell.click();
  await session.send('Input.imeSetComposition',{selectionStart:1,selectionEnd:1,text:'하'});await session.send('Input.imeSetComposition',{selectionStart:1,selectionEnd:1,text:'한'});await session.send('Input.insertText',{text:'한'});
  await page.keyboard.press('Enter');
  expect(await cell.locator('.studio-cell-text').textContent()).toBe('한');
  const file=page.locator('.studio-editing input[type=file]');
  await file.setInputFiles({name:'실적.csv',mimeType:'text/csv',buffer:Buffer.from('지역,값\n서울,3\n=cmd,4')});
  await page.getByRole('tab',{name:'실적'}).waitFor();await page.getByText(/=로 시작하는 칸 1개/).waitFor();
  await file.setInputFiles({name:'나쁨.xlsx',mimeType:'application/octet-stream',buffer:Buffer.from(writeZip([['../x','1']]))});
  await page.getByText(/허용하지 않는 경로/).waitFor();
  expect(await page.getByRole('tab').allTextContents()).toEqual(['예산','메모','실적']);
 },60_000);

 it('document: blocks are typed, split, marked, moved and removed with the keyboard, and saved',async()=>{
  const {artifact,page}=await edit('document'),keys=page.keyboard,blocks=page.locator('.studio-doc-block'),field=(number:number)=>blocks.nth(number-1).locator('textarea');
  /** Home and End do not move the caret on every system. */
  const caret=(at:'start'|'end')=>page.evaluate(at=>{const element=document.activeElement as HTMLTextAreaElement,to=at==='start'?0:element.value.length;element.setSelectionRange(to,to);},at);
  expect(await blocks.count()).toBe(9);
  await field(1).click();await caret('end');await keys.type(' 개정');await keys.press('Enter');await keys.type('새 문단입니다');
  expect(await blocks.nth(1).getAttribute('data-type')).toBe('paragraph');
  await keys.down('Shift');for(let count=0;count<5;count++)await keys.press('ArrowLeft');await keys.up('Shift');await keys.press('Control+b');
  expect(await field(2).inputValue()).toBe('새 **문단입니다**');
  await keys.press('Control+i');expect(await field(2).inputValue()).toBe('새 ***문단입니다***');await keys.press('Control+z');expect(await field(2).inputValue()).toBe('새 **문단입니다**');
  await caret('end');await keys.type(' ');await keys.press('Control+k');
  await page.getByLabel('보이는 글').fill('안내');await page.getByLabel('주소').fill('javascript:alert(1)');await keys.press('Enter');
  await page.getByText('http 또는 https 주소를 넣으세요.').waitFor();
  await page.getByLabel('주소').fill('example.com');await keys.press('Enter');
  await expect.poll(()=>field(2).inputValue()).toBe('새 **문단입니다** [안내](https://example.com/)');
  await keys.press('Alt+ArrowUp');expect(await blocks.first().getAttribute('data-type')).toBe('paragraph');
  await keys.press('Control+z');expect(await blocks.first().getAttribute('data-type')).toBe('h1');await keys.press('Control+y');
  // A list grows by lines, an empty line ends it; Backspace at the start joins; a type changes with its words.
  await press(page,'글머리 목록 추가');await keys.type('하나');await keys.press('Enter');await keys.type('둘');await keys.press('Enter');await keys.press('Enter');await keys.type('끝');
  expect([await field(2).inputValue(),await field(3).inputValue()]).toEqual(['하나\n둘','끝']);
  await caret('start');await keys.press('Backspace');expect(await field(2).inputValue()).toBe('하나\n둘끝');
  await page.getByLabel('블록 종류').selectOption('table');
  await blocks.nth(1).getByRole('textbox',{name:'제목 행 2열'}).fill('값 | 단위');await press(page,'행 추가');
  await press(page,'미리보기');
  expect(await page.locator('.studio-edit-scroll strong').first().textContent()).toBe('문단입니다');expect(await page.locator('.studio-edit-scroll table').count()).toBe(2);
  await page.locator('.studio-edit-tools').getByRole('button',{name:'편집'}).click();
  await saveNew(page,2);
  const {content}=await w.stored<StudioDocument>(artifact.id),texts=content.blocks.map(block=>block.text);
  expect(texts.slice(0,3)).toEqual(['새 **문단입니다** [안내](https://example.com/)','| 하나 | 값 \\| 단위 |\n|---|---|\n| 둘끝 |  |\n|  |  |','# 배포 절차 개정']);
  expect(texts).toHaveLength(11);expect(content.blocks.find(block=>block.id==='next')!.text).toBe('## 다음 회의');
 },120_000);

 it('slides: adds, copies and orders slides, moves and resizes elements, edits a chart and notes, and presents',async()=>{
  const {artifact,page}=await edit('slides'),keys=page.keyboard,marks=page.locator('.studio-slide-mark>button'),strip=page.locator('.studio-strip>li'),value=(label:string)=>page.getByLabel(label,{exact:true}).inputValue();
  const box=page.getByRole('button',{name:/^둥근 사각형: 목표/});
  await box.focus();await keys.press('Enter');await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('TEXTAREA');
  await box.focus();await keys.press('ArrowRight');await keys.press('ArrowRight');await keys.press('Shift+ArrowUp');
  expect([await value('가로 위치'),await value('높이')]).toEqual(['8','9']);
  // A drag with the pointer is one step to undo.
  const place=(await box.boundingBox())!,work=(await page.locator('.studio-slide-work').boundingBox())!;
  await page.mouse.move(place.x+20,place.y+10);await page.mouse.down();await page.mouse.move(place.x+20+work.width*.1,place.y+10-work.height*.2,{steps:8});await page.mouse.up();
  expect(Math.abs(Number(await value('가로 위치'))-18)).toBeLessThan(.6);expect(Math.abs(Number(await value('세로 위치'))-64)).toBeLessThan(.6);
  await keys.press('Control+z');expect(await value('가로 위치')).toBe('8');await keys.press('Control+y');
  const corner=(await page.locator('.studio-slide-mark i[data-corner=se]').boundingBox())!;
  await page.mouse.move(corner.x+6,corner.y+6);await page.mouse.down();await page.mouse.move(corner.x+6+work.width*.1,corner.y+6,{steps:5});await page.mouse.up();
  expect(Math.abs(Number(await value('너비'))-40)).toBeLessThan(.6);
  // The chart's numbers: a new row grows it.
  await page.getByRole('button',{name:/^차트: 주당/}).focus();await keys.press('Enter');
  await page.locator('.studio-props td[data-at="4,0"]').click();await keys.type('재무');await keys.press('Tab');await keys.type('7');await keys.press('Enter');
  await page.getByLabel('차트 종류').selectOption('line');
  await press(page,'사각형 추가');await page.locator('.studio-props').getByLabel('글',{exact:true}).fill('새 상자');expect(await marks.count()).toBe(6);
  await marks.last().focus();await keys.press('Delete');expect(await marks.count()).toBe(5);
  await page.getByLabel('발표 메모').fill('천천히 **말합니다**');
  await press(page,'복제');expect(await strip.count()).toBe(4);
  await press(page,'슬라이드 추가');await page.getByRole('button',{name:'글: # 제목'}).waitFor();
  await strip.nth(2).locator('button').focus();await keys.press('Alt+ArrowUp');
  await expect.poll(()=>page.locator('.studio-strip li[aria-current] button').getAttribute('aria-label')).toBe('슬라이드 2');
  await strip.nth(4).locator('button').click();await press(page,'슬라이드 삭제');expect(await strip.count()).toBe(4);
  // Presentation: keys, Escape, and the focus back where it was.
  await strip.first().locator('button').click();await press(page,'발표');
  const show=page.locator('.studio-show');await show.waitFor();
  await keys.press('ArrowRight');expect(await show.getAttribute('aria-label')).toBe('발표: 슬라이드 2 / 4');
  await keys.press('Space');await keys.press('End');await keys.press('ArrowRight');expect(await show.getAttribute('aria-label')).toBe('발표: 슬라이드 4 / 4');
  const size=(await show.locator('.studio-slide').boundingBox())!;expect(size.width).toBeGreaterThan(1100);
  await keys.press('Escape');await show.waitFor({state:'detached'});
  expect(await page.evaluate(()=>document.activeElement?.textContent)).toBe('발표');
  await saveNew(page,2);
  const {content}=await w.stored<StudioSlides>(artifact.id);
  expect(content.slides).toHaveLength(4);expect(content.slides[1]!.elements).toHaveLength(2);
  const first=content.slides[0]!,chart=first.elements[2]!;
  expect(first.notes).toBe('천천히 **말합니다**');expect(content.slides[2]!.notes).toBe(first.notes);
  expect(chart.type==='chart'&&chart.chart).toMatchObject({type:'line',categories:['영업','지원','개발','재무'],series:[{values:[9,12,6,7]},{values:[4,5,3,null]}]});
 },150_000);

 it('slides: takes a real picture and refuses a file that only says it is one',async()=>{
  const {artifact,page}=await edit('slides'),input=page.locator('.studio-edit-tools input[type=file]');
  const png=Buffer.from(await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=20;canvas.height=10;canvas.getContext('2d')!.fillRect(0,0,20,10);return canvas.toDataURL('image/png').split(',')[1]!;}),'base64');
  await input.setInputFiles({name:'a.png',mimeType:'image/png',buffer:Buffer.from('<svg onload=alert(1)>')});
  await page.getByText('PNG, JPEG, GIF, WebP 그림만 넣을 수 있습니다.').waitFor();
  await input.setInputFiles({name:'로고.png',mimeType:'image/png',buffer:png});
  await page.getByLabel('대체 글').waitFor();expect(await page.getByLabel('대체 글').inputValue()).toBe('로고');
  await saveNew(page,2);
  const {content}=await w.stored<StudioSlides>(artifact.id);expect(content.slides[0]!.elements.at(-1)).toMatchObject({type:'image',alt:'로고',src:'data:image/png;base64,'+png.toString('base64')});
 },60_000);

 it('data: edits the table, its columns and its charts',async()=>{
  const {artifact,page}=await edit('data'),keys=page.keyboard,at=(row:number,column:number)=>page.locator(`.studio-edit-grid td[data-at="${row},${column}"]`),name=page.getByLabel('열 이름',{exact:true}),charts=page.locator('.studio-edit-charts>ul>li');
  await at(6,0).click();await keys.type('13월');await keys.press('Tab');await keys.type('1,234');await keys.press('Enter');
  expect(await at(6,1).textContent()).toBe('1,234');expect(await page.getByRole('rowheader').last().textContent()).toBe('새 행');
  await at(0,2).click();await name.fill('부산항');
  await press(page,'오른쪽에 열 추가');await name.fill('비고');
  await at(0,1).click();await press(page,'열 삭제');
  await press(page,'차트 추가');
  const last=page.getByRole('group',{name:'차트 3 설정'});await last.getByLabel('종류').selectOption('area');await last.getByLabel('제목').fill('새 차트');
  expect(await charts.locator('figure').count()).toBe(3);
  await press(page,'차트 2 삭제');
  // Deleting the only column of the charts says so, and one undo brings all back.
  await at(0,1).click();await press(page,'열 삭제');await page.getByText(/차트 2개도 지웠습니다/).waitFor();expect(await charts.count()).toBe(0);
  await press(page,'실행 취소');expect(await charts.count()).toBe(2);
  await saveNew(page,2);
  const {content}=await w.stored<StudioData>(artifact.id);
  expect(content.columns.map(column=>[column.key,column.label])).toEqual([['month','월'],['busan','부산항'],['col5','비고'],['done','마감']]);
  expect(content.rows[6]).toEqual(['13월',null,null,null]);
  expect(content.charts).toEqual([{type:'line',title:'월별 추이',x:'month',y:['busan']},{type:'area',title:'새 차트',x:'month',y:['busan']}]);
 },90_000);

 it('whiteboard: draws, connects, moves, resizes, zooms and deletes with pointer and keyboard',async()=>{
  const {artifact,page}=await edit('whiteboard'),keys=page.keyboard,canvas=page.locator('.studio-board-canvas'),area=(await canvas.boundingBox())!,mark=(id:string)=>page.locator(`[data-item="${id}"]`);
  const center=async(id:string):Promise<[number,number]>=>{const box=(await mark(id).boundingBox())!;return [box.x+box.width/2,box.y+box.height/2];};
  const drag=async(from:[number,number],to:[number,number])=>{await page.mouse.move(...from);await page.mouse.down();await page.mouse.move(to[0],to[1],{steps:10});await page.mouse.up();};
  const now=async()=>{await page.waitForTimeout(700);return JSON.parse(await page.evaluate(id=>(JSON.parse(sessionStorage.getItem('agent-os.studio.draft.'+id)!) as {text:string}).text,artifact.id)) as StudioWhiteboard;};
  const tool=(name:string)=>page.locator('.studio-edit-tools').getByRole('button',{name,exact:true}).click();
  await tool('타원');await drag([area.x+area.width-190,area.y+30],[area.x+area.width-60,area.y+110]);
  await page.locator('.studio-props').getByLabel('글',{exact:true}).fill('저장소');
  expect((await now()).elements.at(-1)).toMatchObject({type:'shape',id:'shape1',shape:'ellipse',text:'저장소'});
  await tool('연결선');await drag(await center('api'),await center('shape1'));
  await tool('자유선');await drag([area.x+40,area.y+area.height-40],[area.x+140,area.y+area.height-90]);
  const drawn=await now();expect(drawn.elements.slice(-2)).toMatchObject([{type:'arrow',from:{id:'api'},to:{id:'shape1'}},{type:'draw'}]);
  // Move by pointer (one undo), resize by a corner, nudge by keys.
  await tool('선택');
  const before=drawn.elements[0]!,middle=await center('web');await drag(middle,[middle[0]+60,middle[1]+40]);
  const moved=(await now()).elements[0]!;if(before.type!=='shape'||moved.type!=='shape')throw new Error('fixture');
  expect(moved.x-before.x).toBeGreaterThan(20);expect(moved.y-before.y).toBeGreaterThan(10);
  await keys.press('Control+z');expect((await now()).elements[0]).toEqual(before);
  const corner=(await page.locator('[data-corner=se]').boundingBox())!;await drag([corner.x+5,corner.y+5],[corner.x+45,corner.y+35]);
  const larger=(await now()).elements[0]!;expect(larger.type==='shape'&&larger.w>before.w+20&&larger.h>before.h+10&&larger.x===before.x).toBe(true);
  await mark('n').focus();await keys.press('ArrowLeft');await keys.press('Shift+ArrowDown');expect((await now()).elements.find(item=>item.id==='n')).toMatchObject({x:-10,y:131});
  // A tool with Enter puts a note in the middle; its text field is ready.
  await tool('메모');await canvas.focus();await keys.press('Enter');await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('TEXTAREA');await keys.type('키보드로 만든 메모');
  await page.getByLabel('다른 요소로 연결').selectOption('t');
  const zoom=page.locator('.studio-edit-tools [role=status]'),shown=await zoom.textContent();await press(page,'확대');expect(await zoom.textContent()).not.toBe(shown);await press(page,'화면에 맞춤');
  await mark('ok').focus();await keys.press('Delete');
  expect((await now()).elements.map(item=>item.id)).toEqual(['web','api','n','t','a1','shape1','arrow1','draw1','note1','arrow2']);
  await saveNew(page,2);
  const {content}=await w.stored<StudioWhiteboard>(artifact.id);expect(content.elements.find(item=>item.id==='note1')).toMatchObject({type:'note',text:'키보드로 만든 메모'});
  await page.locator('.studio-board [data-part-tag=draw]').waitFor();
 },120_000);
});
