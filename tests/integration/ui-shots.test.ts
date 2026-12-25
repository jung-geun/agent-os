import {tmpdir} from 'node:os';
import {mkdir,readdir,readFile,writeFile} from 'node:fs/promises';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer,type Plugin,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {applySharedOperations,defaultSharedDesktopDocument,type SharedDesktopDocument,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {answer,uuid} from './ui-window-audit-fixtures.ts';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {visualScan,type VisualEntry} from './ui-visual-scan.ts';

/*
 * A screenshot bundle for looking at the console with one's own eyes (the dark theme above all: a light panel left inside a dark
 * window, a light border, a chart or icon drawn for a light background, mixed tones — things a contrast number does not catch).
 * Skipped unless UI_SHOTS=1. scripts/ui-shots.sh runs it together with the window audit's per-window screenshots.
 *
 *  1. The whole console (main.tsx with the real stylesheets, the UI audit's API fixtures behind a fake backend as in
 *     mobile-shell-browser.test.ts) for each scheme (UI_SHOTS_SCHEMES, default dark,light) and screen width (UI_SHOTS_WIDTHS,
 *     default 420,1200): on a desktop several windows overlapping with the menu bar, the Dock and the 시스템 리소스 widget, the
 *     settings window in front, the menu bar popover, account menu, notifications, launcher and Spotlight; at a phone width the
 *     mobile shell's chat, session sheet, settings, launcher, account sheet and home. Into UI_SHOTS_DIR/shell-<scheme>/.
 *  2. For every folder in UI_SHOTS_SHEETS (comma separated; e.g. the window audit's UI_AUDIT_DIR): contact sheets of its PNGs
 *     (sheet-NN.png, 8 per sheet, the top of each shot) and bright.md, which lists per shot the share of light pixels and the light
 *     16px cells (≥ 90% of the cell lighter than luminance .6) with their position: in a dark shot a light cell is a light box
 *     (or a big light picture) worth opening. Shots of the shell are listed in the same way.
 *  3. UI_SHOTS_COMPARE=<before dir>:<after dir>: compare.md, for every PNG in both, the share of pixels that changed (e.g. the light
 *     theme before and after a dark-mode change: it should be 0 or explained).
 */
const enabled=process.env.UI_SHOTS==='1';
const appRoot=fileURLToPath(new URL('../../apps/web',import.meta.url)),repoRoot=fileURLToPath(new URL('../..',import.meta.url));
const outDir=process.env.UI_SHOTS_DIR??'/tmp/agentos-ui-shots';
const schemes=(process.env.UI_SHOTS_SCHEMES??'dark,light').split(',').filter(Boolean) as ('dark'|'light')[];
const widths=(process.env.UI_SHOTS_WIDTHS??'420,1200').split(',').filter(Boolean).map(Number);
const sheetDirs=(process.env.UI_SHOTS_SHEETS??'').split(',').filter(Boolean);
const compare=process.env.UI_SHOTS_COMPARE?.split(':');

// ---- the fake backend: a live shared-desktop document and the UI audit's fixtures (as mobile-shell-browser.test.ts) ----
let revision=0,sharedDoc:SharedDesktopDocument=defaultSharedDesktopDocument();
const streams=new Set<ServerResponse>();
const snapshot=()=>({revision,document:sharedDoc});
function apply(operations:SharedDesktopOperation[]){sharedDoc=applySharedOperations(sharedDoc,operations,revision===0);revision++;for(const stream of streams)stream.write('event: snapshot\ndata: '+JSON.stringify(snapshot())+'\n\n');}
function reset(operations:SharedDesktopOperation[]){revision=0;sharedDoc=defaultSharedDesktopDocument();if(operations.length)apply(operations);}
const json=(response:ServerResponse,status:number,body:unknown)=>{response.statusCode=status;response.setHeader('content-type','application/json');response.end(JSON.stringify(body));};
const read=(request:IncomingMessage)=>new Promise<string>(resolve=>{let body='';request.on('data',chunk=>{body+=chunk;});request.on('end',()=>resolve(body));});
const stream=(response:ServerResponse,first?:string)=>{response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache',connection:'keep-alive'});response.write('retry: 600000\n\n');if(first)response.write(first);return response;};
const backend:Plugin={name:'agentos-fake-backend',configureServer(server){
 server.middlewares.use((request,response,next)=>{
  const url=new URL(request.url??'/','http://local'),method=request.method??'GET';
  if(!url.pathname.startsWith('/api/')&&!url.pathname.startsWith('/health/'))return next();
  void (async()=>{
   if(url.pathname==='/health/ready')return json(response,200,{ready:true});
   if(url.pathname==='/api/shell/session')return json(response,200,{principal:{id:'owner-1'},csrfToken:'csrf'});
   if(url.pathname==='/api/shared-desktop/events'){const live=stream(response,'event: snapshot\ndata: '+JSON.stringify(snapshot())+'\n\n');streams.add(live);request.on('close',()=>streams.delete(live));return;}
   if(url.pathname==='/api/events'||url.pathname==='/api/shell/events'||(request.headers.accept??'').includes('text/event-stream')){const live=stream(response);request.on('close',()=>live.end());return;}
   if(url.pathname==='/api/shared-desktop')return json(response,200,snapshot());
   if(url.pathname==='/api/shared-desktop/operations'&&method==='POST'){
    const body=JSON.parse(await read(request)) as {operations:SharedDesktopOperation[]};
    try{apply(body.operations);return json(response,200,snapshot());}catch(error){return json(response,409,{error:{code:'refused',message:String(error)}});}
   }
   if(url.pathname==='/api/shared-desktop/presence'||url.pathname==='/api/shell/state')return json(response,200,{});
   if(url.pathname==='/api/shell/approvals')return json(response,200,{items:[]});
   if(method!=='GET')return json(response,409,{error:{code:'test_unmocked',message:'테스트 응답이 없습니다.'}});
   const body=answer('GET',url.pathname,url.searchParams)?.body;
   return body===undefined?json(response,404,{error:{code:'test_unmocked',message:'테스트 응답이 없습니다.'}}):json(response,200,body);
  })();
 });
}};

/** Runs in a blank page: one PNG (data URL) → light-pixel share, light 16px cells, size; or the share of pixels differing from a second. */
async function pixels(page:Page,png:Buffer,other?:Buffer){
 return page.evaluate(async([a,b])=>{
  const load=async(url:string)=>{const image=new Image();image.src=url;await image.decode();const canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;const context=canvas.getContext('2d',{willReadFrequently:true})!;context.drawImage(image,0,0);return context.getImageData(0,0,canvas.width,canvas.height);};
  const first=await load(a!);
  if(b){
   const second=await load(b);
   if(second.width!==first.width||second.height!==first.height)return {width:first.width,height:first.height,changed:-1,size:`${second.width}×${second.height}`};
   let changed=0;for(let i=0;i<first.data.length;i+=4)if(Math.abs(first.data[i]!-second.data[i]!)+Math.abs(first.data[i+1]!-second.data[i+1]!)+Math.abs(first.data[i+2]!-second.data[i+2]!)>24)changed++;
   return {width:first.width,height:first.height,changed:changed/(first.width*first.height)};
  }
  const {width,height,data}=first,cell=16,cols=Math.floor(width/cell),rows=Math.floor(height/cell);
  const light=new Uint8Array(width*height);let count=0;
  for(let p=0,i=0;p<width*height;p++,i+=4){const y=(0.2126*data[i]!+0.7152*data[i+1]!+0.0722*data[i+2]!)/255;if(y>0.6){light[p]=1;count++;}}
  const cells:[number,number][]=[];
  for(let row=0;row<rows;row++)for(let col=0;col<cols;col++){let n=0;for(let y=row*cell;y<row*cell+cell;y++)for(let x=col*cell;x<col*cell+cell;x++)n+=light[y*width+x]!;if(n>=cell*cell*0.9)cells.push([col*cell,row*cell]);}
  // Neighbouring light cells merged into boxes (left, top, right, bottom) so the report names a few regions, not hundreds of cells.
  const boxes:number[][]=[];
  for(const [x,y] of cells){const box=boxes.find(box=>x>=box[0]!-cell&&x<=box[2]!&&y>=box[1]!-cell&&y<=box[3]!);if(box){box[0]=Math.min(box[0]!,x);box[1]=Math.min(box[1]!,y);box[2]=Math.max(box[2]!,x+cell);box[3]=Math.max(box[3]!,y+cell);}else boxes.push([x,y,x+cell,y+cell]);}
  // A text map of the shot, 10px × 20px per character, darkest ' ' to lightest '@' by lightness (L*): a light panel shows as a block of
  // '#@' in a dark shot without opening the image. The steps are fine in the dark range so the dark tokens differ: ' ' --bg (L* 6.5),
  // '.' --surface (11.6), ':' --surface-2 (15.2), '-' --surface-3 (19); then '=' <27, '+' <35, '*' <50, '%' <65, '#' <80, '@' lighter.
  const ramp=' .:-=+*%#@',steps=[9,13,17,21,27,35,50,65,80],map:string[]=[];
  for(let y=0;y+20<=height;y+=20){let line='';for(let x=0;x+10<=width;x+=10){let sum=0;for(let yy=y;yy<y+20;yy+=2)for(let xx=x;xx<x+10;xx+=2){const i=(yy*width+xx)*4,f=(v:number)=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;};sum+=0.2126*f(data[i]!)+0.7152*f(data[i+1]!)+0.0722*f(data[i+2]!);}const Y=sum/50,L=Y>0.008856?116*Math.cbrt(Y)-16:903.3*Y;line+=ramp[steps.filter(step=>L>=step).length];}map.push(line.trimEnd());}
  return {width,height,map:map.join('\n'),lightShare:count/(width*height),cells:cells.length,boxes:boxes.sort((p,q)=>(q[2]!-q[0]!)*(q[3]!-q[1]!)-(p[2]!-p[0]!)*(p[3]!-p[1]!)).slice(0,6)};
 },[`data:image/png;base64,${png.toString('base64')}`,other?`data:image/png;base64,${other.toString('base64')}`:undefined] as const);
}
const pngsIn=async(dir:string)=>(await readdir(dir).catch(()=>[] as string[])).filter(name=>name.endsWith('.png')&&!name.startsWith('sheet-')).sort();

let server:ViteDevServer|undefined;
const chrome=enabled?await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null):null;

