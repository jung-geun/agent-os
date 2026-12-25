import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {gunzipSync,deflateRawSync,crc32} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {fakeManyFilesFolder,fakeVaultFolder,vaultGraphNodes,vaultGraphUploadAnswer,vaultUploadJob,vaultUploadJobRunning} from './agent-vault-ui-fixtures.ts';
import {listArchive,walkArchive} from '../../apps/control/src/agent-vault-archive.ts';
import {syntheticAnswer,syntheticVault} from './agent-vault-graph-fixtures.ts';

/*
 * The Agent Vault 그래프 and 외부 Vault 가져오기 tabs in real Chrome, through the real route tree of the ui-window-audit harness:
 * the graph renders as SVG and a click on a node opens the entry; the list fallback and search-to-focus work; a fake folder picked
 * with the directory picker is previewed (uploaded vs left out), uploaded in chunks with progress, planned and applied; an upload
 * can be cancelled. The API is answered here.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
if(!chrome)console.warn('agent-vault-graph-ui.test: Google Chrome is not available to Playwright; skipped.');
const status={state:'ready',detail:'Agent Vault 1.3.1 연결됨',bundle:{found:true,path:'/bundle/agent-vault',version:'1.3.1'},vaultPath:'/vault',defaultProject:'agentos-agent',
 projects:[{id:'agentos-agent',title:'AgentOS Agent',registered:true,counts:{knowledge:2,documents:2,log:1,worktree:0,handoff:0}}],global:{knowledge:0,documents:0,log:0,worktree:0,handoff:0},userDocuments:0,reviews:null,checks:[],capabilities:{delete:false,updateKnowledge:false,links:'wikilinks'}};
const noteOf=(ref:string)=>{const node=vaultGraphNodes.find(item=>item.id===ref);return {ref,kind:node?.kind??'note',title:node?.title??ref,excerpt:'',date:'2026-12-01',space:'project',project:'agentos-agent',tags:[],status:'active',content:'# '+(node?.title??ref)+'\n\n본문',truncated:false,totalChars:20,sha256:'c'.repeat(64),frontmatter:{},edit:ref.endsWith('.md')?'replace':null,links:[]};};

describe.skipIf(chrome===null)('Agent Vault graph and folder import in real Chrome',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 const folders:string[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-vault-graph-ui-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();for(const folder of folders)await rm(dirname(folder),{recursive:true,force:true});});

 type Call={method:string;url:string;query:string;body:unknown};
 /** Where the drawing sits in its canvas: node spread, sizes, labels and edges (to judge a layout without looking at it). */
 const metrics=(page:Page)=>page.evaluate(()=>{
  const svg=document.querySelector('.vault-graph-svg')!.getBoundingClientRect();
  const shapes=[...document.querySelectorAll('.vault-graph-node .vault-node-shape')].map(node=>node.getBoundingClientRect());
  const xs=shapes.map(box=>box.left+box.width/2-svg.left),ys=shapes.map(box=>box.top+box.height/2-svg.top),sizes=shapes.map(box=>Math.round(box.width));
  const inside=shapes.filter(box=>box.left>=svg.left&&box.right<=svg.right&&box.top>=svg.top&&box.bottom<=svg.bottom).length;
  const labels=[...document.querySelectorAll('.vault-graph-label')].map(node=>node.textContent);
  let overlaps=0;for(let i=0;i<shapes.length;i++)for(let j=i+1;j<shapes.length;j++){const a=shapes[i]!,b=shapes[j]!,d=Math.hypot(a.left+a.width/2-b.left-b.width/2,a.top+a.height/2-b.top-b.height/2);if(d<(a.width+b.width)/2*0.7)overlaps++;}
  return {canvas:[Math.round(svg.width),Math.round(svg.height)],nodes:shapes.length,inside,spreadX:[Math.round(Math.min(...xs)),Math.round(Math.max(...xs))],spreadY:[Math.round(Math.min(...ys)),Math.round(Math.max(...ys))],
   sizes:[Math.min(...sizes),Math.max(...sizes)],labels:labels.length,overlaps,firstLabels:labels.slice(0,8),edges:document.querySelectorAll('.vault-graph-edges line').length,
   pane:document.querySelector('.vault-browse-note h3')?.textContent??null,status:document.querySelector('.vault-graph-counts')?.textContent??null};
 });
 async function open(path:string,calls:Call[],options:{chunkDelayMs?:number;width?:number;answer?:(pathname:string,query:URLSearchParams)=>unknown;/** 외부 Vault 가져오기: the recent apply jobs, and the answer to a job start/poll. */jobs?:unknown[];job?:()=>unknown}={}):Promise<Page>{
  const width=options.width??1200;
  const page=await browser.newPage({viewport:{width,height:900},locale:'ko-KR'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url()),json=(body:unknown,code=200)=>route.fulfill({status:code,contentType:'application/json',body:JSON.stringify(body)});
   const method=request.method();
   if(method!=='GET'&&request.headers()['x-agent-os-csrf']!=='test-csrf')return json({error:{code:'forbidden',message:'csrf'}},403);
   calls.push({method,url:url.pathname,query:url.search,body:method==='GET'||method==='DELETE'?null:request.postDataJSON() as unknown});
   if(url.pathname==='/api/owner/session')return json({csrfToken:'test-csrf'});
   if(url.pathname==='/api/me')return json({id:'owner:1'});
   if(url.pathname==='/api/agent-vault/status')return json(status);
   const own=options.answer?.(url.pathname,url.searchParams);if(own!==undefined)return json(own);
   if(url.pathname==='/api/agent-vault/note')return json(noteOf(url.searchParams.get('ref')??''));
   if(options.chunkDelayMs&&/\/(?:chunks|batch|archive)$/.test(url.pathname))await new Promise(resolve=>setTimeout(resolve,options.chunkDelayMs));
   if(options.jobs&&url.pathname==='/api/agent-vault/uploads/jobs')return json({jobs:options.jobs});
   if(options.job&&/\/job$/.test(url.pathname))return json(options.job());
   const body=vaultGraphUploadAnswer(method,url.pathname,url.searchParams);
   return body===undefined?json({error:{code:'unmocked',message:'unmocked '+url.pathname}},404):json(body);
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width-100}&height=860`);
  await page.waitForSelector('#audit-content [role=tablist]',{timeout:20_000});
  return page;
 }

 it('draws the graph, highlights neighbours, opens a node on click, lists it accessibly and focuses a search hit',async()=>{
  const calls:Call[]=[];
  const page=await open('/vault?tab=graph',calls);
  expect(await page.getByRole('tab').allTextContents()).toEqual(expect.arrayContaining(['그래프','외부 Vault 가져오기']));
  await page.locator('.vault-graph-node').first().waitFor({timeout:15_000});
  expect(await page.locator('.vault-graph-node').count()).toBe(vaultGraphNodes.length);
  expect(await page.locator('.vault-graph-edges line').count()).toBeGreaterThan(20);
  expect(await page.locator('.vault-edge-replaces[marker-end]').count()).toBeGreaterThan(0);
  // An older answer without the project map draws the entries; the counts and notices fit on one line.
  await expect.poll(()=>page.getByRole('status').filter({hasText:'표시 36/612'}).count()).toBeGreaterThan(0);
  expect(await page.locator('.vault-graph-warning').count()).toBe(0);
  await page.getByText('알림 1개').click();
  await expect.poll(()=>page.getByText('300개만 그립니다').isVisible()).toBe(true);
  expect(calls.find(call=>call.url==='/api/agent-vault/graph')?.query).toContain('kinds=knowledge%2Cnote');
  const target=vaultGraphNodes[2]!; // a document with links
  // The shape, not the whole node: a labelled node's box also covers its (click-through) label.
  const node=page.locator(`.vault-graph-node[data-ref="${target.id}"] .vault-node-shape`);
  await node.hover();
  await expect.poll(()=>page.locator('.vault-graph-node.vault-dim').count()).toBeGreaterThan(10);
  await node.click();
  await page.locator('#vault-note-title',{hasText:target.title}).waitFor({timeout:10_000});
  expect(calls.some(call=>call.url==='/api/agent-vault/note'&&new URLSearchParams(call.query).get('ref')===target.id)).toBe(true);
  // Zoom buttons and the wheel change the view without errors.
  const moved=page.locator('.vault-graph-node').nth(5),before=await moved.getAttribute('transform');
  await page.getByRole('button',{name:'확대'}).click();
  await expect.poll(()=>moved.getAttribute('transform')).not.toBe(before);
  // Keys pan and zoom too.
  const zoomed=await moved.getAttribute('transform');
  await page.locator('.vault-graph-svg').focus();await page.keyboard.press('ArrowLeft');
  await expect.poll(()=>moved.getAttribute('transform')).not.toBe(zoomed);
  // The open entry shows its graph neighbours.
  await page.getByRole('heading',{name:'그래프 이웃'}).waitFor();
  // An edge type filter (under 세부 필터) asks the server again.
  await page.getByText('세부 필터').click();
  await page.getByLabel('비슷한 내용').uncheck();
  await expect.poll(()=>calls.filter(call=>call.url==='/api/agent-vault/graph').some(call=>call.query.includes('edges=link%2Creplaces%2Ctag'))).toBe(true);
  // Accessible fallback: the same nodes as a list; a list entry opens too.
  await page.getByRole('button',{name:'목록으로 보기'}).click();
  const list=page.getByRole('list',{name:'그래프 항목 목록'});
  await list.waitFor();
  await list.getByRole('button',{name:vaultGraphNodes[1]!.title,exact:true}).first().click();
  await page.locator('#vault-note-title',{hasText:vaultGraphNodes[1]!.title}).waitFor({timeout:10_000});
  await page.getByRole('button',{name:'그래프로 보기'}).click();
  // Search to focus.
  await page.getByLabel('찾아서 초점 맞추기').fill('Docker VM 크기');
  await page.getByRole('button',{name:'찾기',exact:true}).click();
  await page.getByRole('button',{name:'이 항목 중심으로 보기'}).click();
  await expect.poll(()=>calls.some(call=>call.url==='/api/agent-vault/graph'&&new URLSearchParams(call.query).get('focus')===target.id)).toBe(true);
  await page.getByRole('button',{name:'초점 해제'}).waitFor();
  await page.close();
 },90_000);

 it('opens a 2,400-entry, 67-project vault on the project map, drills into a project and back, and shows hubs and neighbours',async()=>{
  const started=performance.now(),index=syntheticVault();
  const built=performance.now()-started;
  expect(index.entries.length).toBeGreaterThan(2300);expect(index.projects).toHaveLength(67);
  const calls:Call[]=[];
  const page=await open('/vault?tab=graph',calls,{answer:(pathname,query)=>syntheticAnswer(index,pathname,query)});
  const areas=page.locator('.vault-graph-node');
  await areas.first().waitFor({timeout:15_000});
  // The map: one circle per area, labels that fit, the vault summary beside it, no stack of warnings.
  expect(await areas.count()).toBe(69);
  expect(calls.find(call=>call.url==='/api/agent-vault/graph')?.query).toContain('view=projects');
  await page.getByRole('heading',{name:'vault 전체 요약'}).waitFor({timeout:10_000});
  expect(await page.locator('.vault-graph-label').count()).toBeGreaterThan(10);
  expect(await page.locator('.vault-graph-warning').count()).toBe(0);
  await page.waitForTimeout(400);
  await page.screenshot({path:'/tmp/agentos-vault-graph-map-1200.png',fullPage:true});
  if(process.env.GRAPH_METRICS)console.info('MAP',JSON.stringify(await metrics(page)));
  // Labels never overlap.
  const boxes=await page.locator('.vault-graph-label').evaluateAll(nodes=>nodes.map(node=>{const box=node.getBoundingClientRect();return {x0:box.left,y0:box.top,x1:box.right,y1:box.bottom};}));
  const overlapping=boxes.filter((a,i)=>boxes.some((b,j)=>j>i&&a.x0<b.x1-1&&a.x1>b.x0+1&&a.y0<b.y1-1&&a.y1>b.y0+1));
  expect(overlapping).toEqual([]);
  // Click the biggest project: its entries, its hub, the path back.
  await page.locator('.vault-graph-node[data-ref="agentos-agent"] .vault-node-shape').click();
  await expect.poll(()=>calls.some(call=>call.url==='/api/agent-vault/graph'&&new URLSearchParams(call.query).get('project')==='agentos-agent')).toBe(true);
  await page.getByRole('heading',{name:'agentos-agent 요약'}).waitFor({timeout:10_000});
  await expect.poll(()=>page.locator('.vault-graph-node').count()).toBeGreaterThan(100);
  await page.waitForTimeout(400);
  await page.screenshot({path:'/tmp/agentos-vault-graph-project.png',fullPage:true});
  if(process.env.GRAPH_METRICS)console.info('PROJECT',JSON.stringify(await metrics(page)));
  // Open an entry from the hub: its content and its graph neighbours.
  await page.locator('.vault-hub-list .vault-wikilink').first().click();
  await page.locator('#vault-note-title').waitFor({timeout:10_000});
  await page.getByRole('heading',{name:'그래프 이웃'}).waitFor();
  await page.screenshot({path:'/tmp/agentos-vault-graph-open.png',fullPage:true});
  // Recency colours and the last-30-days filter.
  await page.getByRole('combobox',{name:/^색/}).selectOption('recency');
  await page.getByRole('combobox',{name:/^기간/}).selectOption('30');
  await expect.poll(()=>calls.some(call=>call.url==='/api/agent-vault/graph'&&new URLSearchParams(call.query).has('since'))).toBe(true);
  await page.waitForTimeout(600);
  await page.screenshot({path:'/tmp/agentos-vault-graph-recent.png',fullPage:true});
  // Back to the map, then every entry at once (capped at 300, one notice line).
  await page.getByRole('button',{name:'프로젝트 지도'}).click();
  await expect.poll(()=>page.locator('.vault-graph-node').count()).toBeGreaterThan(30);
  await page.getByRole('combobox',{name:/^기간/}).selectOption('0');
  await page.getByRole('button',{name:'전체 항목 그래프'}).click();
  await expect.poll(()=>page.getByRole('status').filter({hasText:/표시 300\/\d+/}).count()).toBeGreaterThan(0);
  await page.waitForTimeout(600);
  await page.screenshot({path:'/tmp/agentos-vault-graph-items.png',fullPage:true});
  if(process.env.GRAPH_METRICS)console.info('ITEMS',JSON.stringify(await metrics(page)));
  // A project searched by name on the map opens it.
  await page.getByRole('button',{name:'프로젝트 지도'}).click();
  await page.getByLabel('찾아서 초점 맞추기').fill('agentos-next');
  await page.getByRole('button',{name:'찾기',exact:true}).click();
  await page.getByRole('heading',{name:'agentos-next 요약'}).waitFor({timeout:10_000});
  console.info('synthetic vault: '+index.entries.length+' entries, '+index.edges.length+' edges, built in '+Math.round(built)+' ms');
  await page.close();
 },120_000);

 it('fits a 760px window with the map and the project view',async()=>{
  const index=syntheticVault();
  const page=await open('/vault?tab=graph',[],{width:860,answer:(pathname,query)=>syntheticAnswer(index,pathname,query)});
  await page.locator('.vault-graph-node').first().waitFor({timeout:15_000});
  await page.getByRole('heading',{name:'vault 전체 요약'}).waitFor({timeout:10_000});
  const overflow=()=>page.evaluate(()=>{const content=document.getElementById('audit-content')!;return content.scrollWidth-content.clientWidth;});
  expect(await overflow()).toBeLessThanOrEqual(1);
  await page.waitForTimeout(300);
  await page.screenshot({path:'/tmp/agentos-vault-graph-map-760.png',fullPage:true});
  await page.locator('.vault-graph-node[data-ref="agentos-next"] .vault-node-shape').click();
  await page.getByRole('heading',{name:'agentos-next 요약'}).waitFor({timeout:10_000});
  await page.locator('.vault-graph-node .vault-node-shape').nth(3).click();
  await page.locator('#vault-note-title').waitFor({timeout:10_000});
  expect(await overflow()).toBeLessThanOrEqual(1);
  await page.screenshot({path:'/tmp/agentos-vault-graph-open-760.png',fullPage:true});
  await page.close();
 },90_000);

 it('fits a 420px window',async()=>{
  const page=await open('/vault?tab=graph',[],{width:520});
  await page.locator('.vault-graph-node').first().waitFor({timeout:15_000});
  const overflow=await page.evaluate(()=>{const content=document.getElementById('audit-content')!;return content.scrollWidth-content.clientWidth;});
  expect(overflow).toBeLessThanOrEqual(1);
  await page.close();
 },60_000);

 it('previews a picked folder, uploads it in one batch, asks only about the conflict and applies in the background with progress',async()=>{
  const calls:Call[]=[];
  const folder=await fakeVaultFolder();folders.push(folder);
  // The job runs for a few polls (writing), then is done.
  let polls=0;
  const page=await open('/vault?tab=import',calls,{job:()=>calls.at(-1)?.method==='POST'?vaultUploadJobRunning:++polls<3?{...vaultUploadJobRunning,done:3120+polls*1000,startedAt:new Date(Date.now()-75_000).toISOString()}:vaultUploadJob});
  await page.getByRole('heading',{name:'외부 Vault 가져오기'}).waitFor();
  await page.locator('.vault-upload-pick input[type=file]').setInputFiles(folder);
  const preview=page.locator('.vault-upload-preview');
  await preview.waitFor();
  const facts=await preview.locator('dd').allTextContents();
  expect(facts[0]).toMatch(/^11개/);
  expect(facts[1]).toMatch(/^6개/);
  expect(facts[2]).toContain('Agent Vault');
  expect(facts[4]).toBe('5개');
  await preview.getByText('빼는 파일 보기').click();
  for(const reason of ['숨김 파일·폴더','node_modules','Markdown·JSON이 아닌 파일','5MB를 넘는 파일'])await expect.poll(()=>preview.getByText(reason).count()).toBeGreaterThan(0);
  // Six files: file by file in one batch (the archive is the default only for many files).
  expect(await page.getByRole('checkbox',{name:/한 파일로 압축해서 올리기/}).isChecked()).toBe(false);
  await page.getByRole('button',{name:/^올리기/}).click();
  await page.getByRole('button',{name:'미리보기 만들기'}).waitFor({timeout:15_000});
  const started=calls.find(call=>call.url==='/api/agent-vault/uploads');
  expect(started?.body).toMatchObject({name:'external-agent-vault-from-laptop',files:6});
  const batches=calls.filter(call=>call.url.endsWith('/batch')).map(call=>(call.body as {items:{path:string;offset:number;total:number}[]}).items);
  expect(batches.length).toBe(1);
  expect(calls.some(call=>call.url.endsWith('/chunks')||call.url.endsWith('/archive'))).toBe(false);
  expect(batches.flat().map(chunk=>chunk.path).sort()).toEqual(['.agent-vault/memory.db','_meta/projects-index.md','projects/agentos-agent/wiki/release-process.md','projects/demo/wiki/intro.md','shared/knowledge/same.md','user/profile.md']);
  const progress=page.locator('#vault-upload-bar');
  expect(Number(await progress.getAttribute('value'))).toBe(Number(await progress.getAttribute('max')));
  // No import options: everything goes as it is.
  expect(await page.getByLabel('같은 경로에 다른 문서가 있으면').count()).toBe(0);
  expect(await page.getByText('Markdown 폴더를 넣을 프로젝트').count()).toBe(0);
  await page.getByRole('button',{name:'미리보기 만들기'}).click();
  await page.getByRole('heading',{name:/미리보기 \(아직/}).waitFor();
  expect(calls.find(call=>call.url.endsWith('/plan'))?.body).toEqual({});
  // Compact: 15 new projects in one folded line, the skipped items by reason.
  await page.getByText('새 프로젝트 15개 · 보기').waitFor();
  expect(await page.getByText('release-automation-tools-with-a-long-project-name-3').isVisible()).toBe(false);
  await page.getByText(/가져오지 않는 항목 .*이유별 보기/).click();
  await page.getByText(/같은 기록의 이전 형식 Markdown 파일로 가져옵니다\. — 4,300개/).waitFor();
  // The conflict step: one choice for all (둘 다 보관 by default), and one per note.
  const step=page.locator('.vault-conflicts');
  await step.getByText('충돌 1개').waitFor();
  expect(await step.getByRole('radio',{name:/둘 다 보관/}).isChecked()).toBe(true);
  await step.getByRole('radio',{name:/덮어쓰기/}).check();
  await step.getByText('덮어쓰기 1 · 둘 다 보관 0 · 건너뛰기 0').waitFor();
  await step.getByText(/하나씩 정하기/).click();
  await step.getByRole('combobox',{name:'Docker VM 크기 조정 처리'}).selectOption('skip');
  await step.getByText('덮어쓰기 0 · 둘 다 보관 0 · 건너뛰기 1').waitFor();
  await page.getByRole('checkbox',{name:/미리보기를 확인했고/}).check();
  await page.getByRole('button',{name:'가져오기 실행'}).click();
  // Progress of the background job: phase, counts, elapsed time.
  await page.locator('#vault-job-bar').waitFor({timeout:10_000});
  await page.getByText(/쓰기 중 \(3\/4\) · .*\/6,791개 .* 경과 1분/).waitFor({timeout:10_000});
  await page.getByRole('heading',{name:'가져오기 결과'}).waitFor({timeout:15_000});
  expect(calls.find(call=>call.method==='POST'&&call.url.endsWith('/job'))?.body).toEqual({planId:'0f1e2d3c4b5a6978',conflict:'replace',resolutions:[{path:'projects/agentos-agent/wiki/docker-vm.md',choice:'skip'}]});
  expect(calls.filter(call=>call.method==='GET'&&call.url.endsWith('/job')).length).toBeGreaterThanOrEqual(3);
  await page.getByText('vault-backups/2026-12-09T09-27-00-000Z-0f1e2d3c4b5a6978').waitFor();
  await page.getByText('걸린 시간').waitFor();
  await page.close();
 },90_000);

 it('packs a folder with many files into one tar.gz in the browser and uploads it in pieces',async()=>{
  const calls:Call[]=[];
  const folder=await fakeManyFilesFolder(250);folders.push(folder);
  const page=await open('/vault?tab=import',calls);
  await page.locator('.vault-upload-pick input[type=file]').setInputFiles(folder);
  await page.locator('.vault-upload-preview').waitFor();
  expect(await page.getByRole('checkbox',{name:/한 파일로 압축해서 올리기/}).isChecked()).toBe(true);
  await page.getByRole('button',{name:/^올리기/}).click();
  await page.getByRole('button',{name:'미리보기 만들기'}).waitFor({timeout:20_000});
  expect(calls.find(call=>call.url==='/api/agent-vault/uploads/archive')?.body).toMatchObject({name:'many-notes-vault',format:'tar.gz',files:250});
  expect(calls.some(call=>call.url.endsWith('/batch'))).toBe(false);
  const pieces=calls.filter(call=>call.url.endsWith('/archive')&&call.url!=='/api/agent-vault/uploads/archive').map(call=>call.body as {offset:number;data:string});
  expect(pieces.length).toBeGreaterThan(0);
  let offset=0;for(const piece of pieces){expect(piece.offset).toBe(offset);offset+=Buffer.from(piece.data,'base64').length;}
  expect(calls.find(call=>call.url.endsWith('/extract'))?.body).toEqual({bytes:offset});
  // What Chrome packed is a valid tar.gz that Control's own reader unpacks to the same notes.
  const archive=Buffer.concat(pieces.map(piece=>Buffer.from(piece.data,'base64')));
  expect(gunzipSync(archive).length%512).toBe(0);
  const file=join(await mkdtemp(join(tmpdir(),'aos-chrome-tar-')),'upload.tar.gz');folders.push(join(file,'x'));
  await writeFile(file,archive);
  const names=(await listArchive(file,'tar.gz')).map(entry=>entry.name);
  expect(names).toHaveLength(250);expect(names).toContain('projects/demo/wiki/group-7/노트-7.md');
  let body='';await walkArchive(file,'tar.gz',{want:entry=>entry.name==='projects/demo/wiki/group-3/노트-13.md',visit:(_entry,data)=>{if(data)body=data.toString('utf8');}});
  expect(body).toBe('# 노트 13\n\n본문 13 '+'내용 '.repeat(13)+'\n');
  // What unpacking found is shown (the fixture's answer), then the plan as for a folder.
  await page.getByRole('heading',{name:/푼 내용/}).waitFor();
  await page.close();
 },90_000);

 it('uploads a picked ZIP file as it is and cancels cleanly',async()=>{
  const calls:Call[]=[];
  const dir=await mkdtemp(join(tmpdir(),'aos-zip-pick-'));folders.push(join(dir,'x'));
  const name=Buffer.from('notes/a.md'),data=Buffer.from('# A\n'),packed=deflateRawSync(data);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(8,8);local.writeUInt32LE(crc32(data)>>>0,14);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(name.length,26);
  const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50,0);central.writeUInt16LE(8,10);central.writeUInt32LE(crc32(data)>>>0,16);central.writeUInt32LE(packed.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(name.length,28);
  const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(46+name.length,12);end.writeUInt32LE(30+name.length+packed.length,16);
  const zip=Buffer.concat([local,name,packed,central,name,end]);
  await writeFile(join(dir,'my-notes.zip'),zip);
  const page=await open('/vault?tab=import',calls);
  await page.locator('.vault-archive-pick input[type=file]').setInputFiles(join(dir,'my-notes.zip'));
  await page.getByRole('heading',{name:/올릴 압축 파일/}).waitFor();
  await page.getByRole('button',{name:/^올리기/}).click();
  await page.getByRole('button',{name:'미리보기 만들기'}).waitFor({timeout:15_000});
  expect(calls.find(call=>call.url==='/api/agent-vault/uploads/archive')?.body).toEqual({name:'my-notes',format:'zip',bytes:zip.length});
  const piece=calls.find(call=>call.url.endsWith('/archive')&&call.url!=='/api/agent-vault/uploads/archive')?.body as {offset:number;data:string};
  expect(Buffer.from(piece.data,'base64').equals(zip)).toBe(true);
  await page.getByRole('button',{name:'취소하고 지우기'}).click();
  await expect.poll(()=>calls.some(call=>call.method==='DELETE')).toBe(true);
  await page.close();
 },60_000);

 it('finds a running import again after a reload and shows its progress, then the result',async()=>{
  const calls:Call[]=[];
  let polls=0;
  const page=await open('/vault?tab=import',calls,{jobs:[{...vaultUploadJobRunning,phase:'backup',done:2,total:5,bytes:{done:1_048_576,total:4_194_304}}],job:()=>++polls<2?{...vaultUploadJobRunning,phase:'backup',done:4,total:5,bytes:{done:3_145_728,total:4_194_304}}:vaultUploadJob});
  await page.locator('#vault-job-bar').waitFor({timeout:10_000});
  await page.getByText(/백업 중 \(2\/4\) · 파일 \d\/5 · .*MB\/4\.0 MB/).first().waitFor();
  await page.getByRole('heading',{name:'가져오기 결과'}).waitFor({timeout:15_000});
  expect(calls.some(call=>call.url==='/api/agent-vault/uploads/jobs')).toBe(true);
  await page.close();
 },60_000);

 it('cancels an upload in progress and removes the staged files',async()=>{
  const calls:Call[]=[];
  const folder=await fakeVaultFolder();folders.push(folder);
  const page=await open('/vault?tab=import',calls,{chunkDelayMs:400});
  await page.locator('.vault-upload-pick input[type=file]').setInputFiles(folder);
  await page.getByRole('button',{name:/^올리기/}).click();
  await page.getByText(/^올리는 중/).waitFor();
  await page.getByRole('button',{name:'취소'}).click();
  await expect.poll(()=>calls.some(call=>call.method==='DELETE'&&/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}$/.test(call.url)),{timeout:10_000}).toBe(true);
  expect(calls.filter(call=>call.url.endsWith('/batch')).length).toBeLessThanOrEqual(1);
  await page.getByRole('button',{name:/^올리기/}).waitFor();
  await page.close();
 },60_000);
});
