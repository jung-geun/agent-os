import {describe,expect,it} from 'vitest';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {displayWidth,fencedTable,plainCell,splitRow,splitTables,tableAt} from '@agent-os/contracts/markdown-table';
import {boxTables,discordTables,balanceFences} from '../../apps/control/src/discord-tables.ts';
import {replyChunks} from '../../apps/control/src/discord-channel.ts';
import {Markdown} from '../../apps/web/src/agent-chat-message.tsx';

const screenshot=['| 화면 | 여는 방법 |','|---|---|','| **채팅** | 왼쪽 메뉴에서 `채팅` 선택 |','| **작업** | 상단 탭 |'].join('\n');
const fences=(text:string)=>text.split('\n').filter(line=>/^```/.test(line)).length;

describe('markdown table parser',()=>{
 it('reads alignment, escaped pipes, code spans, uneven rows and missing outer pipes',()=>{
  const found=tableAt(['a | b | c',':--|:-:|--:','1 \\| 2 | `x|y` | **z**','only |'],0)!;
  expect(found.table.align).toEqual(['left','center','right']);
  expect(found.table.rows).toEqual([['1 | 2','`x|y`','**z**'],['only','','']]);
  expect(splitRow('| a | b |')).toEqual(['a','b']);
  expect(splitRow('| a | |')).toEqual(['a','']);
  expect(tableAt(['| a | b |','| a | b |'],0)).toBeNull();
  expect(tableAt(['| a | b |'],0)).toBeNull();
 });
 it('measures CJK and emoji as two columns, combining marks as zero',()=>{
  expect(displayWidth('화면')).toBe(4);
  expect(displayWidth('ab')).toBe(2);
  expect(displayWidth('✅')).toBe(2);
  expect(displayWidth('e\u0301')).toBe(1);
  expect(plainCell('**채팅** `x` [링크](http://a.b)')).toBe('채팅 x 링크');
 });
 it('finds a table alone in a fenced block and leaves other code alone',()=>{
  expect(splitTables('앞\n```markdown\n'+screenshot+'\n```\n뒤').map(s=>s.type)).toEqual(['text','table','text']);
  expect(splitTables('```\n'+screenshot+'\n```').map(s=>s.type)).toEqual(['table']);
  const code='```python\n'+screenshot+'\n```';
  expect(splitTables(code)).toEqual([{type:'text',text:code}]);
  const mixed='```\n'+screenshot+'\n그리고 글\n```';
  expect(splitTables(mixed).every(s=>s.type==='text')).toBe(true);
  expect(fencedTable('a,b\n1,2','csv')?.rows).toEqual([['1','2']]);
  expect(fencedTable('a,b\n1,2','')).toBeNull();
  expect(fencedTable('a\tb\n1\t2','tsv')?.header).toEqual(['a','b']);
 });
});

describe('Discord table output',()=>{
 it('turns a table with Hangul into cards without column alignment',()=>{
  expect(discordTables('표입니다\n\n'+screenshot+'\n\n끝')).toBe(['표입니다','','**채팅**','- 여는 방법: 왼쪽 메뉴에서 `채팅` 선택','','**작업**','- 여는 방법: 상단 탭','','끝'].join('\n'));
 });
 it('keeps a table of ASCII cells aligned, with ASCII lines only, also when it is converted twice',()=>{
  const source='| name | count |\n|---|--:|\n| **a** | 1 |\n| long name | 1234 |',out=discordTables(source);
  expect(out).toBe(['```','name      | count','-----------------','a         |     1','long name |  1234','```'].join('\n'));
  expect(discordTables(out)).toBe(out);
  const wrapped=discordTables(source+'\n| '+'word '.repeat(30)+'| 2 |');
  expect(wrapped).toMatch(/^[\x20-\x7e\n]+$/);expect(discordTables(wrapped)).toBe(wrapped);
  for(const line of wrapped.split('\n'))expect(line.length).toBeLessThanOrEqual(60);
  // One character outside ASCII and the columns could not be trusted any more.
  expect(discordTables(source.replace('name','이름'))).not.toContain('```');
  expect(discordTables(source.replace('| 1 |','| ✅ |'))).not.toContain('```');
 });
});