describe.skipIf(chrome===null)('screenshots to look at (UI_SHOTS=1)',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root:appRoot,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-shots-vite'),plugins:[backend],
   server:{host:'127.0.0.1',port:0,fs:{allow:[repoRoot]},hmr:false,watch:null},optimizeDeps:{entries:['src/main.tsx']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{for(const live of streams)live.end();await browser?.close();await server?.close();});

 async function open(width:number,scheme:'dark'|'light',operations:SharedDesktopOperation[]):Promise<Page>{
  reset(operations);
  const page=await browser.newPage({viewport:{width,height:width<=430?900:800},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul',hasTouch:width<=1024,colorScheme:scheme});
  await page.addInitScript(([key,value])=>localStorage.setItem(key!,value!),[colorSchemeStorageKey,scheme]);
  await page.goto(base+'/');
  await page.waitForSelector('.desktop-topbar',{timeout:60_000});
  if(operations.some(operation=>operation.op==='open'&&operation.app==='task-console'))await page.waitForSelector('.chat-main-head h1',{timeout:30_000}).catch(()=>undefined);
  await page.waitForTimeout(1500);
  expect(await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'))).toBe(scheme);
  return page;
 }
 const settle=(page:Page)=>page.waitForTimeout(500);
 const popover=async(page:Page,trigger:string,open:string)=>{await page.locator(trigger).first().click({timeout:5000});await page.waitForSelector(open,{timeout:5000});await settle(page);};

 for(const scheme of schemes)for(const width of widths){
  it(`the shell in ${scheme} at ${width}px`,async()=>{
   const dir=join(outDir,'shell-'+scheme);await mkdir(dir,{recursive:true});
   const scans:Record<string,VisualEntry[]>={};
   const shot=async(page:Page,name:string)=>{await probe(page,name);await page.screenshot({path:join(dir,`${width}-${name}.png`),animations:'disabled'});scans[`${width}-${name}`]=await page.evaluate(visualScan,['body']);};
   // UI_SHOTS_PROBE=<width>-<scene>@x,y;…: print what is painted at a point of a shot (the element stack with fills), e.g. a bright.md box.
   const probe=async(page:Page,name:string)=>{for(const spec of (process.env.UI_SHOTS_PROBE??'').split(';').filter(item=>item.startsWith(`${width}-${name}@`))){
    const [x,y]=spec.split('@')[1]!.split(',').map(Number) as [number,number];
    console.log(`probe ${spec}:\n`+(await page.evaluate(([px,py])=>document.elementsFromPoint(px!,py!).slice(0,8).map(node=>{const style=getComputedStyle(node),rect=node.getBoundingClientRect();return `  ${node.tagName.toLowerCase()}${typeof node.className==='string'&&node.className?'.'+node.className.trim().split(/\s+/).join('.'):''} bg=${style.backgroundColor} fill=${style.fill} color=${style.color} ${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}×${Math.round(rect.height)}`;}).join('\n'),[x,y])));
   }};
   if(width>1024){
    // Several windows overlapping: settings, Agent Vault and 작업 관리자 behind the chat; the widget in the free corner.
    const page=await open(width,scheme,[
     {op:'open',app:'control-panel',rectangle:{x:16,y:16,width:620,height:520}},
     {op:'open',app:'agent-vault',rectangle:{x:420,y:300,width:560,height:380}},
     {op:'open',app:'resource-monitor',rectangle:{x:180,y:200,width:640,height:460}},
     {op:'open',app:'task-console',rectangle:{x:260,y:40,width:700,height:560}},
    ]);
    await shot(page,'desktop');
    await page.locator('.desktop-window[data-app="control-panel"] .desktop-window-titlebar').click({position:{x:200,y:12}});
    await settle(page);await shot(page,'settings-front');
    await popover(page,'.desktop-topbar .menubar-item','.menubar-popover:popover-open');await shot(page,'menubar-popover');await page.keyboard.press('Escape');
    await popover(page,'.desktop-account-trigger','.desktop-account-popover:popover-open');await shot(page,'account-menu');await page.keyboard.press('Escape');
    await page.locator('.notification-bell').click();await page.waitForTimeout(600);await shot(page,'notifications');await page.keyboard.press('Escape');
    await popover(page,'.dos-apps-trigger','.dos-apps-panel:popover-open');await shot(page,'launcher');await page.keyboard.press('Escape');
    await page.locator('.dos-spotlight-trigger').click();await page.waitForTimeout(600);await page.keyboard.type('설정');await page.waitForTimeout(400);await shot(page,'spotlight');await page.keyboard.press('Escape');
    await page.close();
    // The settings window alone and large (sidebar and a page), and the chat alone and large.
    const settings=await open(width,scheme,[{op:'open',app:'control-panel',rectangle:{x:20,y:10,width:width-40,height:700}}]);
    await shot(settings,'settings');await settings.close();
    const chat=await open(width,scheme,[{op:'open',app:'task-console',rectangle:{x:20,y:10,width:width-40,height:700}}]);
    await shot(chat,'chat');await chat.close();
    // An empty desktop: wallpaper, icons, the widget (expanded) and the Dock.
    const empty=await open(width,scheme,[]);
    const toggle=empty.locator('.desktop-resource-toggle');if(await toggle.count()&&await toggle.first().isVisible())await toggle.first().click();
    await settle(empty);await shot(empty,'empty-desktop');await empty.close();
   }else{
    const page=await open(width,scheme,[{op:'open',app:'control-panel',rectangle:{x:80,y:40,width:900,height:640}},{op:'open',app:'task-console',rectangle:{x:120,y:60,width:1000,height:700}}]);
    await shot(page,'chat');
    await page.locator('.chat-list-toggle').click();await page.waitForTimeout(700);await shot(page,'session-sheet');await page.keyboard.press('Escape');await page.waitForTimeout(400);
    await popover(page,'.desktop-account-trigger','.desktop-account-popover:popover-open');await shot(page,'account-sheet');await page.keyboard.press('Escape');
    await page.locator('.mobile-tab[data-app="control-panel"]').click();await page.waitForTimeout(700);await shot(page,'settings');
    await popover(page,'.dos-apps-trigger','.dos-apps-panel:popover-open');await shot(page,'launcher');await page.keyboard.press('Escape');
    await page.locator('.mobile-tab-home').click();await page.waitForTimeout(600);await shot(page,'home');
    await page.close();
   }
   await writeFile(join(dir,`scan-${width}.json`),JSON.stringify(scans,null,1));
  },180_000);
 }

 it('contact sheets, light boxes and before/after comparison',async()=>{
  const page=await browser.newPage({viewport:{width:1280,height:900},deviceScaleFactor:1});
  await page.setContent('<!doctype html><body style="margin:0;background:#888"></body>');
  for(const dir of [...sheetDirs,...schemes.map(scheme=>join(outDir,'shell-'+scheme))]){
   const names=await pngsIn(dir);if(!names.length)continue;
   const lines=['# Light boxes: '+dir,'','Light = luminance > .6. Cells = 16px cells ≥ 90% light; boxes = merged regions (x0,y0–x1,y1), largest first.','','| shot | size | light px | light cells | largest boxes |','|---|---|---|---|---|'];
   for(const name of names){
    const result=await pixels(page,await readFile(join(dir,name)));
    if(result.map)await writeFile(join(dir,name.replace(/\.png$/,'.map.txt')),result.map+'\n');
    if(result.lightShare!==undefined&&result.boxes)lines.push(`| ${name} | ${result.width}×${result.height} | ${(result.lightShare*100).toFixed(1)}% | ${result.cells} | ${result.boxes.map(box=>`${box[0]},${box[1]}–${box[2]},${box[3]}`).join(' ')} |`);
   }
   await writeFile(join(dir,'bright.md'),lines.join('\n')+'\n');
   // Sheets: 4 × 2 tiles of 300 × 420 (the top of each shot, scaled to the tile width), the file name under each.
   for(let start=0;start<names.length;start+=8){
    const group=names.slice(start,start+8);
    const tiles=await Promise.all(group.map(async name=>({name,url:`data:image/png;base64,${(await readFile(join(dir,name))).toString('base64')}`})));
    await page.setContent(`<!doctype html><body style="margin:0;background:#777;font:12px sans-serif;width:1240px"><div style="display:grid;grid-template-columns:repeat(4,300px);gap:10px;padding:10px">${tiles.map(tile=>`<figure style="margin:0"><div style="width:300px;height:420px;overflow:hidden;background:#555"><img src="${tile.url}" style="width:300px;display:block"></div><figcaption style="color:#fff;padding:2px 0;white-space:nowrap;overflow:hidden">${tile.name}</figcaption></figure>`).join('')}</div></body>`);
    await page.evaluate(()=>Promise.all([...document.images].map(image=>image.decode().catch(()=>undefined))));
    await page.screenshot({path:join(dir,`sheet-${String(start/8+1).padStart(2,'0')}.png`),fullPage:true});
   }
  }
  if(compare){
   const [before,after]=compare as [string,string];
   const names=await pngsIn(before);
   const afterNames=new Set(await pngsIn(after));
   const lines=['# Before / after: '+before+' → '+after,'','| shot | changed pixels |','|---|---|'];
   for(const name of names){
    if(!afterNames.has(name)){lines.push(`| ${name} | missing after |`);continue;}
    const result=await pixels(page,await readFile(join(before,name)),await readFile(join(after,name)));
    if(result.changed!==undefined)lines.push(`| ${name} | ${result.changed<0?'size '+result.width+'×'+result.height+' → '+result.size:(result.changed*100).toFixed(2)+'%'} |`);
   }
   await writeFile(join(after,'compare.md'),lines.join('\n')+'\n');
   console.log(`compare: ${basename(before)} → ${basename(after)} written to ${join(after,'compare.md')}`);
  }
  await page.close();
 },1_800_000);
});
