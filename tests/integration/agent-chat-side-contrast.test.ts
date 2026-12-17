import {readFile} from 'node:fs/promises';
import {createElement,Fragment} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {OriginBadge,SideAnswerCard} from '../../apps/web/src/agent-chat.tsx';
import {originLabel} from '../../apps/web/src/agent-chat-model.ts';
import {TasksPanel} from '../../apps/web/src/agent-chat-task-panel.tsx';
import type {NativeRun,NativeRunState} from '@agent-os/contracts/native-agent';
import type {RunView} from '../../apps/web/src/task-console-model.ts';

const task=(state:NativeRunState,patch:Partial<NativeRun>={}):RunView=>({run:{id:'r-'+state,sessionId:'s-'+state,parentRunId:'m',role:'task',prompt:'작업',state,finalText:'결과 첫 줄',errorCode:null,errorMessage:'실패 이유',model:'claude-sonnet-5',totalTokens:0,turns:0,createdAt:'2026-12-09T09:00:00.000Z',startedAt:'2026-12-09T09:00:00.000Z',finishedAt:state==='running'?null:'2026-12-09T09:03:00.000Z',attachments:[],...patch},timeline:[],streaming:'',children:[]});

// The side answer card, the origin badges, the "곁가지" tag and the side panel views (태스크, 세션 정보, 컨텍스트) with the real stylesheets in Chrome: every text at least 4.5:1.
/** The 세션 정보 and 컨텍스트 views' own pieces, as the panel renders them: group headings, rows, switches, folded groups and the compact legend. */
function sessionView(){
 const row=(label:string,detail:string,action='')=>`<li class="chat-side-row"><svg class="chat-side-icon" width="16" height="16"></svg><span class="chat-side-row-main"><span class="chat-side-row-label">${label}</span><small>${detail}</small></span>${action&&`<span class="chat-side-row-action"><button type="button" class="chat-link-button">${action}</button></span>`}</li>`;
 const toggle=(label:string,on:boolean)=>`<li class="chat-side-toggle"><span class="chat-side-row-main"><span class="chat-side-row-label">${label}</span><small>켜면 진행 중인 작업이 취소됩니다</small></span><button type="button" role="switch" aria-checked="${on}" class="chat-side-switch"><i></i></button></li>`;
 const part=(name:string,tokens:string,share:string)=>`<li><span class="chat-side-part"><i class="chat-side-dot"></i><span class="chat-side-part-name">${name}<small> 6</small></span><b>${tokens}</b><span class="chat-side-part-share">${share}</span></span></li>`;
 return `<aside class="chat-panel-side" data-view="session"><header class="chat-side-top"><h2 class="chat-side-title">세션 정보</h2></header><div class="chat-panel-body">
  <section class="chat-side-group"><h3 class="chat-side-sub">환경</h3><ul class="chat-side-rows">${row('owner-mac.local','<span class="chat-side-badge" data-ready="true">베어메탈</span> 호스트 전체')}${row('Claude Sonnet 4.5','추론 high','변경')}${row('메모리','Agent Vault 연결됨','열기')}</ul></section>
  <section class="chat-side-group"><h3 class="chat-side-sub">설정</h3><ul class="chat-side-rows">${toggle('작업 폴더로 제한',false)}${toggle('빠른 모드',true)}</ul></section>
  <section class="chat-side-fold"><div class="chat-side-fold-head"><h3 class="chat-side-sub">도구·연결</h3><span class="chat-side-fold-summary">도구 18개 · Discord 연결됨 · 계정 2개</span><button type="button" class="chat-link-button">자세히</button></div>
   <div class="chat-side-fold-body"><ul class="chat-side-rows">${row('Claude','계정 2개 · 모델 9개')}<li class="chat-side-row"><span class="chat-side-quota" data-state="warn">80% 이상</span><span class="chat-side-quota" data-state="ok">여유</span><span class="chat-side-quota" data-state="unknown">미확인</span></li></ul><p class="chat-side-links"><button type="button" class="chat-link-button">Claude 한도 확인</button><span>· 모든 계정 한도는 /usages</span></p></div></section>
  <section class="chat-side-fold"><div class="chat-side-fold-head"><h3 class="chat-side-sub">변경 사항</h3><span class="chat-side-fold-summary">파일 3개 · 실패 1</span><button type="button" class="chat-link-button">자세히</button></div></section>
 </div></aside>
 <aside class="chat-panel-side" data-view="context"><div class="chat-panel-body"><div class="chat-side-meter"><p class="chat-side-usage"><strong>24% 사용됨</strong><span>4.8만 / 20만</span></p>
  <ul class="chat-side-parts">${part('메시지','9.1천','5%')}${part('기본 도구','7.4천','4%')}</ul></div>
  <p class="chat-side-note">추정 · 공급자가 잰 전체 크기에 맞춰 나눴습니다.</p><label class="chat-side-select"><span>자동 압축 기준</span></label>
  <div class="chat-side-compaction"><span><strong>그저께 압축됨</strong> · 자동 · 14만 → 3.8만 (−73%)</span><button type="button" class="chat-side-action">지금 압축</button></div></div></aside>
 <div class="chat-composer-status"><button type="button" class="chat-ring" aria-pressed="true"><span class="chat-ring-text">컨텍스트 24%<span class="chat-ring-detail"> · 48.2k/200k</span></span></button><button type="button" class="chat-ring" aria-pressed="false"><span class="chat-ring-text">컨텍스트 24%</span></button></div>`;
}
function markup(){
 const close=()=>undefined;
 const cards=renderToStaticMarkup(createElement(Fragment,null,
  createElement(SideAnswerCard,{card:{command:'/usage',state:'answered',text:'**컨텍스트** 42% · `gpt` 남은 사용량\n\n- 항목 [링크](https://example.com)'},onClose:close}),
  createElement(SideAnswerCard,{card:{command:'/btw',state:'asking'},onClose:close}),
  createElement(SideAnswerCard,{card:{command:'/help',state:'failed',error:'서버 오류'},onClose:close})));
 const badge=renderToStaticMarkup(createElement(OriginBadge,{origin:{kind:'guild',channelId:'50000002',channelName:'agent',guildId:'31313131',guildName:'내 서버'}}));
 const foot=(current:boolean)=>`<button type="button" class="chat-thread" aria-current="${current}"><span class="chat-thread-foot"><b class="chat-thread-origin">${originLabel({kind:'dm',channelId:'1',userName:'kat'})}</b><time>3분 전</time></span></button>`;
 return `<div class="agent-chat"><nav class="chat-sidebar"><ul><li>${foot(false)}</li><li>${foot(true)}</li></ul></nav>
  <section class="chat-main"><header class="chat-main-head"><div class="chat-main-title"><h1>대화</h1>${badge}</div></header>
  <div class="chat-thread-slot"><button type="button" class="chat-thread-card" data-state="running" data-tone="live"><i class="chat-thread-dot"></i><span class="chat-thread-prompt">통합 테스트 결과 분석</span><small class="chat-thread-meta">Sonnet 5.5 · high · standard · 턴 2</small><span class="chat-thread-open">열기 ›</span></button></div>
  <button type="button" class="chat-subs-chip"><span>🤖</span><span>하위 에이전트</span><b>2</b></button>
  <div class="chat-main-tools"><button type="button" class="chat-icon-button" aria-pressed="true">출처<span class="chat-count">17</span></button><button type="button" class="chat-icon-button chat-tasks-button" data-live="true"><i class="chat-dot"></i>태스크<span class="chat-count">4</span></button><button type="button" class="chat-icon-button chat-tasks-button" aria-pressed="true">태스크<span class="chat-count">2</span></button></div>
  <button type="button" class="chat-sources-chip chat-tasks-chip">하위 에이전트 3개 끝남<small>실패 1</small><span class="chat-sources-chip-open">태스크에서 보기 ›</span></button>
  <aside class="chat-panel-side" data-view="tasks"><header class="chat-side-top"><h2 class="chat-side-title">태스크<span class="chat-side-head-count">5</span></h2><span class="chat-side-loading">불러오는 중…</span><button type="button" class="chat-side-close" aria-label="사이드 패널 닫기">✕</button></header><div class="chat-panel-body">${renderToStaticMarkup(createElement(TasksPanel,{views:(['running','succeeded','failed','cancelled','interrupted'] as const).map(state=>task(state)),titleOf:view=>'제목 '+view.run.state,nowMs:Date.parse('2026-12-09T09:05:00.000Z'),onOpen:close}))}</div></aside>
  ${sessionView()}
  <form class="chat-composer">${cards}<ul class="chat-commands"><li aria-selected="true"><code>/btw<span> &lt;질문&gt;</span></code><span>곁가지로 묻습니다</span><em class="chat-side-tag">곁가지</em></li><li><code>/model</code><span>모델</span><em class="chat-side-tag">보기만 곁가지</em></li></ul></form></section></div>`;
}

