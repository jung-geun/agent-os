import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readFileSync} from 'node:fs';
import {mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,auditWindows,panelViews,type AuditWindow} from './ui-window-audit-fixtures.ts';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {visualScan,type VisualEntry} from './ui-visual-scan.ts';
import {auditPart} from './ui-audit-split.ts';

/*
 * Design audit of every desktop window in a real browser. Each window is the real route tree with the real stylesheets inside a
 * desktop window frame (ui-window-audit-harness.ts), fed realistic API data (ui-window-audit-fixtures.ts), measured at several
 * window widths. A finding is something an owner sees as broken: text squeezed into a column a few characters wide, a button whose
 * label wraps, a window that scrolls sideways, content escaping or clipped by its box, overlapping controls, unreadable text
 * contrast and tables that leave the window half empty. Across windows, the design tokens each one renders (page title, section
 * heading, body text, buttons, window padding) are compared and a window that differs from the rest is reported as inconsistent.
 * A window that fails to render is a finding too. Run one window: UI_AUDIT_ONLY=library; other widths: UI_AUDIT_WIDTHS=500,900.
 * The mobile shell (tablets and phones, mobile-shell.ts) is audited too: each window as the frameless full-screen app in a viewport
 * of that width (UI_AUDIT_MOBILE_WIDTHS, default 390,768; empty to skip); results carry the width with an "m" (390m).
 * UI_AUDIT_DIR=/tmp/ui-audit (default) receives report.json and report.md (findings, design tokens per window), and with
 * UI_AUDIT_SHOTS=1 or an explicit UI_AUDIT_DIR a PNG per window and width.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const outDir=process.env.UI_AUDIT_DIR??'/tmp/ui-audit';
const widths=(process.env.UI_AUDIT_WIDTHS??'420,760,1200,1600').split(',').map(Number);
const mobileWidths=(process.env.UI_AUDIT_MOBILE_WIDTHS??'390,768').split(',').filter(Boolean).map(Number);
// The chat's side panel views (panelViews): the widths of the PANEL, the steps of docs/ui-tokens.md 적응형 레이아웃; results carry the width with a "p".
const panelWidths=(process.env.UI_AUDIT_PANEL_WIDTHS??'320,360,480,640').split(',').filter(Boolean).map(Number);
const mobileHeight=(width:number)=>width<=430?844:1024;
const only=process.env.UI_AUDIT_ONLY?.split(',');
// UI_AUDIT_SKIP=a,b leaves windows out; UI_AUDIT_PART=2/4 audits every fourth window of the (remaining) list, from the second, for runs split in parts.
const skip=process.env.UI_AUDIT_SKIP?.split(',')??[];
const [part,parts]=(process.env.UI_AUDIT_PART??'1/1').split('/').map(Number) as [number,number];
// A run split over machines: each part measures with UI_AUDIT_COLLECT=1 (its own findings still fail it, the comparison across windows is
// left out, because a part does not see the other windows), then UI_AUDIT_MERGE=dirA,dirB reads the report.json of every part, without a
// browser, and compares ALL windows at once as an undivided run does. A window missing from the parts, or measured twice, fails the merge.
const collect=process.env.UI_AUDIT_COLLECT==='1';
const merge=(process.env.UI_AUDIT_MERGE??'').split(',').filter(Boolean);
if(merge.length&&(collect||parts!==1))throw new Error('UI_AUDIT_MERGE compares every window: not with UI_AUDIT_COLLECT or UI_AUDIT_PART');
const catalogue=[...auditWindows,...panelViews()];
const selected=auditPart(catalogue.filter(spec=>(!only||only.includes(spec.id))&&!skip.includes(spec.id)),part,parts);
// Theme (color-scheme.ts), applied the way the console does: UI_AUDIT_SCHEME=dark saves 다크 before the page loads, system-dark leaves
// the choice at 시스템 and has the browser report prefers-color-scheme: dark; light (default) and system-light likewise. UI_AUDIT_DARK=1
// is the older spelling of dark. Each page checks that the root really carries the expected data-color-scheme.
const scheme=(process.env.UI_AUDIT_SCHEME??(process.env.UI_AUDIT_DARK==='1'?'dark':'light')) as 'light'|'dark'|'system-dark'|'system-light';
if(!['light','dark','system-dark','system-light'].includes(scheme))throw new Error('UI_AUDIT_SCHEME: light, dark, system-dark or system-light');
const expectedScheme=scheme.endsWith('dark')?'dark':'light';
// Screenshots when asked for (UI_AUDIT_SHOTS=1, or an explicit UI_AUDIT_DIR); a plain suite run only writes the report.
const shots=process.env.UI_AUDIT_SHOTS?process.env.UI_AUDIT_SHOTS!=='0':!!process.env.UI_AUDIT_DIR;

interface Finding {kind:string;element:string;text:string;detail:string}
/** Findings that are a deliberate design, each with the reason it is not a defect. Keep this list short. */
const accepted:{window?:string;kind:string;text?:RegExp;element?:RegExp;reason:string}[]=[
 {window:'task-console',kind:'inconsistent-title',reason:'The agent chat is a full-bleed messenger layout (thread list, conversation, composer): its 16px conversation title sits in a compact chat header, not a page header.'},
 {window:'task-console',kind:'inconsistent-heading',text:/^14px\/600$/,reason:'In a wide window the chat opens with the side panel view the owner left open (세션 정보 by default), titled in its compact 14px header.'},
 {window:'task-console',kind:'inconsistent-padding',reason:'The agent chat fills the whole window edge to edge; its panes carry their own inner padding.'},
 ...['subagents','tasks','project-todo','sources','questions','context','session','browser','repos','resume','resume-note','card-open','card-done','plus-menu','mode-menu','full-dialog','long','suggestions','replies'].flatMap(view=>[
  {window:'task-console-'+view,kind:'inconsistent-title',reason:'The agent chat with one side panel view open: the same compact chat header as task-console.'},
  {window:'task-console-'+view,kind:'inconsistent-heading',text:/^14px\/600$/,reason:'The side panel titles its one view (출처, 태스크, 컨텍스트, 세션 정보, 브라우저) in its compact 14px header, one step below the 16px conversation title.'},
  {window:'task-console-'+view,kind:'inconsistent-padding',reason:'The agent chat with a side panel view open fills the window edge to edge, like task-console.'},
 ]),
 ...['task-console-resume','task-console-resume-note','task-console-card-open','task-console-card-done'].map(window=>({window,kind:'inconsistent-button',text:/^(?:30px 13px r5px|3\dpx 13px r8px)$/,reason:'"이어서 진행" is a compact action inside a chat message (like the chat\'s own 30–36px controls), not a page action button; the messenger layout has no page buttons it could match.'})),
 ...['projects','project-menu','project-new','project-remote','project-request','project-move'].map(view=>({window:'tarsus-task-console-'+view,kind:'inconsistent-button',text:/^30px 13px r5px$/,reason:'"새 활동 ↓" or a compact side-list control of the chat, as in task-console: not a page-level action button.'})),
 ...['task-console-long','task-console-project-todo','task-console-questions','task-console-browser','task-console-subagents'].map(window=>({window,kind:'inconsistent-button',text:/^30px 13px r5px$/,reason:'This is a compact messenger control (new activity, side panel or question action), not a page-level action button.'})),
 // The chat opens at its end; the audit then unfolds every <details> (the model lines of the answers), the text grows and "새 활동 ↓" appears.
 ...['task-console',...['replies','repos','suggestions','tasks','sources','context','session','plus-menu','mode-menu','full-dialog','background','background-tasks'].map(view=>'task-console-'+view),...['projects','project-menu','project-new','project-remote','project-request','project-move'].map(view=>'tarsus-task-console-'+view)].map(window=>({window,kind:'inconsistent-button',text:/^30px 13px r5px$/,reason:'"새 활동 ↓" is the compact control over the conversation, as in task-console-long, not a page-level action button.'})),
 ...['task-console-background','task-console-background-tasks','task-console-background-failed'].flatMap(window=>[
  {window,kind:'inconsistent-title',text:/^1[56]px\/700$/,reason:'The agent chat while background work runs: the same compact chat header as task-console.'},
  {window,kind:'inconsistent-heading',text:/^14px\/600$/,reason:'The side panel beside this chat titles its view in the same compact 14px header as task-console.'},
  {window,kind:'inconsistent-padding',text:/^0px 0px$/,reason:'The agent chat fills the window edge to edge, like task-console.'},
 ]),
 ...['projects','project-menu','project-new','project-move','project-remote','project-request','project-composer'].map(view=>'tarsus-task-console-'+view).flatMap(window=>[
  {window,kind:'inconsistent-title',text:/^1[56]px\/700$/,reason:'The agent chat with its project list: the same compact chat header as task-console.'},
  {window,kind:'inconsistent-heading',text:/^14px\/600$/,reason:'The side panel beside this chat titles its view in the same compact 14px header as task-console.'},
  {window,kind:'inconsistent-padding',text:/^0px 0px$/,reason:'The agent chat fills the window edge to edge, like task-console.'},
 ]),
 {window:'tarsus-task-console-project-composer',kind:'inconsistent-heading',text:/^2[26]px\/650$/,reason:'"무엇을 도와드릴까요?" is the greeting of the empty chat start screen (22px in a narrow window), not a section heading.'},
 ...['model-connections-kind','model-connections-guide-api','model-connections-guide-local'].map(window=>({window,kind:'inconsistent-secondary',text:/^30px 13px r5px$/,reason:'"켜기" is the compact action of one account row in 5시간 창 미리 열기, not a page-level secondary button; these views show no other secondary button.'})),
 {window:'tarsus-task-console-project-composer',kind:'inconsistent-text',text:/^12px$/,reason:'A new conversation has no message yet, so the first text measured is the muted note of a repository card in the side panel, not body text.'},
 // The dashboard opens inside the agent chat, in place of the conversation; its heading follows the common 16px.
 ...['task-console-dashboard','task-console-dashboard-review'].flatMap(window=>[
  {window,kind:'inconsistent-button',text:/^30px 13px r5px$/,reason:'"한 번 허용" is the answer button of the chat\'s own question cards (.chat-q-btn), the same control as in task-console-questions, not a page-level action button.'},
  {window,kind:'inconsistent-padding',text:/^0px 0px$/,reason:'The dashboard is a view of the agent chat, which fills the window edge to edge like task-console; the view carries its own inner padding.'},
 ]),
 {window:'task-console-background-failed',kind:'inconsistent-button',text:/^30px 13px r5px$/,reason:'"이어서 진행" inside a chat message, the same compact action as in task-console-resume.'},
 {window:'task-console-full-dialog',kind:'inconsistent-secondary',text:/^40px 13\.5px r5px$/,reason:'The full-permission confirmation dialog uses its own compact dialog actions, not page-level secondary buttons.'},
 {window:'vault-search',kind:'inconsistent-secondary',text:/^36px 14px r5px$/,reason:'The search tab\'s first secondary button is the note reader\'s compact action strip (편집 · 덧붙이기 · 연결 보기, 36px); the window\'s own 42px 새로고침 moved into the mac-app toolbar as an icon button, so it no longer stands in for the window.'},
 // The desktop's status surfaces (ui-window-audit-fixtures.ts, /__status/…): the menu bar is laid out for the screen (the 1680px
 // viewport of the desktop runs), not for the window frame the audit narrows, and its popover is placed under its item on that screen.
 // The phone runs (390m, 768m) measure the bar and popovers at a real narrow screen.
 ...['statusbar-cpu','statusbar-memory','statusbar-network','statusbar-sensors','resource-widget'].flatMap(id=>['','-collector-off'].map(suffix=>({window:id+suffix,kind:'window-scrolls-x',element:/menubar-item|menubar-popover/,
  reason:'The menu bar and its popover follow the screen width (1680px in the desktop runs), not the narrowed window frame; the phone runs measure them at a narrow screen.'}))),
 // Not app windows but the desktop's own status surfaces, with the menu bar's compact design (menubar.css, desktop.css: 13px popover
 // headings, 44px popover actions, the widget's 36px 상세 button, no window padding): the cross-window token comparison does not apply.
 ...['statusbar-cpu','statusbar-memory','statusbar-network','statusbar-sensors','resource-widget'].flatMap(id=>['','-collector-off'].flatMap(suffix=>
  ['title','heading','text','button','secondary','padding'].map(key=>({window:id+suffix,kind:'inconsistent-'+key,
   reason:'A menu bar popover or the 시스템 리소스 widget, not an app window: it follows the menu bar\'s compact design, not the windows\' type and button scale.'})))),
 // The menu bar's update item on that same surface (/__status/bar): the bar has no window padding.
 ...['measured','active','good','bad'].map(id=>({window:'statusbar-update-'+id,kind:'inconsistent-padding',text:/^0px 0px$/,
  reason:'The menu bar itself, not an app window: like the other status surfaces it has no window padding.'})),
 ...['resource-monitor-overview','task-manager-monitor-memory','task-manager-monitor-disk','task-manager-monitor-network','task-manager-monitor-gpu','task-manager-monitor-npu','task-manager-monitor-compute','task-manager-monitor-cores','task-manager-fallback-monitor'].map(window=>({window,kind:'inconsistent-heading',text:/^22px\/600$/,reason:'The 모니터 is laid out like Windows 작업 관리자 > 성능: the selected resource (CPU, 메모리, 디스크 0 …) is the large 22px title of the detail pane, the way Windows names the graph it shows.'})),
];

