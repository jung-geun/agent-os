import {readFile} from 'node:fs/promises';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter} from 'react-router';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {NativeDiscordStatus,NativeStatus} from '@agent-os/contracts/native-agent';
import type {UpgradeStatus} from '@agent-os/contracts/upgrade';
import {DiscordPanel,SettingsPanel,StatusStrip} from '../../apps/web/src/agent-chat-settings.tsx';
import {UpgradePanel} from '../../apps/web/src/agent-upgrade.tsx';

// The agent settings panel with the real stylesheets in Chrome: every piece of text must stand out from what is behind it.
const status={config:{enabled:true,connectionId:null,model:null,restrictToWorkspace:false,effort:'high',fast:false},
 environment:{kind:'bare_metal',scope:'host',workspaceRoot:'/Users/k/ws',restrictedByOwner:false,evidence:['sysctl: bare metal']},
 blocker:'모델 연결을 고르세요.',limits:{maxConcurrentMainRuns:4,maxChildrenPerRun:8,maxQueuedPerSession:5},memory:{state:'ready',detail:'ok'}} as unknown as NativeStatus;
const discord={enabled:true,tokenSet:true,allowedUserIds:['123456789'],allowedChannels:[{guildId:'31313131',channelId:'50000002',name:'agent',guildName:'내 서버',requireMention:false}],
 state:'ready',botName:'agentbot',error:null,warning:'Message Content 인텐트가 꺼져 있습니다.',greetings:[{userId:'123456789',state:'sent',detail:'첫 메시지를 보냈습니다.'}],inviteUrl:'https://discord.com/oauth2/authorize?client_id=1'} as NativeDiscordStatus;
const upgrade={busy:false,candidate:'agentos-next',items:(['pending','succeeded','rolled_back'] as const).map((state,index)=>({id:'3a16b431-6d6a-41cf-8e3f-ff53f5697c4'+index,proposer:'agent',summary:'제안 '+state,createdAt:'2026-12-08T17:22:35.386Z',expiresAt:'2026-12-09T17:22:35.386Z',decidedAt:null,
 files:[{path:'apps/web/src/a.ts',op:'modify',before_sha256:null,after_sha256:null,after_bytes:1,mode:420,lines_added:1,lines_removed:0}],totalBytes:1,migrations:[],manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,
 steps:[{name:'backup',state:'ok',detail:'',at:'2026-12-08T17:24:16.952Z'}],result:{message:'결과 메시지',backup:null}}))} as unknown as UpgradeStatus;

function markup(){
 const client=new QueryClient();
 client.setQueryData(['native-agent','discord'],discord);
 client.setQueryData(['native-agent','connections'],{items:[]});
 client.setQueryData(['native-agent','discord','channels'],{guilds:[{id:'31313131',name:'내 서버',error:null,channels:[{id:'50000002',name:'agent',category:'작업',canSend:true,canThread:false},{id:'50000004',name:'readonly',category:null,canSend:false,canThread:false}]}]});
 client.setQueryData(['upgrade'],upgrade);
 return renderToStaticMarkup(createElement(MemoryRouter,null,createElement(QueryClientProvider,{client},
  createElement('div',{className:'chat-settings'},createElement(StatusStrip,{status}),createElement(SettingsPanel,{status}),createElement(DiscordPanel),createElement(UpgradePanel)))));
}

const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('agent settings panel colours in a real browser',()=>{
 let browser:Browser,css:string;
 beforeAll(async()=>{
  browser=chrome!;
  const files=['style.css','layout.css','desktop.css','agent-chat.css','agent-upgrade.css'];
  css=(await Promise.all(files.map(file=>readFile(new URL('../../apps/web/src/'+file,import.meta.url),'utf8')))).join('\n');
 });
 afterAll(async()=>{await browser?.close();});

 it('keeps every text readable: at least 4.5:1 against its background, buttons included',async()=>{
  const tab=await browser.newPage({viewport:{width:480,height:2400}});
  await tab.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style><aside class="chat-panel-side" style="height:auto"><div class="chat-panel-body">${markup()}</div></aside>`);
  // Every panel and fold open, so everything that can be shown is measured.
  await tab.evaluate(()=>{for(const node of document.querySelectorAll('details'))node.setAttribute('open','');});
  const low=await tab.evaluate(()=>{
   const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
   const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
   const background=(element:Element|null):{r:number;g:number;b:number}=>{
    for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}
    return {r:255,g:255,b:255};
   };
   const found:string[]=[];
   const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=node.textContent?.trim(),element=node.parentElement!;
    if(!text||element.closest('style'))continue;
    const style=getComputedStyle(element);
    if(style.visibility==='hidden'||element.getClientRects().length===0)continue;
    const fg=rgba(style.color),bg=background(element),opacity=Number(style.opacity)*(element.closest('[disabled]')||element.closest(':disabled')?1:1);
    const mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
    const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x);
    const ratio=(a!+0.05)/(b!+0.05);
    if(ratio<4.5&&opacity>0)found.push(ratio.toFixed(2)+' <'+element.tagName.toLowerCase()+(element.className?'.'+String(element.className).split(' ').join('.'):'')+'> '+text.slice(0,40));
   }
   return found;
  });
  if(process.env.CONTRAST_SHOT)await tab.screenshot({path:process.env.CONTRAST_SHOT,fullPage:true});
  await tab.close();
  expect(low).toEqual([]);
 });
});
