import {describe,expect,it} from 'vitest';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {displayWidth,fencedTable,plainCell,splitRow,splitTables,tableAt} from '@agent-os/contracts/markdown-table';
import {discordTables,balanceFences} from '../../apps/control/src/discord-tables.ts';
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
 it('turns the screenshot table into an aligned box',()=>{
  const out=discordTables('표입니다\n\n'+screenshot+'\n\n끝');
  expect(out).toBe(['표입니다','','```','화면 │ 여는 방법','─────┼────────────────────────','채팅 │ 왼쪽 메뉴에서 채팅 선택','작업 │ 상단 탭','```','','끝'].join('\n'));
  console.log(out);
 });
 it('falls back to cards when too wide',()=>{
  const wide='| 화면 | 여는 방법 |\n|---|---|\n| **채팅** | '+'아주 긴 설명 '.repeat(8)+' |';
  const out=discordTables(wide);
  expect(out).toBe('**채팅**\n- 여는 방법: '+'아주 긴 설명 '.repeat(8).trim());
  console.log(out);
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