/** Runs in the page: every check over the window content, returning plain findings. */
function measure():Finding[]{
 const content=document.getElementById('audit-content')!;
 const found:Finding[]=[];
 const name=(element:Element)=>{
  const own=element.tagName.toLowerCase()+(element.id?'#'+element.id:'')+[...element.classList].slice(0,2).map(value=>'.'+value).join('');
  const holder=element.parentElement?.closest('[class]');
  return (holder&&holder!==content?[...holder.classList].slice(0,1).map(value=>'.'+value).join('')+' > ':'')+own;
 };
 const snippet=(text:string|null|undefined)=>(text??'').replace(/\s+/g,' ').trim().slice(0,48);
 // Screen-reader-only text (clipped to a 1px box) is not part of the visible design.
 const srOnly=(element:Element)=>{for(let up:Element|null=element;up&&up!==content;up=up.parentElement){const style=getComputedStyle(up),rect=up.getBoundingClientRect();if(/inset\(50%\)|rect\(0/.test(style.clipPath+' '+style.clip)||style.overflow==='hidden'&&rect.width<=1&&rect.height<=1)return true;}return false;};
 const shown=(element:Element)=>{
  if(element.closest('[hidden],[aria-hidden="true"],.sr-only,.visually-hidden'))return false;
  const style=getComputedStyle(element);
  return style.visibility!=='hidden'&&style.display!=='none'&&element.getClientRects().length>0&&!srOnly(element);
 };
 const add=(kind:string,element:Element,text:string,detail:string)=>found.push({kind,element:name(element),text:snippet(text),detail});
 const lineInfo=(node:Text)=>{
  const range=document.createRange();range.selectNodeContents(node);
  const rects=[...range.getClientRects()].filter(rect=>rect.width>0.5&&rect.height>0.5);
  const tops:number[]=[];for(const rect of rects)if(!tops.some(top=>Math.abs(top-rect.top)<rect.height/2))tops.push(rect.top);
  return {lines:tops.length,rects};
 };
 const blockOf=(element:Element)=>{let node:Element|null=element;while(node&&node!==content){if(!getComputedStyle(node).display.startsWith('inline')||node.tagName==='BUTTON'||getComputedStyle(node).display==='inline-block'||getComputedStyle(node).display==='inline-flex'||getComputedStyle(node).display==='inline-grid')return node;node=node.parentElement;}return content;};
 const contentWidth=(element:Element)=>{const style=getComputedStyle(element);return element.getBoundingClientRect().width-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-parseFloat(style.borderLeftWidth)-parseFloat(style.borderRightWidth);};
 const scrollsX=(element:Element)=>{const value=getComputedStyle(element).overflowX;return value==='auto'||value==='scroll';};

 const walker=document.createTreeWalker(content,NodeFilter.SHOW_TEXT);
 for(let node=walker.nextNode() as Text|null;node;node=walker.nextNode() as Text|null){
  const text=node.textContent??'',trimmed=text.trim(),element=node.parentElement!;
  if(!trimmed||element.closest('style,script,textarea,select,option,svg,.xterm,canvas')||!shown(element))continue;
  const {lines,rects}=lineInfo(node);if(!rects.length)continue;
  const style=getComputedStyle(element),font=parseFloat(style.fontSize),block=blockOf(element),width=contentWidth(block),chars=[...trimmed].length;
  const control=element.closest('button,[role=button],[role=tab],summary,a.button,.badge');
  // 1. Text squeezed into a column a few characters wide (e.g. 're/mo/te' in a table cell).
  if(lines>=2&&chars>=3&&width<6.5*font)add('narrow-wrap',block,trimmed,`${lines} lines in a ${Math.round(width)}px column`);
  // 2. A short control label that wraps onto a second line because the control is squeezed (a wide control may wrap a sentence).
  // A card-like control (a list entry with a title and a clamped preview, a flow step with several lines) is meant to be multi-line.
  else if(control&&lines>=2&&chars<=40&&style.webkitLineClamp==='none'&&control.getBoundingClientRect().width<16*font&&[...control.querySelectorAll('*')].filter(child=>getComputedStyle(child).display==='block'||getComputedStyle(child).display==='grid'||getComputedStyle(child).display==='-webkit-box').length<2)add('control-wraps',control,trimmed,`${lines} lines at ${Math.round(control.getBoundingClientRect().width)}px`);
  // 3. Text that runs past the edge of its own box without a scroll container or an ellipsis.
  const box=block.getBoundingClientRect(),right=Math.max(...rects.map(rect=>rect.right));
  // (4px of slack: pre-wrap text keeps a hanging space at the line end.)
  if(right>box.right+4&&!scrollsX(block)&&getComputedStyle(block).textOverflow!=='ellipsis'&&getComputedStyle(element).textOverflow!=='ellipsis'){
   let clipped=false;for(let up:Element|null=element;up&&up!==content;up=up.parentElement){const value=getComputedStyle(up).overflowX;if(value!=='visible'){clipped=!scrollsX(up);break;}}
   add(clipped?'text-clipped':'text-escapes-box',block,trimmed,`ends ${Math.round(right-box.right)}px past its box`);
  }
  // 4. Contrast below 4.5:1 against the nearest opaque background.
  if(!element.closest(':disabled,[aria-disabled="true"]')&&Number(style.opacity)>0){
   // color-mix() and relative colours compute to color(srgb r g b / a) with channels in 0–1, not rgb() in 0–255.
   const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)?.map(Number)??[0,0,0,0];const scale=value.startsWith('color(')?255:1;return {r:parts[0]!*scale,g:parts[1]!*scale,b:parts[2]!*scale,a:parts[3]??1};};
   const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
   let bg={r:255,g:255,b:255,a:1};for(let up:Element|null=element;up;up=up.parentElement){const color=rgba(getComputedStyle(up).backgroundColor);if(color.a>0.5){bg=color;break;}}
   const fg=rgba(style.color),mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
   const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x),ratio=(a!+0.05)/(b!+0.05);
   if(ratio<4.5)add('low-contrast',element,trimmed,ratio.toFixed(2)+':1');
  }
 }
 const all=[...content.querySelectorAll('*')].filter(shown);
 // 5. The window itself scrolls sideways: name the outermost elements that stick out.
 if(content.scrollWidth>content.clientWidth+1){
  const edge=content.getBoundingClientRect().right;
  const sticks=(element:Element)=>element.getBoundingClientRect().right>edge+1;
  const outside=all.filter(element=>{
   if(!sticks(element)||element.parentElement&&element.parentElement!==content&&sticks(element.parentElement))return false;
   for(let up=element.parentElement;up&&up!==content;up=up.parentElement)if(scrollsX(up))return false;
   return true;
  }).slice(0,3);
  for(const element of outside.length?outside:[content])add('window-scrolls-x',element,element.textContent??'',`window content is ${content.scrollWidth}px wide in ${content.clientWidth}px`);
 }
 for(const element of all){
  // 6. Boxes that cut their content off without saying so.
  const style=getComputedStyle(element),rect=element.getBoundingClientRect();
  if((style.overflowX==='hidden'||style.overflowX==='clip')&&rect.width>4&&element.scrollWidth>element.clientWidth+2&&style.textOverflow!=='ellipsis'&&(element.textContent??'').trim()&&!element.matches('.desktop-window-title,.desktop-window-title *')&&style.position!=='absolute')
   add('box-clips-content',element,element.textContent??'',`${element.scrollWidth}px of content in ${element.clientWidth}px`);
  // 7. Tables that leave a large part of their column empty.
  if(element.tagName==='TABLE'){
   let holder:Element=element.parentElement!;
   for(let up:Element|null=element.parentElement;up&&up!==content;up=up.parentElement){
    holder=up;const parent=up.parentElement;if(!parent)break;const parentStyle=getComputedStyle(parent);
    const multiColumn=parentStyle.display.includes('grid')&&parentStyle.gridTemplateColumns.trim().split(/\s+/).length>1||parentStyle.display.includes('flex')&&!parentStyle.flexDirection.startsWith('column')&&[...parent.children].filter(shown).length>1;
    if(multiColumn||up.matches('.workspace,.window-page'))break;
   }
   const available=contentWidth(holder.matches('.workspace,.window-page')?holder:holder);
   if(rect.width<available*0.9-2)add('table-not-full-width',element,element.querySelector('th')?.textContent??'',`table ${Math.round(rect.width)}px of ${Math.round(available)}px`);
  }
  // 8. A horizontal scroller in a wide window: the content should fit.
  if(scrollsX(element)&&element.scrollWidth>element.clientWidth+2&&content.clientWidth>=1100&&!element.matches('.tabs,[role=tablist],.xterm-viewport,pre,code')&&!element.closest('pre,.terminal-host,.xterm'))
  {
   const edge=element.getBoundingClientRect().left+element.clientWidth+1,wide=[...element.querySelectorAll('*')].filter(child=>shown(child)&&child.getBoundingClientRect().right>edge);
   add('scrolls-x-in-wide-window',element,element.textContent??'',`${element.scrollWidth}px in ${element.clientWidth}px; past its edge: ${wide.filter(child=>!wide.some(other=>other!==child&&child.contains(other))).slice(0,3).map(name).join(', ')}`);
  }
 }
 // 10. The chat's side panel has one vertical scroll area, its body: a box inside it that scrolls (or would, once its text is long) is a
 // second scrollbar beside the first. A field the reader types in keeps its own.
 for(const element of content.querySelectorAll('#chat-side-panel .chat-panel-body *')){
  if(!shown(element)||element.matches('textarea,select'))continue;
  const style=getComputedStyle(element);if(style.overflowY!=='auto'&&style.overflowY!=='scroll')continue;
  if(element.scrollHeight>element.clientHeight+1||style.maxHeight!=='none')add('nested-scroll',element,element.textContent??'',`${element.scrollHeight}px in ${element.clientHeight}px (max-height ${style.maxHeight})`);
 }
 // 9. Controls drawn on top of each other.
 // A popover (export menu, dropdown) floats over the page on purpose: controls inside an absolute or fixed layer are skipped.
 const floating=(element:Element)=>{for(let up:Element|null=element;up&&up!==content;up=up.parentElement){const position=getComputedStyle(up).position;if(position==='absolute'||position==='fixed')return true;}return false;};
 // Clip each rendered box, not the union: a wrapped inline link has one box per line and the gaps are not clickable.
 const visible=(element:Element)=>{
  const clips:DOMRect[]=[];for(let up=element.parentElement;up&&up!==content.parentElement;up=up.parentElement)if(getComputedStyle(up).overflow!=='visible')clips.push(up.getBoundingClientRect());
  return [...element.getClientRects()].flatMap(({left,top,right,bottom})=>{
   for(const box of clips){left=Math.max(left,box.left);top=Math.max(top,box.top);right=Math.min(right,box.right);bottom=Math.min(bottom,box.bottom);}
   return right-left>1&&bottom-top>1?[{left,top,right,bottom}]:[];
  });
 };
 const controls=all.filter(element=>element.matches('button,a[href],input:not([type=hidden]),select,textarea,summary,[role=tab]')&&!element.closest('[role=tablist] [role=tab]+[role=tab]')&&!floating(element)).map(element=>({element,rects:visible(element)}));
 for(let i=0;i<controls.length;i++)for(let j=i+1;j<controls.length;j++){
  const {element:a,rects:aa}=controls[i]!,{element:b,rects:bb}=controls[j]!;if(a.contains(b)||b.contains(a))continue;
  let overlap:{w:number;h:number}|undefined;
  for(const ra of aa)for(const rb of bb){
   const w=Math.min(ra.right,rb.right)-Math.max(ra.left,rb.left),h=Math.min(ra.bottom,rb.bottom)-Math.max(ra.top,rb.top);
   if(w>3&&h>3&&(!overlap||w*h>overlap.w*overlap.h))overlap={w,h};
  }
  if(overlap)add('controls-overlap',a,(a.textContent||a.getAttribute('aria-label')||'')+' ⨯ '+(b.textContent||b.getAttribute('aria-label')||''),`${Math.round(overlap.w)}×${Math.round(overlap.h)}px overlap with ${b.tagName.toLowerCase()}`);
 }
 const unique=new Map<string,Finding>();for(const finding of found)unique.set(finding.kind+finding.element+finding.text,finding);
 return [...unique.values()];
}

