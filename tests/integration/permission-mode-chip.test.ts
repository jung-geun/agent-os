import {readFile} from 'node:fs/promises';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {describe,expect,it} from 'vitest';
import {PermissionModeChip,PermissionModeMenu} from '../../apps/web/src/permission-mode-chip.tsx';
import {WebDesktopContext,type WebDesktopAPI} from '../../apps/web/src/web-desktop-context.tsx';

/* The permission mode chip under the composer (apps/web/src/permission-mode-chip.tsx), rendered to markup. */
const chip=(sessionId:string|null,data?:{mode:string;own?:boolean},desktop:WebDesktopAPI|null=null)=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false,enabled:false}}});
 if(data)client.setQueryData(['native-agent','permission-mode',sessionId],data);
 return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(WebDesktopContext.Provider,{value:desktop},createElement(PermissionModeChip,{sessionId}))));
};
const menu=(props:Partial<Parameters<typeof PermissionModeMenu>[0]>={})=>renderToStaticMarkup(createElement(PermissionModeMenu,{current:'auto',isDefault:false,onPick:()=>undefined,onOpenSettings:()=>undefined,...props}));

describe('permission mode chip',()=>{
 it('shows the conversation\'s mode as a small chip that opens the popover, disabled until it is known',()=>{
  const html=chip('11111111-1111-4111-8111-111111111111',{mode:'auto',own:false});
  expect(html).toMatch(/<button[^>]*class="perm-mode-chip"[^>]*data-mode="auto"[^>]*popovertarget="[^"]+menu"[^>]*aria-haspopup="menu"/i);
  expect(html).toContain('<span>자동</span>');
  expect(html).toContain('aria-label="권한 모드 자동 · 바꾸기"');
  expect(html).toContain('title="자동 — 위험이 낮은 작업은 실행하고 나머지는 확인"');
  expect(html).toMatch(/<div[^>]*popover="auto"[^>]*class="chat-popover perm-mode-menu"/);
  expect(chip('11111111-1111-4111-8111-111111111111',{mode:'plan',own:true})).toContain('data-mode="plan"');
  // Inside the desktop the link opens 제어판 → AgentOS 설정; outside it (no desktop) it is disabled.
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

 it('lists the four modes with description, a check on the one in use and the shortcut digits 1-4, then the safety settings link',()=>{
  const html=menu({current:'acceptEdits',own:true});
  expect(html).toContain('<strong>권한 모드</strong>');
  const items=[...html.matchAll(/<button type="button" role="menuitemradio" aria-checked="(true|false)" data-mode="(\w+)">.*?class="perm-mode-check"[^>]*>(✓?)<\/span>.*?class="perm-mode-label">([^<]+)<\/span><small>([^<]+)<\/small>.*?<kbd[^>]*>(\d)<\/kbd>/g)].map(match=>match.slice(1));
  expect(items).toEqual([
   ['false','auto','','자동','위험이 낮은 작업은 실행하고 나머지는 확인','1'],
   ['false','manual','','수동','편집과 대부분의 명령 전에 확인','2'],
   ['true','acceptEdits','✓','편집 수락','묻지 않고 작업 폴더 파일을 편집','3'],
   ['false','plan','','계획','편집하기 전에 탐색하고 계획을 제시','4'],
  ]);
  expect(html).toMatch(/<footer><button type="button" class="chat-popover-action perm-mode-settings">안전 설정 열기<\/button>/);
  expect(html).toContain('<span>이 대화</span>');
  expect(menu({own:false})).toContain('기본값을 따르는 중');
  // Without the desktop (no control panel to open) the link is disabled; saving disables the choices; an error is shown.
  expect(menu({onOpenSettings:null})).toMatch(/class="chat-popover-action perm-mode-settings" disabled=""/);
  expect(menu({saving:true}).match(/role="menuitemradio" aria-checked="(?:true|false)" data-mode="\w+" disabled=""/g)).toHaveLength(4);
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
});
