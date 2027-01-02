import {readFile} from 'node:fs/promises';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {describe,expect,it} from 'vitest';
import {chipLabel,FullAccessConfirm,modeEvents,PermissionModeChip,PermissionModeMenu} from '../../apps/web/src/permission-mode-chip.tsx';
import {WebDesktopContext,type WebDesktopAPI} from '../../apps/web/src/web-desktop-context.tsx';

/* The permission mode chip under the composer (apps/web/src/permission-mode-chip.tsx), rendered to markup. */
const chip=(sessionId:string|null,data?:{mode:string;own?:boolean;until?:string|null},desktop:WebDesktopAPI|null=null)=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false,enabled:false}}});
 if(data)client.setQueryData(['native-agent','permission-mode',sessionId],data);
 return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(WebDesktopContext.Provider,{value:desktop},createElement(PermissionModeChip,{sessionId}))));
};
const menu=(props:Partial<Parameters<typeof PermissionModeMenu>[0]>={})=>renderToStaticMarkup(createElement(PermissionModeMenu,{current:'auto',isDefault:false,onPick:()=>undefined,onOpenSettings:()=>undefined,...props}));

describe('permission mode chip',()=>{
 it('is read again after a run ends, so `/mode full` typed in the chat shows on the chip (it kept 자동 before)',async()=>{
  // The chat invalidates ['native-agent','permission-mode'] on these events (agent-chat.tsx onEvent); the chip's query sits under it.
  for(const type of ['run.started','run.finished','run.question','safety.taint_confirm'])expect(modeEvents.has(type),type).toBe(true);
  expect(modeEvents.has('tool.start')).toBe(false);
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}}),id='33333333-3333-4333-8333-333333333333';
  let mode='auto';
  const read=()=>client.fetchQuery({queryKey:['native-agent','permission-mode',id],queryFn:async()=>({mode,own:true}),staleTime:Infinity});
  expect((await read()).mode).toBe('auto');
  mode='full';
  expect((await read()).mode).toBe('auto');
  client.setQueryData(['native-agent','permission-mode','other'],{mode:'plan'});
  await client.invalidateQueries({queryKey:['native-agent','permission-mode',id]});
  expect(client.getQueryState(['native-agent','permission-mode','other'])?.isInvalidated).toBe(false);
  expect((await read()).mode).toBe('full');
  const source=await readFile(new URL('../../apps/web/src/agent-chat.tsx',import.meta.url),'utf8');
  expect(source).toMatch(/modeEvents\.has\(event\.type\)\)void cache\.invalidateQueries\(\{queryKey:\['native-agent','permission-mode',event\.sessionId\]\}\)/);
 });

 it('shows the conversation\'s mode as a small chip that opens the popover, disabled until it is known',()=>{
  const html=chip('11111111-1111-4111-8111-111111111111',{mode:'auto',own:false});
  expect(html).toMatch(/<button[^>]*class="perm-mode-chip"[^>]*data-mode="auto"[^>]*popovertarget="[^"]+menu"[^>]*aria-haspopup="menu"/i);
  expect(html).toContain('<span>자동</span>');
  expect(html).toContain('aria-label="권한 모드 자동 · 바꾸기"');
  expect(html).toContain('title="자동 — 위험이 낮은 작업은 실행하고 나머지는 확인"');
  expect(html).toMatch(/<div[^>]*popover="auto"[^>]*class="chat-popover perm-mode-menu"/);
  expect(chip('11111111-1111-4111-8111-111111111111',{mode:'plan',own:true})).toContain('data-mode="plan"');
  // Inside the desktop the link opens 설정 → AgentOS 설정; outside it (no desktop) it is disabled.
  expect(html).toContain('class="chat-popover-action perm-mode-settings" disabled=""');
  const desktop:WebDesktopAPI={agent:false,openApp:()=>undefined,showDesktop:()=>undefined,theme:'harbor',setTheme:()=>undefined};
  expect(chip('11111111-1111-4111-8111-111111111111',{mode:'auto'},desktop)).toContain('<button type="button" class="chat-popover-action perm-mode-settings">안전 설정 열기</button>');
  const loading=chip('22222222-2222-4222-8222-222222222222');
  expect(loading).toMatch(/<button[^>]*class="perm-mode-chip"[^>]*disabled=""/);
  expect(loading).toContain('<span>권한</span>');
 });

 it('before the first message it is the default for new conversations',()=>{
  const html=chip(null,{mode:'manual',own:false});
  expect(html).toContain('<span>수동</span>');
  expect(html).toContain('(새 대화의 기본값)');
  expect(html).toContain('새 대화의 기본값</span>');
 });

 it('lists the six modes with description, a check on the one in use and the shortcut digits 1-6, then the safety settings link',()=>{
  const html=menu({current:'acceptEdits',own:true});
  expect(html).toContain('<strong>권한 모드</strong>');
  const items=[...html.matchAll(/<button type="button" role="menuitemradio" aria-checked="(true|false)" data-mode="(\w+)">.*?class="perm-mode-check"[^>]*>(✓?)<\/span>.*?class="perm-mode-label">(?:<span aria-hidden="true">(⚠ )<\/span>)?([^<]+)<\/span><small>([^<]+)<\/small>.*?<kbd[^>]*>(\d)<\/kbd>/g)]
   .map(([,checked,mode,check,warning='',label,description,digit])=>[checked,mode,check,warning+label,description,digit]);
  expect(items).toEqual([
   ['false','auto','','자동','위험이 낮은 작업은 실행하고 나머지는 확인','1'],
   ['false','manual','','수동','편집과 대부분의 명령 전에 확인','2'],
   ['true','acceptEdits','✓','편집 수락','묻지 않고 작업 폴더 파일을 편집','3'],
   ['false','plan','','계획','편집하기 전에 탐색하고 계획을 제시','4'],
   ['false','full','','⚠ 전체 권한','확인 없이 바로 실행, 삭제·덮어쓰기만 한 번 확인','5'],
   ['false','dontAsk','','허용된 도구만','읽기와 허용 규칙만 실행, 나머지는 묻지 않고 거절','6'],
  ]);
  expect(html).toMatch(/<footer><button type="button" class="chat-popover-action perm-mode-settings">안전 설정 열기<\/button>/);
  expect(html).toContain('<span>이 대화</span>');
  expect(menu({own:false})).toContain('기본값을 따르는 중');
  // Without the desktop (no control panel to open) the link is disabled; saving disables the choices; an error is shown.
  expect(menu({onOpenSettings:null})).toMatch(/class="chat-popover-action perm-mode-settings" disabled=""/);
  expect(menu({saving:true}).match(/role="menuitemradio" aria-checked="(?:true|false)" data-mode="\w+" disabled=""/g)).toHaveLength(6);
  expect(menu({error:'권한 모드를 바꾸지 못했습니다.'})).toContain('<p role="alert" class="perm-mode-error">권한 모드를 바꾸지 못했습니다.</p>');
 });

 it('has light and dark styles for the chip and every mode tint',async()=>{
  const css=await readFile(new URL('../../apps/web/src/permission-mode-chip.css',import.meta.url),'utf8');
  for(const mode of ['manual','acceptEdits','plan']){
   expect(css).toContain('.perm-mode-chip[data-mode="'+mode+'"]{');
   expect(css).toContain(':where([data-color-scheme="dark"]) .perm-mode-chip[data-mode="'+mode+'"]{');
  }
  expect(css).toContain(':where([data-color-scheme="dark"]) .perm-mode-chip{');
 });

 it('전체 권한: an orange chip with what is left, a warning item in the menu, and a confirmation dialog with the durations',()=>{
  const id='33333333-3333-4333-8333-333333333333',until=new Date(Date.now()+8*3600_000+30_000).toISOString();
  const html=chip(id,{mode:'full',own:true,until});
  expect(html).toMatch(/<button[^>]*class="perm-mode-chip"[^>]*data-mode="full"/);
  expect(html).toContain('<span>⚠ 전체 권한 · 8시간 1분</span>');
  expect(html).toContain('aria-label="권한 모드 전체 권한 · 8시간 1분 · 바꾸기"');
  // The dialog is there, closed until full is picked, with the durations (12 hours checked) and the confirm button.
  expect(html).toMatch(/<dialog class="perm-full-dialog" aria-label="전체 권한 켜기">/);
  expect(html).not.toMatch(/<dialog[^>]* open/);
  expect(chip(id,{mode:'full',own:true,until:null})).toContain('<span>⚠ 전체 권한 · 무기한</span>');
  // The owner's default (no end of its own) is just "전체 권한".
  expect(chip(null,{mode:'full',own:false})).toContain('<span>⚠ 전체 권한</span>');
  expect([chipLabel('auto',undefined),chipLabel('full',undefined),chipLabel(null,undefined),chipLabel('full',new Date(Date.now()+23*60_000-1000).toISOString())]).toEqual(['자동','⚠ 전체 권한','권한','⚠ 전체 권한 · 23분']);
  expect(chipLabel('full',null)).toBe('⚠ 전체 권한 · 무기한');
  const confirm=(props:Partial<Parameters<typeof FullAccessConfirm>[0]>={})=>renderToStaticMarkup(createElement(FullAccessConfirm,{isDefault:false,duration:'12h',onDuration:()=>undefined,onConfirm:()=>undefined,onCancel:()=>undefined,...props}));
  const dialog=confirm();
  expect(dialog).toContain('전체 권한 켜기</h2>');
  expect(dialog).toContain('확인이 필요한 도구 호출까지 묻지 않고');
  expect(dialog).toContain('열려 있는 도구 확인 카드도 닫고 같은 기준으로 바로 처리합니다.');
  expect(dialog).toContain('게스트·멤버의 메시지가 섞인 작업에는 적용되지 않습니다');
  const radios=[...dialog.matchAll(/<input type="radio" name="perm-full-duration"([^>]*)\/><span>([^<]+)<\/span>/g)].map(match=>[/value="(\w+)"/.exec(match[1]!)?.[1],match[1]!.includes('checked=""')?'checked':'',match[2]]);
  expect(radios).toEqual([['4h','','4시간'],['8h','','8시간'],['12h','checked','12시간 (기본)'],['morning','','아침 9시까지'],['forever','','무기한']]);
  expect(dialog).toMatch(/<button type="submit" class="perm-full-confirm">전체 권한 켜기<\/button>/);
  // As the default of new conversations: no durations, a warning that it has no end.
  const asDefault=confirm({isDefault:true});
  expect(asDefault).not.toContain('perm-full-duration');
  expect(asDefault).toContain('기본값으로 켜면 기한이 없습니다');
  expect(confirm({saving:true})).toContain('켜는 중…');
  // The menu marks the item with a warning sign and says until when, when it is the one in use.
  const inUse=menu({current:'full',own:true,until:new Date(2030,0,11,9,0,0).toISOString()});
  expect(inUse).toMatch(/aria-checked="true" data-mode="full"/);
  expect(inUse).toContain('삭제·덮어쓰기만 한 번 확인 · 1월 11일 09:00까지');
 });

 it('has the orange 전체 권한 styles in light and dark, and the session list mark',async()=>{
  const css=await readFile(new URL('../../apps/web/src/permission-mode-chip.css',import.meta.url),'utf8');
  expect(css).toContain('.perm-mode-chip[data-mode="full"]{');
  expect(css).toContain(':where([data-color-scheme="dark"]) .perm-mode-chip[data-mode="full"]{');
  expect(css).toContain('.perm-full-dialog{');
  expect(css).toContain('.chat-full-access{');
  const row=await readFile(new URL('../../apps/web/src/agent-chat.tsx',import.meta.url),'utf8');
  expect(row).toContain('<i className="chat-full-access" role="img" aria-label="전체 권한">⚠</i>');
 });
});