/**
 * Runs in the page: the design tokens a window actually renders with (page title, section headings, body text, buttons, window
 * padding). Compared across windows afterwards: one window drawing its title or buttons differently from the rest is a design
 * inconsistency even when nothing in it is broken.
 */
function signature():Record<string,string>{
 const content=document.getElementById('audit-content')!;
 const shown=(element:Element)=>!element.closest('[hidden],[aria-hidden="true"],dialog:not([open])')&&element.getClientRects().length>0&&getComputedStyle(element).visibility!=='hidden';
 const first=(selector:string)=>[...content.querySelectorAll(selector)].find(shown);
 const font=(element:Element|undefined)=>{if(!element)return '';const style=getComputedStyle(element);return `${style.fontSize}/${style.fontWeight}`;};
 const out:Record<string,string>={};
 out.title=font(first('h1'));
 out.heading=font(first('h2'));
 out.headingAt=(first('h2')?.className||'h2')+' '+(first('h2')?.textContent??'').trim().slice(0,24);
 const body=[...content.querySelectorAll('p')].find(element=>shown(element)&&!element.closest('header,nav,button,small,.muted,.dx-hint,.fx-status,[role=alert],[role=status]')&&(element.textContent??'').trim().length>30);
 out.text=body?getComputedStyle(body).fontSize:'';
 // Where each token was read (not compared): names the element when a window differs.
 out.textAt=body?[body.parentElement?.className,body.className].filter(Boolean).join(' > ').slice(0,80):'';
 // A plain action button: not a tab, not an icon-only button, not inside a table row, list chip or a segmented control.
 // Ghost buttons (transparent, borderless: segmented controls, inline links) are a different component and are not compared,
 // nor are cards (a whole list entry that opens something, e.g. a sub-agent card in the chat).
 const button=[...content.querySelectorAll('button')].find(element=>shown(element)&&!element.matches('[role=tab],[aria-pressed],.secondary,.danger,.link,[class*="icon"],[class*="chip"],[class*="card"],.chat-branch-toggle')&&!element.closest('[role=tablist],nav,table,menu,ul,ol,summary,.chat-sidebar,.chat-composer,.mac-toolbar')&&(element.textContent??'').trim().length>1&&!/rgba\(0, 0, 0, 0\)|transparent/.test(getComputedStyle(element).backgroundColor));
 if(button){const style=getComputedStyle(button);out.button=`${Math.round(button.getBoundingClientRect().height)}px ${style.fontSize} r${style.borderTopLeftRadius}`;out.buttonAt=(button.className||'button')+' '+(button.textContent??'').trim().slice(0,24);}
 // Toolbar controls (the mac-app window toolbar: compact 30px buttons beside the title, like macOS) are their own component.
 // So is the declared compact size (.mac-small = --control-h-sm: inspector, section-header and add-row actions): it is
 // compared with the other compact buttons ("small"), not with page buttons, so either size drifting is still caught.
 const secondary=[...content.querySelectorAll('button.secondary')].find(element=>shown(element)&&!element.matches('.mac-small')&&!element.closest('table,[role=tablist],nav,.cell-actions,.mac-toolbar'));
 if(secondary){const style=getComputedStyle(secondary);out.secondary=`${Math.round(secondary.getBoundingClientRect().height)}px ${style.fontSize} r${style.borderTopLeftRadius}`;out.secondaryAt=secondary.className+' '+(secondary.textContent??'').trim().slice(0,24);}
 const small=[...content.querySelectorAll('button.mac-small')].find(element=>shown(element)&&!element.closest('table,[role=tablist],nav,.mac-toolbar'));
 if(small){const style=getComputedStyle(small);out.small=`${Math.round(small.getBoundingClientRect().height)}px ${style.fontSize} r${style.borderTopLeftRadius}`;out.smallAt=small.className+' '+(small.textContent??'').trim().slice(0,24);}
 const page=content.firstElementChild;
 if(page){const inner=page.querySelector(':scope>.workspace')??page;const style=getComputedStyle(inner);out.padding=`${style.paddingTop} ${style.paddingLeft}`;}
 return out;
}

