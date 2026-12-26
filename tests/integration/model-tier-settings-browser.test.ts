import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {tierConnections,tierIds,tierSettingsBackend} from './model-tier-fixtures.ts';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';

/*
 * 설정 › 모델 등급 (owner, 2026-12-20: "omp 의 모델 등급별 설정처럼 ui 에서 조정할 수 있게 해"): the tier × provider table in Chrome with
 * the real route and stylesheets. The settings API is the real setting rows and the real resolved view over an in-memory store
 * (model-tier-fixtures.ts), so a change the screen sends is parsed, stored and resolved as on the server; every PUT body is recorded.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.TIER_SHOTS_DIR??'/tmp';
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('설정 › 모델 등급: the tier table',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 type Backend=ReturnType<typeof tierSettingsBackend>;
 const bodies:{key:string;body:Record<string,unknown>}[]=[];
 const effort=(page:Page,tier:string)=>page.getByRole('combobox',{name:tier+' 시작 강도'});
 const accessPosts:{id:string;body:unknown}[]=[];
 const last=(key:string)=>bodies.filter(item=>item.key===key).at(-1)?.body;
 async function open(backend:Backend,{width=1200,scheme='light',onAccess,advanced=false}:{width?:number;scheme?:'light'|'dark';onAccess?:()=>void;advanced?:boolean}={}):Promise<Page>{
  const page=await browser.newPage({viewport:{width:Math.max(width,1400),height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.addInitScript(([key,value])=>{try{localStorage.setItem(key!,value!);}catch{/* the scheme check below fails */}},[colorSchemeStorageKey,scheme]);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   const json=(status:number,body:unknown)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname==='/api/agentos-settings'&&request.method()==='GET'){
    const view=await backend.view();
    return json(200,advanced?{...view,groups:view.groups.map(group=>({...group,items:['agent.subagentModels','agent.modelEscalation','agent.modelTiers'].map(key=>group.items.find(item=>item.key===key)!)}))}:view);
   }
   if(url.pathname.startsWith('/api/agentos-settings/')&&request.method()==='PUT'){
    const key=decodeURIComponent(url.pathname.split('/').at(-1)!),body=JSON.parse(request.postData()??'{}') as Record<string,unknown>;
    bodies.push({key,body});
    const reply=await backend.put(key,body.value);
    return json(reply.status,reply.body);
   }
   if(request.method()==='POST'&&url.pathname.endsWith('/model-access')){
    accessPosts.push({id:url.pathname.split('/').at(-2)!,body:request.postDataJSON()});
    onAccess?.();
    return json(200,{state:'confirmed',message:'구독에서 사용할 수 있어요.'});
   }
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   return json(reply?200:404,reply?reply.body:{error:{code:'unmocked',message:'없음'}});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(advanced?'/agent-settings/agentos-settings#agent':'/agent-settings/model-tiers')}&width=${width}&height=900`);
  await page.waitForSelector(advanced?'.aos-model-editor':'.model-tier-settings .tier-table',{timeout:20_000});
  await page.waitForTimeout(300);
  expect(await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'))).toBe(scheme);
  return page;
 }
 const cell=(page:Page,id:string)=>page.locator(`.tier-table [data-cell="${id}"]`);
 it('opens with four ordered steps and the current model for each billing route',async()=>{
  const backend=tierSettingsBackend(),page=await open(backend);
  try{
   const ladder=page.locator('.tier-overview .model-ladder');
   expect(await ladder.locator('[data-step]').evaluateAll(steps=>steps.map(step=>step.getAttribute('data-step')))).toEqual(['light','standard','heavy','frontier']);
   const frontier=ladder.locator('[data-step="frontier"]');
   expect(await frontier.locator('dt').allTextContents()).toEqual(['Claude','OpenAI','Gemini']);
   const openai=frontier.locator('[data-provider="openai"]');
   expect(await openai.locator('.tier-pick-line code').allTextContents()).toEqual(['gpt-6.2-astra','gpt-6.3-astra']);
   expect(await openai.locator('.tier-billing').allTextContents()).toEqual(['구독','API']);
   expect(await frontier.locator('[data-provider="google"]').innerText()).toContain('자동 선택 안 함');
   expect(await ladder.locator('figcaption').innerText()).toMatch(/더 깊이 생각.*다음 등급.*꺼짐 · 승인하면 사용/s);
   const control=page.locator('[data-tier="frontier"] .tier-frontier-control');
   await control.getByText('제공사·계열별 허용').click();
   await control.getByRole('switch',{name:'Astra'}).check();
   await expect.poll(()=>last('agent.subagentModels')).toMatchObject({value:{top:['astra']}});
   await expect.poll(()=>control.getByText('일부 켜짐').isVisible()).toBe(true);
   await control.getByRole('switch',{name:'고비용 모델 전체 허용'}).click();
   await expect.poll(()=>last('agent.subagentModels')).toMatchObject({value:{top:'allow'}});
   await expect.poll(()=>ladder.locator('figcaption').innerText()).toContain('frontier에서 바로 시작할 수 있어요.');
  }finally{await page.close();backend.reset();}
 },60_000);

 it.each(['unknown','refused'] as const)('checks %s Astra access only when the user clicks, then refreshes the tier',async(state)=>{
  const id='gpt-6.3-astra',connections=tierConnections(),chat=connections.find(row=>row.id===tierIds.codex)!;
  const at=new Date().toISOString(),access:Record<string,import('@agent-os/contracts/openai-model-access').ModelAccess>=state==='refused'?{[id]:{state,at}}:{};
  Object.assign(chat,{modelAccess:access});
  accessPosts.length=0;
  const backend=tierSettingsBackend({connections}),page=await open(backend,{onAccess:()=>{access[id]={state:'confirmed',at};chat.models.push({id});}});
  try{
   const frontier=cell(page,'openai:frontier'),row=frontier.locator(`[data-access="${state}"]`);
   expect(await row.innerText()).toContain('구독: 확인 필요');
   expect(await row.innerText()).toContain('구독 한도를 조금 사용합니다');
   expect(accessPosts).toEqual([]);
   await row.getByRole('button',{name:'사용 가능한지 확인',exact:true}).click();
   await expect.poll(()=>accessPosts).toEqual([{id:tierIds.codex,body:{modelId:id}}]);
   await expect.poll(()=>row.count()).toBe(0);
   expect(await frontier.locator('.tier-pick-line').filter({hasText:id}).innerText()).toMatch(/구독\s+API/);
  }finally{await page.close();backend.reset();}
 },60_000);

 it('explains a missing pin and a duplicate in plain words without changing either setting',async()=>{
  const backend=tierSettingsBackend();
  await backend.put('agent.modelTiers',{...defaults,anthropic:{...defaults.anthropic,light:['claude-no-longer-listed-5'],standard:['claude-opus-5-5'],heavy:['claude-opus-5-5']}});
  bodies.length=0;
  const page=await open(backend);
  try{
   const missing=cell(page,'anthropic:light'),duplicate=cell(page,'anthropic:heavy');
   expect(await missing.getByRole('combobox').inputValue()).toBe('model:claude-no-longer-listed-5');
   expect(await missing.locator('.tier-pin-warning').innerText()).toMatch(/연결된 계정에 이 모델이 없으니 자동이나 목록에 있는 모델/);
   expect(await duplicate.locator('.tier-pin-warning').innerText()).toMatch(/standard에서 이미 쓰는 모델.*다른 모델/);
   expect(await duplicate.locator('.tier-warn').count()).toBe(0);
   expect(bodies).toEqual([]);
  }finally{await page.close();backend.reset();}
 },60_000);

 it('shows the refusing account while the same model remains offered on the API key',async()=>{
  const id='gpt-6.2-astra';
  const connections=tierConnections().map(item=>item.id===tierIds.codex?{...item,models:[...item.models,{id:'gpt-6-astra'}],unavailableModels:[{id,until:new Date(Date.now()+60_000).toISOString()}]}:item.id===tierIds.openaiKey?{...item,models:[{id}]}:item);
  const page=await open(tierSettingsBackend({connections}));
  try{
   const frontier=cell(page,'openai:frontier');
   expect(await frontier.locator('.tier-resolved').innerText()).toContain('gpt-6-astra');
   expect(await frontier.locator('.tier-pick-line').filter({hasText:id}).innerText()).toContain('API');
   const refusal=frontier.locator('.tier-refused[data-refused="'+id+'"]');
   expect(await refusal.innerText()).toContain('구독 계정 거부');
   expect(await refusal.innerText()).toContain('ChatGPT Pro (fake)');
  }finally{await page.close();}
 },30_000);
 const fits=(page:Page)=>page.locator('#audit-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1&&[...node.querySelectorAll('.tier-scroll,.aos-model-editor')].every(child=>child.scrollWidth<=child.clientWidth+1));
 async function growFrame(page:Page,selector:string){
  // Include what the settings app's own scroller hides, not just the first viewport.
  const height=await page.evaluate(selector=>{
   const frame=document.getElementById('audit-window')!;
   let hidden=0;for(let up=document.querySelector(selector)!.parentElement;up&&up!==frame;up=up.parentElement)hidden=Math.max(hidden,up.scrollHeight-up.clientHeight);
   return Math.min(Math.ceil(frame.getBoundingClientRect().height+hidden+8),10000);
  },selector);
  const viewport=page.viewportSize()!;
  await page.setViewportSize({width:viewport.width,height:height+20});
  await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-h',value+'px'),height);
 }
 const defaults={anthropic:{frontier:['fable'],heavy:['opus'],standard:['sonnet'],light:['haiku']},openai:{frontier:['astra'],standard:['sol','terra'],light:['luna']}};

 it('shows a column per connected provider and what each cell resolves to, with price, context and default effort',async()=>{
  const backend=tierSettingsBackend(),page=await open(backend);
  const table=page.locator('.tier-table');
  expect((await table.locator('thead th').allInnerTexts()).map(text=>text.replace(/\s+/g,' ').trim())).toEqual(['등급 · 역할','Claude','OpenAI','Gemini 기본 제외','역할 설정']);
  expect(await table.locator('tbody tr[data-tier]').evaluateAll(rows=>rows.map(row=>row.getAttribute('data-tier')))).toEqual(['light','standard','heavy','frontier']);
  expect(await table.locator('tbody tr[data-role]').evaluateAll(rows=>rows.map(row=>row.getAttribute('data-role')))).toEqual(['main','subagents','background','small']);
  // The default is "자동 — 최신 승계", naming the model that takes the slot now.
  const sonnet=cell(page,'anthropic:standard'),select=sonnet.getByRole('combobox');
  expect(await select.inputValue()).toBe('auto');
  expect(await select.locator('option:checked').innerText()).toBe('자동 · sonnet-5-5');
  expect((await sonnet.locator('.tier-pick-line').innerText()).replace(/\s+/g,' ')).toBe('claude-sonnet-5-5 구독');
  expect(await sonnet.locator('.tier-facts').isVisible()).toBe(false);
  const details=sonnet.locator('summary');await details.focus();await page.keyboard.press('Enter');
  expect(await sonnet.locator('.tier-facts').innerText()).toBe('컨텍스트 1M · 기본 추론 high');
  expect(await select.locator('option').allInnerTexts()).toEqual(expect.arrayContaining(['사용 안 함','claude-opus-5-5','claude-mythos-5-2']));
  // The subscription and the API key offer different Astra versions; OpenAI has no heavy slot; Gemini is connected but left out.
  const astra=cell(page,'openai:frontier');
  expect(await astra.locator('.tier-pick-line').filter({hasText:'gpt-6.2-astra'}).innerText()).toMatch(/gpt-6.2-astra\s+구독/);
  expect(await astra.locator('.tier-pick-line').filter({hasText:'gpt-6.3-astra'}).innerText()).toMatch(/gpt-6.3-astra\s+API/);
  expect(await cell(page,'openai:heavy').getByRole('combobox').locator('option:checked').innerText()).toBe('자동 · 비움');
  expect(await cell(page,'openai:heavy').locator('option[value="off"]').count()).toBe(0);
  expect((await cell(page,'google:heavy').innerText()).replace(/\s+/g,' ')).toBe('기본 제외 · 추가하면 gemini-4-carbon');
  expect(await cell(page,'google:heavy').getByRole('combobox').count()).toBe(0);
  expect((await page.locator('.tier-providers li').allInnerTexts()).map(text=>text.replace(/\s+/g,' ').trim())).toEqual(['Claude 구독 1','OpenAI 구독 1 · API 키 1','Gemini API 키 1 기본 제외 — 추가']);
  // Start effort per tier and the roles.
  expect(await Promise.all(['light','standard','heavy','frontier'].map(tier=>effort(page,tier).inputValue()))).toEqual(['low','medium','medium','medium']);
  expect(await cell(page,'main:anthropic').getByRole('combobox').inputValue()).toBe('claude-opus-5-5');
  expect(await cell(page,'main:openai').getByRole('combobox').inputValue()).toBe('');
  expect((await cell(page,'subagents:openai').innerText()).replace(/\s+/g,' ')).toBe('gpt-6-luna light부터');
  expect(await cell(page,'background:anthropic').innerText()).toBe('haiku-5-5');
  expect(await cell(page,'background:openai').innerText()).toBe('—');
  expect(await cell(page,'small:anthropic').innerText()).toBe('haiku-5-5');
  expect(await page.getByRole('button',{name:'light 기본값으로 되돌리기'}).isDisabled()).toBe(true);
  expect(await page.getByRole('button',{name:'전체 기본값으로 되돌리기'}).isDisabled()).toBe(true);
  expect(await page.locator('#audit-content [role="alert"]').count()).toBe(0);
  expect(await fits(page)).toBe(true);
  await page.close();backend.reset();
 },120_000);

 it('saves a cell at once through agent.modelTiers: pin a model, back to 자동, an off-list model by its exact name, off, reset',async()=>{
  const backend=tierSettingsBackend(),page=await open(backend);
  bodies.length=0;
  // Pin Opus 5.5 to Claude standard: the whole slots object in the shape the row takes.
  const standard=cell(page,'anthropic:standard');
  await standard.getByRole('combobox').selectOption('model:claude-opus-5-5');
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:{...defaults,anthropic:{...defaults.anthropic,standard:['claude-opus-5-5']}}});
  expect(await standard.getByRole('combobox').inputValue()).toBe('model:claude-opus-5-5');
  await expect.poll(async()=>(await standard.locator('.tier-pick-line').innerText()).replace(/\s+/g,' ')).toBe('claude-opus-5-5 구독');
  // What the server resolves afterwards: heavy falls to the older Opus, and the change is announced.
  await expect.poll(async()=>(await cell(page,'anthropic:heavy').locator('.tier-pick-line').innerText()).replace(/\s+/g,' ')).toBe('claude-opus-4-8 구독');
  expect(await page.locator('.aos-toast').innerText()).toContain('새로 시작하는 실행부터 적용됩니다');
  expect(await page.getByRole('button',{name:'standard 기본값으로 되돌리기'}).isEnabled()).toBe(true);
  // 자동 again: the default is stored as "auto".
  await standard.getByRole('combobox').selectOption('auto');
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:'auto'});
  await expect.poll(()=>standard.getByRole('combobox').inputValue()).toBe('auto');
  // A model outside the owner's list (gpt-5.5-pro) may be named directly: it is used without a warning if the account lists it.
  const heavy=cell(page,'openai:heavy');
  await heavy.getByRole('combobox').selectOption('model:gpt-5.5-pro');
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:{...defaults,openai:{frontier:['astra'],heavy:['gpt-5.5-pro'],standard:['sol','terra'],light:['luna']}}});
  await expect.poll(()=>heavy.locator('.tier-pin-warning').count()).toBe(0);
  await expect.poll(async()=>(await heavy.locator('.tier-pick-line').innerText()).replace(/\s+/g,' ')).toBe('gpt-5.5-pro 구독');
  await expect.poll(()=>page.locator('.tier-fold[data-fold="excluded"] li',{hasText:'gpt-5.5-pro'}).count()).toBe(0);
  // 사용 안 함 for Claude frontier: the tier leaves the provider's slots.
  const frontier=cell(page,'anthropic:frontier');
  await frontier.getByRole('combobox').selectOption('off');
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:{anthropic:{heavy:['opus'],standard:['sonnet'],light:['haiku']},openai:{frontier:['astra'],heavy:['gpt-5.5-pro'],standard:['sol','terra'],light:['luna']}}});
  await expect.poll(()=>frontier.locator('.tier-resolved').innerText()).toBe('사용 안 함');
  // 기본값으로 되돌리기 of one row, then of everything.
  await page.getByRole('button',{name:'heavy 기본값으로 되돌리기'}).click();
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:{...defaults,anthropic:{heavy:['opus'],standard:['sonnet'],light:['haiku']}}});
  await expect.poll(()=>heavy.locator('.tier-warn').count()).toBe(0);
  await page.getByRole('button',{name:'전체 기본값으로 되돌리기'}).click();
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:'auto'});
  await expect.poll(async()=>(await frontier.locator('.tier-pick-line').innerText()).replace(/\s+/g,' ')).toBe('claude-fable-5-2 구독');
  await expect.poll(()=>page.getByRole('button',{name:'전체 기본값으로 되돌리기'}).isDisabled()).toBe(true);
  expect(backend.files.get('model-tier-slots.json')).toBe('{}');
  await page.close();backend.reset();
 },120_000);

 it('shows the server\'s refusal in the cell and puts the choice back',async()=>{
  const backend=tierSettingsBackend(),page=await open(backend);
  bodies.length=0;
  backend.refuse('형식: 칸에는 계열 이름이나 모델 id를 적습니다 (fake 거절)');
  const light=cell(page,'openai:light');
  await light.getByRole('combobox').selectOption('model:gpt-5.5');
  await expect.poll(()=>light.getByRole('alert').count()).toBe(1);
  expect(await light.getByRole('alert').innerText()).toBe('형식: 칸에는 계열 이름이나 모델 id를 적습니다 (fake 거절)');
  expect(last('agent.modelTiers')).toMatchObject({value:{openai:{light:['gpt-5.5']}}});
  await expect.poll(()=>light.getByRole('combobox').inputValue()).toBe('auto');
  expect((await light.locator('.tier-pick-line').innerText()).replace(/\s+/g,' ')).toBe('gpt-6-luna 구독');
  expect(await page.locator('.aos-toast').count()).toBe(0);
  expect(backend.files.has('model-tier-slots.json')).toBe(false);
  // The next change clears the error.
  await light.getByRole('combobox').selectOption('off');
  await expect.poll(()=>light.getByRole('alert').count()).toBe(0);
  await expect.poll(()=>light.locator('.tier-resolved').innerText()).toBe('사용 안 함');
  await page.close();backend.reset();
 },120_000);

 it('previews the ladder and saves the start effort, the escalation mode, attempts and learning',async()=>{
  const backend=tierSettingsBackend(),page=await open(backend);
  bodies.length=0;
  const ladder=(id:string)=>page.locator(`.tier-ladders [data-ladder="${id}"] .tier-steps`).innerText();
  expect(await ladder('anthropic')).toBe('light haiku·low → effort high → effort xhigh → standard sonnet·medium → effort high → effort xhigh → heavy opus·medium → effort high → effort xhigh');
  expect(await ladder('openai')).toContain('light luna·low → effort high → effort xhigh → standard sol·medium');
  expect(await page.locator('.tier-ladders [data-ladder="google"]').count()).toBe(0);
  // Steps past the attempt limit (6) are dimmed.
  expect(await page.locator('.tier-ladders [data-ladder="anthropic"] .tier-step[data-beyond]').count()).toBe(3);
  expect(await page.locator('.tier-ladders [data-ladder="anthropic"] small').innerText()).toContain('최대 시도 6회');
  // 시작 effort of light → agent.modelTierEfforts (every tier), and the ladder follows.
  await effort(page,'light').selectOption('medium');
  await expect.poll(()=>last('agent.modelTierEfforts')).toEqual({value:{light:'medium',standard:'medium',heavy:'medium',frontier:'medium'}});
  await expect.poll(()=>ladder('anthropic')).toContain('light haiku·medium → effort high');
  expect(JSON.parse(backend.files.get('model-tier-efforts.json')!)).toEqual({light:'medium'});
  await page.getByRole('button',{name:'light 기본값으로 되돌리기'}).click();
  await expect.poll(()=>last('agent.modelTierEfforts')).toEqual({value:'auto'});
  await expect.poll(()=>ladder('anthropic')).toContain('light haiku·low → effort high');
  // The difficulty × importance start table is the classifier's (read-only).
  const start=page.locator('.tier-start');
  expect(await start.locator('thead th').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringContaining('critical')]));
  const row=(name:string)=>start.locator('tbody tr',{has:page.locator('th',{hasText:name})}).locator('td').evaluateAll(cells=>cells.map(node=>(node.textContent??'').trim()));
  expect(await row('trivial')).toEqual(['lightlow','lightlow','lightlow','lighthigh']);
  // Start low, climb one step (owner, 2026-12-21): hard work starts on standard with more effort, heavy only when hard and critical,
  // and no cell starts on frontier.
  expect(await row('moderate')).toEqual(['standardmedium','standardmedium','standardhigh','standard최대']);
  expect(await row('hard')).toEqual(['standardmedium','standardhigh','standard최대','heavymedium']);
  expect(await row('expert')).toEqual(['standardhigh','standard최대','heavy최대','heavy최대']);
  expect(await start.locator('select,input,button').count()).toBe(0);
  // agent.modelEscalation: attempts and learning as the object the row takes, the mode alone as its word.
  await page.getByRole('combobox',{name:'최대 시도 수'}).selectOption('8');
  await expect.poll(()=>last('agent.modelEscalation')).toEqual({value:{mode:'progressive',maxAttempts:8}});
  await expect.poll(()=>page.locator('.tier-ladders [data-ladder="anthropic"] .tier-step[data-beyond]').count()).toBe(1);
  await page.getByRole('switch',{name:'성공한 단계 학습'}).click();
  await expect.poll(()=>last('agent.modelEscalation')).toMatchObject({value:{mode:'progressive',maxAttempts:8,learn:false}});
  await page.getByRole('combobox',{name:'최대 시도 수'}).selectOption('');
  // Two changes in a row build on each other: learning stays off when the attempts go back to the default.
  await expect.poll(()=>JSON.parse(backend.files.get('model-escalation.json')??'{}')).toEqual({mode:'progressive',learn:false,deloadDays:7,deloadAfter:5,respectExplicit:true});
  expect(await page.getByRole('switch',{name:'성공한 단계 학습'}).isChecked()).toBe(false);
  await page.getByRole('switch',{name:'성공한 단계 학습'}).click();
  await expect.poll(()=>backend.files.get('model-escalation.json')).toBe('{}');
  await page.getByRole('combobox',{name:'상향 방식'}).selectOption('fixed');
  await expect.poll(()=>JSON.parse(backend.files.get('model-escalation.json')??'{}').mode).toBe('fixed');
  await expect.poll(()=>ladder('anthropic')).toBe('standard sonnet·medium → effort high → heavy opus·xhigh');
  await expect.poll(()=>page.locator('tr[data-role="subagents"] th small').innerText()).toContain('standard에서 시작');
  expect((await cell(page,'subagents:anthropic').innerText()).replace(/\s+/g,' ')).toBe('sonnet-5-5 standard부터');
  expect(await page.getByRole('switch',{name:'성공한 단계 학습'}).isDisabled()).toBe(true);
  await page.close();backend.reset();
 },120_000);

 it('adds Gemini with the suggested families, and saves the roles through their own settings',async()=>{
  const backend=tierSettingsBackend(),page=await open(backend);
  bodies.length=0;
  await page.getByRole('switch',{name:'Gemini 자동 선택에 추가'}).click();
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:{...defaults,google:{heavy:['carbon','neon'],standard:['helium','hydrogen'],light:['flash-lite']}}});
  await expect.poll(()=>cell(page,'google:heavy').locator('.tier-pick-line code').innerText()).toBe('gemini-4-carbon');
  expect(await cell(page,'google:heavy').locator('.tier-pick-line .tier-billing').innerText()).toBe('API');
  expect(await cell(page,'google:heavy').getByRole('combobox').inputValue()).toBe('auto');
  expect(await cell(page,'google:heavy').locator('.tier-rate').innerText()).toContain('입력 $4 · 출력 $20 /백만 토큰');
  await expect.poll(()=>page.locator('.tier-ladders [data-ladder="google"] .tier-steps').innerText()).toContain('light flash-lite·low');
  expect(await page.locator('.tier-table thead th').nth(3).innerText()).toBe('Gemini');
  await page.getByRole('switch',{name:'Gemini 자동 선택에 추가'}).click();
  await expect.poll(()=>last('agent.modelTiers')).toEqual({value:'auto'});
  // Roles: background automation, the main default model (with the account that offers it) and effort, sub-agent spreading.
  await page.getByRole('combobox',{name:'백그라운드 자동화 모델'}).selectOption('default');
  await expect.poll(()=>last('agent.backgroundModel')).toEqual({value:'default'});
  await expect.poll(()=>cell(page,'background:anthropic').innerText()).toBe('opus-5-5');
  await page.getByRole('combobox',{name:'메인 대화 기본 모델 (OpenAI)'}).selectOption('gpt-6.2-sol');
  await expect.poll(()=>last('agent.defaultModel')).toEqual({value:{connectionId:tierIds.codex,model:'gpt-6.2-sol'}});
  await expect.poll(()=>cell(page,'main:anthropic').getByRole('combobox').inputValue()).toBe('');
  await expect.poll(()=>cell(page,'small:openai').innerText()).toBe('gpt-6-luna');
  await page.getByRole('combobox',{name:'메인 대화 effort'}).selectOption('high');
  await expect.poll(()=>last('agent.effort')).toEqual({value:'high'});
  await page.getByRole('combobox',{name:'하위 에이전트 API 키 사용'}).selectOption('never');
  await expect.poll(()=>last('agent.subagentModels')).toEqual({value:{mode:'spread',api:'never'}});
  await page.getByRole('combobox',{name:'하위 에이전트 프로바이더 분산'}).selectOption('ordered');
  await expect.poll(()=>last('agent.subagentModels')).toMatchObject({value:{mode:'ordered',api:'never'}});
  expect(JSON.parse(backend.files.get('subagent-models.json')!)).toMatchObject({mode:'ordered',api:'never'});
  await page.close();backend.reset();
 },120_000);

 it('lists what is picked with its accounts and what is left out with the reason, and the note on sub-agent lists',async()=>{
  const backend=tierSettingsBackend();
  await backend.put('agent.subagentModels',{light:['claude:haiku','openai:luna']});
  const page=await open(backend);
  bodies.length=0;
  const excluded=page.locator('.tier-fold[data-fold="excluded"]'),picked=page.locator('.tier-fold[data-fold="picked"]');
  expect(await excluded.getAttribute('open')).toBeNull();
  expect(await excluded.locator('summary').innerText()).toMatch(/^자동 선택에서 제외된 모델 · \d+개$/);
  await excluded.locator('summary').click();
  const reasons=await excluded.locator('li').allInnerTexts();
  expect(reasons).toEqual(expect.arrayContaining(['gpt-5.5-pro — 이전 세대·표 밖 (pro 계열)','claude-haiku-4-5 — 이전 세대 — 같은 계열의 claude-haiku-5-5가 대신함',expect.stringMatching(/^gemini-4-carbon — Gemini는 기본 제외/)]));
  await picked.locator('summary').click();
  const lines=(await picked.locator('li').allInnerTexts()).map(text=>text.replace(/\s+/g,' ').trim());
  expect(lines).toContain('frontier · OpenAI gpt-6.2-astra 구독 ChatGPT Pro (fake)');
  expect(lines).toContain('frontier · OpenAI gpt-6.3-astra API OpenAI API 키 (fake)');
  expect(lines).toContain('standard · OpenAI gpt-6.2-sol 구독 ChatGPT Pro (fake) API OpenAI API 키 (fake)');
  // Lists in agent.subagentModels go before the table: said so, with a way back.
  const note=page.locator('tr[data-role="subagent-lists"]');
  expect((await note.innerText()).replace(/\s+/g,' ')).toContain('light — claude:haiku, openai:luna');
  await note.getByRole('button',{name:'목록 지우고 표 사용'}).click();
  await expect.poll(()=>last('agent.subagentModels')).toEqual({value:'auto'});
  await expect.poll(()=>note.count()).toBe(0);
  await page.close();backend.reset();
 },120_000);

 it('stacks into cards in a 420px window without sideways scrolling, in light and dark',async()=>{
  for(const scheme of ['light','dark'] as const){
   const backend=tierSettingsBackend();
   // A pinned off-list cell and Gemini added, so the badges and all three columns are in the pictures.
   await backend.put('agent.modelTiers',{...defaults,openai:{...defaults.openai,heavy:['gpt-5.5-pro'],standard:['gpt-5.5-pro']},google:{heavy:['carbon','neon'],standard:['hydrogen'],light:['flash-lite']}});
   const page=await open(backend,{scheme,width:1600});
   const frame=page.locator('#audit-window');
   expect(await page.locator('.tier-table tbody tr').first().evaluate(node=>getComputedStyle(node).display)).toBe('table-row');
   expect(await fits(page)).toBe(true);
   await page.evaluate(()=>document.getElementById('audit-window')!.style.setProperty('--window-w','1360px'));
   expect(await page.locator('.tier-table tbody tr').first().evaluate(node=>getComputedStyle(node).display)).toBe('table-row');
   expect(await fits(page)).toBe(true);
   // The settings window's default width (990px): three providers stack into cards with the cells side by side.
   await page.evaluate(()=>document.getElementById('audit-window')!.style.setProperty('--window-w','990px'));
   await page.waitForTimeout(300);
   expect(await page.locator('.tier-table tbody tr').first().evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(' ').length)).toBe(3);
   expect(await fits(page)).toBe(true);
   await page.evaluate(()=>document.getElementById('audit-window')!.style.setProperty('--window-w','1360px'));
   await page.waitForTimeout(300);
   await growFrame(page,'.model-tier-settings');await page.waitForTimeout(200);
   await frame.screenshot({path:`${shots}/agentos-model-tiers-${scheme}-1360.png`,animations:'disabled'});
   // The settings section is a dark card in dark, a light one in light.
   const background=await page.locator('.tier-main').evaluate(node=>getComputedStyle(node).backgroundColor.match(/\d+/g)!.slice(0,3).map(Number));
   expect(background.every(channel=>scheme==='dark'?channel<80:channel>200),scheme+' '+background.join(',')).toBe(true);
   await page.evaluate(()=>document.getElementById('audit-window')!.style.setProperty('--window-w','420px'));
   await page.waitForTimeout(300);
   expect(await page.locator('.tier-table tbody tr').first().evaluate(node=>getComputedStyle(node).display)).toBe('grid');
   expect(await fits(page)).toBe(true);
   // Each cell carries its column's name once the header is gone, and still saves.
   expect(await cell(page,'openai:heavy').evaluate(node=>getComputedStyle(node,'::before').content)).toBe('"OpenAI"');
   expect(await cell(page,'openai:heavy').locator('.tier-pin-warning').isVisible()).toBe(true);
   bodies.length=0;
   await effort(page,'frontier').selectOption('high');
   await expect.poll(()=>last('agent.modelTierEfforts')).toEqual({value:{light:'low',standard:'medium',heavy:'medium',frontier:'high'}});
   expect(await fits(page)).toBe(true);
   await page.evaluate(()=>document.getElementById('audit-window')!.style.setProperty('--window-w','390px'));
   expect(await fits(page)).toBe(true);
   await growFrame(page,'.model-tier-settings');await page.waitForTimeout(200);
   await frame.screenshot({path:`${shots}/agentos-model-tiers-${scheme}-390.png`,animations:'disabled'});
   await page.close();backend.reset();
  }
 },180_000);

 it('keeps the advanced model rows readable in both themes at 390–1600px',async()=>{
  const backend=tierSettingsBackend();
  await backend.put('agent.modelTiers',{...defaults,openai:{...defaults.openai,standard:['gpt-6.1-terra']}});
  await backend.put('agent.subagentModels',{mode:'ordered',api:'mix',ordered:['heavy','light'],light:['openai:luna','claude:haiku'],heavy:[{connectionId:tierIds.claude,model:'claude-opus-5-5',provider:'anthropic',billing:'subscription'}],exclude:['gpt-5.4-nano']});
  await backend.put('agent.modelEscalation',{mode:'progressive',maxAttempts:5,learn:false});
  try{
   for(const scheme of ['light','dark'] as const){
    const page=await open(backend,{scheme,width:1600,advanced:true});
    try{
     expect(await fits(page)).toBe(true);
     for(const width of [1200,390]){
      await page.setViewportSize({width,height:960});
      await page.evaluate(width=>document.getElementById('audit-window')!.style.setProperty('--window-w',width+'px'),width);
      expect(await fits(page)).toBe(true);
      expect(await page.locator('.aos-model-editor:visible').count()).toBe(3);
      expect(await page.locator('.aos-model-json[open]').count()).toBe(0);
      await growFrame(page,'.aos-settings');
      await page.locator('#audit-window').screenshot({path:`${shots}/agentos-advanced-models-${scheme}-${width}.png`,animations:'disabled'});
     }
    }finally{await page.close();}
   }
  }finally{backend.reset();}
 },180_000);

 it('is a settings item of its own, linked from 설정 › 에이전트, and falls back when the server sends no detail',async()=>{
  const backend=tierSettingsBackend(),page=await open(backend);
  expect(await page.locator('a[href="/agent-settings/model-tiers"]').count()).toBeGreaterThan(0);
  expect(await page.locator('#audit-title').innerText()).toContain('모델 등급');
  await page.close();
  // Claude and OpenAI only (no Gemini connection): two provider columns, shown in compact rows at the settings window's default 990px.
  const two=tierSettingsBackend({gemini:false}),narrow=await open(two,{width:990});
  expect((await narrow.locator('.tier-table thead th').allInnerTexts()).map(text=>text.trim())).toEqual(['등급 · 역할','Claude','OpenAI','역할 설정']);
  expect(await narrow.locator('.tier-table tbody tr').first().evaluate(node=>getComputedStyle(node).display)).toBe('grid');
  expect(await narrow.locator('.tier-providers [role="switch"]').count()).toBe(0);
  expect(await narrow.locator('.tier-foot').innerText()).toContain('Gemini 등 다른 프로바이더는 계정을 연결하면 열로 나타나며 기본은 제외입니다');
  expect(await fits(narrow)).toBe(true);
  await narrow.locator('#audit-window').screenshot({path:`${shots}/agentos-model-tiers-light-990-two.png`,animations:'disabled'});
  await narrow.close();two.reset();
  // An older server (during an update): the row without `detail`.
  const old={view:async()=>{const view=await backend.view();return {...view,groups:view.groups.map(group=>({...group,items:group.items.map(({detail:_detail,...item}:Record<string,unknown>)=>item)}))};},put:backend.put} as unknown as Backend;
  const fallback=await browser.newPage({viewport:{width:1400,height:1000},locale:'ko-KR'});
  await fallback.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await fallback.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const url=new URL(route.request().url());
   if((await route.request().headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const reply=url.pathname==='/api/agentos-settings'?{body:await old.view()}:answer('GET',url.pathname,url.searchParams);
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await fallback.goto(`${base}/audit.html?path=${encodeURIComponent('/agent-settings/model-tiers')}&width=1200&height=900`);
  await fallback.waitForSelector('.model-tier-settings',{timeout:20_000});
  expect(await fallback.locator('.model-tier-settings').innerText()).toContain('이 서버 버전은 모델 등급 표 정보를 보내지 않습니다');
  expect(await fallback.locator('.model-tier-settings a[href="/agent-settings/agentos-settings"]').count()).toBe(1);
  expect(await fallback.locator('.tier-table').count()).toBe(0);
  await fallback.close();backend.reset();
 },120_000);
});
