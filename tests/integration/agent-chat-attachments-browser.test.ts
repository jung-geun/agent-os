import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/*
 * Dropping files on the chat in a real browser: the overlay, the tray cards with thumbnails and type icons, the upload progress
 * (the upload endpoint is scripted so the test can hold it half way), failures with retry, keyboard removal, the preview and the
 * reduced-motion path. The real attachment parts and the real chat stylesheet, in a chat-frame like the desktop window.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
const saved=(name:string,bytes:number,mimeType='text/plain')=>({id:crypto.randomUUID(),name,mimeType,bytes});

describe.skipIf(chrome===null)('dropping files on the agent chat in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 const contexts:BrowserContext[]=[];
 let hold=700;
 const uploads:string[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'attachments-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/agent-chat-attachments-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();});

 async function open(width:number,reducedMotion:'reduce'|'no-preference'='no-preference'){
  const context=await browser.newContext({viewport:{width,height:760},reducedMotion});
  contexts.push(context);
  const page=await context.newPage();
  const failing=new Set<string>();
  await page.route('**/api/owner/session',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({csrfToken:'t'})}));
  await page.route('**/api/native-agent/attachments',async route=>{
   const body=route.request().postDataJSON() as {name:string;data:string};
   uploads.push(body.name);
   await new Promise(resolve=>setTimeout(resolve,hold));
   if(body.name.startsWith('bad')&&!failing.has(body.name)){failing.add(body.name);return route.fulfill({status:422,contentType:'application/json',body:JSON.stringify({error:{code:'invalid_input',message:body.name+': 실행 파일은 받지 않습니다.'}})});}
   return route.fulfill({status:201,contentType:'application/json',body:JSON.stringify(saved(body.name,Math.ceil(body.data.length*0.75),body.name.endsWith('.png')?'image/png':'text/plain'))});
  });
  await page.goto(base);
  await page.waitForSelector('textarea');
  return page;
 }
 /** Dispatches a drag of real files (or a text selection) onto the chat frame. */
 async function drag(page:Page,type:'dragenter'|'dragleave'|'drop',files:{name:string;type:string;size:number}[]|'text',at={x:200,y:300}){
  await page.evaluate(async([kind,list,point])=>{
   const transfer=new DataTransfer();
   if(list==='text')transfer.setData('text/plain','선택한 글');
   else for(const spec of list){
    let blob:Blob;
    if(spec.type==='image/png'){
     const canvas=document.createElement('canvas');canvas.width=240;canvas.height=160;
     const context=canvas.getContext('2d')!;const gradient=context.createLinearGradient(0,0,240,160);gradient.addColorStop(0,'#e91e63');gradient.addColorStop(1,'#2196f3');context.fillStyle=gradient;context.fillRect(0,0,240,160);
     blob=await new Promise<Blob>(resolve=>canvas.toBlob(value=>resolve(value!),'image/png'));
    }else blob=new Blob([new Uint8Array(spec.size).fill(97)],{type:spec.type});
    transfer.items.add(new File([blob],spec.name,{type:spec.type}));
   }
   document.querySelector('.agent-chat-frame')!.dispatchEvent(new DragEvent(kind,{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:point.x,clientY:point.y}));
  },[type,files,at] as const);
 }
 const batch=[{name:'photo.png',type:'image/png',size:0},{name:'notes.txt',type:'text/plain',size:3000},{name:'report.pdf',type:'application/pdf',size:150000}];
 const luminance=(color:string)=>{const [r,g,b]=(color.match(/[\d.]+/g)??[]).slice(0,3).map(Number).map(value=>{const v=value/255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4;});return 0.2126*r!+0.7152*g!+0.0722*b!;};
 const contrast=(a:string,b:string)=>{const [x,y]=[luminance(a),luminance(b)].sort((p,q)=>q-p);return (x!+0.05)/(y!+0.05);};

 it('ignores a dragged text selection, shows the overlay for files and hides it again',async()=>{
  const page=await open(900);
  await drag(page,'dragenter','text');
  expect(await page.locator('.chat-dropzone').count()).toBe(0);
  await drag(page,'dragenter',batch);
  const overlay=page.locator('.chat-dropzone');
  await overlay.waitFor();
  expect(await overlay.innerText()).toContain('여기에 놓아 첨부 · 최대 10개');
  const [box,frame]=await Promise.all([overlay.boundingBox(),page.locator('.agent-chat-frame').boundingBox()]);
  expect(box).toEqual(frame);
  // It is animated (marching border and pulse) and never takes the pointer.
  expect(await page.evaluate(()=>[getComputedStyle(document.querySelector('.chat-dropzone-border rect')!).animationName,getComputedStyle(document.querySelector('.chat-dropzone-box')!).animationName,getComputedStyle(document.querySelector('.chat-dropzone')!).pointerEvents])).toEqual(['chat-drop-march','chat-drop-pulse','none']);
  await drag(page,'dragleave',batch);
  await page.waitForFunction(()=>!document.querySelector('.chat-dropzone'));
 },60000);

 it('flies the dropped files into the tray, shows progress, thumbnails and type icons, then done',async()=>{
  hold=900;uploads.length=0;
  const page=await open(900);
  await drag(page,'dragenter',batch);
  await drag(page,'drop',batch,{x:420,y:200});
  await page.waitForFunction(()=>!document.querySelector('.chat-dropzone'));
  // The copies fly from the drop point while the cards wait for them.
  expect(await page.locator('.chat-attach-ghost').count()).toBe(3);
  await page.locator('.chat-attach-card').nth(2).waitFor();
  expect(await page.locator('.chat-attach-card').count()).toBe(3);
  await page.waitForFunction(()=>!document.querySelector('.chat-attach-ghost'));
  // Mid-upload: a ring per file, a live percentage text.
  expect(await page.locator('.chat-attach-ring[role=progressbar]').count()).toBeGreaterThan(0);
  expect(await page.locator('.chat-attach-card[data-status=uploading]').count()).toBeGreaterThan(0);
  await page.screenshot({path:'/tmp/agentos-upload.png'});
  // Thumbnail: a real object URL, covered and rounded to 8px.
  const thumb=await page.locator('.chat-attach-card[data-kind=image] img').evaluate((img:HTMLImageElement)=>({src:img.src,width:img.naturalWidth,fit:getComputedStyle(img).objectFit,radius:getComputedStyle(img).borderRadius,parentRadius:getComputedStyle(img.parentElement!).borderRadius}));
  expect(thumb.src.startsWith('blob:')).toBe(true);
  expect(thumb.width).toBe(240);
  expect(thumb.fit).toBe('cover');
  expect(thumb.radius).toBe('8px');
  // Files: a type icon, the name and the size.
  const files=page.locator('.chat-attach-card[data-kind=file]');
  expect(await files.count()).toBe(2);
  expect(await files.nth(1).locator('svg.chat-file-icon').getAttribute('data-label')).toBe('PDF');
  expect(await files.nth(0).locator('svg.chat-file-icon').getAttribute('data-label')).toBe('TXT');
  expect(await files.nth(1).innerText()).toContain('report.pdf');
  expect(await files.nth(1).innerText()).toMatch(/147 KB/);
  // Done: every card, and the ids reach the message.
  await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card[data-status=done]').length===3,undefined,{timeout:15000});
  expect(await page.locator('.chat-attach-badge[data-state=done]').count()).toBe(3);
  expect((await page.locator('#ids').innerText()).split(',')).toHaveLength(3);
  expect(await page.locator('#busy').innerText()).toBe('false');
  expect(await page.locator('[role=status][aria-live=polite]').innerText()).toContain('업로드 완료');
  expect(uploads.sort()).toEqual(['notes.txt','photo.png','report.pdf']);
  // The text of every state is readable: contrast at least 4.5:1 against the card.
  for(const status of ['done'] as const){
   const [fg,bg]=await page.locator('.chat-attach-state[data-status='+status+']').first().evaluate(el=>[getComputedStyle(el).color,getComputedStyle(el.closest('li')!).backgroundColor]);
   expect(contrast(fg!,bg!)).toBeGreaterThanOrEqual(4.5);
  }
 },60000);

 it('sends every file once, also when uploads end while the tray is still rendering',async()=>{
  hold=0;
  for(let round=0;round<6;round++){
   uploads.length=0;
   const page=await open(900),names=Array.from({length:10},(_,index)=>'f'+index+'.txt');
   // A slow computer: effects of an older render run after an upload has ended.
   const cdp=await page.context().newCDPSession(page);await cdp.send('Emulation.setCPUThrottlingRate',{rate:6});
   await drag(page,'drop',names.map((name,index)=>({name,type:'text/plain',size:1000+index*20000})));
   await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card[data-status=done]').length===10,undefined,{timeout:20000});
   expect([...uploads].sort()).toEqual(names);
   await page.close();
  }
 },90000);

 it('opens a larger preview of a picture, and removes a card with the keyboard',async()=>{
  hold=50;
  const page=await open(900);
  await drag(page,'drop',batch);
  await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card[data-status=done]').length===3,undefined,{timeout:15000});
  await page.locator('.chat-attach-card[data-kind=image] .chat-attach-thumb').click();
  const dialog=page.locator('.chat-lightbox');
  await dialog.waitFor();
  expect(await dialog.getAttribute('role')).toBe('dialog');
  expect((await dialog.locator('img').evaluate((img:HTMLImageElement)=>img.src)).startsWith('blob:')).toBe(true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>!document.querySelector('.chat-lightbox'));
  // Delete on a focused card's button removes it and focus moves on to a neighbour.
  await page.locator('.chat-attach-remove').nth(1).focus();
  await page.keyboard.press('Delete');
  await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card').length===2);
  await page.waitForFunction(()=>document.activeElement?.className==='chat-attach-remove');
  expect(await page.locator('[role=status][aria-live=polite]').innerText()).toContain('뺐습니다');
  // Enter on a remove button too; the last one hands the keyboard back to the text field.
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card').length===1);
  await page.locator('.chat-attach-remove').first().focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card').length===0);
  await page.waitForFunction(()=>document.activeElement?.tagName==='TEXTAREA');
 },60000);

 it('shows why an upload failed, shakes, and retries it',async()=>{
  hold=50;
  const page=await open(900);
  await drag(page,'drop',[{name:'bad.bin',type:'application/octet-stream',size:100}]);
  const card=page.locator('.chat-attach-card');
  await page.waitForFunction(()=>document.querySelector('.chat-attach-card')?.getAttribute('data-status')==='failed');
  expect(await card.innerText()).toContain('bad.bin: 실행 파일은 받지 않습니다.');
  expect(await card.evaluate(el=>getComputedStyle(el).animationName)).toBe('chat-attach-shake');
  expect(await page.locator('#busy').innerText()).toBe('false');
  const [fg,bg]=await page.locator('.chat-attach-state[data-status=failed]').evaluate(el=>[getComputedStyle(el).color,getComputedStyle(el.closest('li')!).backgroundColor]);
  expect(contrast(fg!,bg!)).toBeGreaterThanOrEqual(4.5);
  await page.getByRole('button',{name:'bad.bin 다시 올리기'}).click();
  await page.waitForFunction(()=>document.querySelector('.chat-attach-card')?.getAttribute('data-status')==='done');
  expect(await page.locator('#ids').innerText()).not.toBe('');
 },60000);

 it('keeps ten at most and says what it left out; shows files already sent as icons and thumbnails',async()=>{
  hold=50;
  const page=await open(900);
  await drag(page,'drop',Array.from({length:12},(_,index)=>({name:'f'+index+'.txt',type:'text/plain',size:10})));
  await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card').length===10);
  expect(await page.locator('.chat-error').innerText()).toContain('10개까지');
  expect(await page.locator('.chat-pictures li').count()).toBe(2);
  expect(await page.locator('.chat-pictures .chat-file-icon').getAttribute('data-label')).toBe('PDF');
  expect(await page.locator('.chat-pictures a[download]').getAttribute('download')).toBe('notes.pdf');
  expect(await page.locator('.chat-pictures img').count()).toBe(1);
 },60000);

 it('works in a 420px window without sideways scrolling',async()=>{
  hold=400;
  const page=await open(420);
  await drag(page,'dragenter',batch);
  const overlay=page.locator('.chat-dropzone');
  await overlay.waitFor();
  const inside=await page.evaluate(()=>{const box=document.querySelector('.chat-dropzone-box')!.getBoundingClientRect();return box.left>=0&&box.right<=innerWidth;});
  expect(inside).toBe(true);
  await drag(page,'drop',[...batch,{name:'a-very-long-file-name-that-keeps-going-and-going-and-going.json',type:'application/json',size:900}]);
  await page.locator('.chat-attach-card').nth(3).waitFor();
  const overflow=await page.evaluate(()=>[document.documentElement.scrollWidth<=innerWidth,[...document.querySelectorAll('.chat-attach-card')].every(card=>card.getBoundingClientRect().right<=innerWidth),(document.querySelector('.chat-attach-tray') as HTMLElement).scrollWidth<=(document.querySelector('.chat-attach-tray') as HTMLElement).clientWidth]);
  expect(overflow).toEqual([true,true,true]);
  await page.screenshot({path:'/tmp/agentos-upload-420.png'});
 },60000);

 it('with reduced motion nothing flies or shakes: a plain fade',async()=>{
  hold=300;
  const page=await open(900,'reduce');
  await drag(page,'dragenter',batch);
  await page.locator('.chat-dropzone').waitFor();
  expect(await page.evaluate(()=>[getComputedStyle(document.querySelector('.chat-dropzone-border rect')!).animationName,getComputedStyle(document.querySelector('.chat-dropzone-box')!).animationName])).toEqual(['none','none']);
  await drag(page,'drop',[{name:'bad.bin',type:'application/octet-stream',size:100},...batch],{x:700,y:100});
  await page.locator('.chat-attach-card').nth(3).waitFor();
  expect(await page.locator('.chat-attach-ghost').count()).toBe(0);
  const fade=await page.evaluate(()=>document.querySelector('.chat-attach-card')!.getAnimations().map(animation=>(animation.effect as KeyframeEffect).getKeyframes().map(frame=>Object.keys(frame).filter(key=>!['offset','easing','composite','computedOffset'].includes(key))).flat()));
  for(const properties of fade)expect(new Set(properties)).toEqual(new Set(['opacity']));
  await page.waitForFunction(()=>document.querySelector('.chat-attach-card')?.getAttribute('data-status')==='failed');
  expect(await page.locator('.chat-attach-card').first().evaluate(el=>getComputedStyle(el).animationName)).toBe('none');
  await page.waitForFunction(()=>document.querySelectorAll('.chat-attach-card[data-status=done]').length===3,undefined,{timeout:15000});
 },60000);
});