interface Result {window:string;width:number;mobile?:boolean;panel?:boolean;findings:Finding[];accepted:(Finding&{reason:string})[];unmocked:string[];alerts:string[];shot?:string;signature?:Record<string,string>;visual?:VisualEntry[]}
let server:ViteDevServer|undefined;
// Installed Chrome first; Playwright's own Chromium where there is none (a build server); skipped when neither starts.
// The full audit (every window × every width, tens of minutes) runs in a plain suite only where Google Chrome is installed (the owner's
// Mac); elsewhere (the dev server) it is skipped unless asked for with UI_AUDIT_CHROMIUM=1, which uses Playwright's bundled Chromium.
const chrome=merge.length?null:await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.reject(new Error('no Chrome'))).then(browser=>browser,()=>null);
describe.skipIf(chrome===null&&!merge.length)('every desktop window at every width',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  if(merge.length){await mkdir(outDir,{recursive:true});return;}
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'), // lanes on one machine have a TMPDIR each: a shared cache is rebuilt under a running lane
  
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  await mkdir(outDir,{recursive:true});
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(path:string,width:number,unmocked:Set<string>,errors:string[],mobile=false,override?:AuditWindow['answer'],onPage?:(page:Page)=>void):Promise<Page>{
  const page=await browser.newPage({viewport:mobile?{width,height:mobileHeight(width)}:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul',colorScheme:scheme.startsWith('system-')?expectedScheme:'light'});
  onPage?.(page);
  try{
  if(!scheme.startsWith('system-'))await page.addInitScript(([key,value])=>{try{localStorage.setItem(key!,value!);}catch{/* no storage: the audit fails on the scheme check below */}},[colorSchemeStorageKey,scheme]);
  page.on('pageerror',error=>errors.push(error.message.split('\n')[0]!));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/shared/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method();
   // Live event streams: an open stream with no events (and a long retry) is the quiet steady state of a real install.
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   // A window's own answers may cover the change its `prepare` makes; the shared ones are for reading only.
   const reply=override?.(method,url.pathname,url.searchParams)??(method==='GET'?answer(method,url.pathname,url.searchParams):null);
   if(!reply){unmocked.add(method+' '+url.pathname);return route.fulfill({status:method==='GET'?404:409,contentType:'application/json',body:JSON.stringify({error:{code:'audit_unmocked',message:'감사용 응답이 없습니다.'}})});}
   if(reply.raw)return route.fulfill({status:reply.status??200,headers:reply.raw,body:String(reply.body)});
   return route.fulfill({status:reply.status??200,contentType:'application/json',body:JSON.stringify(reply.body)});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=860${mobile?'&mobile=1':''}`);
  await page.waitForSelector('#audit-content > *',{timeout:20_000});
  const applied=await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'));
  if(applied!==expectedScheme)throw new Error(`theme not applied: data-color-scheme=${applied}, expected ${expectedScheme} (${scheme})`);
  return page;
  }catch(error){await page.close();throw error;}
 }
 // Colours are measured only after running CSS transitions ended (buttons fade for 140 ms, longer on a busy computer); at most 2 s.
 async function settle(page:Page){
  await page.waitForTimeout(150);
  await page.evaluate(async()=>{
   const frames=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   await frames();
   const running=document.getAnimations().filter(item=>item instanceof CSSTransition&&item.playState==='running');
   await Promise.race([Promise.allSettled(running.map(item=>item.finished)),new Promise(resolve=>setTimeout(resolve,2000))]);
   await frames();
  });
 }

 /** Measures the page as it is now (one window at one width) into a result: findings, accepted findings, alerts, design tokens. */
 async function audit(page:Page,id:string,width:number,unmocked:Set<string>,mobile:boolean,panel=false):Promise<Result>{
  const raw=await page.evaluate(measure);
  const alerts=await page.evaluate(()=>[...document.querySelectorAll('#audit-content [role=alert]')].map(node=>(node.textContent??'').trim().slice(0,160)).filter(Boolean));
  const result:Result={window:id,width,...mobile?{mobile:true}:{},...panel?{panel:true}:{},findings:[],accepted:[],unmocked:[...unmocked],alerts,signature:await page.evaluate(signature)};
  for(const finding of raw){
   const rule=accepted.find(rule=>(!rule.window||rule.window===id)&&rule.kind===finding.kind&&(!rule.text||rule.text.test(finding.text))&&(!rule.element||rule.element.test(finding.element)));
   if(rule)result.accepted.push({...finding,reason:rule.reason});else result.findings.push(finding);
  }
  if(shots){
   // With the screenshot, what the eye should check in it (light boxes, borders, shadows, SVG paint: ui-visual-scan.ts), not findings.
   result.visual=await page.evaluate(visualScan,['#audit-window']);
   result.shot=`${outDir}/${id}-${width}${mobile?'m':panel?'p':''}.png`;
   if(panel){
    // The whole panel, as tall as its content: the column on its own is what this view is about.
    const height=await page.evaluate(()=>{const body=document.querySelector('#chat-side-panel .chat-panel-body')!,frame=document.getElementById('audit-window')!;frame.dataset.height=frame.style.getPropertyValue('--window-h');return Math.min(body.scrollHeight+130,3000);});
    await page.setViewportSize({width:1680,height:Math.max(1000,height+20)});await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-h',value+'px'),Math.max(700,height));
    await settle(page);await page.locator('#chat-side-panel').screenshot({path:result.shot,animations:'disabled'});
    await page.setViewportSize({width:1680,height:1000});await page.evaluate(()=>{const frame=document.getElementById('audit-window')!;frame.style.setProperty('--window-h',frame.dataset.height!);});await settle(page);
   }
   else if(mobile)await page.screenshot({path:result.shot,animations:'disabled',fullPage:false});
   else{
    await page.evaluate(()=>{const frame=document.getElementById('audit-window')!,content=document.getElementById('audit-content')!;frame.dataset.height=frame.style.getPropertyValue('--window-h');frame.style.setProperty('--window-h',Math.min(content.scrollHeight+46,6000)+'px');});
    await settle(page);
    await page.locator('#audit-window').screenshot({path:result.shot,animations:'disabled'});
    await page.evaluate(()=>{const frame=document.getElementById('audit-window')!;frame.style.setProperty('--window-h',frame.dataset.height!);});
    await settle(page);
   }
  }
  return result;
 }

 const results:Result[]=merge.flatMap(dir=>(JSON.parse(readFileSync(dir+'/report.json','utf8')) as Result[]).map(result=>({...result,
  findings:result.findings.filter(item=>!item.kind.startsWith('inconsistent-')),accepted:result.accepted.filter(item=>!item.kind.startsWith('inconsistent-'))})))
  // Parts interleave windows: put them back in catalogue order, so a tie between two styles resolves as in an undivided run.
  .sort((a,b)=>catalogue.findIndex(spec=>spec.id===a.window)-catalogue.findIndex(spec=>spec.id===b.window));
 // Keep the full result set for the global token comparison, but bound and name each window separately.
 for(const spec of merge.length?[]:selected){
  it(`renders ${spec.id} at every configured width`,async()=>{
   const unmocked=new Set<string>(),errors:string[]=[];
   let page:Page|undefined,timedOut=false;
   const watchdog=setTimeout(()=>{timedOut=true;void page?.close().catch(()=>{});},110_000);
   try{
    if(spec.panel){
     page=await open(spec.path,1600,unmocked,errors,false,spec.answer,opened=>{page=opened;});
     await page.waitForTimeout(1200);
     await spec.prepare?.(page);
     await page.evaluate(()=>{for(const node of document.querySelectorAll('#chat-side-panel details'))node.setAttribute('open','');});
     for(const width of panelWidths){
      // The column itself is set: what the panel makes of its width is measured here, how the chat picks it is agent-chat-side-width.test.ts.
      await page.evaluate(value=>{document.querySelector<HTMLElement>('.agent-chat')!.style.gridTemplateColumns=`272px minmax(0,1fr) ${value}px`;},width);
      await settle(page);
      expect(Math.round((await page.locator('#chat-side-panel').boundingBox())!.width)).toBe(width);
      results.push(await audit(page,spec.id,width,unmocked,false,true));
     }
    }else{
    page=await open(spec.path,widths[0]!,unmocked,errors,false,spec.answer,opened=>{page=opened;});
    await page.waitForTimeout(1200);
    if(spec.prepare)await spec.prepare(page);
    await page.evaluate(popup=>{for(const node of document.querySelectorAll(popup?'#audit-content details:not(.session-menu)':'#audit-content details'))node.setAttribute('open','');},spec.id.startsWith('tarsus-task-console-project'));
    for(const width of widths){
     if(spec.viewportSized)await page.setViewportSize({width,height:1000});
     await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-w',value+'px'),width);
     await settle(page);
     results.push(await audit(page,spec.id,width,unmocked,false));
    }
    if(mobileWidths.length){
     await page.close();
     page=await open(spec.path,mobileWidths[0]!,unmocked,errors,true,spec.answer,opened=>{page=opened;});
     await page.waitForTimeout(1200);
     if(spec.prepare)await spec.prepare(page);
     await page.evaluate(popup=>{for(const node of document.querySelectorAll(popup?'#audit-content details:not(.session-menu)':'#audit-content details'))node.setAttribute('open','');},spec.id.startsWith('tarsus-task-console-project'));
     for(const width of mobileWidths){
      await page.setViewportSize({width,height:mobileHeight(width)});
      await settle(page);
      results.push(await audit(page,spec.id,width,unmocked,true));
     }
    }
    }
   }catch(error){
    // A window that does not render at all is the worst finding: record it with the page errors and carry on with the rest.
    results.push({window:spec.id,width:0,findings:[{kind:'render-failed',element:spec.path,text:timedOut?'window audit exceeded 110s':String(error instanceof Error?error.message:error).split('\n')[0]!.slice(0,160),detail:errors.join(' | ').slice(0,400)}],accepted:[],unmocked:[...unmocked],alerts:[]});
   }
   clearTimeout(watchdog);
   await page?.close();
   if(spec.panel){for(const width of panelWidths)expect(results.filter(result=>result.window===spec.id&&result.width===width&&result.panel&&result.signature).length,`${spec.id}@${width}p was not measured`).toBe(1);}
   else for(const [width,mobile] of [...widths.map(width=>[width,false] as const),...mobileWidths.map(width=>[width,true] as const)]){
    expect(results.filter(result=>result.window===spec.id&&result.width===width&&!!result.mobile===mobile&&result.signature).length,`${spec.id}@${width}${mobile?'m':''} was not measured`).toBe(1);
   }
  },120_000);
 }
 it('finds no design defects across windows',async()=>{
  // Cross-window consistency: at each width, every design token a window renders is compared with what most windows render.
  const keys=['title','heading','text','button','secondary','small','padding'];
  if(!collect)for(const [width,mobile] of [...widths.map(width=>[width,false] as const),...mobileWidths.map(width=>[width,true] as const)]){
   const states=results.filter(result=>result.width===width&&!!result.mobile===mobile&&!result.panel&&result.signature);
   for(const key of keys){
    const kind='inconsistent-'+key;
    const measured=states.flatMap(result=>{
     const value=result.signature![key];
     if(!value)return [];
     const rule=accepted.find(rule=>(!rule.window||rule.window===result.window)&&rule.kind===kind&&(!rule.text||rule.text.test(value))&&(!rule.element||rule.element.test(result.window)));
     return [{result,value,rule}];
    });
    if(measured.length<3)continue;
    // A documented variant is still checked, but cannot outvote the shared style (e.g. when UI_AUDIT_ONLY selects one app).
    const counts=new Map<string,number>();for(const {value,rule} of measured)if(!rule)counts.set(value,(counts.get(value)??0)+1);
    const mode=[...counts.entries()].sort((a,b)=>b[1]-a[1])[0]?.[0];
    for(const {result,value,rule} of measured){
     if(value===mode)continue;
     const finding={kind,element:result.window,text:value,detail:mode?`${value} where most windows use ${mode}`:`${value} (documented variant; no common token measured)`};
     if(rule)result.accepted.push({...finding,reason:rule.reason});else result.findings.push(finding);
    }
   }
  }
  const lines=['# UI window audit','','| window | width | findings | accepted |','|---|---|---|---|',...results.map(result=>`| ${result.window} | ${result.width}${result.mobile?'m':result.panel?'p':''} | ${result.findings.length} | ${result.accepted.length} |`),''];
  for(const result of results.filter(result=>result.findings.length)){
   lines.push(`## ${result.window} @ ${result.width}px${result.mobile?' (mobile shell)':''}`);
   for(const finding of result.findings)lines.push(`- **${finding.kind}** \`${finding.element}\` "${finding.text}" — ${finding.detail}`);
   lines.push('');
  }
  lines.push('## Design tokens per window','','| window | width | '+keys.join(' | ')+' |','|---|---|'+keys.map(()=>'---|').join(''),...results.filter(result=>result.signature).map(result=>`| ${result.window} | ${result.width}${result.mobile?'m':result.panel?'p':''} | ${keys.map(key=>result.signature![key]||'—').join(' | ')} |`),'');
  const unmocked=[...new Set(results.flatMap(result=>result.unmocked.map(path=>result.window+': '+path)))];
  if(unmocked.length)lines.push('## Unmocked requests','',...unmocked.map(line=>'- '+line));
  const alerts=[...new Set(results.flatMap(result=>result.alerts.map(text=>result.window+': '+text)))];
  if(alerts.length)lines.push('','## Error notices shown (fixture gaps or real states)','',...alerts.map(line=>'- '+line));
  await writeFile(`${outDir}/report.json`,JSON.stringify(results,null,1));
  await writeFile(`${outDir}/report.md`,lines.join('\n'));
  const summary=results.filter(result=>result.findings.length).map(result=>`${result.window}@${result.width}${result.mobile?'m':result.panel?'p':''}: ${result.findings.length}`);
  console.log(`ui audit: ${results.length} window states, ${results.reduce((sum,result)=>sum+result.findings.length,0)} findings`+(summary.length?'\n'+summary.join('\n'):''));
  expect(selected.length).toBeGreaterThan(0);
  const states=results.filter(result=>result.signature).map(result=>`${result.window}@${result.width}${result.mobile?'m':result.panel?'p':''}`);
  expect([...states].sort()).toEqual(selected.flatMap(spec=>spec.panel?panelWidths.map(width=>`${spec.id}@${width}p`):[...widths.map(width=>`${spec.id}@${width}`),...mobileWidths.map(width=>`${spec.id}@${width}m`)]).sort());
  expect(results.filter(result=>result.signature).length).toBe(selected.reduce((sum,spec)=>sum+(spec.panel?panelWidths.length:widths.length+mobileWidths.length),0));
  expect(results.flatMap(result=>result.findings.map(finding=>`${result.window}@${result.width}${result.mobile?'m':result.panel?'p':''} ${finding.kind} ${finding.element} "${finding.text}"`))).toEqual([]);
 },120_000);
});
