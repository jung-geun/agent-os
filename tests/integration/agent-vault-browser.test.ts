import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/*
 * The Agent Vault window in real Chrome: the vault browser tabs, a note read as safe Markdown (no HTML from the note), wikilink
 * navigation, creating an entry, the import preview, and the old stores collapsed under 이전 저장소. The real route tree and
 * stylesheets run in the ui-window-audit harness; the API is answered here.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
if(!chrome)console.warn('agent-vault-browser.test: Google Chrome is not available to Playwright; skipped.');

const docRef='projects/agentos-agent/wiki/deploy.md',otherRef='projects/agentos-agent/wiki/backup.md';
const item=(ref:string,title:string,kind='note')=>({ref,kind,title,excerpt:title+' 요약',date:'2026-12-09',space:'project',project:'agentos-agent',tags:[],status:'active'});
const status={state:'ready',detail:'Agent Vault 1.3.1 연결됨',bundle:{found:true,path:'/bundle/agent-vault',version:'1.3.1'},vaultPath:'/vault',defaultProject:'agentos-agent',
 projects:[{id:'agentos-agent',title:'AgentOS Agent',registered:true,counts:{knowledge:2,documents:2,log:1,worktree:0,handoff:0}}],global:{knowledge:0,documents:0,log:0,worktree:0,handoff:0},userDocuments:0,reviews:null,checks:[],capabilities:{delete:false,updateKnowledge:false,links:'wikilinks'}};
const archiveRef='memory:12';
const notes:Record<string,unknown>={
 [archiveRef]:{...item(archiveRef,'보관 원본','log'),content:'원본 내용은 그대로 남습니다.',truncated:false,frontmatter:{},edit:null,links:[]},
 [docRef]:{...item(docRef,'배포 절차'),content:'# 배포 절차\n\n<script>window.__vaultInjected=1</script><img src=x onerror="window.__vaultInjected=2">\n\n1. **백업**\n2. [[백업 위치]] 확인',truncated:false,totalChars:90,sha256:'a'.repeat(64),frontmatter:{},edit:'replace',links:[{target:'백업 위치',ref:otherRef,title:'백업 위치'}]},
 // An entry replaced by a newer memory: the note names the newest replacement (from the cached graph) and opens it.
 [otherRef]:{...item(otherRef,'백업 위치'),content:'백업은 /Volumes/Backup',truncated:false,totalChars:20,sha256:'b'.repeat(64),frontmatter:{},edit:'replace',links:[],
  replacedBy:{ref:'memory:42',title:'백업 위치는 NAS로 바뀜',date:'2026-12-10',project:'agentos-agent'}},
 'memory:42':{...item('memory:42','백업 위치는 NAS로 바뀜','knowledge'),content:'백업은 이제 NAS에. memory:41 를 대체한다.',truncated:false,totalChars:30,sha256:null,frontmatter:{},edit:null,links:[]},
};

describe.skipIf(chrome===null)('Agent Vault window in real Chrome',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-vault-browser-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(path:string,posts:{url:string;body:unknown}[]=[]):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1200,height:900},locale:'ko-KR'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url()),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if(request.method()!=='GET'){const body=request.postDataJSON() as unknown;if(request.headers()['x-agent-os-csrf']!=='test-csrf')return json({error:{code:'forbidden',message:'csrf'}},403);posts.push({url:url.pathname,body});
    if(url.pathname==='/api/agent-vault/notes')return json({ref:otherRef,created:true});
    if(url.pathname==='/api/agent-vault/import/preview')return json({planId:'0123456789abcdef',generatedAt:'2026-12-09T00:00:00Z',project:'agentos-agent',counts:{create:1,duplicate:1,credential:1,skipped:0},warnings:['AgentOS 기록이 아닌 Obsidian 노트 2개는 원래 vault에 그대로 두고 가져오지 않습니다.'],
     items:[{key:'memory:a',source:'memory',sourceId:'a',title:'회의록은 표로',hash:'1',target:'knowledge',action:'create',reason:null,ref:null},{key:'memory:b',source:'memory',sourceId:'b',title:'중복',hash:'2',target:'knowledge',action:'duplicate',reason:'Agent Vault에 같은 기억이 이미 있습니다.',ref:null},{key:'memory:c',source:'memory',sourceId:'c',title:'비밀',hash:'3',target:'knowledge',action:'credential',reason:'자격 증명으로 보이는 내용(API key)이 있어 가져오지 않습니다.',ref:null}]});
    return json({error:{code:'unexpected',message:'unexpected'}},409);}
   if(url.pathname==='/api/agent-vault/status')return json(status);
   if(url.pathname==='/api/agent-vault/journal/housekeeping')return json({checkedAt:'2026-12-28T00:00:00Z',counts:{pending:1,done:0,ignored:1,dropped:0},scanned:2,archived:1,hasMore:false});
   if(url.pathname==='/api/agent-vault/journal'){
    const archived=url.searchParams.get('view')==='archived';
    return json({items:[archived?{...item(archiveRef,'새 소식 없는 자동 실행','log'),workState:'ignored',status:'archived'}:{...item('memory:11','배포 검토','log'),workState:'pending'}],offset:0,limit:20,hasMore:false,total:null,truncated:false});
   }
   if(url.pathname==='/api/agent-vault/notes')return json({items:[item(docRef,'배포 절차'),item(otherRef,'백업 위치')],offset:0,limit:20,hasMore:false,total:2,truncated:false});
   if(url.pathname==='/api/agent-vault/note')return json(notes[url.searchParams.get('ref')??'']??{error:{code:'not_found',message:'없음'}},notes[url.searchParams.get('ref')??'']?200:404);
   if(url.pathname==='/api/me')return json({id:'owner:1'});
   if(url.pathname==='/api/owner/session')return json({csrfToken:'test-csrf'});
   return json({error:{code:'unmocked',message:'unmocked '+url.pathname}},404);
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=1100&height=860`);
  await page.waitForSelector('#audit-content [role=tablist]',{timeout:20_000});
  return page;
 }

 it('browses notes, renders a note without any of its HTML, follows a wikilink and creates an entry',async()=>{
  const posts:{url:string;body:unknown}[]=[];
  const page=await open('/vault',posts);
  expect(await page.getByRole('tab').allTextContents()).toEqual(expect.arrayContaining(['노트(지식)','작업 기록(저널)','검색','연결','상태','이전 저장소']));
  await page.locator('.vault-card',{hasText:'배포 절차'}).click();
  await page.getByRole('heading',{name:'배포 절차',level:3}).first().waitFor();
  const markdown=page.locator('.vault-markdown');
  await expect.poll(()=>markdown.locator('strong').textContent()).toBe('백업');
  expect(await markdown.locator('script,img').count()).toBe(0);
  expect(await markdown.textContent()).toContain('<script>');
  expect(await page.evaluate(()=>(window as unknown as {__vaultInjected?:number}).__vaultInjected)).toBeUndefined();
  await markdown.getByRole('button',{name:'백업 위치'}).click();
  await expect.poll(()=>page.locator('#vault-note-title').textContent()).toBe('백업 위치');
  // 대체됨: the newest replacement is named and opens with a click.
  await page.locator('.vault-replaced').getByRole('button',{name:'백업 위치는 NAS로 바뀜'}).click();
  await expect.poll(()=>page.locator('#vault-note-title').textContent()).toBe('백업 위치는 NAS로 바뀜');
  expect(await page.locator('.vault-replaced').count()).toBe(0);
  await page.getByRole('button',{name:'새로 만들기'}).click();
  const form=page.locator('.vault-create');
  await form.getByLabel('제목').fill('새 기억');
  await form.getByLabel(/^내용/).fill('소유자는 짧은 답을 좋아한다');
  await form.getByLabel(/^태그/).fill('preference, style');
  await form.getByRole('button',{name:'저장'}).click();
  await expect.poll(()=>posts.length).toBe(1);
  expect(posts[0]).toEqual({url:'/api/agent-vault/notes',body:{kind:'knowledge',space:'project',project:'agentos-agent',title:'새 기억',content:'소유자는 짧은 답을 좋아한다',tags:['preference','style']}});
  await page.close();
 },60_000);

 it('tarsus-work-journal: shows the daily classification and opens archived originals',async()=>{
  const page=await open('/vault?tab=journal');
  try{
   await page.getByText(/미처리 1 · 완료 0 · 무시 1 · 폐기 0 · 보관 1/).waitFor();
   await page.locator('.vault-card',{hasText:'배포 검토'}).locator('.vault-card-meta').filter({hasText:'미처리'}).waitFor();
   expect(await page.locator('.vault-card',{hasText:'새 소식 없는 자동 실행'}).count()).toBe(0);
   await page.getByRole('combobox',{name:'저널 보기',exact:true}).selectOption('archived');
   await page.locator('.vault-card',{hasText:'새 소식 없는 자동 실행'}).click();
   await page.locator('.vault-markdown').getByText('원본 내용은 그대로 남습니다.').waitFor();
  }finally{await page.close();}
 },60_000);

 it('previews the import before anything is copied and asks for confirmation',async()=>{
  const posts:{url:string;body:unknown}[]=[];
  const page=await open('/vault?tab=status',posts);
  await page.getByRole('button',{name:'미리보기'}).click();
  await page.getByText('가져올 항목 1개 · 이미 있음 1개 · 자격 증명이라 건너뜀 1개').waitFor();
  expect(posts.map(post=>post.url)).toEqual(['/api/agent-vault/import/preview']);
  const run=page.getByRole('button',{name:'가져오기 실행'});
  expect(await run.isDisabled()).toBe(true);
  await page.getByLabel(/미리보기 내용을 확인했고/).check();
  expect(await run.isDisabled()).toBe(false);
  await page.close();
 },60_000);

 it('keeps the old stores collapsed under 이전 저장소 and opens the matching one for the retired routes',async()=>{
  const page=await open('/vault?tab=legacy');
  expect(await page.locator('.vault-legacy').count()).toBe(2);
  expect(await page.locator('.vault-legacy[open]').count()).toBe(0);
  await page.close();
  const memory=await open('/vault?tab=memory');
  expect(await memory.locator('.vault-legacy[open] summary').textContent()).toContain('이전 공유 기억');
  expect(await memory.getByRole('tab',{name:'이전 저장소'}).getAttribute('aria-selected')).toBe('true');
  await memory.close();
 },60_000);
});