describe('Telegram and Slack table output',()=>{
 it('turns the screenshot table into an aligned box',()=>{
  const out=boxTables('표입니다\n\n'+screenshot+'\n\n끝');
  expect(out).toBe(['표입니다','','```','화면 │ 여는 방법','─────┼────────────────────────','채팅 │ 왼쪽 메뉴에서 채팅 선택','작업 │ 상단 탭','```','','끝'].join('\n'));
  console.log(out);
 });
 it('keeps a table with a long cell in a code block and wraps the cell',()=>{
  const out=boxTables('| 부분 | 결과 |\n|---|---|\n| 1번째 | 통과 (954개) |\n| 2번째 | 693개 통과, **1개 실패** (자동화 저장 도구의 입력 형식 길이, 수정 후 재확인 전) |\n| 6번째 | 실행 중 |');
  const lines=out.split('\n');
  expect(lines[0]).toBe('```');expect(lines.at(-1)).toBe('```');
  for(const line of lines)expect(displayWidth(line),line).toBeLessThanOrEqual(60);
  const at=lines.findIndex(line=>line.startsWith('2번째'));
  expect(lines[at+1]).toMatch(/^ +│ \S/);
  expect(lines.slice(at,at+2).map(line=>line.split('│')[1]!.trim()).join(' ')).toBe('693개 통과, 1개 실패 (자동화 저장 도구의 입력 형식 길이, 수정 후 재확인 전)');
  expect(out).not.toContain('- 결과:');
 });
 it('breaks a word longer than its column and keeps links clickable below the table',()=>{
  const out=boxTables('| 이름 | 주소 |\n|---|---|\n| [릴리스](https://a.b/c) | https://example.com/'+'x'.repeat(80)+' |');
  const [box,links]=out.slice(4).split('\n```\n');
  for(const line of box!.split('\n'))expect(displayWidth(line)).toBeLessThanOrEqual(60);
  expect(links).toBe('- [릴리스](<https://a.b/c>)\n- <https://example.com/'+'x'.repeat(80)+'>');
 });
 it('falls back to cards only with too many columns',()=>{
  const row=(cell:string)=>'| '+Array.from({length:9},(_,i)=>cell+i).join(' | ')+' |';
  const out=boxTables(row('머리글')+'\n|'+'---|'.repeat(9)+'\n'+row('내용이 긴 칸 '));
  expect(out).not.toContain('```');
  expect(out).toContain('**내용이 긴 칸 0**\n- 머리글1: 내용이 긴 칸 1');
 });
 it('never leaves a code block open when splitting',()=>{
  const rows=Array.from({length:300},(_,i)=>`| 항목 ${i} | 설명 ${i} |`).join('\n');
  const chunks=[...replyChunks('앞 글\n\n| 이름 | 값 |\n|---|---|\n'+rows+'\n\n끝')];
  expect(chunks.length).toBeGreaterThan(1);
  for(const chunk of chunks){expect(chunk.length).toBeLessThanOrEqual(2000);expect(fences(chunk)%2).toBe(0);}
  expect([...balanceFences(['```js\na','b\n```']).toString()].length).toBeGreaterThan(0);
 });
});

describe('web table rendering',()=>{
 const html=(text:string)=>renderToStaticMarkup(createElement(Markdown,{text}));
 it('renders a pipe table with alignment and inline markdown',()=>{
  const out=html('| 화면 | 열기 |\n|:--|--:|\n| **채팅** | `a|b` [링크](https://x.y/) |');
  expect(out).toContain('<table');
  expect(out).toContain('<th scope="col" style="text-align:left">화면</th>');
  expect(out).toContain('<td style="text-align:left"><strong>채팅</strong></td>');
  expect(out).toContain('<code>a|b</code>');
  expect(out).toContain('href="https://x.y/"');
 });
 it('renders a table inside a fenced block, keeps other code and streaming tables as code',()=>{
  expect(html('```md\n'+screenshot+'\n```')).toContain('<td');
  expect(html('```python\n'+screenshot+'\n```')).not.toContain('<table');
  expect(html('```\n'+screenshot+'\n')).not.toContain('<table');
  expect(html('| a | b |')).not.toContain('<table');
 });
});
