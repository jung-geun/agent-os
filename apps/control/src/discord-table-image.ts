import {existsSync} from 'node:fs';
import {chromium,type Browser} from 'playwright';
import type {Table} from '@agent-os/contracts/markdown-table';
import {linuxChromeCandidates} from './browser-chrome.ts';
import {SerialQueue} from './channel-common.ts';

/**
 * Draws tables as PNG images for Discord with the Chrome already on this computer (through Playwright, as the PDF export does).
 * Cell text is untrusted: it is escaped, and the page has no JavaScript, no network and no files. Chrome starts for one answer with
 * a temporary profile of its own (never the owner's) and is closed again. Whatever goes wrong, the caller gets null and sends text.
 */

/** One picture of a table: its rows `from` (inclusive) to `to` (exclusive), below the header. */
export interface TableImage{data:Buffer;from:number;to:number}
export interface TableRenderer{
 /** The images of each table, in order; null for a table (or for all) that must be sent as text. Never rejects, never outlasts its budget. */
 render(tables:readonly Table[]):Promise<(TableImage[]|null)[]|null>;
}

/** Sizes in CSS pixels (an image has twice as many). A phone shows about 350 of them, so tables stay narrow unless they have many columns. */
export const tableImageLimits={minWidth:440,width:680,columnWidth:150,maxWidth:1200,height:900,rowHeight:2000,columns:14,cells:1500,characters:30_000,images:10,bytes:8*1024*1024} as const;
const scale=2;

const escapeHtml=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
/** Control characters and bidirectional overrides would let a cell disturb the text around it. */
const cellHtml=(value:string)=>escapeHtml(value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' '));