const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('side answer and origin colours in a real browser',()=>{
 let browser:Browser,css:string;
 beforeAll(async()=>{
  browser=chrome!;
  const files=['style.css','layout.css','desktop.css','agent-chat.css','agent-chat-panel.css'];
  css=(await Promise.all(files.map(file=>readFile(new URL('../../apps/web/src/'+file,import.meta.url),'utf8')))).join('\n');
 });
 afterAll(async()=>{await browser?.close();});

 it('keeps every new text readable: at least 4.5:1 against its background',async()=>{
  const tab=await browser.newPage({viewport:{width:900,height:1400}});
  await tab.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style>${markup()}`);
  const result=await tab.evaluate(()=>{
   const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
   const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
   const background=(element:Element|null)=>{
    for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}
    return {r:255,g:255,b:255,a:1};
   };
   const found:string[]=[];let checked=0;
   const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=node.textContent?.trim(),element=node.parentElement!;
    if(!text||element.closest('style'))continue;
    const style=getComputedStyle(element);
    if(style.visibility==='hidden'||element.getClientRects().length===0)continue;
    checked++;
    const fg=rgba(style.color),bg=background(element);
    const mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
    const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x);
    const ratio=(a!+0.05)/(b!+0.05);
    if(ratio<4.5)found.push(ratio.toFixed(2)+' <'+element.tagName.toLowerCase()+(element.className?'.'+String(element.className).split(' ').join('.'):'')+'> '+text.slice(0,40));
   }
   return {found,checked};
  });
  await tab.close();
  expect(result.checked).toBeGreaterThan(15);
  expect(result.found).toEqual([]);
 });

 it('draws the panel switches as small horizontal switches whose knob slides, with a visible off and on colour',async()=>{
  const tab=await browser.newPage({viewport:{width:900,height:1400}});
  await tab.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style><div class="web-desktop"><div class="agent-chat">${sessionView()}</div></div>`);
  const switches=await tab.evaluate(()=>[...document.querySelectorAll('.chat-side-switch')].map(node=>{
   const box=node.getBoundingClientRect(),knob=node.querySelector('i')!.getBoundingClientRect();
   return {checked:node.getAttribute('aria-checked'),width:box.width,height:box.height,knob:Math.round(knob.left-box.left),knobInside:knob.top>=box.top&&knob.bottom<=box.bottom,background:getComputedStyle(node).backgroundColor};
  }));
  await tab.close();
  expect(switches).toHaveLength(2);
  for(const item of switches){expect(item.width).toBe(36);expect(item.height).toBe(20);expect(item.knobInside).toBe(true);}
  expect(switches[0]).toMatchObject({checked:'false',knob:2});
  expect(switches[1]).toMatchObject({checked:'true',knob:18});
  expect(switches[0]!.background).not.toBe(switches[1]!.background);
 });
});
