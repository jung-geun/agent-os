import {readFile} from 'node:fs/promises';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {UpgradeProposal,UpgradeStatus} from '@agent-os/contracts/upgrade';
import {UpgradeWindow} from '../../apps/web/src/agent-upgrade.tsx';
import {UpgradeProgressCard} from '../../apps/web/src/upgrade-progress.tsx';
import {decidePhase,type OverlayPhase} from '../../apps/web/src/upgrade-progress.ts';

// The upgrade window opened from the notification bell, with the desktop's stylesheets only (the chat's are not loaded there).
const item=(index:number,state:UpgradeProposal['state'],extra:Partial<UpgradeProposal>={}):UpgradeProposal=>({id:'3a16b431-6d6a-41cf-8e3f-ff53f5697c4'+index,proposer:'agent',
 summary:'제안 '+state+'\n\n### 바뀐 점\n- **굵게** 쓴 항목과 `code`\n- [링크](https://example.invalid)',createdAt:'2026-12-08T17:22:35.386Z',expiresAt:'2026-12-09T17:22:35.386Z',decidedAt:'2026-12-08T17:30:00.000Z',
 files:[{path:'apps/web/src/a.ts',op:'modify',before_sha256:null,after_sha256:null,after_bytes:1,mode:420,lines_added:3,lines_removed:1},{path:'apps/web/src/b.ts',op:'create',before_sha256:null,after_sha256:null,after_bytes:1,mode:420,lines_added:9,lines_removed:0}],
 totalBytes:2,migrations:[],manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,steps:[{name:'backup',state:'ok',detail:'',at:'2026-12-08T17:24:16.952Z'},{name:'health',state:'failed',detail:'not ready',at:'2026-12-08T17:25:16.952Z'}],
 result:state==='pending'?null:{message:'결과 메시지',backup:'/backups/x'},...extra}) as UpgradeProposal;
const status:UpgradeStatus={busy:false,candidate:'agentos-next',items:[
 item(0,'pending'),
 item(1,'manual',{proposer:'release',version:'v0.3.0',problems:[{path:'package.json',reason:'dependency or script changes need pnpm install'}]}),
 item(2,'succeeded',{proposer:'release',version:'v0.2.0'}),
 item(3,'rolled_back',{migrations:['0002_two.sql']}),
 item(4,'running',{decidedAt:new Date(Date.now()-30_000).toISOString(),steps:[{name:'recheck',state:'ok',detail:'',at:new Date(Date.now()-29_000).toISOString()},{name:'backup',state:'running',detail:'',at:new Date(Date.now()-29_000).toISOString()}],result:null}),
],releases:{auto:true,intervalHours:6,remote:'git@github.com:jung-geun/agent-os.git',installedVersion:'v0.2.0',latestTag:'v0.3.0',lastCheckAt:'2026-12-08T17:00:00.000Z',nextCheckAt:'2026-12-08T23:00:00.000Z',checking:false,
 lastResult:{state:'manual',message:'v0.3.0은(는) 직접 설치가 필요합니다.',tag:'v0.3.0',at:'2026-12-08T17:00:00.000Z'}}};

function markup(){
 const client=new QueryClient();
 client.setQueryData(['upgrade'],status);
 return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(UpgradeWindow,{focus:status.items[1]!.id,onClose:()=>undefined})));
}

/** Text in the first dialog of the page whose contrast against its background is below 4.5:1. */
function lowContrast(tab:Page):Promise<string[]>{
  return tab.evaluate(()=>{
   const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
   const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
   const background=(element:Element|null):{r:number;g:number;b:number}=>{
    for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}
    return {r:255,g:255,b:255};
   };
   const found:string[]=[];
   const walker=document.createTreeWalker(document.querySelector('dialog')!,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=node.textContent?.trim(),element=node.parentElement!;
    if(!text)continue;
    const style=getComputedStyle(element);
    if(style.visibility==='hidden'||element.getClientRects().length===0||element.closest(':disabled'))continue;
    const fg=rgba(style.color),bg=background(element);
    const mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
    const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x);
    const ratio=(a!+0.05)/(b!+0.05);
    if(ratio<4.5)found.push(ratio.toFixed(2)+' <'+element.tagName.toLowerCase()+(element.className?'.'+String(element.className).split(' ').join('.'):'')+'> '+text.slice(0,40));
   }
   return found;
  });
}