/** The page of one table (cells are plain text). Without `widths` every cell is one line, to measure how wide the columns would like to be. */
export function tableHtml(table:Table,widths?:readonly number[],from=0,to=table.rows.length):string{
 const row=(cells:readonly string[],tag:'th'|'td')=>'<tr>'+cells.map((cell,column)=>`<${tag} class="${table.align[column]??'left'}">${cellHtml(cell)}</${tag}>`).join('')+'</tr>';
 return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
body{margin:0;background:#2b2d31}
table{border-collapse:collapse;background:#2b2d31;color:#dbdee1;font:16px/1.45 -apple-system,"Apple SD Gothic Neo","Noto Sans KR","Noto Sans CJK KR","Segoe UI",Roboto,"Noto Sans",sans-serif,"Apple Color Emoji","Noto Color Emoji";font-variant-numeric:tabular-nums;${widths?`table-layout:fixed;width:${widths.reduce((sum,width)=>sum+width,0)}px`:'width:max-content;white-space:nowrap'}}
th,td{box-sizing:border-box;padding:9px 14px;vertical-align:top;border-bottom:1px solid #3f4248;overflow:hidden;unicode-bidi:isolate;word-break:keep-all;overflow-wrap:anywhere}
th{background:#1e1f22;color:#f2f3f5;font-weight:600;border-bottom:2px solid #5865f2}
tr:nth-child(even) td{background:#303238}
.left{text-align:left}.center{text-align:center}.right{text-align:right}
</style></head><body><table>${widths?'<colgroup>'+widths.map(width=>`<col style="width:${width}px">`).join('')+'</colgroup>':''}<thead>${row(table.header,'th')}</thead><tbody>${table.rows.slice(from,to).map(cells=>row(cells,'td')).join('')}</tbody></table></body></html>`;
}

/** Column widths for the natural ones: the widest columns give way first, and a small table is stretched to a readable size. */
export function imageColumns(natural:readonly number[]):number[]{
 const {minWidth,width,columnWidth,maxWidth}=tableImageLimits;
 const room=Math.min(maxWidth,Math.max(width,natural.length*columnWidth)),total=natural.reduce((sum,value)=>sum+value,0);
 if(total<=room){
  const extra=Math.max(0,minWidth-total)/natural.length;
  return natural.map(value=>Math.ceil(value+extra));
 }
 // Every column narrower than an even share of what is left keeps its width; the others share the rest.
 const widths=[...natural];
 let left=room,open=natural.map((_,column)=>column);
 for(;;){
  const share=left/open.length,narrow=open.filter(column=>natural[column]!<=share);
  if(!narrow.length){for(const column of open)widths[column]=Math.floor(share);return widths;}
  for(const column of narrow)left-=natural[column]!;
  open=open.filter(column=>!narrow.includes(column));
 }
}

/** Which rows go in which image, so that none is higher than the limit; a higher row gets one of its own. Null when a row is too high to show. */
export function imageRows(header:number,rows:readonly number[]):{from:number;to:number}[]|null{
 const parts:{from:number;to:number}[]=[];
 let from=0,height=header;
 for(const [index,row] of rows.entries()){
  if(header+row>tableImageLimits.rowHeight)return null;
  if(index>from&&height+row>tableImageLimits.height){parts.push({from,to:index});from=index;height=header;}
  height+=row;
 }
 return header>tableImageLimits.rowHeight?null:[...parts,{from,to:rows.length}];
}

const fits=(table:Table)=>{
 const cells=[table.header,...table.rows].flat();
 return table.header.length<=tableImageLimits.columns&&cells.length<=tableImageLimits.cells&&cells.reduce((sum,cell)=>sum+cell.length,0)<=tableImageLimits.characters;
};

/** The installed Chrome (or Chromium on Linux) without the owner's profile, its sandbox on and none of AgentOS's environment. */
const launchChrome=(timeout:number):Promise<Browser>=>{
 const env=Object.fromEntries(['PATH','HOME','TMPDIR','LANG'].flatMap(name=>process.env[name]?[[name,process.env[name]!]]:[]));
 const path=process.platform==='linux'?linuxChromeCandidates().find(item=>existsSync(item)):undefined;
 return chromium.launch({...path?{executablePath:path}:{channel:'chrome'},headless:true,chromiumSandbox:true,timeout,env});
};

export class ChromeTableRenderer implements TableRenderer{
 /** One Chrome at a time: this computer may be small. Waiting counts against the budget. */
 readonly #queue=new SerialQueue();
 #pausedUntil=0;
 /** Failures in a row: a Chrome that never works here is asked less and less often (up to an hour). */
 #failures=0;
 constructor(readonly options:{launch?:(timeoutMs:number)=>Promise<Browser>;/** The most time the tables of one answer may take (default 8 s: a cold Chrome alone takes about three on a busy Mac mini). */budgetMs?:number;onError?:(message:string)=>void;now?:()=>number}={}){}
 render(tables:readonly Table[]):Promise<(TableImage[]|null)[]|null>{
  const now=this.options.now??Date.now,budget=this.options.budgetMs??8_000;
  // No Chrome, or one that just hung: the next answers do not wait for it again.
  if(now()<this.#pausedUntil||!tables.some(fits))return Promise.resolve(null);
  const deadline=AbortSignal.timeout(budget),end=Date.now()+budget;
  const failed=(message:string,pauseMs:number)=>{this.#pausedUntil=now()+Math.min(3_600_000,pauseMs*2**this.#failures++);this.options.onError?.(message);return null;};
  let done=false;
  // Also while Chrome is still starting or another answer is being drawn: the answer goes out now, and the next ones do not queue up behind it.
  const late=new Promise<null>(resolve=>deadline.addEventListener('abort',()=>resolve(done?null:failed('표 이미지를 제시간에 그리지 못해 표를 글로 보냅니다.',60_000)),{once:true}));
  const work=this.#queue.run(async()=>{
   if(deadline.aborted)return null;
   let browser:Browser;
   try{browser=await(this.options.launch??launchChrome)(Math.max(1,end-Date.now()));}
   catch{return deadline.aborted?null:failed('표 이미지를 그릴 Chrome을 시작하지 못해 표를 글로 보냅니다.',600_000);}
   const close=()=>browser.close().catch(()=>undefined);
   // Closing Chrome ends whatever the page is stuck in.
   const stop=()=>{void close();};
   deadline.addEventListener('abort',stop,{once:true});
   if(deadline.aborted)stop();
   try{const images=await draw(browser,tables,()=>Math.max(1,end-Date.now()));if(images.some(Boolean))this.#failures=0;return images;}
   catch{return deadline.aborted?null:failed('표 이미지를 그리던 Chrome이 멈춰 표를 글로 보냅니다.',60_000);}
   finally{deadline.removeEventListener('abort',stop);await close();}
  });
  return Promise.race([work.catch(()=>null).finally(()=>{done=true;}),late]);
 }
}

async function draw(browser:Browser,tables:readonly Table[],left:()=>number):Promise<(TableImage[]|null)[]>{
 const context=await browser.newContext({javaScriptEnabled:false,offline:true,serviceWorkers:'block',acceptDownloads:false,deviceScaleFactor:scale,viewport:{width:tableImageLimits.maxWidth,height:tableImageLimits.height}});
 await context.route('**/*',route=>route.abort());
 const page=await context.newPage(),out:(TableImage[]|null)[]=[];
 page.setDefaultTimeout(left());
 let count=0,crashed=false;
 page.on('crash',()=>{crashed=true;});
 const show=(html:string)=>page.setContent(html,{waitUntil:'load',timeout:left()});
 // Expressions as text: AgentOS's own, run beside the page (whose own scripts stay off).
 const sizes=(selector:'th'|'tr',side:'width'|'height')=>page.evaluate<number[]>(`[...document.querySelectorAll('${selector}')].map(item=>item.getBoundingClientRect().${side})`);
 for(const table of tables){
  if(!fits(table)){out.push(null);continue;}
  try{
   await show(tableHtml(table));
   const widths=imageColumns((await sizes('th','width')).map(Math.ceil));
   await show(tableHtml(table,widths));
   const [header=0,...rows]=await sizes('tr','height'),parts=imageRows(header,rows);
   if(!parts||count+parts.length>tableImageLimits.images){out.push(null);continue;}
   const images:TableImage[]=[];
   for(const part of parts){
    if(parts.length>1)await show(tableHtml(table,widths,part.from,part.to));
    images.push({...part,data:await page.locator('table').screenshot({type:'png',timeout:left()})});
   }
   if(images.some(image=>image.data.byteLength>tableImageLimits.bytes)){out.push(null);continue;}
   count+=images.length;out.push(images);
  }catch{
   // One table that cannot be drawn does not take the others with it, unless Chrome or its page is gone.
   if(crashed||!browser.isConnected())throw new Error('Chrome closed');
   out.push(null);
  }
 }
 return out;
}