const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('upgrade window colours in a real browser',()=>{
 let browser:Browser,css:string;
 beforeAll(async()=>{
  browser=chrome!;
  const files=['style.css','layout.css','desktop.css','notification-center.css','agent-upgrade.css','upgrade-progress.css'];
  css=(await Promise.all(files.map(file=>readFile(new URL('../../apps/web/src/'+file,import.meta.url),'utf8')))).join('\n');
 });
 afterAll(async()=>{await browser?.close();});

 it('renders history, release settings and decisions with at least 4.5:1 text contrast',async()=>{
  const html=markup();
  expect(html).toContain('자동 업그레이드: 켜짐');expect(html).toContain('최신 태그 v0.3.0');expect(html).toContain('지금 확인');
  expect(html).toContain('승인을 기다리는 업그레이드');expect(html).toContain('검토했습니다 · 승인');expect(html).toContain('거절');
  expect(html).toContain('v0.3.0');expect(html).toContain('dependency or script changes need pnpm install');
  const tab=await browser.newPage({viewport:{width:1100,height:2400}});
  await tab.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style><div class="web-desktop">${html}</div>`);
  await tab.evaluate(()=>{const dialog=document.querySelector('dialog')!;dialog.showModal();dialog.style.maxHeight='none';for(const node of document.querySelectorAll('details'))node.setAttribute('open','');});
  const low=await lowContrast(tab);
  if(process.env.CONTRAST_SHOT)await tab.screenshot({path:process.env.CONTRAST_SHOT,fullPage:true});
  await tab.close();
  expect(low).toEqual([]);
 });

 it('renders the progress overlay for every phase with at least 4.5:1 text contrast',async()=>{
  const live=status.items[4]!,done=status.items[2]!;
  const steps=(failed:boolean)=>[{name:'recheck',state:'ok',detail:'',at:'2026-12-08T17:30:01.000Z'},{name:'backup',state:'ok',detail:'',at:'2026-12-08T17:30:37.000Z'},{name:'stop',state:'ok',detail:'',at:'2026-12-08T17:30:42.000Z'},{name:'apply',state:'ok',detail:'',at:'2026-12-08T17:30:43.000Z'},{name:'verify',state:failed?'failed':'ok',detail:failed?'src/a.ts(3,1): error TS2322':'',at:'2026-12-08T17:30:47.000Z'},...failed?[{name:'rollback',state:'ok',detail:'',at:'2026-12-08T17:31:10.000Z'}]:[{name:'build',state:'ok',detail:'',at:'2026-12-08T17:30:48.000Z'},{name:'start',state:'ok',detail:'',at:'2026-12-08T17:30:54.000Z'},{name:'health',state:'ok',detail:'',at:'2026-12-08T17:30:56.000Z'}]] as UpgradeProposal['steps'];
  const base=Date.parse('2026-12-08T17:30:00.000Z');
  const phases:OverlayPhase[]=[
   decidePhase({items:[live],unreachable:false,record:null,now:Date.now()}),
   {kind:'restarting',source:{id:'x',state:'running',decidedAt:'2026-12-08T17:30:00.000Z',steps:steps(false).slice(0,3)},estimates:{},startedAt:base},
   {kind:'finished',source:done,item:done,startedAt:base},
   {kind:'finished',source:{...done,state:'rolled_back',steps:steps(true)},item:{...done,state:'rolled_back',steps:steps(true),decidedAt:'2026-12-08T17:30:00.000Z',result:{message:'새 버전이 확인을 통과하지 못해 이전 버전으로 되돌렸습니다.',backup:null}},startedAt:base},
  ];
  for(const [index,phase] of phases.entries()){
   if(phase.kind==='idle')throw new Error('phase '+index);
   const html=renderToStaticMarkup(createElement(UpgradeProgressCard,{phase,now:phase.kind==='running'?Date.now():base+50_000,countdown:phase.kind==='finished'?3:null,onReload:()=>undefined,onDismiss:()=>undefined}));
   const tab=await browser.newPage({viewport:{width:900,height:900}});
   await tab.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style><div class="web-desktop"><dialog class="upgrade-overlay">${html}</dialog></div>`);
   await tab.evaluate(()=>(document.querySelector('dialog') as HTMLDialogElement).showModal());
   if(index===1)expect(await tab.innerText('dialog')).toMatch(/AgentOS 다시 시작 중… \d+초/);
   if(index===3)expect(await tab.innerText('dialog')).toContain('TS2322');
   if(process.env.CONTRAST_SHOT)await tab.screenshot({path:process.env.CONTRAST_SHOT.replace(/\.png$/,'-overlay'+index+'.png')});
   const low=await lowContrast(tab);
   await tab.close();
   expect(low,'phase '+index).toEqual([]);
  }
 });
});
